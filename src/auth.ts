import { createPrivateKey, randomBytes, sign } from "node:crypto";

/**
 * Normalizes a pasted PEM private key. Copy and paste often breaks line wrapping,
 * so rebuild the PEM from the base64 body, like the official PHP client does.
 */
export function normalizePrivateKey(pem: string): string {
  const match = /-----BEGIN (RSA )?PRIVATE KEY-----(.*)-----END (RSA )?PRIVATE KEY-----/s.exec(pem);
  if (!match) throw new Error("Could not find a valid private key (expected a PEM 'BEGIN PRIVATE KEY' block)");
  const label = match[1] ? "RSA PRIVATE KEY" : "PRIVATE KEY";
  const body = match[2].replace(/\s+/g, "");
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** Signs the exact request body bytes with RSA-SHA512 and returns base64, as /auth expects. */
export function createSignature(privateKeyPem: string, body: string): string {
  const key = createPrivateKey(normalizePrivateKey(privateKeyPem));
  return sign("sha512", Buffer.from(body, "utf8"), key).toString("base64");
}

export interface AuthRequestOptions {
  login: string;
  readOnly: boolean;
  expirationTime: string;
  whitelistOnly: boolean;
  label?: string;
}

export function buildAuthBody(opts: AuthRequestOptions): string {
  return JSON.stringify({
    login: opts.login,
    nonce: randomBytes(16).toString("hex"),
    read_only: opts.readOnly,
    expiration_time: opts.expirationTime,
    // Labels must be unique per account.
    label: opts.label ?? `transip-mcp-${Date.now()}-${randomBytes(3).toString("hex")}`,
    global_key: !opts.whitelistOnly,
  });
}

/** Returns the JWT `exp` claim in seconds since epoch, or 0 when the token cannot be read. */
export function tokenExpiry(token: string): number {
  try {
    const payload = token.split(".")[1];
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof json.exp === "number" ? json.exp : 0;
  } catch {
    return 0;
  }
}
