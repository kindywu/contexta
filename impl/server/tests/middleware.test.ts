// tests/middleware.test.ts
// 中间件行为（veritix 硬切版）：验签保护、公开路径、请求日志中的身份。
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureContextaAdmins, ensureServerSchema } from "../src/db";
import { loadServerConfig } from "../src/config";
import { loadConfig } from "../src/engine/config";
import { ensureSchema } from "../src/engine/db";
import { localDate } from "../src/engine/utils/time";
import { buildApp } from "../src/main";
import { initServerLog } from "../src/services/server_log";
import { signedHeaders, testConfigEnv } from "./veritix_helpers";

const TZ = "Asia/Shanghai";
const ADMIN_ID = "u-admin";

function makeApp() {
  const db = new Database(":memory:");
  ensureSchema(db);
  ensureServerSchema(db);
  ensureContextaAdmins(db, [ADMIN_ID]);
  const cfg = loadServerConfig(testConfigEnv());
  const engineCfg = {
    ...loadConfig({ LLM_API_KEY: "k", TIMEZONE: TZ }),
    dbPath: ":memory:",
    checkpointPath: join(tmpdir(), "mw-cp.sqlite"),
    outputDir: join(tmpdir(), "mw-out"),
  };
  return { app: buildApp(db, cfg, engineCfg), db };
}

const adminHeaders = () => signedHeaders({ method: "GET", userId: ADMIN_ID, username: "admin" });
const userHeaders = () => signedHeaders({ method: "GET", userId: "u1", username: "alice" });

describe("veritix identity guard", () => {
  test("受保护路径无签名 → 401 IDENTITY_REQUIRED", async () => {
    const { app } = makeApp();
    for (const [path, init] of [
      ["/api/auth/me", {}],
      ["/api/llm/word-lookup", { method: "POST" }],
      ["/api/admin/users", {}],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status).toBe(401);
      expect((await res.json()).error_code).toBe("IDENTITY_REQUIRED");
    }
  });

  test("公开路径 /api/health 放行", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
  });

  test("未知 /api 路径 404", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/nonexistent");
    expect(res.status).toBe(404);
  });

  test("普通用户访问 admin API → 403", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/admin/users", { headers: userHeaders() });
    expect(res.status).toBe(403);
    expect((await res.json()).error_code).toBe("FORBIDDEN");
  });
});

describe("requestLogger", () => {
  const logDir = mkdtempSync(join(tmpdir(), "mw-log-"));
  let app: ReturnType<typeof makeApp>["app"];

  beforeAll(() => {
    initServerLog(logDir, TZ);
    ({ app } = makeApp());
  });
  afterAll(() => rmSync(logDir, { recursive: true, force: true }));

  function logFile(channel: "app" | "web"): string {
    const prefix = channel === "app" ? "app" : "admin";
    return readFileSync(join(logDir, `${prefix}-${localDate(TZ)}.log`), "utf8");
  }

  test("匿名请求记 user=anon", async () => {
    await app.request("/api/health");
    expect(logFile("app")).toContain("200 GET /api/health user=anon");
  });

  test("普通用户记 username（app 通道）", async () => {
    const me = await app.request("/api/auth/me", { headers: userHeaders() });
    expect(me.status).toBe(200);
    expect(logFile("app")).toContain("200 GET /api/auth/me user=alice");
  });

  test("管理员记 admin: 身份（web 通道）", async () => {
    const users = await app.request("/api/admin/users", { headers: adminHeaders() });
    expect(users.status).toBe(200);
    expect(logFile("web")).toContain("200 GET /api/admin/users user=admin:admin");
    expect(logFile("app")).not.toContain("user=admin:admin");
  });
});
