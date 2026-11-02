/**
 * Ties a sign-in through a provider to the browser it was started in.
 *
 * The `state` of an authorization request travels through the browser and can be handed to
 * somebody else — on its own it says nothing about who is at the other end. A cookie set
 * together with the login page does: only the browser that was shown the page can press a
 * provider button on it, and only that browser can bring the provider's answer back.
 * Without this, a person could be made to finish a sign-in somebody else started.
 *
 * @module server/auth/oauth/browser-binding
 */

import crypto from "node:crypto";
import type { Request, Response } from "express";
import { randomUrlSafe, sha256Base64Url } from "./oidc-client.js";

/**
 * Cookie that ties a sign-in through a provider to the browser the login page was shown in.
 * With the `__Host-` prefix (TLS only) the browser guarantees it was set by this very origin.
 */
const BINDING_COOKIE = "mcp_login";
const SECURE_BINDING_COOKIE = `__Host-${BINDING_COOKIE}`;
/** Shape of the cookie's value (see {@link randomUrlSafe}). */
const BINDING_VALUE = /^[A-Za-z0-9_-]{43}$/;

/** Options for {@link createBrowserBinding}. */
export interface BrowserBindingOptions {
  /** Whether the server is reached over TLS — the cookie is then `Secure` and `__Host-` prefixed. */
  readonly secure: boolean;
  /** How long the browser keeps the cookie, in seconds. */
  readonly maxAgeSeconds: number;
}

/** The cookie that identifies a browser across the steps of a sign-in. */
export interface BrowserBinding {
  /**
   * Gives the browser the cookie, and returns the digest to store with a pending sign-in.
   * A browser that already has one keeps its value, so several sign-ins in different tabs
   * do not invalidate each other.
   */
  bind(req: Request, res: Response): string;
  /** Whether the request comes from the browser a pending sign-in is tied to. */
  matches(req: Request, binding: string): boolean;
}

/** Creates the {@link BrowserBinding} of an authorization server. */
export function createBrowserBinding(options: BrowserBindingOptions): BrowserBinding {
  const cookieName = options.secure ? SECURE_BINDING_COOKIE : BINDING_COOKIE;

  return {
    bind(req: Request, res: Response): string {
      const existing = readCookie(req, cookieName);
      const value = existing !== undefined && BINDING_VALUE.test(existing) ? existing : randomUrlSafe(32);
      res.append(
        "Set-Cookie",
        `${cookieName}=${value}; Path=/; Max-Age=${options.maxAgeSeconds}; HttpOnly; SameSite=Lax` +
          (options.secure ? "; Secure" : ""),
      );
      return sha256Base64Url(value);
    },

    matches(req: Request, binding: string): boolean {
      const value = readCookie(req, cookieName);
      if (value === undefined || !BINDING_VALUE.test(value)) return false;
      const presented = Buffer.from(sha256Base64Url(value));
      const expected = Buffer.from(binding);
      return presented.length === expected.length && crypto.timingSafeEqual(presented, expected);
    },
  };
}

/** One cookie of the request, or `undefined`. */
function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return undefined;
}
