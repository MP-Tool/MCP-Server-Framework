/**
 * Text Scanner
 *
 * Reads a text the way the formats inside it do, to find the values of sensitive keys and mask
 * them:
 *
 * - **Keys**: a bare identifier (`password`, `DB_PASSWORD`, `x-api-key`, `params[token]`) or a
 *   quoted string (`"password"`, `'x-api-key'`, `\"password\"` in escaped JSON), followed by `=`,
 *   `:`, `=>` or `:=`. Whether a key is sensitive is the caller's decision — the same one it makes
 *   for object keys — so a key is judged alike in every representation.
 * - **Values**: a quoted string to its closing quote (escape-aware, may span lines), triple quotes
 *   to their close, an escaped-quoted string (`\"…\"`), a container to its matching bracket, a YAML
 *   block below its key, a number, or an unquoted run to the end of the line. Where a value ends is
 *   sometimes ambiguous; then the mask runs to the end of the line or block, because over-redacting
 *   costs less than leaking.
 * - **Literals**: every other string literal goes back to the caller as a text of its own (a JSON
 *   string decoded first), so a secret is found however often it was escaped. The content of a
 *   Markdown fence is handled the same way.
 *
 * The mask keeps documents valid: delimiters stay, a mask after `:` is quoted (a bare `**********`
 * is a YAML alias), a masked number becomes a quoted mask, and booleans and null stay.
 *
 * One left-to-right pass. Every forward search consumes what it scans, so the cost is linear in the
 * length of the text at each decoding level.
 *
 * @module utils/scrubbing/text-scan
 */

import { REDACTED_VALUE } from "./value-shapes.js";

/** The quote a masked scalar is wrapped in, chosen so it cannot close an enclosing literal. */
export type MarkerQuote = '"' | "'";

/** Formats a fence can declare for its content. */
export type DocumentFormat = "json" | "toml";

/** What the scanner tells the caller about a literal or fence it hands back. */
export interface NestedHint {
  /** The format a fence declared (```json, ```toml). */
  readonly format?: DocumentFormat | undefined;
  /** The quote for masked scalars inside the content. */
  readonly markerQuote: MarkerQuote;
}

/** The caller's side of a scan. */
export interface ScanContext {
  /** Whether a key names a secret — the same decision the caller makes for object keys. */
  readonly isSecretKey: (key: string) => boolean;
  /** Whether a number under this key is metadata about a secret (`token_count`) rather than one. */
  readonly isMetadataKey: (key: string) => boolean;
  /** Scrub the content of a literal or fence as a text of its own; return it unchanged when nothing was masked. */
  readonly nested: (content: string, hint: NestedHint) => string;
  /** Receives every masked value, so other representations of the same data can be purged. */
  readonly report: (literal: string) => void;
  /** The quote for masked scalars at this level. */
  readonly markerQuote: MarkerQuote;
  /** Past the decoding depth: literals are scanned in place instead of decoded, fences are plain text. */
  readonly raw: boolean;
}

/**
 * Mask the values of sensitive keys in `text` and hand every literal and fence back to the caller.
 *
 * @returns The scanned text, or `text` itself when nothing was masked
 */
export function scanText(text: string, ctx: ScanContext): string {
  return new TextScanner(text, ctx).scan();
}

// ── characters ──────────────────────────────────────────────────────────────

const TAB = 9;
const LF = 10;
const CR = 13;
const SPACE = 32;
const DQUOTE = 34;
const NUMBER_SIGN = 35;
const AMP = 38;
const SQUOTE = 39;
const LPAREN = 40;
const RPAREN = 41;
const COMMA = 44;
const DASH = 45;
const SLASH = 47;
const COLON = 58;
const SEMI = 59;
const EQUALS = 61;
const GT = 62;
const QUESTION = 63;
const LBRACKET = 91;
const BACKSLASH = 92;
const RBRACKET = 93;
const BACKTICK = 96;
const LBRACE = 123;
const PIPE = 124;
const RBRACE = 125;
const TILDE = 126;

/** Letters, digits and `_`: what a key starts with, and what a key may not follow. */
function isWordChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

/** What a bare key is made of: word characters plus `.` and `-` (`app.secret`, `x-api-key`). */
function isKeyChar(c: number): boolean {
  return isWordChar(c) || c === 46 || c === DASH;
}

function isBlank(c: number): boolean {
  return c === SPACE || c === TAB;
}

function isSpace(c: number): boolean {
  return c === SPACE || c === TAB || c === LF || c === CR || c === 11 || c === 12;
}

/** What may follow a closing quote: the end, whitespace, or a delimiter of the surrounding format. */
function isTerminator(c: number): boolean {
  return (
    Number.isNaN(c) ||
    isSpace(c) ||
    c === COMMA ||
    c === SEMI ||
    c === RPAREN ||
    c === RBRACE ||
    c === RBRACKET ||
    c === NUMBER_SIGN
  );
}

// ── value shapes the grammar recognises ─────────────────────────────────────

/** An `Authorization` scheme word: kept, so a reader still sees which scheme was used. */
const SCHEME = /^(?:Bearer|Basic|Token|Digest|Negotiate|Bot)[ \t]+/i;

/** Booleans and null: never a secret. */
const CONSTANT_SCALAR = /^(?:true|false|null|~)/i;

/** How far a scalar or scheme word can reach; a bounded slice keeps the regexes off the rest of the text. */
const SCALAR_LOOKAHEAD = 64;

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

/** Index after the digits (and `_` separators, as TOML allows them) from `at`. */
function skipDigits(text: string, at: number, separators: boolean): number {
  let end = at;
  while (isDigit(text.charCodeAt(end)) || (separators && text.charCodeAt(end) === 95)) end++;
  return end;
}

/** Length of a date or date-time at the start of `text` (TOML and YAML write them bare), or 0. */
function dateLength(text: string): number {
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return 0;
  let end = 10;
  if (!/^[Tt ]\d{2}:\d{2}/.test(text.slice(end, end + 6))) return end;
  end += 6;
  if (/^:\d{2}/.test(text.slice(end, end + 3))) end += 3;
  if (text[end] === "." && isDigit(text.charCodeAt(end + 1))) end = skipDigits(text, end + 1, false);
  if (text[end] === "Z" || text[end] === "z") end += 1;
  else if (/^[+-]\d{2}:\d{2}/.test(text.slice(end, end + 6))) end += 6;
  return end;
}

/** Length of a number at the start of `text` (sign, digits, fraction, exponent), or 0. */
function numberLength(text: string): number {
  let end = text[0] === "-" ? 1 : 0;
  if (!isDigit(text.charCodeAt(end))) return 0;
  end = skipDigits(text, end, true);
  if (text[end] === "." && isDigit(text.charCodeAt(end + 1))) end = skipDigits(text, end + 1, true);
  if (text[end] === "e" || text[end] === "E") {
    const sign = text[end + 1] === "+" || text[end + 1] === "-" ? 1 : 0;
    if (isDigit(text.charCodeAt(end + 1 + sign))) end = skipDigits(text, end + 1 + sign, false);
  }
  return end;
}

/**
 * The scalar `ahead` starts with, if it is not text: its length, and whether it is a constant
 * (boolean or null) rather than a date or number.
 */
function scalarAt(ahead: string): { readonly length: number; readonly constant: boolean } | undefined {
  const constant = CONSTANT_SCALAR.exec(ahead);
  if (constant !== null) return { length: constant[0].length, constant: true };
  const length = dateLength(ahead) || numberLength(ahead);
  return length > 0 ? { length, constant: false } : undefined;
}

/** A YAML value that continues on the lines below its key. */
type BlockKind = "mapping" | "scalar" | "comment";

interface ValueSpec {
  readonly key: string;
  /** `equals` for `=`, `=>` and `:=`; `colon` for `:`, after which a mask is quoted. */
  readonly separator: "equals" | "colon";
  /** The quote around the key (`"`, `'`, `\"`), which a quoted mask reuses. */
  readonly keyQuote: string | undefined;
  /** The key is a query or fragment parameter, so its value ends at `&` or `#`. */
  readonly inUrl: boolean;
  /** Where the key starts, for the column a YAML block must be indented past. */
  readonly keyStart: number;
}

/** The decoded content of a JSON string literal, or `undefined` when `token` is none. */
function parseJsonString(token: string): string | undefined {
  try {
    const value: unknown = JSON.parse(token);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The key a quoted token names: JSON-decoded for a double-quoted one, raw otherwise. */
function decodeQuoted(token: string, quote: string, delimiterLength: number): string {
  if (quote === '"' && delimiterLength === 1) return parseJsonString(token) ?? token.slice(1, -1);
  return token.slice(delimiterLength, -delimiterLength);
}

/** The delimiter of an escaped-quoted value (`\"`, `\\\"`, `\'`) starting at `at`, if one does. */
function escapedQuoteAt(text: string, at: number): string | undefined {
  let end = at;
  while (text.charCodeAt(end) === BACKSLASH) end++;
  const quote = text.charCodeAt(end);
  return end > at && (quote === DQUOTE || quote === SQUOTE) ? text.slice(at, end + 1) : undefined;
}

/** A fence's declared format, from its info string. */
function fenceFormat(info: string): DocumentFormat | undefined {
  const language = info.split(/\s/, 1)[0]?.toLowerCase();
  if (language === "json" || language === "jsonc" || language === "json5") return "json";
  return language === "toml" ? "toml" : undefined;
}

/** The scalars inside a masked container, so other representations of them can be purged. */
function containerLeaves(container: string): string[] {
  try {
    const leaves: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string" || typeof value === "number") leaves.push(String(value));
      else if (value !== null && typeof value === "object") for (const child of Object.values(value)) walk(child);
    };
    walk(JSON.parse(container));
    return leaves;
  } catch {
    return container
      .split(/[[\]{},\n]/)
      .map((part) => {
        const pair = /^\s*[^:=]*?\s*[:=]\s+(.*)$/.exec(part);
        return (pair?.[1] ?? part).trim().replace(/^(["'])(.*)\1$/, "$2");
      })
      .filter((leaf) => leaf.length > 0);
  }
}

/** Whether the line `[from, to)` closes a fence of `run` × `fenceChar`. */
function isFenceClose(text: string, from: number, to: number, fenceChar: string, run: number): boolean {
  let at = from;
  while (at < to && at - from < 4 && text.charCodeAt(at) === SPACE) at++;
  if (at - from > 3) return false;
  let count = 0;
  while (at < to && text[at] === fenceChar) {
    at++;
    count++;
  }
  if (count < run) return false;
  while (at < to && isSpace(text.charCodeAt(at))) at++;
  return at === to;
}

class TextScanner {
  /** Output built so far, up to `copied` in the input. */
  private out = "";
  private copied = 0;
  /** The line end last looked up, valid for every position from `lineFrom` up to it. */
  private lineFrom = -1;
  private knownLineEnd = -1;
  /** The line start last looked up, valid for every position of that line up to `startValidTo`. */
  private knownLineStart = 0;
  private startValidTo = -1;

  constructor(
    private readonly text: string,
    private readonly ctx: ScanContext,
  ) {}

  public scan(): string {
    const { text, ctx } = this;
    let at = 0;
    while (at < text.length) {
      const c = text.charCodeAt(at);
      if (c === BACKSLASH) {
        // An escaped quote or backslash is a pair, never a delimiter; any other backslash is a boundary.
        const next = text.charCodeAt(at + 1);
        at += next === DQUOTE || next === SQUOTE || next === BACKTICK || next === BACKSLASH ? 2 : 1;
      } else if (!ctx.raw && (c === BACKTICK || c === TILDE) && this.opensFence(at)) {
        at = this.fence(at);
      } else if (c === DQUOTE || ((c === SQUOTE || c === BACKTICK) && this.opensQuote(at))) {
        at = this.quoted(at);
      } else if (isWordChar(c) && this.startsKey(at)) {
        at = this.bareKey(at);
      } else {
        at++;
      }
    }
    return this.copied === 0 ? text : this.out + text.slice(this.copied);
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private code(at: number): number {
    return this.text.charCodeAt(at);
  }

  private replace(from: number, to: number, replacement: string): void {
    this.out += this.text.slice(this.copied, from) + replacement;
    this.copied = to;
  }

  /** Replace `[from, to)` with `replacement` and report what was there, unless it is already the mask. */
  private mask(from: number, to: number, replacement: string, literal?: string): void {
    if (to <= from) return;
    const original = this.text.slice(from, to);
    if (original === REDACTED_VALUE) return;
    this.ctx.report(literal ?? original);
    this.replace(from, to, replacement);
  }

  /** The end of the line containing `from`. Cached, so many keys on one long line stay linear. */
  private lineEnd(from: number): number {
    if (from >= this.lineFrom && from <= this.knownLineEnd) return this.knownLineEnd;
    const at = this.text.indexOf("\n", from);
    this.lineFrom = from;
    this.knownLineEnd = at === -1 ? this.text.length : at;
    return this.knownLineEnd;
  }

  /** The start of the line containing `at`. Cached like {@link lineEnd}, for the same reason. */
  private lineStart(at: number): number {
    if (at < this.knownLineStart || at > this.startValidTo) {
      this.knownLineStart = this.text.lastIndexOf("\n", at - 1) + 1;
      this.startValidTo = this.lineEnd(at);
    }
    return this.knownLineStart;
  }

  /** The mask for a value that must stay a quoted scalar. */
  private quotedMask(spec: ValueSpec): string {
    const quote = spec.keyQuote ?? this.ctx.markerQuote;
    return `${quote}${REDACTED_VALUE}${quote}`;
  }

  /** A `'` or backtick after a word character is an apostrophe or a closing quote, not an opening one. */
  private opensQuote(at: number): boolean {
    if (at === 0) return true;
    const prev = this.code(at - 1);
    return (
      isSpace(prev) ||
      prev === EQUALS ||
      prev === COLON ||
      prev === LPAREN ||
      prev === LBRACKET ||
      prev === LBRACE ||
      prev === COMMA ||
      prev === SEMI
    );
  }

  /** A key starts where a word does, but not inside a URL path (`https://token:secret@host`). */
  private startsKey(at: number): boolean {
    if (at === 0) return true;
    const prev = this.code(at - 1);
    return !isWordChar(prev) && prev !== SLASH;
  }

  /** The closing quote on the same line, escape-aware, or -1. */
  private closeOnLine(from: number, quote: number): number {
    for (let at = from; at < this.text.length; at++) {
      const c = this.code(at);
      if (c === BACKSLASH) at++;
      else if (c === quote) return at;
      else if (c === LF) return -1;
    }
    return -1;
  }

  /** `=`, `=>`, `:=` or `:` after optional blanks — not `==`, `=~`, `::` or `://`. */
  private separatorAt(at: number): { kind: "equals" | "colon"; valueStart: number } | undefined {
    let sep = at;
    while (isBlank(this.code(sep))) sep++;
    const c = this.code(sep);
    const next = this.code(sep + 1);
    let kind: "equals" | "colon";
    let length = 1;
    if (c === EQUALS) {
      if (next === EQUALS || next === TILDE) return undefined;
      kind = "equals";
      if (next === GT) length = 2;
    } else if (c === COLON) {
      if (next === COLON || (next === SLASH && this.code(sep + 2) === SLASH)) return undefined;
      kind = next === EQUALS ? "equals" : "colon";
      if (next === EQUALS) length = 2;
    } else {
      return undefined;
    }
    let valueStart = sep + length;
    while (isBlank(this.code(valueStart))) valueStart++;
    return { kind, valueStart };
  }

  // ── tokens ────────────────────────────────────────────────────────────────

  /** A quoted string: a key when a separator follows, otherwise a literal handed back to the caller. */
  private quoted(at: number): number {
    const { text } = this;
    const quote = text[at] as string;
    const triple = quote !== "`" && text.startsWith(quote.repeat(3), at);
    const delimiter = triple ? quote.repeat(3) : quote;
    const close = triple ? text.indexOf(delimiter, at + 3) : this.closeOnLine(at + 1, quote.charCodeAt(0));
    if (close === -1) return at + 1;
    const end = close + delimiter.length;

    const separator = this.separatorAt(end);
    if (separator !== undefined) {
      const key = decodeQuoted(text.slice(at, end), quote, delimiter.length);
      if (!this.ctx.isSecretKey(key)) return separator.valueStart;
      return this.value(separator.valueStart, {
        key,
        separator: separator.kind,
        keyQuote: quote,
        inUrl: false,
        keyStart: at,
      });
    }
    if (this.ctx.raw) return at + 1;
    this.literal(at, close, delimiter, quote);
    return end;
  }

  /** Hand a literal's content back as a text of its own: JSON-decoded when it is a JSON string. */
  private literal(open: number, close: number, delimiter: string, quote: string): void {
    const { text } = this;
    const contentStart = open + delimiter.length;
    if (close <= contentStart) return;
    if (delimiter === '"') {
      const decoded = parseJsonString(text.slice(open, close + 1));
      if (decoded !== undefined) {
        const scrubbed = this.ctx.nested(decoded, { markerQuote: '"' });
        if (scrubbed !== decoded) this.replace(open, close + 1, JSON.stringify(scrubbed));
        return;
      }
    }
    // Raw content keeps its own escaping. Inside double quotes a mask is quoted with ', or it would
    // close the literal.
    const content = text.slice(contentStart, close);
    const scrubbed = this.ctx.nested(content, { markerQuote: quote === '"' ? "'" : '"' });
    if (scrubbed !== content) this.replace(contentStart, close, scrubbed);
  }

  /** A bare key (`password`, `x-api-key`, `params[token]`) and, when it is sensitive, its value. */
  private bareKey(at: number): number {
    const { text } = this;
    let end = at + 1;
    while (end < text.length && isKeyChar(this.code(end))) end++;
    while (this.code(end) === LBRACKET) {
      let close = end + 1;
      while (close < text.length && this.code(close) !== RBRACKET && !isSpace(this.code(close))) close++;
      if (this.code(close) !== RBRACKET) break;
      end = close + 1;
    }
    const key = text.slice(at, end);

    // The closing quote of a key whose opening quote was escaped (`\"password\":` in escaped
    // JSON) or followed a word (`a'key': …`).
    let afterKey = end;
    let keyQuote: string | undefined;
    let quoteAt = end;
    while (this.code(quoteAt) === BACKSLASH) quoteAt++;
    const quote = this.code(quoteAt);
    if (quote === DQUOTE || quote === SQUOTE || quote === BACKTICK) {
      keyQuote = text.slice(end, quoteAt + 1);
      afterKey = quoteAt + 1;
    }

    const separator = this.separatorAt(afterKey);
    if (separator === undefined) return end;
    if (!this.ctx.isSecretKey(key)) return separator.valueStart;
    const before = at > 0 ? this.code(at - 1) : NaN;
    return this.value(separator.valueStart, {
      key,
      separator: separator.kind,
      keyQuote,
      inUrl: before === QUESTION || before === AMP || before === NUMBER_SIGN,
      keyStart: at,
    });
  }

  // ── values ────────────────────────────────────────────────────────────────

  /** Mask the value of a sensitive key starting at `at`; return where scanning continues. */
  private value(at: number, spec: ValueSpec): number {
    const { text } = this;
    if (spec.inUrl) return this.urlValue(at);

    const c = this.code(at);
    if ((c === DQUOTE || c === SQUOTE) && text.startsWith((text[at] as string).repeat(3), at)) {
      return this.tripleValue(at, (text[at] as string).repeat(3));
    }
    if (c === DQUOTE || c === SQUOTE) return this.quotedValue(at, c);
    if (c === BACKSLASH) {
      const delimiter = escapedQuoteAt(text, at);
      if (delimiter !== undefined) return this.escapedValue(at, delimiter);
    }
    if (c === BACKTICK) {
      const close = text.indexOf("`", at + 1);
      if (close !== -1 && close < this.lineEnd(at)) {
        this.mask(at + 1, close, REDACTED_VALUE);
        return close + 1;
      }
    }
    if (c === LBRACE || c === LBRACKET) return this.containerValue(at, spec);

    const ahead = text.slice(at, at + SCALAR_LOOKAHEAD);
    const scheme = SCHEME.exec(ahead);
    if (scheme !== null) return this.unquotedValue(at + scheme[0].length, spec, true);

    const scalar = scalarAt(ahead);
    if (scalar !== undefined && isTerminator(this.code(at + scalar.length))) {
      const end = at + scalar.length;
      // Booleans and null hold no secret; a number under a metadata key (`token_count`) is none either.
      if (!scalar.constant && !this.ctx.isMetadataKey(spec.key)) this.mask(at, end, this.quotedMask(spec));
      return end;
    }

    if (spec.separator === "colon") {
      const kind = this.blockStart(at);
      if (kind !== undefined) {
        const end = this.yamlBlock(at, spec, kind);
        if (end !== undefined) return end;
      }
    }
    return this.unquotedValue(at, spec, spec.separator === "equals");
  }

  /** A query or fragment parameter value: up to `&`, `#`, whitespace or a quote. */
  private urlValue(at: number): number {
    let end = at;
    while (end < this.text.length) {
      const c = this.code(end);
      if (c === AMP || c === NUMBER_SIGN || c === DQUOTE || c === SQUOTE || isSpace(c)) break;
      end++;
    }
    this.mask(at, end, REDACTED_VALUE);
    return end;
  }

  /** `"""…"""` / `'''…'''`: to the closing delimiter, or to the end when it never comes. */
  private tripleValue(at: number, delimiter: string): number {
    const close = this.text.indexOf(delimiter, at + 3);
    this.mask(at + 3, close === -1 ? this.text.length : close, REDACTED_VALUE);
    return close === -1 ? this.text.length : close + 3;
  }

  /**
   * `"…"` / `'…'`: to the first unescaped matching quote that a terminator follows, so an apostrophe
   * inside (`'it's'`) does not end it. May span lines, as dotenv values do; without a close, to the end.
   */
  private quotedValue(at: number, quote: number): number {
    const { text } = this;
    let close = -1;
    for (let scan = at + 1; scan < text.length; scan++) {
      const c = this.code(scan);
      if (c === BACKSLASH) scan++;
      else if (c === quote && isTerminator(this.code(scan + 1))) {
        close = scan;
        break;
      }
    }
    const contentEnd = close === -1 ? text.length : close;
    const content = text.slice(at + 1, contentEnd);
    const literal = quote === DQUOTE ? (parseJsonString(`"${content}"`) ?? content) : content;
    this.mask(at + 1, contentEnd, REDACTED_VALUE, literal);
    return close === -1 ? text.length : close + 1;
  }

  /** `\"…\"` (any number of backslashes): to the same delimiter that a terminator follows. */
  private escapedValue(at: number, delimiter: string): number {
    const { text } = this;
    const contentStart = at + delimiter.length;
    let close = -1;
    for (let from = contentStart; ;) {
      const found = text.indexOf(delimiter, from);
      if (found === -1) break;
      if (this.code(found - 1) !== BACKSLASH && isTerminator(this.code(found + delimiter.length))) {
        close = found;
        break;
      }
      from = found + 1;
    }
    this.mask(contentStart, close === -1 ? text.length : close, REDACTED_VALUE);
    return close === -1 ? text.length : close + delimiter.length;
  }

  /** `{…}` / `[…]`: to the matching bracket, strings skipped; replaced by one quoted mask. */
  private containerValue(at: number, spec: ValueSpec): number {
    const { text } = this;
    let depth = 0;
    let end = text.length;
    for (let scan = at; scan < text.length; scan++) {
      const c = this.code(scan);
      if (c === BACKSLASH) {
        scan++;
      } else if (c === DQUOTE || c === SQUOTE) {
        const close = this.closeOnLine(scan + 1, c);
        if (close !== -1) scan = close;
      } else if (c === LBRACE || c === LBRACKET) {
        depth++;
      } else if ((c === RBRACE || c === RBRACKET) && --depth === 0) {
        end = scan + 1;
        break;
      }
    }
    for (const leaf of containerLeaves(text.slice(at, end))) this.ctx.report(leaf);
    this.replace(at, end, this.quotedMask(spec));
    return end;
  }

  /** An unquoted value: to the end of the line, but not into a following `key=` or `key: ` pair. */
  private unquotedValue(at: number, spec: ValueSpec, bare: boolean): number {
    const eol = this.lineEnd(at);
    let end = eol;
    for (let scan = at; scan < eol;) {
      if (!isBlank(this.code(scan))) {
        scan++;
        continue;
      }
      let word = scan;
      while (word < eol && isBlank(this.code(word))) word++;
      if (word < eol && isWordChar(this.code(word))) {
        let wordEnd = word + 1;
        while (wordEnd < eol && isKeyChar(this.code(wordEnd))) wordEnd++;
        if (this.startsPair(wordEnd, eol)) {
          end = scan;
          break;
        }
        scan = wordEnd;
      } else {
        scan = word;
      }
    }
    let stop = end;
    while (stop > at && isSpace(this.code(stop - 1))) stop--;
    const value = this.text.slice(at, stop);
    if (value.length === 0 || value === REDACTED_VALUE) return end;
    this.mask(at, stop, bare ? REDACTED_VALUE : this.quotedMask(spec));
    // Where an unquoted value ends is a guess, so both readings are secrets elsewhere: the whole
    // run, and its first word (`token=abc please` holds `abc`).
    const firstWord = value.split(/[ \t]/, 1)[0] ?? "";
    if (firstWord !== value) this.ctx.report(firstWord);
    return end;
  }

  /** `=`, `=>`, `:=`, or `:` followed by whitespace: a logfmt or YAML pair starts here. */
  private startsPair(at: number, eol: number): boolean {
    const c = this.code(at);
    const next = this.code(at + 1);
    if (c === EQUALS) return next !== EQUALS;
    if (c === COLON) return next === EQUALS || at + 1 >= eol || isSpace(next);
    return false;
  }

  // ── YAML blocks ───────────────────────────────────────────────────────────

  /** Whether the rest of the line after `key:` opens a block: nothing, a block indicator, or a comment. */
  private blockStart(at: number): BlockKind | undefined {
    let scan = at;
    while (isBlank(this.code(scan))) scan++;
    const c = this.code(scan);
    if (scan >= this.text.length || c === LF || (c === CR && this.code(scan + 1) === LF)) return "mapping";
    if (c === NUMBER_SIGN) return "comment";
    if (c === PIPE || c === GT) {
      scan++;
      while (this.code(scan) === 43 || this.code(scan) === DASH || (this.code(scan) >= 48 && this.code(scan) <= 57))
        scan++;
      while (isBlank(this.code(scan))) scan++;
      const end = this.code(scan);
      if (scan >= this.text.length || end === LF || end === CR || end === NUMBER_SIGN) return "scalar";
    }
    return undefined;
  }

  /**
   * Mask the block below a sensitive `key:` — every scalar of a mapping or sequence (keys kept, as
   * the object path keeps them), or every line of a block scalar. The block is the lines indented
   * past the key, plus sequence items at the key's own column.
   *
   * @returns Where scanning continues, or `undefined` for a comment with no block below it
   */
  private yamlBlock(at: number, spec: ValueSpec, kind: BlockKind): number | undefined {
    const { text } = this;
    const keyColumn = spec.keyStart - this.lineStart(spec.keyStart);
    const firstLineEnd = this.lineEnd(at);
    let lineStart = firstLineEnd + 1;
    let blockEnd = -1;
    while (lineStart < text.length) {
      const lineEnd = this.lineEnd(lineStart);
      let indent = lineStart;
      while (indent < lineEnd && isBlank(this.code(indent))) indent++;
      const blank = indent >= lineEnd || (this.code(indent) === CR && indent + 1 >= lineEnd);
      if (!blank) {
        const column = indent - lineStart;
        const item = this.code(indent) === DASH && (indent + 1 >= lineEnd || isSpace(this.code(indent + 1)));
        if (column < keyColumn || (column === keyColumn && (kind === "scalar" || !item))) break;
        if (kind === "scalar") this.maskLine(indent, lineEnd);
        else this.maskEntry(indent, lineEnd, spec);
        blockEnd = lineEnd;
      }
      lineStart = lineEnd + 1;
    }
    if (blockEnd === -1) return kind === "comment" ? undefined : firstLineEnd;
    return blockEnd;
  }

  /** One line of a block scalar: all of it is the secret. */
  private maskLine(from: number, lineEnd: number): void {
    let stop = lineEnd;
    while (stop > from && isSpace(this.code(stop - 1))) stop--;
    this.mask(from, stop, REDACTED_VALUE);
  }

  /** One line of a mapping or sequence under a sensitive key: keep its key, mask its scalar. */
  private maskEntry(from: number, lineEnd: number, spec: ValueSpec): void {
    let at = from;
    while (this.code(at) === DASH && (at + 1 >= lineEnd || isBlank(this.code(at + 1)))) {
      at++;
      while (at < lineEnd && isBlank(this.code(at))) at++;
    }
    if (at >= lineEnd) return;
    const entry = this.entryKeyAt(at, lineEnd);
    if (entry === undefined) {
      this.maskScalar(at, lineEnd, spec.key);
    } else if (entry.valueStart < lineEnd) {
      this.maskScalar(entry.valueStart, lineEnd, entry.key);
    }
  }

  /** `key:` (bare or quoted) followed by whitespace or the end of the line. */
  private entryKeyAt(at: number, lineEnd: number): { key: string; valueStart: number } | undefined {
    const { text } = this;
    const c = this.code(at);
    let key: string;
    let keyEnd: number;
    if (c === DQUOTE || c === SQUOTE) {
      const close = this.closeOnLine(at + 1, c);
      if (close === -1 || close >= lineEnd) return undefined;
      key = decodeQuoted(text.slice(at, close + 1), text[at] as string, 1);
      keyEnd = close + 1;
    } else if (isWordChar(c)) {
      keyEnd = at + 1;
      while (keyEnd < lineEnd && isKeyChar(this.code(keyEnd))) keyEnd++;
      key = text.slice(at, keyEnd);
    } else {
      return undefined;
    }
    let colon = keyEnd;
    while (colon < lineEnd && isBlank(this.code(colon))) colon++;
    if (this.code(colon) !== COLON) return undefined;
    if (colon + 1 < lineEnd && !isSpace(this.code(colon + 1))) return undefined;
    let valueStart = colon + 1;
    while (valueStart < lineEnd && isBlank(this.code(valueStart))) valueStart++;
    return { key, valueStart };
  }

  /** A YAML scalar under a sensitive key: quotes kept, booleans, null and metadata numbers too. */
  private maskScalar(from: number, lineEnd: number, key: string): void {
    let stop = lineEnd;
    while (stop > from && isSpace(this.code(stop - 1))) stop--;
    if (stop <= from) return;
    const value = this.text.slice(from, stop);
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      const inner = value.slice(1, -1);
      this.mask(from + 1, stop - 1, REDACTED_VALUE, quote === '"' ? (parseJsonString(value) ?? inner) : inner);
      return;
    }
    const scalar = scalarAt(value.slice(0, SCALAR_LOOKAHEAD));
    if (scalar !== undefined && scalar.length === value.length) {
      if (scalar.constant || this.ctx.isMetadataKey(key)) return;
    }
    const markerQuote = this.ctx.markerQuote;
    this.mask(from, stop, `${markerQuote}${REDACTED_VALUE}${markerQuote}`, value);
  }

  // ── fences ────────────────────────────────────────────────────────────────

  /** Three or more backticks or tildes, indented at most three spaces from the start of a line. */
  private opensFence(at: number): boolean {
    const { text } = this;
    const fenceChar = text[at];
    if (text[at + 1] !== fenceChar || text[at + 2] !== fenceChar) return false;
    let before = at - 1;
    let spaces = 0;
    while (before >= 0 && this.code(before) === SPACE && spaces < 4) {
      before--;
      spaces++;
    }
    return spaces <= 3 && (before < 0 || this.code(before) === LF);
  }

  /** A fenced block: its content goes back to the caller with the declared format. */
  private fence(at: number): number {
    const { text } = this;
    const fenceChar = text[at] as string;
    let infoStart = at;
    while (text[infoStart] === fenceChar) infoStart++;
    const run = infoStart - at;
    const openEnd = this.lineEnd(infoStart);
    const info = text.slice(infoStart, openEnd).trim();
    if (fenceChar === "`" && info.includes("`")) return infoStart; // an inline code span, not a fence

    const contentStart = Math.min(openEnd + 1, text.length);
    let close = -1;
    for (let lineStart = contentStart; lineStart < text.length;) {
      const lineEnd = this.lineEnd(lineStart);
      if (isFenceClose(text, lineStart, lineEnd, fenceChar, run)) {
        close = lineStart;
        break;
      }
      lineStart = lineEnd + 1;
    }
    const contentEnd = close === -1 ? text.length : Math.max(contentStart, close - 1);
    if (contentEnd > contentStart) {
      const content = text.slice(contentStart, contentEnd);
      const scrubbed = this.ctx.nested(content, { format: fenceFormat(info), markerQuote: this.ctx.markerQuote });
      if (scrubbed !== content) this.replace(contentStart, contentEnd, scrubbed);
    }
    return close === -1 ? text.length : this.lineEnd(close);
  }
}
