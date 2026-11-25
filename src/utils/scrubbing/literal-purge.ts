/**
 * Known Secret Literals
 *
 * Every pass of the scrubber reports the secrets it masked, so the same secret can be removed from
 * the other representations of the same data: the text rendered from a structured result, another
 * block of the same result, a second occurrence in a log line. This module holds what was collected
 * and removes it again.
 *
 * Removal is one pass over the text whatever the number of literals: an Aho–Corasick automaton
 * finds every occurrence of every literal (in each of its encodings) at once, and overlapping or
 * touching occurrences become one mask.
 *
 * @module utils/scrubbing/literal-purge
 */

/**
 * Masked or dropped strings shorter than this are not collected. Replacing tiny literals (`"1"`,
 * `"on"`) everywhere else would corrupt unrelated content far more than it protects.
 */
export const MIN_COLLECT_LENGTH = 4;

/**
 * Longer literals are not collected whole. A secret — a password, a token, a key line, a JWT — is
 * shorter; a longer masked span is the conservative extent of a value whose end was unclear (to
 * the end of a line or block), mostly context. Searching for it elsewhere finds nothing the
 * scrub has not masked already, and costs time in its length. The lines of such a value are
 * still collected.
 */
export const MAX_COLLECT_LENGTH = 4096;

/**
 * Why a literal was collected.
 * - `masked`: a secret, removed from every representation.
 * - `dropped`: the content of a field removed by a `dropKeys` rule. It is no secret by itself, so it
 *   is removed from rendered text only, never from data that keeps a field with the same content.
 */
export type LiteralOrigin = "masked" | "dropped";

/** Receives the literals a scrub masked or dropped. A `Set<string>` satisfies it. */
export interface LiteralCollector {
  add(literal: string, origin?: LiteralOrigin): unknown;
}

/** BEGIN/END armor of a private key block: no secret, and the same in every key. */
const ARMOR_LINE = /^-----(?:BEGIN|END) [A-Z0-9 ]+-----$/;

/**
 * The literals collected while scrubbing one unit of output, by origin.
 *
 * A multi-line masked value also contributes its lines, so a rendering that cut the value short
 * (a preview limited to some characters) still loses every complete line of it.
 */
export class LiteralSet implements LiteralCollector {
  private readonly maskedLiterals = new Set<string>();
  private readonly droppedLiterals = new Set<string>();

  public add(literal: string, origin: LiteralOrigin = "masked"): void {
    if (literal.trim().length < MIN_COLLECT_LENGTH) return;
    const whole = literal.length <= MAX_COLLECT_LENGTH;
    if (origin === "dropped") {
      if (whole) this.droppedLiterals.add(literal);
      return;
    }
    if (whole) this.maskedLiterals.add(literal);
    if (!literal.includes("\n")) return;
    for (const line of literal.split("\n")) {
      const trimmed = line.trim();
      if (
        trimmed.length >= MIN_COLLECT_LENGTH &&
        trimmed.length <= MAX_COLLECT_LENGTH &&
        /[A-Za-z0-9]/.test(trimmed) &&
        !ARMOR_LINE.test(trimmed)
      ) {
        this.maskedLiterals.add(trimmed);
      }
    }
  }

  /** Literals that are secrets. */
  public masked(): readonly string[] {
    return [...this.maskedLiterals];
  }

  /** Every collected literal: secrets and the content of dropped fields. */
  public all(): readonly string[] {
    return [...new Set([...this.maskedLiterals, ...this.droppedLiterals])];
  }

  public get size(): number {
    return this.maskedLiterals.size + this.droppedLiterals.size;
  }
}

/**
 * Removes known literals from text and from structured values.
 *
 * Numbers and dates are scalars: an equal one elsewhere is usually a coincidence (a port, a
 * count, a timestamp), and a mask in place of a scalar breaks the document around it. So a
 * number is removed only where it stands alone in rendered text, or as a whole value in
 * structured data; a date never.
 */
export interface LiteralPurger {
  /**
   * Mask every occurrence of a known text literal, raw or JSON-escaped up to three times. Scalars
   * stay, so this is safe on documents (JSON, TOML) and on text of unknown kind.
   */
  text(text: string): string;
  /** Like {@link text}, and masks known numbers standing alone: for text rendered for a reader. */
  renderedText(text: string): string;
  /**
   * Purge the strings of a structured value (as {@link text}) and replace numbers equal to a known
   * number by `numberMask`. Everything else, and the value's shape, stays; a node shared by several
   * parents is purged once and stays shared.
   */
  value(value: unknown, numberMask: unknown): unknown;
}

/**
 * How often a literal may be JSON-escaped and still be found: a value inside a JSON string inside
 * a JSON string inside a JSON string, as deep as the scrubber's own fixtures go.
 */
const ESCAPE_DEPTH = 3;

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

/** A literal that is a plain number. */
function isNumber(literal: string): boolean {
  return /^-?\d+$/.test(literal) || /^-?\d+\.\d+$/.test(literal);
}

/** A literal that is a date or date-time. */
function isDate(literal: string): boolean {
  return /^\d{4}-\d{2}-\d{2}/.test(literal) && /^[\d\-:.TtZz +]+$/.test(literal);
}

/**
 * Build a purger for `literals`, or `undefined` when there is nothing to purge.
 *
 * @param literals - Literals to remove, as collected by a {@link LiteralSet}
 * @param marker - What each occurrence is replaced by
 */
export function createLiteralPurger(literals: readonly string[], marker: string): LiteralPurger | undefined {
  const textual: string[] = [];
  const numbers = new Set<string>();
  for (const literal of literals) {
    const trimmed = literal.trim();
    if (isNumber(trimmed)) numbers.add(trimmed);
    else if (!isDate(trimmed)) textual.push(literal);
  }
  if (textual.length === 0 && numbers.size === 0) return undefined;

  const automaton = textual.length > 0 ? buildAutomaton(encodedForms(textual)) : undefined;
  const text = (input: string): string => (automaton === undefined ? input : maskMatches(input, automaton, marker));
  return {
    text,
    renderedText: (input) => (numbers.size === 0 ? text(input) : maskNumbers(text(input), numbers, marker)),
    value: (value, numberMask) => purgeValue(value, text, numbers, numberMask, new Map()),
  };
}

/** Part of a number or word: a number touching one of these is part of something larger. */
function continuesNumber(c: number): boolean {
  return isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46;
}

/** Mask each number in `text` that equals a known one and stands alone (`pin 1234`, not `v1.1234`). */
function maskNumbers(text: string, numbers: ReadonlySet<string>, marker: string): string {
  let out = "";
  let copied = 0;
  for (let at = 0; at < text.length;) {
    const c = text.charCodeAt(at);
    const signed = c === 45 && isDigit(text.charCodeAt(at + 1));
    if (!(isDigit(c) || signed) || (at > 0 && continuesNumber(text.charCodeAt(at - 1)))) {
      at++;
      continue;
    }
    let end = at + 1;
    while (isDigit(text.charCodeAt(end))) end++;
    if (text[end] === "." && isDigit(text.charCodeAt(end + 1))) {
      end += 2;
      while (isDigit(text.charCodeAt(end))) end++;
    }
    if (!continuesNumber(text.charCodeAt(end)) && numbers.has(text.slice(at, end))) {
      out += text.slice(copied, at) + marker;
      copied = end;
    }
    at = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/** Each literal as it is written raw and inside one, two and three levels of JSON strings. */
function encodedForms(literals: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const literal of literals) {
    let form = literal;
    forms.add(form);
    for (let level = 0; level < ESCAPE_DEPTH; level++) {
      form = JSON.stringify(form).slice(1, -1);
      forms.add(form);
    }
  }
  return [...forms];
}

/**
 * An Aho–Corasick automaton over UTF-16 code units. `next` maps `state * 65536 + code` to a state;
 * `longest` is the length of the longest pattern that ends in a state, its failure chain included —
 * the only one that matters for the union of matches.
 */
interface Automaton {
  readonly next: ReadonlyMap<number, number>;
  readonly fail: Int32Array;
  readonly longest: Int32Array;
}

const ALPHABET = 65536;

function buildAutomaton(patterns: readonly string[]): Automaton {
  const next = new Map<number, number>();
  const own: number[] = [0];
  for (const pattern of patterns) {
    let state = 0;
    for (let at = 0; at < pattern.length; at++) {
      const key = state * ALPHABET + pattern.charCodeAt(at);
      let target = next.get(key);
      if (target === undefined) {
        target = own.length;
        own.push(0);
        next.set(key, target);
      }
      state = target;
    }
    own[state] = Math.max(own[state] ?? 0, pattern.length);
  }

  const children: [code: number, child: number][][] = own.map(() => []);
  for (const [key, child] of next) children[Math.floor(key / ALPHABET)]?.push([key % ALPHABET, child]);

  const fail = new Int32Array(own.length);
  const longest = new Int32Array(own);
  const queue: number[] = [0];
  for (let head = 0; head < queue.length; head++) {
    const state = queue[head] as number;
    for (const [code, child] of children[state] ?? []) {
      if (state !== 0) {
        let link = fail[state] as number;
        while (link !== 0 && !next.has(link * ALPHABET + code)) link = fail[link] as number;
        fail[child] = next.get(link * ALPHABET + code) ?? 0;
      }
      longest[child] = Math.max(longest[child] as number, longest[fail[child] as number] as number);
      queue.push(child);
    }
  }
  return { next, fail, longest };
}

/** Replace every maximal run covered by matches with one `marker`. Linear in the text. */
function maskMatches(text: string, automaton: Automaton, marker: string): string {
  const { next, fail, longest } = automaton;
  // Matches arrive ordered by their end, so merging only ever looks at the last interval.
  const starts: number[] = [];
  const ends: number[] = [];
  let state = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    while (state !== 0 && !next.has(state * ALPHABET + code)) state = fail[state] as number;
    state = next.get(state * ALPHABET + code) ?? 0;
    const length = longest[state] as number;
    if (length === 0) continue;
    let start = at + 1 - length;
    const end = at + 1;
    while (ends.length > 0 && (ends[ends.length - 1] as number) >= start) {
      start = Math.min(start, starts.pop() as number);
      ends.pop();
    }
    starts.push(start);
    ends.push(end);
  }
  if (starts.length === 0) return text;
  let out = "";
  let copied = 0;
  for (let index = 0; index < starts.length; index++) {
    out += text.slice(copied, starts[index]) + marker;
    copied = ends[index] as number;
  }
  return out + text.slice(copied);
}

/** Purge a structured value. `memo` maps each visited object to its result, cycles included. */
function purgeValue(
  value: unknown,
  purgeText: (text: string) => string,
  numeric: ReadonlySet<string>,
  numberMask: unknown,
  memo: Map<object, unknown>,
): unknown {
  if (typeof value === "string") return purgeText(value);
  if (typeof value === "number") return numeric.has(String(value)) ? numberMask : value;
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const known = memo.get(value);
  if (known !== undefined) return known;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    memo.set(value, items);
    for (const item of value) items.push(purgeValue(item, purgeText, numeric, numberMask, memo));
    return items;
  }
  const record: Record<string, unknown> = {};
  memo.set(value, record);
  for (const [key, item] of Object.entries(value)) record[key] = purgeValue(item, purgeText, numeric, numberMask, memo);
  return record;
}
