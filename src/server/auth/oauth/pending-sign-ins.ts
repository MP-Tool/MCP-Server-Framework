/**
 * The pending sign-ins: authorization requests whose login page is showing. Every way of signing
 * in works on them: it may look one up, show its login page again, and complete it, which issues
 * this server's own authorization code.
 *
 * @module server/auth/oauth/pending-sign-ins
 */

import type { LocalLoginForm, LoginMethodDescriptor, LoginPageRenderer, SelectableProvider } from "../login.js";
import type { AuthorizationCodes } from "./authorization-codes.js";
import { describeRedirectTarget, returnsToDevice } from "./http.js";
import type { LoginTransaction, PendingSignIns } from "./sign-in.js";
import { BoundedMap } from "../../../utils/bounded-map.js";

/**
 * @param options.maxPending - How many sign-ins may be pending at once
 * @param options.ttlMs - How long a sign-in stays pending
 * @param options.methods - The credential login methods on offer
 * @param options.providers - The providers on offer
 */
export function createPendingSignIns(options: {
  readonly maxPending: number;
  readonly ttlMs: number;
  readonly methods: readonly LoginMethodDescriptor[];
  readonly providers: readonly SelectableProvider[];
  readonly loginPage: Required<LoginPageRenderer>;
  readonly codes: AuthorizationCodes;
}): PendingSignIns {
  const { ttlMs, methods, providers, loginPage, codes } = options;
  const transactions = new BoundedMap<string, LoginTransaction>(options.maxPending);

  /**
   * Builds the context the login page renderer needs for a pending sign-in: the fields its
   * forms post back, who is asking, and the credential methods on offer (none when the
   * server only signs people in through providers).
   */
  function loginForm(txn: LoginTransaction, activeMethod: LoginMethodDescriptor | undefined): LocalLoginForm {
    const redirectUrl = new URL(txn.redirectUri);
    return {
      displayName: activeMethod?.displayName ?? "",
      redirectUri: txn.redirectUri,
      state: txn.state,
      codeChallenge: txn.codeChallenge,
      methods: methods.map(({ id, displayName, identifierLabel, secretLabel }) => ({
        id,
        displayName,
        identifierLabel,
        secretLabel,
      })),
      ...(activeMethod !== undefined && { activeMethod: activeMethod.id }),
      ...(txn.clientName !== undefined && { clientName: txn.clientName }),
      redirectHost: describeRedirectTarget(redirectUrl),
      ...(txn.clientIdHost !== undefined && {
        clientIdHost: txn.clientIdHost,
        // The document vouches for the name — not for whichever application on this
        // device is listening on the address the sign-in returns to.
        localRedirect: returnsToDevice(redirectUrl),
      }),
    };
  }

  return {
    pending(key) {
      const txn = transactions.get(key);
      if (!txn) return undefined;
      if (Date.now() - txn.createdAt > ttlMs) {
        transactions.delete(key);
        return undefined;
      }
      return txn;
    },
    begin(key, txn) {
      transactions.set(key, txn);
    },
    extend(key, txn) {
      transactions.set(key, { ...txn, createdAt: Date.now() });
    },
    page(txn, activeMethod, message) {
      return loginPage.renderSelectionPage(txn.authorizeUrl, providers, loginForm(txn, activeMethod), message);
    },
    complete(key, request, redirectUrl, via, authInfo, revalidate, res) {
      transactions.delete(key);
      return codes.issue(request, redirectUrl, via, authInfo, revalidate, res);
    },
    evictExpired() {
      transactions.evictExpired(ttlMs, (txn) => txn.createdAt);
    },
  };
}
