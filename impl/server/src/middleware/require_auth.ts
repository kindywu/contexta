// src/middleware/require_auth.ts
// 双认证面登录保护（两套体系严格隔离，不做按请求分发）：
// - requireAppAuth：手机端（安装用户），校验 Authorization: Bearer <Contexta JWT> +
//   device_sessions 会话，身份写 appUser；
// - requireAdminAuth：管理网页端（内部员工），校验 Veritix 网关签名头 + role=admin，
//   身份写 identity/adminUser。
// 认证失败由路由 attachErrorHandler / 顶层 onError 统一响应。
import type { MiddlewareHandler } from "hono";
import type { Database } from "bun:sqlite";
import type { ServerConfig } from "../config";
import { resolveAuthUser } from "../auth";
import { requireAdminRole, veritixIdentity, type ApiEnv, type ApiVariables } from "./veritix_identity";

export type { ApiEnv, ApiVariables };

/** 手机端登录保护：Bearer JWT + 设备会话校验。 */
export function requireAppAuth(db: Database, cfg: ServerConfig): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    c.set("appUser", resolveAuthUser(db, cfg, c.req.header("authorization")));
    await next();
  };
}

/** 管理端登录保护：Veritix 签名头验签 + JIT 建档 + role=admin。 */
export function requireAdminAuth(db: Database, cfg: ServerConfig): MiddlewareHandler<ApiEnv> {
  const identity = veritixIdentity(db, cfg);
  return async (c, next) => {
    await identity(c, async () => {
      await requireAdminRole()(c, next);
    });
  };
}
