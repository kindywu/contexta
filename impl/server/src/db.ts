import type { Database } from "bun:sqlite";

/**
 * 服务端表（双认证版：手机端用户 + Veritix 内部员工）。
 *
 * - 手机端（安装用户）：`users`(phone) + `device_sessions` + `device_evictions`，
 *   投放账本 `article_delivery_legacy`(phone, device_id)，查词用量 `usage_log.phone`。
 * - 管理网页端（内部员工）：`contexta_user`(Veritix user_id) + `role_audit`，
 *   身份来自 Gateway 注入的 `X-Veritix-*` 签名头，无二次登录。
 *
 * ⚠️ 本函数只做 additive 建表/补列，绝不 DROP 任何用户态表——
 * 历史手机号用户与投放记录已在 Mac mini 库恢复，重启不得清空。
 */
const SERVER_DDL: string[] = [
  // ---- 手机端认证与设备会话 ----
  `CREATE TABLE IF NOT EXISTS users (
    phone TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'normal',
    banned_reason TEXT,
    quota_word_daily INTEGER,
    quota_article_daily INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS device_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL,
    device_id TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL,
    device_name TEXT,
    UNIQUE(phone, device_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_device_sessions_phone ON device_sessions(phone)`,
  `CREATE TABLE IF NOT EXISTS device_evictions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_name TEXT,
    reason TEXT NOT NULL CHECK (reason IN ('evicted','relogin')),
    ended_at INTEGER NOT NULL,
    by_device_id TEXT NOT NULL,
    by_device_name TEXT,
    by_issued_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_device_evictions_lookup
    ON device_evictions(phone, device_id, ended_at)`,
  // ---- 内部员工（Veritix 身份映射）----
  `CREATE TABLE IF NOT EXISTS contexta_user (
    user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
    status TEXT NOT NULL DEFAULT 'normal' CHECK (status IN ('normal','banned')),
    banned_reason TEXT,
    quota_word_daily INTEGER,
    quota_article_daily INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS role_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor_user_id TEXT NOT NULL,
    target_user_id TEXT NOT NULL,
    from_role TEXT,
    to_role TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_role_audit_target ON role_audit(target_user_id, ts DESC)`,
  // ---- 用量与缓存（phone = 手机端，user_id = 员工端，两口径共存）----
  `CREATE TABLE IF NOT EXISTS usage_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    phone TEXT,
    endpoint TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage_log(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_phone_created ON usage_log(phone, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_log(created_at)`,
  `CREATE TABLE IF NOT EXISTS word_lookup_cache (
    word TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS article_review (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id INTEGER NOT NULL UNIQUE REFERENCES articles(id),
    slot_id INTEGER NOT NULL REFERENCES batch_slots(id),
    status TEXT NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review','approved','rejected','rejected_final')),
    reject_reason TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_article_review_slot ON article_review(slot_id)`,
  // 手机端投放账本：沿用已恢复数据的表名，phone×article_id 永不重复投同一篇
  `CREATE TABLE IF NOT EXISTS article_delivery_legacy (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL,
    device_id TEXT NOT NULL,
    difficulty TEXT NOT NULL,
    article_id INTEGER NOT NULL REFERENCES articles(id),
    delivery_date TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(phone, article_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_article_delivery_client_date
    ON article_delivery_legacy(phone, difficulty, delivery_date)`,
  // 员工侧投放账本（保留历史列，不删除）
  `CREATE TABLE IF NOT EXISTS article_delivery (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    difficulty TEXT NOT NULL,
    article_id INTEGER NOT NULL REFERENCES articles(id),
    delivery_date TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, article_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_article_delivery_user_date
    ON article_delivery(user_id, difficulty, delivery_date)`,
];

/** 幂等建服务端表 + 存量库补列（只增不删）。 */
export function ensureServerSchema(db: Database): void {
  for (const stmt of SERVER_DDL) {
    db.run(stmt);
  }
  const sessionCols = db.query(`PRAGMA table_info(device_sessions)`).all() as { name: string }[];
  if (!sessionCols.some((c) => c.name === "device_name")) {
    db.run(`ALTER TABLE device_sessions ADD COLUMN device_name TEXT`);
  }
  const usageCols = db.query(`PRAGMA table_info(usage_log)`).all() as { name: string }[];
  if (!usageCols.some((c) => c.name === "phone")) {
    db.run(`ALTER TABLE usage_log ADD COLUMN phone TEXT`);
  }
}

/**
 * 启动引导：确保 CONTEXTA_ADMIN_USER_IDS 中的用户是 Contexta 管理员。
 * 以 Veritix user_id 为准；不自动把“第一个登录用户”提升为管理员。
 * 这是 additive 的：只授予 admin，不降级其他用户。
 */
export function ensureContextaAdmins(db: Database, userIds: string[]): number {
  const now = Date.now();
  let count = 0;
  for (const raw of userIds) {
    const userId = raw.trim();
    if (userId.length === 0) continue;
    const existing = db
      .query("SELECT role FROM contexta_user WHERE user_id = ?")
      .get(userId) as { role: string } | undefined;
    db.query(
      `INSERT INTO contexta_user (user_id, username, role, status, created_at, updated_at)
       VALUES (?, ?, 'admin', 'normal', ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET role = 'admin', updated_at = excluded.updated_at`,
    ).run(userId, userId, now, now);
    db.query(
      `INSERT INTO role_audit (ts, actor_user_id, target_user_id, from_role, to_role, created_at)
       VALUES (?, 'system:bootstrap', ?, ?, 'admin', ?)`,
    ).run(now, userId, existing?.role ?? null, now);
    count += 1;
  }
  return count;
}

/** JIT：首次见到某个 Veritix 用户时建立业务档案，默认 user。 */
export function loadOrCreateContextaUser(
  db: Database,
  userId: string,
  username: string,
): { user_id: string; username: string; role: string; status: string } {
  const now = Date.now();
  db.query(
    `INSERT INTO contexta_user (user_id, username, role, status, created_at, updated_at)
     VALUES (?, ?, 'user', 'normal', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, updated_at = excluded.updated_at`,
  ).run(userId, username, now, now);
  return db
    .query("SELECT user_id, username, role, status FROM contexta_user WHERE user_id = ?")
    .get(userId) as { user_id: string; username: string; role: string; status: string };
}
