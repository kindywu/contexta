import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ensureContextaAdmins, ensureServerSchema } from "../src/db";
import { authRouter } from "../src/routers/auth";
import { adminRouter } from "../src/routers/admin";
import { loadServerConfig } from "../src/config";
import type { AppConfig } from "../src/engine/config";
import { TEST_KEY, TEST_SERVICE, signedHeaders, testConfigEnv } from "./veritix_helpers";

const ADMIN_ID = "u-admin";
const cfg = loadServerConfig(testConfigEnv());
const engineCfg: AppConfig = {
  llmApiKey: "k",
  llmBaseUrl: "https://api.deepseek.com",
  llmModel: "m",
  timezone: "Asia/Shanghai",
  dbPath: ":memory:",
  checkpointPath: ":memory:",
  outputDir: "/tmp",
  browserConcurrency: 2,
  slotConcurrency: 5,
};

function makeApp() {
  const db = new Database(":memory:");
  ensureServerSchema(db);
  ensureContextaAdmins(db, [ADMIN_ID]);
  const app = authRouter(db, cfg);
  app.route("/", adminRouter(db, cfg, engineCfg));
  return { db, app };
}

const adminHeaders = (method = "GET") =>
  signedHeaders({ method, userId: ADMIN_ID, username: "admin" });
const userHeaders = (userId = "u1", username = "alice", method = "GET") =>
  signedHeaders({ method, userId, username });

describe("veritix identity", () => {
  test("无签名头 → 401 IDENTITY_REQUIRED", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/auth/me");
    expect(res.status).toBe(401);
    expect((await res.json()).error_code).toBe("IDENTITY_REQUIRED");
  });

  test("合法签名 → /api/auth/me 建立 user 身份并 JIT 建档", async () => {
    const { db, app } = makeApp();
    const res = await app.request("/api/auth/me", { headers: userHeaders() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ user_id: "u1", username: "alice", role: "user" });
    const row = db.query("SELECT user_id, role FROM contexta_user WHERE user_id = 'u1'").get() as {
      user_id: string;
      role: string;
    };
    expect(row).toEqual({ user_id: "u1", role: "user" });
  });

  test("篡改 user_id → 401", async () => {
    const { app } = makeApp();
    const headers = { ...userHeaders(), "x-veritix-user-id": "attacker" };
    const res = await app.request("/api/auth/me", { headers });
    expect(res.status).toBe(401);
  });

  test("时间戳超窗 → 401", async () => {
    const { app } = makeApp();
    const headers = signedHeaders({
      userId: "u1",
      username: "alice",
      timestamp: Math.floor(Date.now() / 1000) - 1000,
    });
    expect((await app.request("/api/auth/me", { headers })).status).toBe(401);
  });

  test("nonce 重放 → 401", async () => {
    const { app } = makeApp();
    const headers = userHeaders();
    expect((await app.request("/api/auth/me", { headers })).status).toBe(200);
    expect((await app.request("/api/auth/me", { headers })).status).toBe(401);
  });

  test("service 不匹配 → 401", async () => {
    const { app } = makeApp();
    const headers = signedHeaders({ userId: "u1", username: "alice", service: "other" });
    expect((await app.request("/api/auth/me", { headers })).status).toBe(401);
  });

  test("错误 key → 401；previous key 可验签", async () => {
    const { app } = makeApp();
    const wrong = signedHeaders({ userId: "u1", username: "alice", key: "0".repeat(32) });
    expect((await app.request("/api/auth/me", { headers: wrong })).status).toBe(401);

    const cfgWithPrevious = loadServerConfig(
      testConfigEnv({ VERITIX_API_KEY: "1".repeat(32), VERITIX_API_KEY_PREVIOUS: TEST_KEY }),
    );
    const db = new Database(":memory:");
    ensureServerSchema(db);
    const app2 = authRouter(db, cfgWithPrevious);
    const headers = signedHeaders({ userId: "u1", username: "alice" });
    expect((await app2.request("/api/auth/me", { headers })).status).toBe(200);
  });

  test("管理员身份可访问 admin API；普通用户 403", async () => {
    const { app } = makeApp();
    const admin = await app.request("/api/admin/me", { headers: adminHeaders() });
    expect(admin.status).toBe(200);
    expect((await admin.json()).data).toEqual({
      user_id: ADMIN_ID,
      username: "admin",
      role: "admin",
    });
    expect((await app.request("/api/admin/users", { headers: adminHeaders() })).status).toBe(200);
    expect((await app.request("/api/admin/users", { headers: userHeaders() })).status).toBe(403);
  });

  test("被封禁用户 → 403 BANNED", async () => {
    const { db, app } = makeApp();
    expect((await app.request("/api/auth/me", { headers: userHeaders() })).status).toBe(200);
    db.run("UPDATE contexta_user SET status='banned' WHERE user_id = ?", ["u1"]);
    const res = await app.request("/api/auth/me", { headers: userHeaders() });
    expect(res.status).toBe(403);
    expect((await res.json()).error_code).toBe("BANNED");
  });

  test("角色来自本地 contexta_user，不来自请求头", async () => {
    const { db, app } = makeApp();
    expect((await app.request("/api/auth/me", { headers: userHeaders() })).status).toBe(200);
    db.run("UPDATE contexta_user SET role='admin' WHERE user_id = ?", ["u1"]);
    expect((await app.request("/api/admin/me", { headers: userHeaders() })).status).toBe(200);
  });

  test("旧登录端点已删除：/api/auth/login 404", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  test("时间窗口可配置", async () => {
    const tight = loadServerConfig(testConfigEnv({ VERITIX_TIMESTAMP_SKEW_SECS: "5" }));
    const db = new Database(":memory:");
    ensureServerSchema(db);
    const app = authRouter(db, tight);
    const headers = signedHeaders({
      userId: "u1",
      username: "alice",
      timestamp: Math.floor(Date.now() / 1000) - 10,
    });
    expect((await app.request("/api/auth/me", { headers })).status).toBe(401);
  });
});
