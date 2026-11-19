import { Hono } from "hono";
import type { Database } from "bun:sqlite";
import type { ServerConfig } from "../config";
import { attachErrorHandler, ok } from "../response";
import { requireAppAuth, type ApiEnv } from "../middleware/require_auth";

/**
 * App 身份接口（硬切版）：
 * - 不再有 login / preview / logout；
 * - 身份由 Veritix 签名头建立，`/me` 只回显身份与本地角色。
 */
export function authRouter(db: Database, cfg: ServerConfig): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  attachErrorHandler(app);

  app.use("/api/auth/me", requireAppAuth(db, cfg));

  app.get("/api/auth/me", (c) => {
    const identity = c.get("identity")!;
    return c.json(
      ok({
        user_id: identity.userId,
        username: identity.username,
        role: identity.role,
      }),
    );
  });

  return app;
}
