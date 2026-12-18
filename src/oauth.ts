import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { TransipClient } from "./client.js";
import { normalizeDomain, type Config, type Credentials } from "./config.js";
import type { Sealer } from "./seal.js";

const CODE_TTL = 5 * 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;
const REQUEST_TTL = 30 * 60;
/** Registered clients do not expire: claude.ai keeps its client ID for as long as the connector exists. */
const CLIENT_TTL = 10 * 365 * 24 * 60 * 60;
const SCOPE = "transip";

/** What the user entered on the consent page. It travels only inside sealed codes and tokens. */
export interface Grant {
  credentials: Credentials;
  whitelistOnly: boolean;
  readOnly: boolean;
  allowOrders: boolean;
  allowedDomains: string[];
}

interface PendingRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
}

interface Code extends PendingRequest {
  grant: Grant;
}

interface Token {
  clientId: string;
  grant: Grant;
}

export interface OAuthOptions {
  sealer: Sealer;
  apiUrl: string;
  /** Hosts an https redirect URI may point at. Loopback http is always allowed, for Claude Code. */
  redirectHosts: string[];
  fetchFn?: typeof fetch;
}

export function grantConfig(grant: Grant, apiUrl: string): Config {
  return {
    apiUrl,
    credentials: grant.credentials,
    readOnly: grant.readOnly,
    testMode: false,
    whitelistOnly: grant.whitelistOnly,
    allowOrders: grant.allowOrders,
    tokenExpiration: "30 minutes",
    allowedDomains: grant.allowedDomains,
  };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function redirectAllowed(uri: string, hosts: string[]): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
  return url.protocol === "https:" && hosts.includes(url.hostname.toLowerCase());
}

export class StatelessOAuthProvider implements OAuthServerProvider {
  /** Codes are single use. Their hashes are kept until they expire anyway. */
  private readonly usedCodes = new Map<string, number>();

  constructor(private readonly opts: OAuthOptions) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    const { sealer, redirectHosts } = this.opts;
    return {
      getClient: (clientId) => {
        const client = sealer.open<OAuthClientInformationFull>("client", clientId);
        // Registrations before 0.3.1 sealed in the SDK's 30-day secret expiry, after which every
        // token request failed and claude.ai dropped the connection. The secret now never expires.
        return client && { ...client, client_secret_expires_at: 0 };
      },
      registerClient: (client) => {
        const bad = client.redirect_uris.find((u) => !redirectAllowed(String(u), redirectHosts));
        if (bad !== undefined) throw new InvalidClientMetadataError(`redirect_uri not allowed: ${bad}`);
        const info = { ...client, client_id_issued_at: Math.floor(Date.now() / 1000) };
        // The sealed ID carries the metadata, including any client secret, so nothing is stored.
        return { ...info, client_id: sealer.seal("client", info, CLIENT_TTL) } as OAuthClientInformationFull;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const request: PendingRequest = {
      clientId: client.client_id,
      clientName: client.client_name ?? "onbekende client",
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
    };
    renderConsent(res, this.opts.sealer.seal("request", request, REQUEST_TTL), request);
  }

  /** POST /consent: checks the credentials against TransIP, then redirects back with a code. */
  async consent(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const sealed = body.request ?? "";
    const request = this.opts.sealer.open<PendingRequest>("request", sealed);
    if (!request) {
      res.status(400).type("text/plain").send("Dit verzoek is verlopen. Start het koppelen opnieuw vanuit Claude.");
      return;
    }
    const fail = (message: string) => renderConsent(res, sealed, request, message, body, 400);

    const login = body.login?.trim() ?? "";
    const privateKey = body.private_key?.trim() ?? "";
    const accessToken = body.access_token?.trim() ?? "";
    let credentials: Credentials;
    if (accessToken) credentials = { kind: "token", token: accessToken };
    else if (login && privateKey) credentials = { kind: "keypair", login, privateKey };
    else return fail("Vul je klantnaam en private key in, of een access token.");

    const allowedDomains = (body.domains ?? "")
      .split(/[\s,]+/)
      .map(normalizeDomain)
      .filter((d) => d !== "");
    const base = {
      credentials,
      readOnly: body.read_only === "on",
      allowOrders: body.allow_orders === "on" && body.read_only !== "on",
      allowedDomains,
    };

    // A key pair may be limited to whitelisted IPs; TransIP then refuses a global token, so try both.
    let grant: Grant | undefined;
    let lastError = "";
    for (const whitelistOnly of credentials.kind === "keypair" ? [false, true] : [false]) {
      const candidate = { ...base, whitelistOnly };
      try {
        await new TransipClient(grantConfig(candidate, this.opts.apiUrl), this.opts.fetchFn).listDomains();
        grant = candidate;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (!grant) return fail(`TransIP accepteert deze gegevens niet: ${lastError}`);

    const code = this.opts.sealer.seal("code", { ...request, grant } satisfies Code, CODE_TTL);
    const target = new URL(request.redirectUri);
    target.searchParams.set("code", code);
    if (request.state !== undefined) target.searchParams.set("state", request.state);
    res.redirect(302, target.href);
  }

  private openCode(client: OAuthClientInformationFull, code: string): Code & { exp: number } {
    const payload = this.opts.sealer.open<Code>("code", code);
    if (!payload || payload.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
    return payload;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.openCode(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const payload = this.openCode(client, code);
    if (redirectUri !== undefined && redirectUri !== payload.redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
    const now = Date.now() / 1000;
    for (const [hash, exp] of this.usedCodes) if (exp < now) this.usedCodes.delete(hash);
    const hash = createHash("sha256").update(code).digest("hex");
    if (this.usedCodes.has(hash)) throw new InvalidGrantError("Authorization code already used");
    this.usedCodes.set(hash, payload.exp);
    return this.issue(client.client_id, payload.grant);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const payload = this.opts.sealer.open<Token>("refresh", refreshToken);
    if (!payload || payload.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    return this.issue(client.client_id, payload.grant);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const payload = this.opts.sealer.open<Token>("access", token);
    if (!payload) throw new InvalidTokenError("Invalid or expired access token");
    return { token, clientId: payload.clientId, scopes: [SCOPE], expiresAt: payload.exp, extra: { grant: payload.grant } };
  }

  private issue(clientId: string, grant: Grant): OAuthTokens {
    const token: Token = { clientId, grant };
    return {
      access_token: this.opts.sealer.seal("access", token, ACCESS_TTL),
      refresh_token: this.opts.sealer.seal("refresh", token, REFRESH_TTL),
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      scope: SCOPE,
    };
  }
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function renderConsent(
  res: Response,
  sealed: string,
  request: PendingRequest,
  error?: string,
  values: Record<string, string | undefined> = {},
  status = 200,
): void {
  const redirectOrigin = new URL(request.redirectUri).origin;
  res
    .status(status)
    .set({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      // form-action must also allow the redirect back to the client, or browsers block it.
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
    })
    .send(`<!doctype html>
<html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TransIP koppelen</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--fg:#1c1c1a;--muted:#6b6b66;--line:#dcdcd6;--accent:#1d5fd1;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#20201e;--fg:#ececea;--muted:#9a9a94;--line:#3a3a36;--accent:#7aa7ff;--err:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:520px;margin:40px auto;padding:0 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 16px;color:var(--muted)}label{display:block;font-weight:600;margin:16px 0 6px}
input[type=text],input[type=password],textarea{width:100%;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
textarea{font-family:ui-monospace,monospace;font-size:12px;min-height:130px}.hint{font-weight:400;color:var(--muted);font-size:13px}
.check{display:flex;gap:8px;align-items:center;font-weight:400;margin:10px 0}.err{color:var(--err);border:1px solid var(--err);border-radius:8px;padding:10px;margin-bottom:16px}
details{margin-top:16px}summary{cursor:pointer;color:var(--muted)}button{margin-top:22px;width:100%;padding:11px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
code{font-size:13px}
</style></head><body><main><div class="card">
<h1>TransIP koppelen</h1>
<p><strong>${esc(request.clientName)}</strong> vraagt toegang tot je TransIP-account. Na afloop ga je terug naar <code>${esc(redirectOrigin)}</code>.</p>
${error ? `<div class="err">${esc(error)}</div>` : ""}
<form method="post" action="/consent" autocomplete="off">
<input type="hidden" name="request" value="${esc(sealed)}">
<label for="login">Klantnaam</label>
<input type="text" id="login" name="login" value="${esc(values.login ?? "")}" spellcheck="false">
<label for="private_key">Private key <span class="hint">(TransIP control panel → Account → API → key pair)</span></label>
<textarea id="private_key" name="private_key" spellcheck="false" placeholder="-----BEGIN PRIVATE KEY-----"></textarea>
<details><summary>Of: een access token in plaats van een key pair</summary>
<label for="access_token">Access token</label>
<input type="password" id="access_token" name="access_token"></details>
<label for="domains">Alleen deze domeinen <span class="hint">(leeg = alle, komma-gescheiden)</span></label>
<input type="text" id="domains" name="domains" value="${esc(values.domains ?? "")}" spellcheck="false">
<label class="check"><input type="checkbox" name="read_only"${values.read_only === "on" ? " checked" : ""}> Alleen lezen</label>
<label class="check"><input type="checkbox" name="allow_orders"${values.allow_orders === "on" ? " checked" : ""}> Domeinen registreren en verhuizen toestaan (kost geld)</label>
<button type="submit">Koppelen</button>
</form>
<p style="margin:18px 0 0;font-size:13px">De server bewaart je key niet. Hij controleert hem één keer bij TransIP en stopt hem versleuteld in het token dat Claude krijgt. Intrekken: verwijder de key pair in het TransIP control panel.</p>
</div></main></body></html>`);
}
