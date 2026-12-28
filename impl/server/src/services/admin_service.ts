import type { Database } from "bun:sqlite";
import type { ServerConfig } from "../config";
import { badRequest } from "../response";
import { todayStartMillis } from "../time";

/**
 * 用户列表行（wire 键名精确 snake_case，兼容 admin-ui 契约）。
 * 管理端管理的是手机端用户：user_id 与 username 均为手机号；手机端无管理员角色，恒为 'user'。
 */
export interface AdminUserRow {
  user_id: string;
  username: string;
  role: "user" | "admin";
  status: string;
  banned_reason: string | null;
  created_at: number;
  quota_word_daily: number | null;
  today_word_lookups: number;
}

/** 用量汇总行（GROUP BY 用户 × endpoint；user_id = 手机号或员工 user_id）。 */
export interface UsageRow {
  user_id: string | null;
  endpoint: string;
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export const adminService = {
  /**
   * 手机端用户列表（users 表，按 created_at 升序）+ 每人今日查词次数：
   * usage_log.phone 的 word_lookup 行数（created_at >= 今日零点，与 llm_service 配额同一口径）。
   */
  listUsers(db: Database, cfg: ServerConfig): AdminUserRow[] {
    const start = todayStartMillis(cfg.timeZone);
    const rows = db
      .query(
        "SELECT phone, status, banned_reason, created_at, quota_word_daily FROM users ORDER BY created_at",
      )
      .all() as {
      phone: string;
      status: string;
      banned_reason: string | null;
      created_at: number;
      quota_word_daily: number | null;
    }[];
    return rows.map((r) => {
      const c = (
        db
          .query("SELECT COUNT(*) AS c FROM usage_log WHERE phone = ? AND endpoint = 'word_lookup' AND created_at >= ?")
          .get(r.phone, start) as { c: number }
      ).c;
      return {
        user_id: r.phone,
        username: r.phone,
        role: "user" as const,
        status: r.status,
        banned_reason: r.banned_reason,
        created_at: r.created_at,
        quota_word_daily: r.quota_word_daily,
        today_word_lookups: c,
      };
    });
  },

  /** 封禁/解封手机端用户：status 写 banned/normal，banned_reason 同步（解封置 NULL）。 */
  setStatus(db: Database, phone: string, status: string, reason?: string | null): void {
    db.query("UPDATE users SET status = ?, banned_reason = ?, updated_at = ? WHERE phone = ?").run(
      status,
      reason ?? null,
      Date.now(),
      phone,
    );
  },

  /** 配额覆盖：quota_word_daily 置值（null = 清覆盖，回落全局默认）。 */
  setQuota(db: Database, phone: string, wordDaily?: number | null): void {
    db.query("UPDATE users SET quota_word_daily = ?, updated_at = ? WHERE phone = ?").run(
      wordDaily ?? null,
      Date.now(),
      phone,
    );
  },

  /** 员工角色变更 + 最后一个管理员保护 + 审计（仅作用于 contexta_user，不影响手机端用户）。 */
  setRole(db: Database, userId: string, role: "user" | "admin", actorId: string): void {
    const row = db
      .query("SELECT role FROM contexta_user WHERE user_id = ?")
      .get(userId) as { role: "user" | "admin" } | undefined;
    if (!row) throw badRequest("user not found");
    if (row.role === "admin" && role !== "admin") {
      const admins = (
        db.query("SELECT COUNT(*) AS c FROM contexta_user WHERE role = 'admin' AND status = 'normal'").get() as {
          c: number;
        }
      ).c;
      if (admins <= 1) throw badRequest("cannot demote the last admin");
    }
    if (row.role === role) return;
    db.query("UPDATE contexta_user SET role = ?, updated_at = ? WHERE user_id = ?").run(role, Date.now(), userId);
    db.query(
      `INSERT INTO role_audit (ts, actor_user_id, target_user_id, from_role, to_role, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(Date.now(), actorId, userId, row.role, role, Date.now());
  },

  /** 今日用量汇总：按 (phone 或 user_id, endpoint) 聚合调用次数与 token 总量。 */
  usageReport(db: Database, cfg: ServerConfig): UsageRow[] {
    const start = todayStartMillis(cfg.timeZone);
    return db
      .query(
        `SELECT COALESCE(phone, user_id) AS user_id, endpoint, COUNT(*) AS calls,
                SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens
         FROM usage_log WHERE created_at >= ?
         GROUP BY COALESCE(phone, user_id), endpoint ORDER BY user_id, endpoint`,
      )
      .all(start) as UsageRow[];
  },
};
