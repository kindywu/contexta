// src/main.ts
// 服务组装入口（对齐旧 Rust main.rs）：配置校验（时区硬闸）→ 数据库 schema →
// admin seed → 日志初始化（web 日志 server-<date>.log + stdout；生成日志 daily-<date>.log
// 仅文件）→ Hono app（/api 路由 + /admin 静态托管 + 顶层 onError）→ Bun.serve →
// 每日窗口任务后台启动（启动不生成文章）→ SIGINT/SIGTERM 优雅退出。
// buildApp 独立导出供冒烟测试（app.request 直连，不起真实端口）。
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Context, Env } from "hono";
import { serveStatic } from "hono/bun";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { DEFAULT_LOG_DIR, loadServerConfig, type ServerConfig } from "./config";
import { ensureContextaAdmins, ensureServerSchema } from "./db";
import { assertSystemTimezone, loadConfig, type AppConfig } from "./engine/config";
import { ensureSchema } from "./engine/db";
import { cleanupOldLogs, initLog } from "./engine/graph/log";
import { ApiError, attachErrorHandler, badRequest, errorBody, forbidden, internal } from "./response";
import { requestLogger } from "./middleware/request_logger";
import type { ApiEnv } from "./middleware/require_auth";
import { adminRouter } from "./routers/admin";
import { articlesRouter } from "./routers/articles";
import { authRouter } from "./routers/auth";
import { healthRouter } from "./routers/health";
import { llmRouter } from "./routers/llm";
import { DailyTask } from "./services/daily_task";
import { DailyAlertWatchdog } from "./services/daily_alert";
import { initServerLog, serverError, serverLog } from "./services/server_log";

/** dist 缺失时的占位文案（Task 12 构建出 admin-ui/dist 后即真页面）。 */
export const ADMIN_PLACEHOLDER = "admin-ui not built";

/** buildApp 组装点可注入项：adminDistDir = admin-ui/dist 路径（测试注入临时目录隔离）。 */
export interface BuildAppOpts {
  adminDistDir?: string;
}

/** 缺省 dist 目录：模块相对定位（src/main.ts → 仓库 impl/server/admin-ui/dist），不依赖 cwd。 */
export function defaultAdminDistDir(): string {
  return join(import.meta.dir, "..", "admin-ui", "dist");
}

/**
 * 挂载 admin 静态托管（仅内部员工）：
 * - 必须带 Gateway 注入的 X-Veritix-Version: 1，公网 443 直连拿不到页面；
 * - dist/index.html 存在 → serveStatic（/admin/* → root + 剥离 /admin 前缀）+ SPA 回退 index.html；
 * - 不存在 → /admin 与 /admin/* 均为 200 占位文案（待 Task 12 构建后即真页面）。
 */
function mountAdmin<E extends Env>(app: Hono<E>, distDir: string): void {
  app.use("/admin", async (c, next) => {
    if (c.req.header("x-veritix-version") !== "1") throw forbidden("Veritix client required");
    await next();
  });
  app.use("/admin/*", async (c, next) => {
    if (c.req.header("x-veritix-version") !== "1") throw forbidden("Veritix client required");
    await next();
  });
  const indexHtmlPath = join(distDir, "index.html");
  if (existsSync(indexHtmlPath)) {
    const indexHtml = readFileSync(indexHtmlPath, "utf8");
    // index.html 不缓存：防浏览器留存旧 index 引用已删除的旧哈希资源，
    // 命中 SPA 回退后以 text/html 应答 → 破 UI。静态资源（assets/*）不受影响。
    const sendIndex = (c: Context) => {
      c.header("Cache-Control", "no-cache");
      return c.html(indexHtml);
    };
    app.get("/admin", sendIndex);
    app.get(
      "/admin/*",
      serveStatic({
        root: distDir,
        rewriteRequestPath: (p) => p.replace(/^\/admin\/?/, ""),
      }),
    );
    app.get("/admin/*", sendIndex); // SPA 前端路由回退
  } else {
    app.get("/admin", (c) => c.text(ADMIN_PLACEHOLDER));
    app.get("/admin/*", (c) => c.text(ADMIN_PLACEHOLDER));
  }
  app.get("/", (c) => c.redirect("/admin"));
}

/**
 * 组装 Hono app（可测试组装点，不启端口）：
 * /api/* 路由全部以 app.route("/", subApp) 挂载——子路由自带 attachErrorHandler，
 * 子路由内 ApiError/SyntaxError 就地消化不上抛；
 * 顶层 onError 只兜 main 侧（静态/重定向）与计划外异常。
 */
export function buildApp(
  db: Database,
  cfg: ServerConfig,
  engineCfg: AppConfig,
  opts: BuildAppOpts = {},
): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  // 请求访问日志（首位挂载，覆盖所有请求含匿名）：身份由各路由内登录保护
  // 中间件写入上下文（appUser / adminUser），日志中间件自身不认证、不读库。
  app.use("*", requestLogger());

  app.route("/", healthRouter());
  app.route("/", authRouter(db, cfg));
  app.route("/", llmRouter(db, cfg));
  app.route("/", articlesRouter(db, cfg));
  app.route("/", adminRouter(db, cfg, engineCfg));

  mountAdmin(app, opts.adminDistDir ?? defaultAdminDistDir());

  app.onError((err, c) => {
    if (err instanceof SyntaxError) {
      // 畸形 JSON body：仅来自 main 侧未保护的 c.req.json()（子路由侧同名分支见
      // attachErrorHandler）；带保护调用不会走到这里。记日志便于排查畸形请求。
      serverError("invalid JSON body:", err);
      return c.json(errorBody(badRequest("invalid JSON body")), 400);
    }
    if (err instanceof ApiError) {
      return c.json(errorBody(err), err.status as ContentfulStatusCode);
    }
    serverError("internal error:", err);
    return c.json(errorBody(internal(err)), 500);
  });

  return app;
}

/**
 * 组装 Bun.serve 的 tls 选项（证书未配置 → undefined = 走 HTTP）。
 *
 * ⚠️ 必须传 PEM 内容而非文件路径：Bun 1.4.2 的 `tls.cert/key` 给路径时不读文件，
 * 直接把路径字符串当 PEM 解析（ERR_OSSL_PEM_NO_START_LINE，2026-09-17 实测）。
 * 文件存在性已由 config.ts schema 校验（缺文件启动即失败，带明确原因）。
 */
export function appTlsFromConfig(cfg: ServerConfig): { cert: string; key: string } | undefined {
  if (!cfg.tlsCertPath || !cfg.tlsKeyPath) return undefined;
  return {
    cert: readFileSync(cfg.tlsCertPath, "utf8"),
    key: readFileSync(cfg.tlsKeyPath, "utf8"),
  };
}

/**
 * 服务入口：时区硬闸失败/配置缺失 → console.error + exit(1)（不启动服务）。
 */
export async function main(): Promise<void> {
  // 1) 引擎配置 + 时区硬校验（配置时区 ≠ 系统时区 → 拒绝运行）
  let engineCfg: AppConfig;
  let cfg: ServerConfig;
  try {
    engineCfg = loadConfig();
    assertSystemTimezone(engineCfg.timezone);
    // 2) 服务端配置（PORT/JWT_SECRET/限流/每日生成窗口等）
    cfg = loadServerConfig();
  } catch (err) {
    serverError(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // 2.5) 日志：web 日志（logs/server-<date>.log + stdout 保留）+ 生成日志
  // （logs/daily-<date>.log，仅文件）分离；启动即清理 7 天前的旧日志。
  initServerLog(DEFAULT_LOG_DIR, engineCfg.timezone);
  initLog(DEFAULT_LOG_DIR, engineCfg.timezone, { prefix: "daily", echo: false });
  cleanupOldLogs(DEFAULT_LOG_DIR, 7, engineCfg.timezone);

  // 3) 数据库：引擎 4 表 + 服务端表（父目录不存在先建——dbPath 与 checkpointPath 各自建，
  //    两者父目录可能不同：如 DB_PATH=/tmp/x.db + CHECKPOINT_PATH=./data/langgraph.sqlite，
  //    BunSqliteCheckpointer 直接打开文件且引擎侧无目录创建者，不建则每日任务静默失败）
  const dbPath = engineCfg.dbPath;
  mkdirSync(dirname(dbPath), { recursive: true });
  mkdirSync(dirname(engineCfg.checkpointPath), { recursive: true });
  const db = new Database(dbPath);
  ensureSchema(db);
  ensureServerSchema(db);

  // 4) 管理员引导：以 Veritix user_id 为准（CONTEXTA_ADMIN_USER_IDS）
  ensureContextaAdmins(db, cfg.contextaAdminUserIds);

  // 5) 组装 + 启动服务（TLS 证书配置了就 HTTPS，否则 HTTP——见 config.ts TLS_CERT_PATH）
  const app = buildApp(db, cfg, engineCfg);
  // idleTimeout 保持 Bun 默认 10s（不调大治标）：分钟级慢请求（重跑/生成）走 SSE，
  // SSE 心跳 8s < 10s 保证连接不被掐断——见 admin.ts slots/:id/retry 与 docs §6。
  const tls = appTlsFromConfig(cfg);
  const server = Bun.serve({ port: cfg.port, fetch: app.fetch, ...(tls ? { tls } : {}) });
  serverLog(`[server] listening on :${cfg.port} (${tls ? "https" : "http"}, db: ${dbPath})`);

  // 6) 每日任务后台启动（窗口触发定时循环：启动不生成文章，错过窗口即跳过）
  new DailyTask({ db, engineCfg, serverCfg: cfg }).start();
  // 未收口看门狗（独立于生成循环的第二条链）：窗口结束 + 60min 仍未收口 → 飞书告警
  new DailyAlertWatchdog({ db, engineCfg, serverCfg: cfg }).start();

  // 7) 优雅退出：SIGINT/SIGTERM → server.stop() + exit(0)；二次信号强制退出
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      serverError(`[server] ${signal} 二次信号，强制退出`);
      process.exit(1);
    }
    shuttingDown = true;
    serverLog(`[server] ${signal} 收到，优雅退出…`);
    server.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// 直接执行（bun run src/main.ts）；被测试 import 时不启动（buildApp 才是测试面）
if (import.meta.main) {
  main().catch((err) => {
    serverError("启动失败:", err);
    process.exit(1);
  });
}
