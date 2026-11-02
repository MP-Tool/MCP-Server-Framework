/**
 * Shared OAuth HTTP helpers used by the upstream OAuth provider core.
 *
 * @module server/auth/oauth/http
 */

import { InvalidGrantError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { getFrameworkConfig } from "../../../config/index.js";
import { isLocalHost } from "../../../utils/string-helpers.js";
import { errorMessage } from "../../../utils/error-helpers.js";

/**
 * SDK switch that permits OAuth over plain HTTP on a non-loopback address. The SDK reads it
 * when its auth router module is loaded, so it has to be in the process environment at
 * start-up — the framework's own `.env` and config-file loading happens later and never
 * reaches `process.env`.
 */
export const INSECURE_ISSUER_ENV = "MCP_DANGEROUSLY_ALLOW_INSECURE_ISSUER_URL";

/** Whether the operator has explicitly allowed OAuth over plain HTTP (see {@link INSECURE_ISSUER_ENV}). */
export function insecureHttpAllowed(): boolean {
  const value = process.env[INSECURE_ISSUER_ENV];
  return value === "true" || value === "1";
}

export const OAUTH_FETCH_TIMEOUT_MS = 10_000;

/**
 * `res.locals` key under which the HTTP layer announces the issuer identifier it advertises
 * in the authorization server metadata. Handlers that send the user agent back to the client
 * add it to the authorization response as `iss` (RFC 9207).
 *
 * Carrying it per response — rather than configuring it on the provider — makes the `iss`
 * value and the advertised `issuer` one and the same by construction; a mismatch would make
 * RFC 9207-aware clients reject every login.
 */
export const OAUTH_ISSUER_LOCAL = "mcpOAuthIssuer";

/** The issuer to put into an authorization response, when the HTTP layer announced one. */
export function authorizationResponseIssuer(res: { locals?: Record<string, unknown> }): string | undefined {
  const issuer = res.locals?.[OAUTH_ISSUER_LOCAL];
  return typeof issuer === "string" && issuer.length > 0 ? issuer : undefined;
}

/**
 * Asserts that a fetch Response carries a JSON Content-Type before parsing.
 * Throws a descriptive error when upstream returns HTML error pages or other
 * non-JSON bodies (e.g. from WAFs, proxies, or misconfigured endpoints).
 */
export function assertJsonContentType(response: globalThis.Response, context: string): void {
  const ct = response.headers.get("content-type") ?? "";
  if (!ct.includes("json")) {
    throw new Error(`Expected JSON from ${context}, got Content-Type: ${ct} (HTTP ${response.status})`);
  }
}

/**
 * URI schemes that can execute script or read local resources. These are never
 * accepted as redirect targets, regardless of client registration, guarding
 * against XSS and local-file access via crafted redirect URIs (CWE-79 / CWE-601).
 */
const DANGEROUS_REDIRECT_SCHEMES = new Set<string>(["javascript:", "data:", "vbscript:", "file:", "blob:"]);

/**
 * The same URL at another origin: `withOrigin("http://idp:9000/o/app/?x=1", "https://sso.example.com")`
 * is `https://sso.example.com/o/app/?x=1`.
 *
 * Everything after the origin is kept exactly as written wherever that can be told apart —
 * an issuer identifier is compared character by character, so `…/app` must not become
 * `…/app/` on the way.
 */
export function withOrigin(url: string, origin: string): string {
  const parsed = new URL(url);
  const rest = url.slice(parsed.origin.length);
  // The written origin can differ from the parsed one (explicit default port, upper case);
  // then the text after it cannot be cut out by length and the parsed parts are used.
  const verbatim = url.startsWith(parsed.origin) && (rest === "" || /^[/?#]/.test(rest));
  return origin + (verbatim ? rest : parsed.pathname + parsed.search + parsed.hash);
}

/**
 * Parses and validates a client redirect URI for the OAuth callback.
 *
 * Accepts the redirect methods RFC 8252 defines for native and web apps:
 *   - HTTPS on any host (web / claimed-https redirects)
 *   - HTTP on loopback interfaces only (RFC 8252 §8.3)
 *   - Private-use URI schemes (RFC 8252 §7.1) containing a period, e.g. `com.example.app:/cb`,
 *     plus those the operator lists in `MCP_AUTH_REDIRECT_SCHEMES` (e.g. `claude`, which RFC 8252
 *     advises against and the MCP authorization specification does not provide for)
 *
 * This is an allowlist, so a scheme nobody thought of (`ftp:`, `ms-msdt:`) stays refused. Schemes
 * that can execute script or access local resources (`javascript:`, `data:`, `file:`, …) are
 * refused even when listed.
 *
 * Returns the parsed URL on success, null if invalid/unsafe.
 */
export function parseClientRedirectUri(uri: string): URL | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }

  // Never allow schemes that can execute script or read local resources.
  if (DANGEROUS_REDIRECT_SCHEMES.has(url.protocol)) {
    return null;
  }

  // HTTP is only safe on loopback interfaces (RFC 8252 §8.3).
  if (url.protocol === "http:") {
    // `URL.hostname` keeps the brackets of an IPv6 literal (`[::1]`), which isLocalHost knows.
    return isLocalHost(url.hostname) ? url : null;
  }

  if (url.protocol === "https:") return url;

  const scheme = url.protocol.slice(0, -1);
  const allowed = scheme.includes(".") || allowedRedirectSchemes().includes(scheme);
  return allowed ? url : null;
}

/** Where a redirect goes, for showing to a person: a private-use scheme must not pass as a web address. */
export function describeRedirectTarget(url: URL): string {
  if (url.protocol === "https:" || url.protocol === "http:") return url.host;
  return url.host ? `${url.protocol}//${url.host}` : url.protocol;
}

/** Whether a redirect ends at an application on the person's device, which any local app could claim to be. */
export function returnsToDevice(url: URL): boolean {
  return url.protocol !== "https:" && (url.protocol !== "http:" || isLocalHost(url.hostname));
}

/** The private-use schemes the operator allows beyond the reverse-domain ones. */
function allowedRedirectSchemes(): string[] {
  return (getFrameworkConfig().MCP_AUTH_REDIRECT_SCHEMES ?? []).map((scheme) => scheme.toLowerCase());
}

/**
 * A validated token-endpoint response. `access_token` is guaranteed to be a non-empty
 * string (enforced at runtime by {@link parseTokenResponse}); the remaining fields are
 * left untyped since they vary by provider and are read defensively at the call site.
 */
export type TokenResponse = { access_token: string } & Record<string, unknown>;

/**
 * Parses and validates a token endpoint response.
 *
 * Validates Content-Type, extracts and re-throws upstream `error` fields as
 * {@link InvalidGrantError}, and asserts `access_token` is present.
 * Use this for token exchange and refresh responses — not for userinfo endpoints.
 *
 * @param response - Fetch response from the upstream token endpoint
 * @param context - Human-readable context for error messages
 * @returns Parsed response body, with `access_token` guaranteed present
 */
export async function parseTokenResponse(response: globalThis.Response, context: string): Promise<TokenResponse> {
  assertJsonContentType(response, context);
  const data = (await response.json()) as Record<string, unknown>;
  if (data.error) {
    const errorCode = typeof data.error === "string" ? data.error : JSON.stringify(data.error);
    const desc = typeof data.error_description === "string" ? ` — ${data.error_description}` : "";
    throw new InvalidGrantError(`Upstream ${context} error: ${errorCode}${desc}`);
  }
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new ServerError(`Upstream ${context} returned no access_token`);
  }
  return data as TokenResponse;
}

/**
 * Sends a token request to the upstream provider.
 * Supports both `application/x-www-form-urlencoded` (standard) and
 * `application/json` (GitHub) content types.
 */
export async function fetchToken(
  tokenUrl: string,
  params: Record<string, string>,
  contentType: "form" | "json",
  extraHeaders: Readonly<Record<string, string>> = {},
): Promise<globalThis.Response> {
  const headers: Record<string, string> = { Accept: "application/json", ...extraHeaders };
  let body: string;

  if (contentType === "json") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(params);
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(params).toString();
  }

  try {
    return await fetch(tokenUrl, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Token request to ${tokenUrl} failed: ${errorMessage(err, "network error")}`, {
      cause: err,
    });
  }
}
