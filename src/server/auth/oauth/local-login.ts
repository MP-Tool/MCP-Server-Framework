/**
 * Signing in with credentials on the login page (`POST /authorize/local`).
 *
 * Verifies an identifier/secret pair through the selected login method and mints an authorization
 * code carrying the resulting principal. The client then exchanges it at `/token` exactly like
 * any other code (PKCE still enforced via `challengeForAuthorizationCode`).
 *
 * @module server/auth/oauth/local-login
 */

import type { Request, RequestHandler, Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { LoginMethodDescriptor, LoginPageRenderer } from "../login.js";
import { logger as baseLogger } from "../../../logger/index.js";
import { unverifiedRef } from "./client-auth.js";
import { parseClientRedirectUri } from "./http.js";
import {
  auditLoginRejected,
  formValue,
  loginTransactionKey,
  SIGN_IN_UNKNOWN_TEXT,
  type PendingSignIns,
} from "./sign-in.js";
import type { RevalidatePrincipal } from "./token-store.js";
import type { LocalLoginConfig } from "./types.js";
import { errorMessage } from "../../../utils/error-helpers.js";
import { callerOf, setRetryAfter, TooManyAttemptsError, tryAgainText } from "../caller.js";

const logger = baseLogger.child({ component: "oauth-core" });

const DEFAULT_LOGIN_METHOD_ID = "password";

/** A configured local login method with its defaults applied. */
export interface ResolvedLoginMethod extends LoginMethodDescriptor {
  readonly verify: LocalLoginConfig["verify"];
  readonly revalidate: RevalidatePrincipal | undefined;
}

/** Applies defaults to the configured local login method(s) and rejects duplicate ids. */
export function resolveLoginMethods(
  config: LocalLoginConfig | readonly LocalLoginConfig[] | undefined,
): readonly ResolvedLoginMethod[] {
  if (!config) return [];
  const configs: readonly LocalLoginConfig[] = Array.isArray(config) ? config : [config];

  const seen = new Set<string>();
  return configs.map((method) => {
    const id = method.id ?? DEFAULT_LOGIN_METHOD_ID;
    if (seen.has(id)) {
      throw new Error(`createOAuthProviderCore: duplicate localLogin id '${id}' — login method ids must be unique`);
    }
    seen.add(id);
    return {
      id,
      displayName: method.displayName ?? "Username & password",
      identifierLabel: method.identifierLabel ?? "Username",
      secretLabel: method.secretLabel ?? "Password",
      verify: method.verify,
      revalidate: method.revalidate,
    };
  });
}

/**
 * A field label as it reads mid-sentence: "Username" → "username", while a label that opens
 * with an acronym ("API key") keeps its capitals.
 */
function inSentence(label: string): string {
  return /^[A-Z]{2,}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

/**
 * @param options.methods - The configured login methods, at least one
 * @param options.signIns - The pending sign-ins the login page's forms belong to
 */
export function createLocalLoginHandler(options: {
  readonly methods: readonly ResolvedLoginMethod[];
  readonly signIns: PendingSignIns;
  readonly loginPage: Required<LoginPageRenderer>;
}): RequestHandler {
  const { methods, signIns, loginPage } = options;

  return async (req: Request, res: Response): Promise<void> => {
    // The page a successful login answers with carries the authorization code.
    res.setHeader("Cache-Control", "no-store");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = formValue(body["username"]);
    const password = formValue(body["password"]);
    const redirectUri = formValue(body["redirect_uri"]);
    const state = formValue(body["state"]) ?? "";
    const codeChallenge = formValue(body["code_challenge"]) ?? "";

    if (!redirectUri) {
      res.status(400).send("Missing redirect URI");
      return;
    }
    const redirectUrl = parseClientRedirectUri(redirectUri);
    if (!redirectUrl) {
      res.status(400).send("Invalid redirect URI");
      return;
    }
    // PKCE is mandatory. A legitimate login form always carries the SDK-validated
    // code_challenge from the original /authorize request; an empty value only reaches
    // here on a malformed/hand-crafted POST. Reject it explicitly rather than storing
    // an empty challenge and relying solely on the SDK's /token handler to catch it.
    if (!codeChallenge) {
      res.status(400).send("Missing PKCE code challenge");
      return;
    }

    // The form only round-trips these values; the authorization request itself is the one
    // recorded at /authorize, where the SDK validated the client and its redirect URI. A
    // POST that matches no pending request did not come from a login page this server
    // rendered, so its client, redirect URI and PKCE challenge are not to be trusted.
    const txnKey = loginTransactionKey({ redirectUri, state, codeChallenge });
    const txn = signIns.pending(txnKey);
    if (!txn) {
      logger.warn("Local login rejected: no pending authorization request matches the submitted form");
      res.status(400).send(SIGN_IN_UNKNOWN_TEXT);
      return;
    }

    // Forms rendered before login methods existed post no `method` — they mean the first one.
    const methodId = formValue(body["method"]);
    const method = methodId === undefined ? methods[0] : methods.find((m) => m.id === methodId);
    if (!method) {
      res.status(400).send("Unknown login method");
      return;
    }

    const reRender = (status: number, error: string): void => {
      res
        .status(status)
        .type("html")
        .send(signIns.page(txn, method, error));
    };

    const identifierName = inSentence(method.identifierLabel);
    const secretName = inSentence(method.secretLabel);

    if (!username || !password) {
      reRender(400, `Enter both ${identifierName} and ${secretName}.`);
      return;
    }

    let authInfo: AuthInfo | null;
    try {
      authInfo = await method.verify(username, password, callerOf(req));
    } catch (err) {
      if (err instanceof TooManyAttemptsError) {
        logger.warn("Local login refused for now by the service that checks it (method=%s)", method.id);
        auditLoginRejected({ method: method.id, client: txn.clientId, reason: "too_many_attempts" });
        setRetryAfter(res, err);
        reRender(429, tryAgainText(err));
        return;
      }
      logger.error("Local login verification error: %s", errorMessage(err));
      auditLoginRejected({ method: method.id, client: txn.clientId, reason: "error" }, "failure");
      reRender(500, "Login is temporarily unavailable. Please try again.");
      return;
    }

    if (!authInfo) {
      logger.debug("Local login rejected (method=%s)", method.id);
      // The identifier is whatever was typed into the field — possibly a secret in the
      // wrong place — so the trail carries a digest that still tells repeated attempts
      // on one account apart.
      auditLoginRejected({
        method: method.id,
        client: txn.clientId,
        identifier: unverifiedRef(username),
        reason: "invalid_credentials",
      });
      // 403, not 401: the credentials were presented and are not accepted — "the client
      // may repeat the request with new or different credentials" (RFC 9110 §15.5.4).
      // 401 belongs to HTTP authentication and has to carry a challenge (§15.5.2),
      // which a login form has none of. A refused provider sign-in answers the same way.
      reRender(403, `Invalid ${identifierName} or ${secretName}.`);
      return;
    }

    logger.debug("Local login accepted (method=%s); redirecting to client", method.id);
    // One login per authorization request.
    const target = signIns.complete(txnKey, txn, redirectUrl, method.id, authInfo, method.revalidate, res);
    res.status(200).type("html").send(loginPage.renderSuccessRedirectPage(target));
  };
}
