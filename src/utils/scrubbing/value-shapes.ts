/**
 * Secrets Recognised by Their Shape
 *
 * Some secrets need no key to be recognised: a JWT, an `Authorization` scheme with its token, an
 * AWS access key id, credentials inside a URL, a private key block. Their shape survives escaping,
 * so these passes work on any representation of a text, and the scrubber runs them on every
 * decoded level as well.
 *
 * @module utils/scrubbing/value-shapes
 */

/** The mask every scrubbing pass writes in place of a secret. */
export const REDACTED_VALUE = "**********";

/** Receives each secret a pass masked, so other representations of the same data can be purged. */
export type ReportLiteral = (literal: string) => void;

/** JWTs: three base64url segments, the first one a JSON header (`eyJ…`). */
const JWT_REGEX = /\beyJ[a-zA-Z0-9-_]+\.[a-zA-Z0-9-_]+\.[a-zA-Z0-9-_]+/g;

/**
 * `Bearer <token>` on one line; the scheme word is kept. A token (RFC 6750 `b64token`) never starts
 * with `=`, which is padding only — so `bearer = "…"`, a key named bearer, is not read as one.
 */
const BEARER_REGEX = /\b(Bearer[ \t]+)([A-Za-z0-9._~+\-/]+=*)/gi;

/** `Basic <base64>` on one line; the scheme word is kept. Shorter than 8 characters is too likely a word. */
const BASIC_AUTH_REGEX = /\b(Basic[ \t]+)([A-Za-z0-9+/]{8,}={0,2})/gi;

/** AWS access key ids: `AKIA` and 16 upper-case alphanumerics. */
const AWS_KEY_REGEX = /AKIA[0-9A-Z]{16}/g;

/** The BEGIN line of a private key block (PEM, OpenSSH, PGP). Certificates and public keys do not match. */
const PRIVATE_KEY_BEGIN = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g;

/**
 * Mask every secret recognised by its shape.
 *
 * @param text - Any text, decoded or still escaped
 * @param report - Called with each masked secret
 * @returns The text with the secrets masked, or `text` itself when nothing matched
 */
export function maskValueShapes(text: string, report: ReportLiteral): string {
  let out = maskPrivateKeys(text, report);
  out = out.replace(JWT_REGEX, (match: string) => {
    report(match);
    return REDACTED_VALUE;
  });
  out = out.replace(BEARER_REGEX, (_match: string, head: string, token: string) => {
    report(token);
    return `${head}${REDACTED_VALUE}`;
  });
  out = out.replace(BASIC_AUTH_REGEX, (_match: string, head: string, token: string) => {
    report(token);
    return `${head}${REDACTED_VALUE}`;
  });
  out = out.replace(AWS_KEY_REGEX, (match: string) => {
    report(match);
    return REDACTED_VALUE;
  });
  return scrubUrlCredentials(out, report);
}

/**
 * Mask the body of each private key block and keep its BEGIN and END lines, so a reader still sees
 * what was there. A block without its END line, as in output cut off by a length limit, is masked to
 * the end of the text.
 *
 * One forward pass: the search for an END line starts where its BEGIN line ends, and the next BEGIN
 * is searched after that END. When an END line is missing, everything after is masked and the pass
 * stops, so the cost stays linear however many BEGIN lines a text repeats.
 */
function maskPrivateKeys(text: string, report: ReportLiteral): string {
  if (!text.includes("PRIVATE KEY")) return text;
  let out = "";
  let copied = 0;
  let resumeAt = 0;
  for (const match of text.matchAll(PRIVATE_KEY_BEGIN)) {
    // A BEGIN line inside a block already handled is part of that block's body.
    if (match.index < resumeAt) continue;
    const bodyStart = match.index + match[0].length;
    const endLine = `-----END ${match[1] ?? ""}-----`;
    const endAt = text.indexOf(endLine, bodyStart);
    const [from, to] = trimBody(text, bodyStart, endAt === -1 ? text.length : endAt);
    const body = text.slice(from, to);
    if (body.length > 0 && body !== REDACTED_VALUE) {
      report(body);
      out += `${text.slice(copied, from)}${REDACTED_VALUE}`;
      copied = to;
    }
    if (endAt === -1) break;
    resumeAt = endAt + endLine.length;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/** Narrow a block body to its content: skip whitespace on both ends, raw or escaped (`\n`, `\r`, `\t`). */
function trimBody(text: string, from: number, to: number): [number, number] {
  for (;;) {
    if (from < to && /\s/.test(text[from] ?? "")) {
      from++;
      continue;
    }
    // An escaped line break at any escaping depth: `\n`, `\\n`, `\\\\n` …
    let letter = from;
    while (letter < to && text[letter] === "\\") letter++;
    if (letter === from || letter >= to || !"nrt".includes(text[letter] ?? "")) break;
    from = letter + 1;
  }
  for (;;) {
    if (to > from && /\s/.test(text[to - 1] ?? "")) {
      to--;
      continue;
    }
    let slashes = to - 1;
    while (slashes - 1 >= from && text[slashes - 1] === "\\") slashes--;
    if (slashes === to - 1 || !"nrt".includes(text[to - 1] ?? "")) break;
    to = slashes;
  }
  return [from, to];
}

/**
 * Mask URL credentials: `scheme://user:pass@host` (the user may be empty, and the password may
 * contain `@`, so it runs to the last `@` of the token), IPv6 `scheme://[::1]:pass@host`, and
 * `scheme://token@host`. A token ends at whitespace or a quote.
 *
 * A scan rather than a regex: a pattern that looks ahead for `@` restarts at every `://`, which
 * takes minutes on hostile input such as `://a:` repeated, and this runs on every log line.
 * Each token is walked once, which gives its end and its last `@`, and every search stays inside
 * the token, so the scan is linear however many URLs a text holds.
 */
function scrubUrlCredentials(text: string, report: ReportLiteral): string {
  let out = "";
  let copied = 0;
  let searchFrom = 0;
  let tokenEnd = -1;
  let lastAt = -1;

  for (;;) {
    const scheme = text.indexOf("://", searchFrom);
    if (scheme === -1) return copied === 0 ? text : out + text.slice(copied);
    const start = scheme + 3;

    if (start >= tokenEnd) {
      // One walk to the end of the token notes its last `@` on the way. Searching back from the
      // end instead would cross every token before it, once per URL.
      tokenEnd = start;
      lastAt = -1;
      while (tokenEnd < text.length && !/[\s"']/.test(text[tokenEnd] as string)) {
        if (text[tokenEnd] === "@") lastAt = tokenEnd;
        tokenEnd++;
      }
    }
    // No credentials anywhere in the rest of this token, nested URLs included.
    if (lastAt < start) {
      searchFrom = tokenEnd;
      continue;
    }

    // Where the user part ends: `[...]` is an IPv6 host, otherwise the first `:`, `/` or `@`.
    let cursor = start;
    if (text[cursor] === "[") {
      // An IPv6 host closes inside its token; a `]` further on belongs to other text.
      let close = cursor;
      while (close < tokenEnd && text[close] !== "]") close++;
      cursor = close < tokenEnd ? close + 1 : tokenEnd;
    }
    while (cursor < tokenEnd && !":/@".includes(text[cursor] as string)) cursor++;

    if (text[cursor] === "@") {
      const user = text.slice(start, cursor);
      if (user !== REDACTED_VALUE) report(user);
      out += `${text.slice(copied, start)}${REDACTED_VALUE}`;
      copied = cursor;
      searchFrom = cursor;
    } else if (text[cursor] === ":") {
      const credential = text.slice(cursor + 1, lastAt);
      if (credential !== REDACTED_VALUE) report(credential);
      out += `${text.slice(copied, cursor + 1)}${REDACTED_VALUE}`;
      copied = lastAt;
      searchFrom = lastAt;
    } else {
      // A path before any credential: only a URL nested further on can still have one.
      searchFrom = cursor;
    }
  }
}
