/**
 * Fetching a JSON document from a URL that somebody else chose.
 *
 * An OAuth client that identifies itself by URL (Client ID Metadata Documents) makes the
 * authorization server fetch that URL — and any URL the document names. Whoever sends the
 * request decides where the server connects, which is the definition of a server-side
 * request forgery unless the server refuses everything that is not a public address.
 *
 * What this module guarantees for every request it makes:
 *
 * - HTTPS only, no credentials in the URL.
 * - The connection goes to a **public** address: every address the host name resolves to is
 *   checked against the special-use ranges of RFC 6890, and the socket is opened to exactly
 *   the address that was checked — a second DNS answer cannot redirect it afterwards.
 * - Redirects are not followed, anything but `200` is an error.
 * - The answer has to be JSON, and reading stops at a fixed size.
 *
 * Node 22 built-ins only (`node:https` rather than `fetch`: the latter gives no control over
 * which resolved address is connected to).
 *
 * @module server/auth/oauth/public-fetch
 */

import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import { toError } from "../../../utils/error-helpers.js";

// ============================================================================
// Special-use Addresses (RFC 6890, IANA special-purpose registries)
// ============================================================================

const SPECIAL_USE_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared address space (carrier-grade NAT, Tailscale)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local — where cloud metadata services live
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.31.196.0", 24], // AS112
  ["192.52.193.0", 24], // AMT
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["192.175.48.0", 24], // AS112
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, limited broadcast
];

const SPECIAL_USE_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["::", 127], // unspecified, loopback
  ["64:ff9b::", 96], // IPv4/IPv6 translation
  ["64:ff9b:1::", 48], // local-use translation
  ["100::", 64], // discard-only
  ["2001::", 23], // IETF protocol assignments (Teredo, ORCHID, …)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
];

const LOOPBACK_IPV4: readonly [string, number] = ["127.0.0.0", 8];
const LOOPBACK_IPV6 = "::1";

const specialUse = new net.BlockList();
for (const [prefix, bits] of SPECIAL_USE_IPV4) specialUse.addSubnet(prefix, bits, "ipv4");
for (const [prefix, bits] of SPECIAL_USE_IPV6) specialUse.addSubnet(prefix, bits, "ipv6");

const loopback = new net.BlockList();
loopback.addSubnet(LOOPBACK_IPV4[0], LOOPBACK_IPV4[1], "ipv4");
loopback.addAddress(LOOPBACK_IPV6, "ipv6");

function familyOf(address: string): "ipv4" | "ipv6" | undefined {
  const version = net.isIP(address);
  return version === 4 ? "ipv4" : version === 6 ? "ipv6" : undefined;
}

/**
 * Whether an IP address is a special-use address — anything but a public, globally routable
 * one. IPv4-mapped IPv6 addresses are judged by the IPv4 address they carry. A string that
 * is not an IP address at all counts as special-use: it must not be connected to.
 */
export function isSpecialUseAddress(address: string): boolean {
  const family = familyOf(address);
  return family === undefined || specialUse.check(address, family);
}

/** Whether an IP address is on the loopback interface. */
function isLoopbackAddress(address: string): boolean {
  const family = familyOf(address);
  return family !== undefined && loopback.check(address, family);
}

// ============================================================================
// Resolution
// ============================================================================

/** Resolves a host name to all of its addresses. */
export type ResolveHost = (hostname: string) => Promise<readonly dns.LookupAddress[]>;

const resolveWithSystemResolver: ResolveHost = (hostname) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

/** Which addresses a request may go to. */
interface AddressPolicy {
  /**
   * Also allow the loopback interface. The one relaxation the specification permits, and
   * only for a server that itself runs on loopback, for development (see
   * {@link PublicFetchOptions.allowLoopback}).
   */
  readonly allowLoopback: boolean;
}

function isAllowedAddress(address: string, policy: AddressPolicy): boolean {
  if (policy.allowLoopback && isLoopbackAddress(address)) return true;
  return !isSpecialUseAddress(address);
}

/**
 * The addresses of a host, all of which a request may go to.
 *
 * A name that resolves to several addresses is refused as soon as one of them is not
 * allowed — otherwise a name could carry one public and one internal address and leave it
 * to chance which is connected to.
 *
 * @throws When the name does not resolve, or resolves to an address that must not be reached
 */
export async function resolvePublicHost(
  hostname: string,
  policy: AddressPolicy,
  resolve: ResolveHost = resolveWithSystemResolver,
): Promise<readonly dns.LookupAddress[]> {
  const addresses = await resolve(hostname);
  if (addresses.length === 0) throw new Error(`${hostname} does not resolve to any address`);
  if (addresses.some(({ address }) => !isAllowedAddress(address, policy))) {
    throw new Error(`${hostname} resolves to an address that is not public`);
  }
  return addresses;
}

// ============================================================================
// Fetch
// ============================================================================

/** Whether a `Content-Type` is JSON, or a more specific type built on it (`application/<something>+json`). */
function isJsonContentType(contentType: string): boolean {
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return mediaType === "application/json" || (mediaType.startsWith("application/") && mediaType.endsWith("+json"));
}

const DEFAULT_TIMEOUT_MS = 5_000;

/** Options of {@link fetchPublicJson}. */
export interface PublicFetchOptions {
  /** Reading stops here; a longer answer is an error. */
  readonly maxBytes: number;
  /** Deadline for the whole request. @default 5000 */
  readonly timeoutMs?: number | undefined;
  /**
   * Also fetch from the loopback interface. For development only, and only meaningful for a
   * server that itself runs on a loopback address — the single exception the Client ID
   * Metadata Document specification allows (§8.6), which a production deployment must not use.
   *
   * @default false
   */
  readonly allowLoopback?: boolean | undefined;
  /** Replaces the system resolver (tests). The address check applies to its answers all the same. */
  readonly resolve?: ResolveHost | undefined;
  /** Additional certificate authority to trust (tests against a local TLS server). */
  readonly ca?: string | Buffer | undefined;
}

/** A fetched JSON document. */
export interface FetchedJson {
  readonly body: unknown;
  /** The `Cache-Control` header of the answer, if any — the caller decides how long to keep the document. */
  readonly cacheControl: string | undefined;
}

/** The server answered, with something other than `200`. */
export class PublicFetchHttpError extends Error {
  constructor(readonly status: number) {
    super(`answered with HTTP ${status} instead of 200`);
    this.name = "PublicFetchHttpError";
  }
}

/**
 * Fetches a JSON document from a URL that was not chosen by this server or its operator.
 *
 * @param url - An `https:` URL
 * @param options - Size limit and deadline
 * @returns The parsed document and its cache directive
 * @throws When the URL must not be fetched, or the answer is anything but a JSON document
 *   served with `200` within the limits
 */
export async function fetchPublicJson(url: string, options: PublicFetchOptions): Promise<FetchedJson> {
  const target = new URL(url);
  if (target.protocol !== "https:") throw new Error("only https URLs are fetched");
  if (target.username !== "" || target.password !== "") throw new Error("URLs with credentials are not fetched");

  const policy: AddressPolicy = { allowLoopback: options.allowLoopback === true };
  // `URL.hostname` keeps the brackets of an IPv6 literal.
  const host = target.hostname.replace(/^\[|\]$/g, "");
  // An IP literal is connected to without a lookup, so it is checked here.
  if (net.isIP(host) !== 0 && !isAllowedAddress(host, policy)) {
    throw new Error(`${host} is not a public address`);
  }

  // The lookup the socket itself performs: the address that is checked is the address that
  // is connected to. Checking first and letting the socket resolve again would leave a gap
  // in which the name can change its answer (DNS rebinding).
  const lookup: net.LookupFunction = (hostname, lookupOptions, callback) => {
    resolvePublicHost(hostname, policy, options.resolve).then(
      (addresses) => {
        const first = addresses[0];
        if (lookupOptions.all === true) callback(null, [...addresses]);
        else if (first) callback(null, first.address, first.family);
      },
      (error: unknown) => callback(toError(error), "", 4),
    );
  };

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<FetchedJson>((resolve, reject) => {
    const request = https.request(
      target,
      {
        method: "GET",
        headers: { accept: "application/json", "user-agent": "mcp-server-framework" },
        lookup,
        // An agent of its own for every request: no connection reuse — each request
        // resolves and checks its own address — and no proxy from the environment, which
        // only the global agent picks up. A proxy would resolve the name itself, and the
        // check above would be applied to the proxy's address instead of the target's.
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        ...(options.ca !== undefined && { ca: options.ca }),
      },
      (response) => {
        // Redirects are not followed: a 3xx is simply not the `200` that is required.
        if (response.statusCode !== 200) {
          response.resume();
          reject(new PublicFetchHttpError(response.statusCode ?? 0));
          return;
        }
        const contentType = response.headers["content-type"] ?? "";
        if (!isJsonContentType(contentType)) {
          response.resume();
          reject(new Error(`is not served as JSON (Content-Type: ${contentType || "none"})`));
          return;
        }

        // Settling the promise first makes the outcome certain: the connection is torn down
        // afterwards, and whatever events that still produces find the promise settled.
        const tooLarge = (): void => {
          reject(new Error(`is larger than ${options.maxBytes} bytes`));
          request.destroy();
        };
        if (Number(response.headers["content-length"]) > options.maxBytes) {
          tooLarge();
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) {
            tooLarge();
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            const cacheControl = response.headers["cache-control"];
            resolve({ body: JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown, cacheControl });
          } catch {
            reject(new Error("is not valid JSON"));
          }
        });
      },
    );
    request.on("error", (error: Error) => {
      // The deadline is an abort signal; "The operation was aborted" tells an operator nothing.
      reject(
        error.name === "AbortError"
          ? Object.assign(new Error(`did not answer within ${timeoutMs / 1000} s`), { code: "ETIMEDOUT" })
          : error,
      );
    });
    request.end();
  });
}
