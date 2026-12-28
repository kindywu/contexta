// src/middleware/veritix_identity.ts
// 信任 Veritix 转发的签名头：验签通过后以 user_id/username 建立身份。
// 规范字符串与 Gateway 完全一致：
//   v1\nMETHOD\nservice\nkey_id\nuser_id\nusername(encoded)\ntimestamp\nnonce
// HMAC-SHA256(api_key, canonical)，hex；时间窗 + nonce 防重放。
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import type { Database } from "bun:sqlite";
import type { ServerConfig } from "../config";
import type { AuthUser } from "../auth";
import { loadOrCreateContextaUser } from "../db";
import { banned, forbidden, unauthorized } from "../response";

export interface Identity {
  userId: string;
  username: string;
  role: "user" | "admin";
}

export interface ApiVariables {
  /** 手机端（安装用户）认证后的身份，由 requireAppAuth 写入。 */
  appUser?: AuthUser;
  /** 员工（Veritix 签名头）认证后的身份，由 veritixIdentity 写入。 */
  identity?: Identity;
  adminUser?: { userId: string; username: string };
}
export type ApiEnv = { Variables: ApiVariables };

const NONCE_TTL_MS = 300_000;
const MAX_NONCES = 10_000;
const seenNonces = new Map<string, number>();

function pruneNonces(now: number): void {
  for (const [nonce, expires] of seenNonces) {
    if (expires <= now) seenNonces.delete(nonce);
  }
  if (seenNonces.size > MAX_NONCES) {
    // 只保留最近插入的一部分，防止异常流量无限增长。
    for (const key of seenNonces.keys()) {
      if (seenNonces.size <= MAX_NONCES / 2) break;
      seenNonces.delete(key);
    }
  }
}

function header(c: Context, name: string): string {
  const value = c.req.header(name);
  if (!value) throw unauthorized("IDENTITY_REQUIRED");
  return value;
}

function constantTimeHexEqual(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export interface VeritixClaims {
  service: string;
  keyId: string;
  userId: string;
  username: string;
  timestamp: number;
  nonce: string;
}

/**
 * 校验签名头。失败统一 401 IDENTITY_REQUIRED（详细原因只写服务端日志）。
 * 不读 body、不读 query；身份只来自签名覆盖的头。
 */
export function verifyVeritixHeaders(c: Context, cfg: ServerConfig): VeritixClaims {
  if (!cfg.veritixApiKey) throw unauthorized("IDENTITY_REQUIRED");

  const version = header(c, "x-veritix-version");
  if (version !== "1") throw unauthorized("IDENTITY_REQUIRED");
  const service = header(c, "x-veritix-service");
  if (service !== cfg.veritixServiceId) throw unauthorized("IDENTITY_REQUIRED");
  const keyId = header(c, "x-veritix-key-id");
  const userId = header(c, "x-veritix-user-id");
  const usernameEncoded = header(c, "x-veritix-username");
  const timestampRaw = header(c, "x-veritix-timestamp");
  const nonce = header(c, "x-veritix-nonce");
  const signatureHeader = header(c, "x-veritix-signature");

  const timestamp = Number(timestampRaw);
  if (!Number.isInteger(timestamp) || timestamp <= 0) throw unauthorized("IDENTITY_REQUIRED");
  const now = Date.now();
  if (Math.abs(Math.floor(now / 1000) - timestamp) > cfg.veritixTimestampSkewSecs) {
    throw unauthorized("IDENTITY_REQUIRED");
  }
  if (!signatureHeader.startsWith("v1=")) throw unauthorized("IDENTITY_REQUIRED");
  const signature = signatureHeader.slice(3);
  if (!/^[0-9a-f]{64}$/i.test(signature)) throw unauthorized("IDENTITY_REQUIRED");

  const method = c.req.method.toUpperCase();
  const canonical = [
    "v1",
    method,
    service,
    keyId,
    userId,
    usernameEncoded,
    String(timestamp),
    nonce,
  ].join("\n");

  const keys = [cfg.veritixApiKey, cfg.veritixApiKeyPrevious].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  let valid = false;
  for (const key of keys) {
    const expected = createHmac("sha256", key).update(canonical, "utf8").digest("hex");
    if (constantTimeHexEqual(signature, expected)) {
      valid = true;
      break;
    }
  }
  if (!valid) throw unauthorized("IDENTITY_REQUIRED");

  pruneNonces(now);
  if (seenNonces.has(nonce)) throw unauthorized("IDENTITY_REQUIRED");
  seenNonces.set(nonce, now + NONCE_TTL_MS);

  let username: string;
  try {
    username = decodeURIComponent(usernameEncoded);
  } catch {
    throw unauthorized("IDENTITY_REQUIRED");
  }
  if (username.length === 0) throw unauthorized("IDENTITY_REQUIRED");

  return { service, keyId, userId, username, timestamp, nonce };
}

/** 身份中间件：验签 → JIT 建档 → 封禁检查 → 写入上下文。 */
export function veritixIdentity(db: Database, cfg: ServerConfig): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    if (c.req.path === "/api/health") return next();
    const claims = verifyVeritixHeaders(c, cfg);
    const user = loadOrCreateContextaUser(db, claims.userId, claims.username);
    if (user.status === "banned") throw banned("account banned");
    c.set("identity", {
      userId: user.user_id,
      username: user.username,
      role: user.role === "admin" ? "admin" : "user",
    });
    await next();
  };
}

/** Admin 路由守卫：身份必须已通过 veritixIdentity，且本地角色为 admin。 */
export function requireAdminRole(): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const identity = c.get("identity");
    if (!identity || identity.role !== "admin") throw forbidden("admin role required");
    c.set("adminUser", { userId: identity.userId, username: identity.username });
    await next();
  };
}
