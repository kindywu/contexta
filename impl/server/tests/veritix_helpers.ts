// Shared helper for tests that need Veritix signed identity headers.
import { createHmac } from "node:crypto";

export const TEST_KEY = "0123456789abcdef0123456789abcdef";
export const TEST_JWT_SECRET = "test-jwt-secret-0123456789abcdef0123456789";
export const TEST_SERVICE = "contexta";

export interface SignOptions {
  method?: string;
  userId: string;
  username: string;
  key?: string;
  keyId?: string;
  service?: string;
  timestamp?: number;
  nonce?: string;
}

export function signedHeaders(opts: SignOptions): Record<string, string> {
  const method = (opts.method ?? "GET").toUpperCase();
  const key = opts.key ?? TEST_KEY;
  const keyId = opts.keyId ?? "k_test";
  const service = opts.service ?? TEST_SERVICE;
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? crypto.randomUUID().replaceAll("-", "");
  const username = encodeURIComponent(opts.username);
  const canonical = [
    "v1",
    method,
    service,
    keyId,
    opts.userId,
    username,
    String(timestamp),
    nonce,
  ].join("\n");
  const signature = createHmac("sha256", key).update(canonical, "utf8").digest("hex");
  return {
    "x-veritix-version": "1",
    "x-veritix-service": service,
    "x-veritix-key-id": keyId,
    "x-veritix-user-id": opts.userId,
    "x-veritix-username": username,
    "x-veritix-timestamp": String(timestamp),
    "x-veritix-nonce": nonce,
    "x-veritix-signature": `v1=${signature}`,
  };
}

export function testConfigEnv(extra: Record<string, string | undefined> = {}) {
  return {
    LLM_API_KEY: "k",
    TIMEZONE: "Asia/Shanghai",
    JWT_SECRET: TEST_JWT_SECRET,
    VERITIX_SERVICE_ID: TEST_SERVICE,
    VERITIX_API_KEY: TEST_KEY,
    ...extra,
  };
}
