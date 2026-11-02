/**
 * Sign-in through an upstream provider — the two steps this server takes part in.
 *
 *   POST /authorize/upstream   the person pressed a provider button on the login page:
 *                              PKCE, nonce and a state of this server's own, bound to the
 *                              browser; the browser is sent on to the provider
 *   GET  /callback             the provider sent the browser back: the answer is checked,
 *                              the code redeemed at once, the ID token validated, and the
 *                              consumer decides who this is
 *
 * The provider's tokens are used here, once, to learn who signed in — and go no further.
 * What the client gets is this server's own authorization code, issued by the engine
 * (`./core.ts`), which owns the pending sign-ins this module works on.
 *
 * @module server/auth/oauth/upstream-login
 */

import type { Request, Response, RequestHandler } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { renderProviderRedirectPage as defaultRenderProviderRedirectPage } from "../login.js";
import type { LoginPageRenderer } from "../login.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { logAuditEvent } from "../../../logger/audit/index.js";
import type { BrowserBinding } from "./browser-binding.js";
import { parseClientRedirectUri } from "./http.js";
import { createPkcePair, fetchUserProfile, randomUrlSafe, redeemAuthorizationCode } from "./oidc-client.js";
import {
  auditLoginRejected,
  authorizationRequestOf,
  errorMessage,
  formValue,
  loginTransactionKey,
  type AuthorizationRequest,
  type LoginTransaction,
} from "./sign-in.js";
import { BoundedMap } from "./state.js";
import type { RevalidatePrincipal } from "./token-store.js";
import { LoginDeniedError } from "./types.js";
import type { ProviderConnection, ResolvedProvider, UpstreamLogin, UpstreamLoginConfig } from "./types.js";

const LogMessages = {
  UPSTREAM_START: "Sign-in via %s started for client %s",
  UPSTREAM_REJECTED: "Sign-in via %s rejected: %s",
  UPSTREAM_COMPLETE: "Sign-in via %s complete; redirecting to client",
  CALLBACK_INVALID_STATE: "Callback: unknown, used or expired state",
  CALLBACK_FOREIGN_BROWSER: "Callback for %s arrived from a browser that did not start the sign-in",
  PENDING_AUTHS_AT_CAPACITY: "Pending sign-ins at capacity (%d) — rejecting a new one",
} as const;

/** What a person is told when the provider leg fails for a reason that is not theirs to fix. */
const GENERIC_UPSTREAM_FAILURE = "could not be completed. Please try again.";

/** A sign-in that is under way at an upstream provider, keyed by the `state` sent there. */
interface PendingUpstreamLogin extends AuthorizationRequest {
  /** Provider routing name (== ResolvedProvider.name) */
  readonly provider: string;
  /** Key of the {@link LoginTransaction} this sign-in belongs to. */
  readonly txnKey: string;
  readonly browserBinding: string;
  readonly codeVerifier?: string | undefined;
  readonly nonce?: string | undefined;
  readonly createdAt: number;
}

/**
 * The pending sign-ins, which the engine keeps: a provider sign-in is one way of
 * completing them, next to the credential forms on the same login page.
 */
export interface PendingSignIns {
  /** The pending sign-in a login-page form belongs to, or `undefined` when unknown or expired. */
  pending(key: string): LoginTransaction | undefined;
  /** Restarts the clock of a pending sign-in — the person is on their way to the provider. */
  extend(key: string, txn: LoginTransaction): void;
  /** The login page of a pending sign-in again, with what went wrong. */
  page(txn: LoginTransaction, message: string): string;
  /**
   * Completes a pending sign-in: issues this server's authorization code for the principal
   * and returns where to send the browser. One sign-in per authorization request.
   */
  complete(
    key: string,
    request: AuthorizationRequest,
    redirectUrl: URL,
    via: string,
    authInfo: AuthInfo,
    revalidate: RevalidatePrincipal | undefined,
    res: Response,
  ): string;
}

/** Dependencies of {@link createUpstreamLogin}. */
export interface UpstreamLoginDeps {
  readonly providers: readonly ResolvedProvider[];
  /** This server's callback URL, as registered at the providers. */
  readonly serverCallbackUrl: string;
  /** How long a sign-in may be under way at a provider, in ms. */
  readonly pendingTtlMs: number;
  /** How many sign-ins may be under way at providers at once. */
  readonly maxPending: number;
  readonly loginPage: LoginPageRenderer;
  /** Decides who a person signed in through a provider is. Defaults to the provider's subject. */
  readonly resolver: UpstreamLoginConfig | undefined;
  readonly browser: BrowserBinding;
  readonly signIns: PendingSignIns;
}

/** The provider side of the login page. */
export interface UpstreamLoginHandlers {
  /** `POST /authorize/upstream` — absent when no provider is configured. */
  readonly startHandler: RequestHandler | undefined;
  /** `GET /callback` — where providers send the person back to. */
  readonly callbackHandler: RequestHandler;
  /** Drops sign-ins that were never brought back from a provider. */
  evictExpired(): void;
}

/**
 * Creates the handlers of a sign-in through an upstream provider.
 *
 * @param deps - The configured providers and the engine's pending sign-ins
 */
export function createUpstreamLogin(deps: UpstreamLoginDeps): UpstreamLoginHandlers {
  const { providers, serverCallbackUrl, loginPage, browser, signIns } = deps;
  const pendingAuthTtlMs = deps.pendingTtlMs;
  const maxPendingAuths = deps.maxPending;
  const upstreamLogin = deps.resolver;
  const logger = baseLogger.child({ component: "oauth-upstream" });

  const providerMap = new Map<string, ResolvedProvider>();
  for (const p of providers) providerMap.set(p.name, p);
  const pendingUpstreamLogins = new BoundedMap<string, PendingUpstreamLogin>(maxPendingAuths);

  // ── Upstream Login: start (POST /authorize/upstream) ──────────────────────────
  // The person picked a provider on the login page. Only the browser the page was rendered
  // for may do that: a form posted from anywhere else carries no binding cookie.

  const startHandler: RequestHandler | undefined =
    providers.length > 0
      ? async (req: Request, res: Response): Promise<void> => {
          res.setHeader("Cache-Control", "no-store");
          const body = (req.body ?? {}) as Record<string, unknown>;
          const txnKey = loginTransactionKey({
            redirectUri: formValue(body["redirect_uri"]) ?? "",
            state: formValue(body["state"]) ?? "",
            codeChallenge: formValue(body["code_challenge"]) ?? "",
          });
          const txn = signIns.pending(txnKey);
          if (!txn) {
            logger.warn("Provider sign-in rejected: no pending authorization request matches the submitted form");
            res.status(400).send("This sign-in request is unknown or has expired. Start again from your MCP client.");
            return;
          }
          if (txn.browserBinding === undefined || !browser.matches(req, txn.browserBinding)) {
            logger.warn(
              "Provider sign-in rejected: the form did not come from the browser the login page was shown in",
            );
            auditLoginRejected({ client: txn.clientId, reason: "foreign_browser" });
            res.status(400).send("This sign-in was started in a different browser. Start again from your MCP client.");
            return;
          }
          const prov = providerMap.get(formValue(body["provider"]) ?? "");
          if (!prov) {
            res.status(400).send("Unknown sign-in provider");
            return;
          }
          if (pendingUpstreamLogins.size >= maxPendingAuths) {
            logger.warn(LogMessages.PENDING_AUTHS_AT_CAPACITY, maxPendingAuths);
            res.status(503).send("Sign-in is temporarily at capacity. Please try again in a moment.");
            return;
          }

          let connection: ProviderConnection;
          try {
            connection = await prov.connect();
          } catch (error) {
            // Not this person's fault, and not final: the page comes back so they can try
            // again in a moment, or pick another way in.
            logger.error("Provider %s cannot be reached: %s", prov.name, errorMessage(error));
            auditLoginRejected(
              { method: "provider", provider: prov.name, client: txn.clientId, reason: "provider_unreachable" },
              "failure",
            );
            res
              .status(503)
              .type("html")
              .send(
                signIns.page(
                  txn,
                  `Sign-in with ${prov.displayName} is not available right now. Please try again in a moment.`,
                ),
              );
            return;
          }

          const upstreamState = randomUrlSafe(32);
          const pkce = connection.pkce ? createPkcePair() : undefined;
          const nonce = connection.oidc ? randomUrlSafe(32) : undefined;
          pendingUpstreamLogins.set(upstreamState, {
            ...authorizationRequestOf(txn),
            provider: prov.name,
            txnKey,
            browserBinding: txn.browserBinding,
            codeVerifier: pkce?.verifier,
            nonce,
            createdAt: Date.now(),
          });
          // The clock of the pending sign-in restarts with the click: the person now has the
          // provider's own login (and possibly a second factor) ahead of them.
          signIns.extend(txnKey, txn);
          browser.bind(req, res);
          logger.debug(LogMessages.UPSTREAM_START, prov.name, txn.clientId);

          const authUrl = new URL(connection.endpoints.authorizationUrl);
          if (prov.upstreamAuthorizeParams) {
            for (const [key, value] of Object.entries(prov.upstreamAuthorizeParams)) {
              authUrl.searchParams.set(key, value);
            }
          }
          authUrl.searchParams.set("client_id", prov.clientId);
          authUrl.searchParams.set("redirect_uri", serverCallbackUrl);
          authUrl.searchParams.set("state", upstreamState);
          authUrl.searchParams.set("scope", prov.scopes.join(" "));
          if (pkce) {
            authUrl.searchParams.set("code_challenge", pkce.challenge);
            authUrl.searchParams.set("code_challenge_method", "S256");
          }
          if (nonce !== undefined) authUrl.searchParams.set("nonce", nonce);

          // A page that navigates on, not an HTTP redirect: this answers a form the login
          // page posted, and that page's Content-Security-Policy (`form-action 'self'`) makes
          // browsers block a form submission that is redirected to another origin.
          const destination = { name: prov.name, displayName: prov.displayName };
          res
            .status(200)
            .type("html")
            .send(
              loginPage.renderProviderRedirectPage
                ? loginPage.renderProviderRedirectPage(authUrl.toString(), destination)
                : defaultRenderProviderRedirectPage(authUrl.toString(), destination),
            );
        }
      : undefined;

  // ── Upstream Login: finish (GET /callback) ────────────────────────────────────

  /** Redeems the provider's code and establishes who signed in. Upstream tokens end here. */
  async function completeUpstreamLogin(
    prov: ResolvedProvider,
    connection: ProviderConnection,
    pending: PendingUpstreamLogin,
    code: string,
  ): Promise<UpstreamLogin> {
    const tokens = await redeemAuthorizationCode({
      tokenUrl: connection.endpoints.tokenUrl,
      clientId: prov.clientId,
      clientSecret: prov.clientSecret,
      code,
      codeVerifier: pending.codeVerifier,
      redirectUri: serverCallbackUrl,
      contentType: prov.tokenRequestContentType,
      clientAuth: connection.tokenEndpointAuth,
    });

    const { endpoints } = connection;
    if (!connection.oidc) {
      if (!endpoints.userinfoUrl) throw new Error("the provider has no profile endpoint to identify the user");
      return { provider: connection.ctx, claims: await fetchUserProfile(endpoints.userinfoUrl, tokens.access_token) };
    }

    const idToken = tokens["id_token"];
    if (typeof idToken !== "string" || pending.nonce === undefined) {
      throw new Error("the provider returned no ID token");
    }
    const idClaims = await connection.oidc.idTokens.verify(idToken, pending.nonce);

    // Providers may leave profile claims out of the ID token and serve them from UserInfo
    // (OIDC Core §5.4). The ID token stays the proof of who signed in: UserInfo only fills
    // gaps, and only when it speaks about the same subject (§5.3.2).
    let claims = idClaims;
    if (endpoints.userinfoUrl) {
      try {
        const profile = await fetchUserProfile(endpoints.userinfoUrl, tokens.access_token);
        if (profile["sub"] === idClaims["sub"]) claims = { ...profile, ...idClaims };
        else logger.warn("UserInfo of %s names a different subject than the ID token — ignored", prov.name);
      } catch (error) {
        logger.debug("UserInfo of %s unavailable: %s", prov.name, errorMessage(error));
      }
    }
    return { provider: connection.ctx, claims, idToken };
  }

  /** The principal a provider sign-in stands for when the consumer makes no decision of its own. */
  function defaultPrincipal(prov: ResolvedProvider, login: UpstreamLogin): AuthInfo | null {
    const who = prov.describe?.(login.claims);
    if (!who) return null;
    logAuditEvent({
      category: "auth",
      action: "login",
      outcome: "success",
      // A subject is unique at its provider only — the provider is part of who this is.
      actor: {
        userId: `${prov.name}:${who.subject}`,
        ...(who.username !== undefined && { username: who.username }),
      },
      detail: { method: "provider", provider: prov.name },
    });
    return {
      token: "",
      clientId: `${prov.name}:${who.subject}`,
      scopes: [...prov.grantedScopes],
      extra: {
        provider: prov.type,
        ...(login.provider.issuer !== undefined && { issuer: login.provider.issuer }),
        username: who.username,
        displayName: who.displayName ?? who.username ?? who.subject,
        email: who.email,
      },
    };
  }

  const handleCallback = async (req: Request, res: Response): Promise<void> => {
    // What this handler answers with carries an authorization code, or says why there is
    // none — neither belongs in a cache or in the browser's page history store.
    res.setHeader("Cache-Control", "no-store");
    const query = (name: string): string | undefined =>
      typeof req.query[name] === "string" ? req.query[name] : undefined;

    const state = query("state");
    const pending = state !== undefined ? pendingUpstreamLogins.get(state) : undefined;
    if (state === undefined || !pending) {
      logger.warn(LogMessages.CALLBACK_INVALID_STATE);
      res.status(400).send("Invalid or expired state parameter");
      return;
    }
    // Single use, whatever happens next.
    pendingUpstreamLogins.delete(state);
    if (Date.now() - pending.createdAt > pendingAuthTtlMs) {
      res.status(400).send("Authorization request expired");
      return;
    }
    // The `state` alone proves nothing about who is at the other end: it travels through
    // the browser and can be handed to someone else. The sign-in counts only in the browser
    // that started it — otherwise a person could be made to finish somebody else's.
    if (!browser.matches(req, pending.browserBinding)) {
      logger.warn(LogMessages.CALLBACK_FOREIGN_BROWSER, pending.provider);
      auditLoginRejected({
        method: "provider",
        provider: pending.provider,
        client: pending.clientId,
        reason: "foreign_browser",
      });
      res.status(400).send("This sign-in was started in a different browser. Start again from your MCP client.");
      return;
    }
    const prov = providerMap.get(pending.provider);
    const txn = signIns.pending(pending.txnKey);
    const redirectUrl = parseClientRedirectUri(pending.redirectUri);
    if (!prov || !txn || !redirectUrl) {
      res.status(400).send("This sign-in request has already been completed or has expired.");
      return;
    }

    // Shows the login page again with what went wrong; the person can pick another way in.
    // No credential method is marked active: the message is not about any of them.
    const reject = (
      status: number,
      message: string,
      reason: string,
      outcome: "denied" | "failure" = "denied",
    ): void => {
      logger.warn(LogMessages.UPSTREAM_REJECTED, prov.name, reason);
      auditLoginRejected({ method: "provider", provider: prov.name, client: pending.clientId, reason }, outcome);
      res.status(status).type("html").send(signIns.page(txn, message));
    };
    const failed = `Sign-in with ${prov.displayName} ${GENERIC_UPSTREAM_FAILURE}`;

    let connection: ProviderConnection;
    try {
      connection = await prov.connect();
    } catch (error) {
      logger.error("Provider %s cannot be reached: %s", prov.name, errorMessage(error));
      reject(503, failed, "provider_unreachable", "failure");
      return;
    }

    // RFC 9207: the answer must come from the provider the person was sent to. Checked
    // before anything else in the response is believed — error responses included.
    const issuer = query("iss");
    const { oidc } = connection;
    if (oidc && (issuer === undefined ? oidc.issParameterSupported : !oidc.responseIssuers.includes(issuer))) {
      reject(400, failed, "issuer_mismatch");
      return;
    }
    const upstreamError = query("error");
    if (upstreamError !== undefined) {
      // The provider's own wording stays in the log (CWE-209).
      logger.warn("Provider %s answered %s — %s", prov.name, upstreamError, query("error_description") ?? "");
      reject(400, `Sign-in with ${prov.displayName} was not completed.`, "provider_error");
      return;
    }
    const code = query("code");
    if (code === undefined) {
      reject(400, failed, "missing_code");
      return;
    }

    let login: UpstreamLogin;
    try {
      login = await completeUpstreamLogin(prov, connection, pending, code);
    } catch (error) {
      logger.warn("Sign-in via %s could not be verified: %s", prov.name, errorMessage(error));
      reject(502, failed, "verification_failed", "failure");
      return;
    }

    let authInfo: AuthInfo | null;
    try {
      authInfo = upstreamLogin ? await upstreamLogin.resolve(login) : defaultPrincipal(prov, login);
    } catch (error) {
      if (error instanceof LoginDeniedError) {
        reject(403, error.message, "denied");
        return;
      }
      logger.error("Resolving the principal of a %s sign-in failed: %s", prov.name, errorMessage(error));
      reject(500, "Login is temporarily unavailable. Please try again.", "error", "failure");
      return;
    }
    if (!authInfo) {
      reject(403, `This ${prov.displayName} account is not allowed to sign in here.`, "denied");
      return;
    }

    logger.debug(LogMessages.UPSTREAM_COMPLETE, prov.name);
    const target = signIns.complete(
      pending.txnKey,
      pending,
      redirectUrl,
      prov.name,
      authInfo,
      upstreamLogin?.revalidate,
      res,
    );
    res.status(200).type("html").send(loginPage.renderSuccessRedirectPage(target));
  };

  const callbackHandler: RequestHandler = (req: Request, res: Response): void => {
    handleCallback(req, res).catch((error: unknown) => {
      logger.error("Callback failed: %s", errorMessage(error));
      if (!res.headersSent) res.status(500).send("Authorization failed");
    });
  };

  return {
    startHandler,
    callbackHandler,
    evictExpired: () => pendingUpstreamLogins.evictExpired(pendingAuthTtlMs, (e) => e.createdAt),
  };
}
