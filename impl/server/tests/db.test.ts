import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ensureContextaAdmins, ensureServerSchema, loadOrCreateContextaUser } from "../src/db";
import { ensureSchema } from "../src/engine/db";

function freshDb(): Database {
  const db = new Database(":memory:");
  ensureSchema(db);
  ensureServerSchema(db);
  return db;
}

describe("ensureServerSchema (veritix hard cut)", () => {
  test("建齐新表且可重复执行；旧凭证表不存在", () => {
    const db = freshDb();
    ensureServerSchema(db);
    const names = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
      (t) => t.name,
    );
    for (const t of ["contexta_user", "role_audit", "usage_log", "word_lookup_cache", "article_review", "article_delivery"]) {
      expect(names).toContain(t);
    }
    for (const gone of ["users", "admin_user", "device_sessions", "device_evictions"]) {
      expect(names).not.toContain(gone);
    }
  });

  test("usage_log / article_delivery 使用 user_id，不再有 phone/device_id", () => {
    const db = freshDb();
    const usage = (db.query("PRAGMA table_info(usage_log)").all() as { name: string }[]).map((c) => c.name);
    expect(usage).toContain("user_id");
    expect(usage).not.toContain("phone");
    const delivery = (db.query("PRAGMA table_info(article_delivery)").all() as { name: string }[]).map((c) => c.name);
    expect(delivery).toContain("user_id");
    expect(delivery).not.toContain("phone");
    expect(delivery).not.toContain("device_id");
  });

  test("旧库（users + phone 账本）一次性清空并重建", () => {
    const old = new Database(":memory:");
    ensureSchema(old);
    old.run(`CREATE TABLE users (phone TEXT PRIMARY KEY, status TEXT, created_at INTEGER, updated_at INTEGER)`);
    old.run(`CREATE TABLE usage_log (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, endpoint TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, latency_ms INTEGER, created_at INTEGER)`);
    old.run(`CREATE TABLE article_delivery (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, device_id TEXT, difficulty TEXT, article_id INTEGER, delivery_date TEXT, created_at INTEGER)`);
    old.run(`CREATE TABLE device_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, device_id TEXT, issued_at INTEGER, last_active_at INTEGER)`);
    old.run(`CREATE TABLE admin_user (username TEXT PRIMARY KEY, password_hash TEXT, created_at INTEGER, updated_at INTEGER)`);
    old.run("INSERT INTO users (phone, status, created_at, updated_at) VALUES ('13800000000','normal',1,1)");
    old.run("INSERT INTO usage_log (phone, endpoint, created_at) VALUES ('13800000000','word_lookup',1)");
    ensureServerSchema(old);
    const names = (old.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
      (t) => t.name,
    );
    expect(names).not.toContain("users");
    expect(names).not.toContain("device_sessions");
    expect(names).not.toContain("admin_user");
    expect(names).toContain("contexta_user");
    const usage = old.query("PRAGMA table_info(usage_log)").all() as { name: string }[];
    expect(usage.map((c) => c.name)).toContain("user_id");
    const count = (old.query("SELECT COUNT(*) AS c FROM usage_log").get() as { c: number }).c;
    expect(count).toBe(0);
    old.close();
  });

  test("article_review CHECK 约束生效", () => {
    const db = freshDb();
    expect(() =>
      db.run("INSERT INTO article_review (article_id, slot_id, status) VALUES (1, 1, 'bogus')"),
    ).toThrow();
  });
});

describe("admin bootstrap / JIT", () => {
  test("ensureContextaAdmins 幂等并写审计；不把普通用户提升", () => {
    const db = freshDb();
    ensureContextaAdmins(db, ["u-admin", "u-admin"]);
    ensureContextaAdmins(db, ["u-admin"]);
    const row = db.query("SELECT role FROM contexta_user WHERE user_id='u-admin'").get() as { role: string };
    expect(row.role).toBe("admin");
    const audits = (db.query("SELECT COUNT(*) AS c FROM role_audit WHERE target_user_id='u-admin'").get() as {
      c: number;
    }).c;
    expect(audits).toBe(3);
    const user = loadOrCreateContextaUser(db, "u1", "alice");
    expect(user.role).toBe("user");
    expect(loadOrCreateContextaUser(db, "u1", "alice2").username).toBe("alice2");
  });
});
