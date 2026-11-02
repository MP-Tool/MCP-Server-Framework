/**
 * What the ways a client authenticates have in common: reading HTTP Basic credentials
 * (RFC 6749 §2.3.1), naming a client that has not been verified, and answering one that
 * was refused.
 *
 * Shared by the `client_credentials` grant, client authentication with a key, and the
 * router that carries Basic credentials over to the SDK's handlers.
 *
 * @module server/auth/oauth/client-auth
 */

import crypto from "node:crypto";
import type { Response } from "express";
import {
  InvalidClientError,
  ServerError,
  TemporarilyUnavailableError,
  type OAuthError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";

/**
 * The challenge of the token and revocation endpoints: HTTP Basic (RFC 7617) is the HTTP
 * authentication scheme a client can use there (`client_secret_basic`).
 */
export const BASIC_CHALLENGE = 'Basic realm="token", charset="UTF-8"';

/**
 * Answers a token or revocation request that was refused (RFC 6749 §5.2): a client that
 * could not be authenticated with 401, any other refusal with 400.
 *
 * The 401 always carries a challenge. HTTP requires one on every 401 (RFC 9110 §15.5.2) —
 * whichever way the client tried to authenticate, also with a secret in the request body
 * or a signed assertion — and RFC 6749 §5.2 foresees exactly this use of the status: "to
 * indicate which HTTP authentication schemes are supported". Here that is Basic.
 */
export function sendClientAuthError(res: Response, error: OAuthError): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  if (error instanceof InvalidClientError) {
    res.setHeader("WWW-Authenticate", BASIC_CHALLENGE);
    res.status(401).json(error.toResponseObject());
    return;
  }
  const status = error instanceof ServerError ? 500 : error instanceof TemporarilyUnavailableError ? 503 : 400;
  res.status(status).json(error.toResponseObject());
}

/** One reading of the credentials a client presented. */
export interface ClientSecretPair {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Client credentials as presented with HTTP Basic. */
export interface BasicCredentials {
  /**
   * The credentials as the client is taken to mean them. For HTTP Basic that is the
   * form-decoded reading RFC 6749 §2.3.1 prescribes.
   */
  readonly primary: ClientSecretPair;
  /**
   * HTTP Basic only: the credentials exactly as sent, when that reads differently. Many
   * clients — curl, and the MCP SDK itself — skip the form-encoding step, so a secret that
   * contains `+` or `%` arrives literally and has to be recognised that way too.
   */
  readonly literal?: ClientSecretPair | undefined;
}

/** Decodes one `application/x-www-form-urlencoded` component of a Basic credential. */
function formDecode(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, "%20"));
}

/**
 * Parses `Authorization: Basic …` into client credentials, or `undefined` when absent.
 *
 * @throws {InvalidClientError} when the header is Basic but carries no `id:secret` pair
 */
export function parseBasicAuth(header: string | undefined): BasicCredentials | undefined {
  if (!header) return undefined;
  const match = /^Basic\s+([A-Za-z0-9+/=_-]+)$/i.exec(header.trim());
  if (!match?.[1]) return undefined;

  const decoded = Buffer.from(match[1], "base64").toString("utf-8");
  const separator = decoded.indexOf(":");
  if (separator < 0) throw new InvalidClientError("Malformed Basic client credentials");
  const literal: ClientSecretPair = {
    clientId: decoded.slice(0, separator),
    clientSecret: decoded.slice(separator + 1),
  };

  let formDecoded: ClientSecretPair;
  try {
    formDecoded = { clientId: formDecode(literal.clientId), clientSecret: formDecode(literal.clientSecret) };
  } catch {
    // Not form-encoded at all (a stray `%`): the literal reading is the only one there is.
    return { primary: literal };
  }
  const readsTheSame = formDecoded.clientId === literal.clientId && formDecoded.clientSecret === literal.clientSecret;
  return readsTheSame ? { primary: literal } : { primary: formDecoded, literal };
}

/**
 * How a client that was not verified is named in the audit trail: by a digest of what it
 * sent. A presented `client_id` is caller-supplied text — it can be anything, including a
 * secret pasted into the wrong field — so it is never written out as it came in.
 */
export function unverifiedRef(value: string): string {
  return `sha256:${crypto.createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
}
