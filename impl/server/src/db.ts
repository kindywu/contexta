import type { Database } from "bun:sqlite";

/**
 * 服务端表（Veritix 硬切版）。
 *
 * Contexta 不再保存密码、JWT 会话或设备会话；身份来自 Veritix 转发的签名头。
 * `contexta_user` 只保留业务属性：角色、封禁、配额、用户名快照。
 * `usage_log` / `article_delivery` 的用户键从 phone 改为 Veritix user_id。
 *
 * 迁移策略（已确认）：清空用户态，不保留 legacy，不做 phone → user_id 映射；
 * 文章/段落/槽位/审核等引擎表保留。检测到旧 `users` 表时，直接删除旧用户态表，
 * 再按新结构重建。迁移前必须备份 contexta.db。
 */
const SERVER_DDL: string[] = [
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
  `CREATE TABLE IF NOT EXISTS usage_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    endpoint TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage_log(user_id, created_at)`,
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

/**
 * 幂等建服务端表。检测到旧 `users` 表时执行一次性“清空用户态”迁移：
 * 删除旧用户表、设备会话、旧 usage_log / article_delivery，再按新结构重建。
 * 只影响用户态，不动文章/段落/槽位/审核。
 */
export function ensureServerSchema(db: Database): void {
  const legacy = db
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='users'")
    .get() as { name: string } | undefined;
  if (legacy) {
    db.run("DROP TABLE IF EXISTS usage_log");
    db.run("DROP TABLE IF EXISTS article_delivery");
    db.run("DROP TABLE IF EXISTS device_sessions");
    db.run("DROP TABLE IF EXISTS device_evictions");
    db.run("DROP TABLE IF EXISTS admin_user");
    db.run("DROP TABLE IF EXISTS users");
  }
  for (const stmt of SERVER_DDL) {
    db.run(stmt);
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
