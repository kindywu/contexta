import { existsSync } from "node:fs";
import { z } from "zod";
import { isValidTimezone } from "./engine/config";

/** 每日生成窗口（当日第 N 分钟，0-1439；解析自 DAILY_GENERATE_WINDOW 的 HH:MM-HH:MM）。 */
export interface DailyWindow {
  start: number;
  end: number;
}

/** 服务进程日志目录（与引擎 CLI 一致相对 cwd；deploy 固定 /opt/contexta/server/logs）。 */
export const DEFAULT_LOG_DIR = "logs";

const HHMM_RE = /^\d{2}:\d{2}-\d{2}:\d{2}$/;

/** "HH:MM" → 当日第 N 分钟；非法抛错（仅校验，不在 refine 错误面抛）。 */
function hhmmToMinutes(s: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`无效时刻 ${s}（应为 HH:MM）`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`无效时刻 ${s}（HH 00-23，MM 00-59）`);
  return h * 60 + min;
}

/** "HH:MM-HH:MM" → 窗口分钟对；start >= end 抛错。 */
function parseWindow(s: string): DailyWindow {
  const [a, b] = s.split("-") as [string, string];
  const start = hhmmToMinutes(a);
  const end = hhmmToMinutes(b);
  if (start >= end) throw new Error(`窗口结束必须晚于开始: ${s}`);
  return { start, end };
}

/** 分钟 → "HH:MM"。 */
function minutesToHhmm(n: number): string {
  return `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
}

/** 窗口展示格式，如 "08:00-08:15"。 */
export function formatWindow(w: DailyWindow): string {
  return `${minutesToHhmm(w.start)}-${minutesToHhmm(w.end)}`;
}

const windowSchema = z
  .string()
  .regex(HHMM_RE, "格式应为 HH:MM-HH:MM")
  .refine((s) => {
    try {
      const w = parseWindow(s);
      return w.start < w.end;
    } catch {
      return false;
    }
  }, "窗口时刻应合法（HH:MM 00:00-23:59）且开始必须早于结束")
  // 注意顺序：default 必须在 transform 之前——default 喂给 transform 的输入，
  // 放 transform 之后则缺省值被当作"已转换成品"原样透传（字符串直接进 ServerConfig）。
  .default("08:00-08:15")
  .transform((s) => parseWindow(s));

const serverEnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  // 手机端用户认证（Contexta 自己的手机号验证码登录 + HS256 Bearer JWT）
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  // Veritix 身份（内部员工管理网页端，由 Gateway 注入签名头）
  VERITIX_SERVICE_ID: z.string().min(1).default("contexta"),
  VERITIX_API_KEY: z.string().default(""),
  VERITIX_API_KEY_PREVIOUS: z.string().default(""),
  VERITIX_TIMESTAMP_SKEW_SECS: z.coerce.number().int().positive().default(300),
  CONTEXTA_ADMIN_USER_IDS: z.string().default(""),
  WORD_QUOTA_DAILY: z.coerce.number().int().positive().default(200),
  CACHE_TTL_DAYS: z.coerce.number().int().positive().default(30),
  CACHE_MAX_ROWS: z.coerce.number().int().positive().default(5000),
  DAILY_GENERATE_WINDOW: windowSchema,
  LLM_TIMEOUT_SECS: z.coerce.number().int().positive().default(90),
  REGENERATE_LIMIT: z.coerce.number().int().positive().default(3),
  // 飞书自定义机器人（每日生成完成通知）：两项都配置才发送，未配置静默跳过
  // （compose 兜底会注入空串：GHA Secret 为空时 `${VAR:-}` 展开为 ""，须归一为 undefined）
  FEISHU_WEBHOOK_URL: z
    .string()
    .optional()
    .default("")
    .transform((s) => {
      if (s === "") return undefined;
      return z.url().parse(s); // 非空时校验 URL 合法性（既非空又非法 → 报错）
    }),
  FEISHU_WEBHOOK_SECRET: z
    .string()
    .optional()
    .default("")
    .transform((s) => (s === "" ? undefined : s)),
  LLM_API_KEY: z.string().min(1),
  LLM_BASE_URL: z.url().default("https://api.deepseek.com"),
  LLM_MODEL: z.string().default("deepseek-flash"),
  PROXY_URL: z
    .string()
    .optional()
    .default("")
    .transform((s) => (s === "" ? undefined : s)),
  TIMEZONE: z
    .string()
    .min(1)
    .refine(isValidTimezone, "无效的时区名称，应使用 IANA 名（如 Asia/Shanghai、UTC）"),
  // TLS（自签名 HTTPS）：两项都配置才启用；只配一项 → 报错（不静默降级回 HTTP）。
  // 路径为进程视角（容器内绝对路径 /app/certs/...）。文件存在性在 schema 层校验——
  // 缺文件要启动即失败并给出明确原因，而非让 Bun.serve 抛底层 PEM 解析错误。
  TLS_CERT_PATH: z.string().optional().default(""),
  TLS_KEY_PATH: z.string().optional().default(""),
}).refine(
  (e) => (e.TLS_CERT_PATH === "") === (e.TLS_KEY_PATH === ""),
  "TLS_CERT_PATH 与 TLS_KEY_PATH 必须同时配置（只配一项无法启用 HTTPS）",
).superRefine((e, ctx) => {
  for (const key of ["TLS_CERT_PATH", "TLS_KEY_PATH"] as const) {
    const p = e[key];
    if (p !== "" && !existsSync(p)) {
      ctx.addIssue({ code: "custom", message: `${key} 指向的文件不存在: ${p}`, path: [key] });
    }
  }
});

export interface ServerConfig {
  port: number;
  /** App（手机端）令牌密钥：JWT_SECRET。 */
  appJwtSecret: string;
  veritixServiceId: string;
  veritixApiKey: string;
  veritixApiKeyPrevious?: string;
  veritixTimestampSkewSecs: number;
  contextaAdminUserIds: string[];
  wordQuotaDaily: number;
  cacheTtlDays: number;
  cacheMaxRows: number;
  dailyGenerateWindow: DailyWindow;
  llmTimeoutSecs: number;
  regenerateLimit: number;
  timeZone: string;
  llmApiKey: string;
  llmBaseUrl: string;
  llmModel: string;
  proxyUrl?: string;
  /** 飞书自定义机器人 webhook；未配置 → 每日通知静默跳过。 */
  feishuWebhookUrl?: string;
  feishuWebhookSecret?: string;
  /** TLS 证书 PEM 路径；与 tlsKeyPath 成对配置才启用 HTTPS（见 main.ts Bun.serve tls）。 */
  tlsCertPath?: string;
  /** TLS 私钥 PEM 路径。 */
  tlsKeyPath?: string;
}

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const parsed = serverEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`服务端环境变量配置错误:\n${issues}`);
  }
  const v = parsed.data;
  return {
    port: v.PORT,
    appJwtSecret: v.JWT_SECRET,
    veritixServiceId: v.VERITIX_SERVICE_ID,
    veritixApiKey: v.VERITIX_API_KEY,
    veritixApiKeyPrevious: v.VERITIX_API_KEY_PREVIOUS || undefined,
    veritixTimestampSkewSecs: v.VERITIX_TIMESTAMP_SKEW_SECS,
    contextaAdminUserIds: v.CONTEXTA_ADMIN_USER_IDS
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
    wordQuotaDaily: v.WORD_QUOTA_DAILY,
    cacheTtlDays: v.CACHE_TTL_DAYS,
    cacheMaxRows: v.CACHE_MAX_ROWS,
    dailyGenerateWindow: v.DAILY_GENERATE_WINDOW,
    llmTimeoutSecs: v.LLM_TIMEOUT_SECS,
    regenerateLimit: v.REGENERATE_LIMIT,
    timeZone: v.TIMEZONE,
    llmApiKey: v.LLM_API_KEY,
    llmBaseUrl: v.LLM_BASE_URL,
    llmModel: v.LLM_MODEL,
    proxyUrl: v.PROXY_URL,
    feishuWebhookUrl: v.FEISHU_WEBHOOK_URL,
    feishuWebhookSecret: v.FEISHU_WEBHOOK_SECRET,
    tlsCertPath: v.TLS_CERT_PATH || undefined,
    tlsKeyPath: v.TLS_KEY_PATH || undefined,
  };
}
