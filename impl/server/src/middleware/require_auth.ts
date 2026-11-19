// src/middleware/require_auth.ts
// 登录保护中间件（Veritix 硬切版）：
// - requireAppAuth：等价于 veritixIdentity（验签 + JIT 建档 + 封禁检查）；
// - requireAdminRole：在身份基础上要求本地 role=admin。
// 认证失败由路由 attachErrorHandler / 顶层 onError 统一响应。
import type { MiddlewareHandler } from "hono";
import type { Database } from "bun:sqlite";
import type { ServerConfig } from "../config";
import { requireAdminRole, veritixIdentity, type ApiEnv, type ApiVariables } from "./veritix_identity";

export type { ApiEnv, ApiVariables };

export function requireAppAuth(db: Database, cfg: ServerConfig): MiddlewareHandler<ApiEnv> {
  return veritixIdentity(db, cfg);
}

export function requireAdminAuth(db: Database, cfg: ServerConfig): MiddlewareHandler<ApiEnv> {
  // Admin 路由不经过 App 路由的 requireAppAuth，因此这里先验签建立身份，
  // 再检查本地 role=admin。顺序不能反：角色来自 contexta_user，不来自请求头。
  const identity = veritixIdentity(db, cfg);
  return async (c, next) => {
    await identity(c, async () => {
      await requireAdminRole()(c, next);
    });
  };
}
