/**
 * Public keys of OAuth clients.
 *
 * A client that authenticates with a key (`private_key_jwt`, RFC 7523) keeps the private
 * half to itself; the server only ever holds the public half — from its own configuration
 * (a PEM file, a JWK) or from the client's metadata document (`jwks`, `jwks_uri`). This
 * module turns either into the one shape the rest of `oauth/` works with, and refuses what
 * must not be there: private key material, and keys too weak to sign with.
 *
 * @module server/auth/oauth/client-keys
 */

import crypto from "node:crypto";

/** A public key as published in a JSON Web Key Set (RFC 7517). */
export type PublicJwk = Readonly<Record<string, unknown>>;

/** Smallest RSA modulus accepted (NIST SP 800-131A). */
const MIN_RSA_BITS = 2048;
const EC_CURVES = new Set(["P-256", "P-384", "P-521"]);
const OKP_CURVES = new Set(["Ed25519"]);

/**
 * Members that only a private or symmetric key has (RFC 7518 §6): `d` for every asymmetric
 * type, the RSA primes and CRT values, and `k` — a symmetric key, which is a secret by nature.
 */
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

/** Number of bits of a base64url-encoded big-endian integer. */
function bitLength(base64url: string): number {
  const bytes = Buffer.from(base64url, "base64url");
  const first = bytes.findIndex((byte) => byte !== 0);
  if (first < 0) return 0;
  return (bytes.length - first - 1) * 8 + (32 - Math.clz32(bytes[first] ?? 0));
}

/**
 * Why a JWK cannot be used to verify a signature, or `undefined` when it can.
 * A key meant for encryption (`use: "enc"`) is not an error — just not one of these.
 */
function unusableBecause(jwk: Record<string, unknown>): string | undefined {
  if (jwk["use"] !== undefined && jwk["use"] !== "sig") return "it is not a signing key";
  switch (jwk["kty"]) {
    case "RSA":
      if (typeof jwk["n"] !== "string" || typeof jwk["e"] !== "string") return "it is not a complete RSA key";
      return bitLength(jwk["n"]) < MIN_RSA_BITS ? `RSA keys need at least ${MIN_RSA_BITS} bits` : undefined;
    case "EC":
      return typeof jwk["crv"] === "string" && EC_CURVES.has(jwk["crv"]) ? undefined : "its curve is not supported";
    case "OKP":
      return typeof jwk["crv"] === "string" && OKP_CURVES.has(jwk["crv"]) ? undefined : "its curve is not supported";
    default:
      return "its key type is not supported";
  }
}

/**
 * The keys of a JSON Web Key Set that can verify a signature.
 *
 * @param jwks - A JWK Set (`{ keys: [...] }`)
 * @throws When it is not a key set, contains private or symmetric key material, or holds no
 *   usable signing key
 */
export function publicKeysOf(jwks: unknown): PublicJwk[] {
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0) throw new Error("the key set contains no keys");

  const usable: PublicJwk[] = [];
  for (const key of keys) {
    if (typeof key !== "object" || key === null || Array.isArray(key)) {
      throw new Error("the key set contains something that is not a key");
    }
    const jwk = key as Record<string, unknown>;
    // A published private key is no key at all any more: refuse the whole set, loudly.
    if (PRIVATE_MEMBERS.some((member) => member in jwk)) {
      throw new Error("the key set contains private key material");
    }
    if (unusableBecause(jwk) === undefined) usable.push(jwk);
  }
  if (usable.length === 0) throw new Error("the key set contains no usable signing key");
  return usable;
}

/**
 * Reads the public key(s) an operator configured for a client.
 *
 * Accepts what people have at hand: one or more PEM blocks (a public key, or a certificate
 * whose public key is taken), a single JWK, or a JWK Set.
 *
 * @param text - The configured value or the contents of the configured file
 * @throws With what is wrong: a private key where the public one belongs, an unreadable or
 *   unsupported key, or one that is too weak
 */
export function parsePublicKeys(text: string): PublicJwk[] {
  const source = text.trim();
  if (source === "") throw new Error("it is empty");

  if (source.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error("it is neither PEM nor valid JSON");
    }
    const jwks = "keys" in (parsed as object) ? parsed : { keys: [parsed] };
    const single = (jwks as { keys: unknown[] }).keys.length === 1 ? (jwks as { keys: unknown[] }).keys[0] : undefined;
    // For a single key, say what is wrong with it rather than "no usable key".
    if (typeof single === "object" && single !== null && !PRIVATE_MEMBERS.some((member) => member in single)) {
      const reason = unusableBecause(single as Record<string, unknown>);
      if (reason !== undefined) throw new Error(reason);
    }
    return publicKeysOf(jwks);
  }

  // In an environment variable the line breaks of a PEM block are often written as `\n`.
  const blocks = [...source.replace(/\\n/g, "\n").matchAll(PEM_BLOCK)];
  if (blocks.length === 0) throw new Error("it is neither a PEM public key nor a JWK");

  return blocks.map((block) => {
    // Node would quietly derive the public key from a private one. A private key in a
    // server's configuration is a mistake worth stopping at: it belongs to the client alone.
    if (/PRIVATE KEY/.test(block[1] ?? "")) {
      throw new Error("it is a private key — configure the public key; the private key stays with the client");
    }
    let jwk: Record<string, unknown>;
    try {
      jwk = crypto.createPublicKey(block[0]).export({ format: "jwk" }) as Record<string, unknown>;
    } catch {
      throw new Error("it is not a readable public key");
    }
    const reason = unusableBecause(jwk);
    if (reason !== undefined) throw new Error(reason);
    return jwk;
  });
}
