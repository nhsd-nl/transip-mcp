import { readFileSync } from "node:fs";

/** Public demo token from the official TransIP PHP client. It gives access to the TransIP demo account. */
export const TRANSIP_DEMO_TOKEN =
  "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiIsImp0aSI6ImN3MiFSbDU2eDNoUnkjelM4YmdOIn0.eyJpc3MiOiJhcGkudHJhbnNpcC5ubCIsImF1ZCI6ImFwaS50cmFuc2lwLm5sIiwianRpIjoiY3cyIVJsNTZ4M2hSeSN6UzhiZ04iLCJpYXQiOjE1ODIyMDE1NTAsIm5iZiI6MTU4MjIwMTU1MCwiZXhwIjoyMTE4NzQ1NTUwLCJjaWQiOiI2MDQ0OSIsInJvIjpmYWxzZSwiZ2siOmZhbHNlLCJrdiI6dHJ1ZX0.fYBWV4O5WPXxGuWG-vcrFWqmRHBm9yp0PHiYh_oAWxWxCaZX2Rf6WJfc13AxEeZ67-lY0TA2kSaOCp0PggBb_MGj73t4cH8gdwDJzANVxkiPL1Saqiw2NgZ3IHASJnisUWNnZp8HnrhLLe5ficvb1D9WOUOItmFC2ZgfGObNhlL2y-AMNLT4X7oNgrNTGm-mespo0jD_qH9dK5_evSzS3K8o03gu6p19jxfsnIh8TIVRvNdluYC2wo4qDl5EW5BEZ8OSuJ121ncOT1oRpzXB0cVZ9e5_UVAEr9X3f26_Eomg52-PjrgcRJ_jPIUYbrlo06KjjX2h0fzMr21ZE023Gw";

export const DEFAULT_API_URL = "https://api.transip.nl/v6";

export type Credentials =
  | { kind: "keypair"; login: string; privateKey: string }
  | { kind: "token"; token: string };

export interface Config {
  apiUrl: string;
  credentials: Credentials;
  readOnly: boolean;
  testMode: boolean;
  whitelistOnly: boolean;
  /** Enables the tools that register or transfer domains. These cost money. */
  allowOrders: boolean;
  tokenExpiration: string;
  /** Lowercase domain names. Empty means all domains are allowed. */
  allowedDomains: string[];
}

export class ConfigError extends Error {}

function parseBool(value: string | undefined, name: string): boolean {
  if (value === undefined || value === "") return false;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  throw new ConfigError(`${name} must be true or false, got "${value}"`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const demo = parseBool(env.TRANSIP_DEMO, "TRANSIP_DEMO");
  let credentials: Credentials;

  if (demo) {
    credentials = { kind: "token", token: TRANSIP_DEMO_TOKEN };
  } else if (env.TRANSIP_ACCESS_TOKEN) {
    credentials = { kind: "token", token: env.TRANSIP_ACCESS_TOKEN.trim() };
  } else {
    const login = env.TRANSIP_LOGIN?.trim();
    let privateKey = env.TRANSIP_PRIVATE_KEY;
    if (!privateKey && env.TRANSIP_PRIVATE_KEY_FILE) {
      privateKey = readFileSync(env.TRANSIP_PRIVATE_KEY_FILE, "utf8");
    }
    if (!login || !privateKey) {
      throw new ConfigError(
        "No credentials. Set TRANSIP_LOGIN with TRANSIP_PRIVATE_KEY or TRANSIP_PRIVATE_KEY_FILE, " +
          "or set TRANSIP_ACCESS_TOKEN, or set TRANSIP_DEMO=true.",
      );
    }
    credentials = { kind: "keypair", login, privateKey };
  }

  const allowedDomains = (env.TRANSIP_ALLOWED_DOMAINS ?? "")
    .split(",")
    .map((d) => normalizeDomain(d))
    .filter((d) => d !== "");

  return {
    apiUrl: (env.TRANSIP_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, ""),
    credentials,
    readOnly: parseBool(env.TRANSIP_READ_ONLY, "TRANSIP_READ_ONLY"),
    // The demo account is shared, so writes always run in test mode there.
    testMode: demo || parseBool(env.TRANSIP_TEST_MODE, "TRANSIP_TEST_MODE"),
    whitelistOnly: parseBool(env.TRANSIP_WHITELIST_ONLY, "TRANSIP_WHITELIST_ONLY"),
    allowOrders: parseBool(env.TRANSIP_ALLOW_ORDERS, "TRANSIP_ALLOW_ORDERS"),
    tokenExpiration: env.TRANSIP_TOKEN_EXPIRATION?.trim() || "30 minutes",
    allowedDomains,
  };
}

export function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.+$/, "");
}
