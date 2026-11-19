import { describe, expect, test } from "bun:test";
import { formatWindow, loadServerConfig } from "../src/config";

const base = {
  LLM_API_KEY: "k",
  TIMEZONE: "Asia/Shanghai",
  VERITIX_API_KEY: "0123456789abcdef0123456789abcdef",
};

describe("loadServerConfig (veritix)", () => {
  test("缺少 TIMEZONE 抛错", () => {
    expect(() => loadServerConfig({ LLM_API_KEY: "k" })).toThrow(/TIMEZONE/);
  });
  test("默认值正确", () => {
    const c = loadServerConfig(base);
    expect(c.port).toBe(8080);
    expect(c.veritixServiceId).toBe("contexta");
    expect(c.veritixTimestampSkewSecs).toBe(300);
    expect(c.contextaAdminUserIds).toEqual([]);
    expect(c.wordQuotaDaily).toBe(200);
    expect(c.cacheTtlDays).toBe(30);
    expect(c.cacheMaxRows).toBe(5000);
    expect(c.dailyGenerateWindow).toEqual({ start: 480, end: 495 });
    expect(formatWindow(c.dailyGenerateWindow)).toBe("08:00-08:15");
    expect(c.llmTimeoutSecs).toBe(90);
    expect(c.regenerateLimit).toBe(3);
  });
  test("可覆盖 Veritix 配置与管理员列表", () => {
    const c = loadServerConfig({
      ...base,
      PORT: "9000",
      WORD_QUOTA_DAILY: "50",
      VERITIX_SERVICE_ID: "crm",
      VERITIX_API_KEY_PREVIOUS: "f".repeat(32),
      VERITIX_TIMESTAMP_SKEW_SECS: "60",
      CONTEXTA_ADMIN_USER_IDS: "u1, u2 ,,",
    });
    expect(c.port).toBe(9000);
    expect(c.wordQuotaDaily).toBe(50);
    expect(c.veritixServiceId).toBe("crm");
    expect(c.veritixApiKeyPrevious).toBe("f".repeat(32));
    expect(c.veritixTimestampSkewSecs).toBe(60);
    expect(c.contextaAdminUserIds).toEqual(["u1", "u2"]);
  });
  test("TIMEZONE 非法抛错；timeZone 透传", () => {
    expect(() => loadServerConfig({ ...base, TIMEZONE: "Mars/Olympus" })).toThrow(/时区/);
    expect(loadServerConfig(base).timeZone).toBe("Asia/Shanghai");
  });
  test("DAILY_GENERATE_WINDOW 可覆盖", () => {
    const c = loadServerConfig({ ...base, DAILY_GENERATE_WINDOW: "12:00-12:30" });
    expect(c.dailyGenerateWindow).toEqual({ start: 720, end: 750 });
    expect(formatWindow(c.dailyGenerateWindow)).toBe("12:00-12:30");
  });
  test("TLS 未配置 → 两个字段均 undefined", () => {
    const c = loadServerConfig(base);
    expect(c.tlsCertPath).toBeUndefined();
    expect(c.tlsKeyPath).toBeUndefined();
  });
  test("TLS 只配一项抛错", () => {
    expect(() => loadServerConfig({ ...base, TLS_CERT_PATH: "/tmp/c.pem" })).toThrow(/同时配置/);
    expect(() => loadServerConfig({ ...base, TLS_KEY_PATH: "/tmp/k.pem" })).toThrow(/同时配置/);
  });
  test("TLS 路径文件不存在抛错", () => {
    expect(() =>
      loadServerConfig({ ...base, TLS_CERT_PATH: "/nonexistent/c.pem", TLS_KEY_PATH: "/nonexistent/k.pem" }),
    ).toThrow(/文件不存在/);
  });
  test("TLS 成对且文件存在 → 路径透传", () => {
    const c = loadServerConfig({ ...base, TLS_CERT_PATH: __filename, TLS_KEY_PATH: __filename });
    expect(c.tlsCertPath).toBe(__filename);
    expect(c.tlsKeyPath).toBe(__filename);
  });
  test("DAILY_GENERATE_WINDOW 非法格式/边界抛错", () => {
    expect(() => loadServerConfig({ ...base, DAILY_GENERATE_WINDOW: "0800-0815" })).toThrow(/格式/);
    expect(() => loadServerConfig({ ...base, DAILY_GENERATE_WINDOW: "25:00-08:15" })).toThrow(/HH:MM|格式/);
    expect(() => loadServerConfig({ ...base, DAILY_GENERATE_WINDOW: "08:60-09:00" })).toThrow(/HH:MM|格式/);
    expect(() => loadServerConfig({ ...base, DAILY_GENERATE_WINDOW: "08:15-08:00" })).toThrow(/start|开始|窗口/);
    expect(() => loadServerConfig({ ...base, DAILY_GENERATE_WINDOW: "08:00-08:00" })).toThrow(/start|开始|窗口/);
  });
});
