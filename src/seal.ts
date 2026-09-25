import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "tmcp_";

/**
 * Seals small JSON payloads with AES-256-GCM. The server keeps no state: OAuth client IDs, codes and
 * tokens are sealed payloads, and only the server's key can open them. The kind is bound as
 * associated data, so a token of one kind never opens as another.
 */
export class Sealer {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("The seal key must be 32 bytes");
  }

  seal(kind: string, payload: object, ttlSeconds: number): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(kind));
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const body = Buffer.concat([cipher.update(JSON.stringify({ ...payload, exp }), "utf8"), cipher.final()]);
    return PREFIX + Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
  }

  /** Returns the payload, or undefined when the token is forged, of another kind, or expired. */
  open<T>(kind: string, token: string): (T & { exp: number }) | undefined {
    if (!token.startsWith(PREFIX)) return undefined;
    const raw = Buffer.from(token.slice(PREFIX.length), "base64url");
    if (raw.length < 12 + 16 + 1) return undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(kind));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const json = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8");
      const payload = JSON.parse(json) as T & { exp: number };
      return payload.exp > Date.now() / 1000 ? payload : undefined;
    } catch {
      return undefined;
    }
  }
}
