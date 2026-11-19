import type { Env, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { serverError } from "./services/server_log";

export class ApiError extends Error {
  constructor(
    public readonly status: number,   // HTTP 状态码
    public readonly code: number,     // body.code
    public readonly errorCode: string,
    message: string,
    /** 可选附加数据（随 error body 的 detail 字段下发；仅特定错误使用，如 EVICTED）。 */
    public readonly detail?: unknown,
  ) {
    super(message);
  }
}

export function ok<T>(data: T): { code: 0; data: T } {
  return { code: 0, data };
}

export function badRequest(message: string, errorCode = "BAD_PARAM"): ApiError {
  return new ApiError(400, 400, errorCode, message);
}
export function quotaExceeded(message: string): ApiError {
  return new ApiError(400, 40001, "QUOTA_EXCEEDED", message);
}
/** [detail] 仅在提供时随响应下发（现有错误形状不变）。 */
export function unauthorized(errorCode: string, detail?: unknown): ApiError {
  return new ApiError(401, 401, errorCode, "unauthorized", detail);
}
/** 登录凭据错误（用户名不存在/密码错误）：与 token 过期的 TOKEN_EXPIRED 区分。
 *  统一响应不区分具体原因，防账号枚举；前端据此显示「用户名或密码错误」而非「登录已过期」。 */
export function invalidCredentials(): ApiError {
  return new ApiError(401, 401, "INVALID_CREDENTIALS", "unauthorized");
}
export function banned(message: string): ApiError {
  return new ApiError(403, 403, "BANNED", message);
}
export function forbidden(message = "forbidden"): ApiError {
  return new ApiError(403, 403, "FORBIDDEN", message);
}
export function notFound(message: string): ApiError {
  return new ApiError(404, 404, "NOT_FOUND", message);
}
export function llmFatal(message: string): ApiError {
  return new ApiError(500, 500, "LLM_FATAL", message);
}
export function llmRecoverableExhausted(message: string): ApiError {
  return new ApiError(502, 502, "LLM_RECOVERABLE_EXHAUSTED", message);
}
export function llmTimeout(message: string): ApiError {
  return new ApiError(504, 504, "LLM_TIMEOUT", message);
}
export function pipelineBlocking(message: string): ApiError {
  return new ApiError(500, 500, "PIPELINE_BLOCKING", message);
}
export function internal(err: unknown): ApiError {
  serverError("internal error:", err);
  return new ApiError(500, 500, "INTERNAL", "internal error");
}

export function errorBody(e: ApiError): {
  code: number;
  message: string;
  error_code: string;
  detail?: unknown;
} {
  const body: { code: number; message: string; error_code: string; detail?: unknown } = {
    code: e.code,
    message: e.message,
    error_code: e.errorCode,
  };
  if (e.detail !== undefined) body.detail = e.detail;
  return body;
}

/**
 * 给 Hono app 挂统一错误处理：handler 内 throw ApiError → 对应 status + errorBody；
 * SyntaxError（畸形 JSON body，c.req.json 抛出）→ 400 BAD_PARAM；
 * 其余异常 → 500 INTERNAL。路由工厂（authRouter/adminRouter 等）创建后立即挂载，
 * 子路由经 `app.route()` 挂载时 Hono 会组合子 app 的 errorHandler，嵌套仍生效——
 * 子路由内错误就地消化不上抛顶层（顶层 onError 只兜 main 侧代码）。
 */
export function attachErrorHandler<E extends Env>(app: Hono<E>): void {
  app.onError((err, c) => {
    if (err instanceof SyntaxError) {
      // 畸形 JSON body：仅来自 handler 内未保护的 c.req.json() 调用（如 auth/login）；
      // 带保护调用（admin readJson 的 try/catch）不会走到这里。记日志便于排查畸形请求。
      serverError("invalid JSON body:", err);
      return c.json(errorBody(badRequest("invalid JSON body")), 400);
    }
    if (err instanceof ApiError) {
      return c.json(errorBody(err), err.status as ContentfulStatusCode);
    }
    serverError("internal error:", err);
    return c.json(errorBody(new ApiError(500, 500, "INTERNAL", "internal error")), 500);
  });
}
