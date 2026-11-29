/**
 * Secret Scrubber Module
 *
 * Generic, protocol-agnostic secret-detection/redaction engine. Used by the
 * logger's own output-sanitization pipeline as well as multiple `mcp/capabilities/`
 * consumers (tool-result boundary, resource registries) — a reusable primitive,
 * not a logger-specific concern.
 *
 * One string is scrubbed the same way wherever it sits — a log line, an object
 * field, the decoded content of a JSON string inside another text: the text
 * scanner (`text-scan.ts`) masks the values of sensitive keys and hands every
 * literal it meets back here as a string of its own, then the value-shape passes
 * (`value-shapes.ts`) mask what is recognisable without a key. Whether a key is
 * sensitive is decided by {@link SecretScrubber.isSensitiveKey} alone, for object
 * keys and keys in text alike.
 *
 * @module utils/scrubbing/secret-scrubber
 */

import { isSensitiveKey as baseSensitiveKeyCheck, isNumericMetadataKey } from "../sensitive-keys.js";
import { formatOfMimeType, parseDocument, serializeDocument } from "./documents.js";
import type { ParsedDocument } from "./documents.js";
import { REDACTED_VALUE, maskValueShapes } from "./value-shapes.js";
import { scanText } from "./text-scan.js";
import type { DocumentFormat, NestedHint } from "./text-scan.js";
import { LiteralSet, MIN_COLLECT_LENGTH, createLiteralPurger } from "./literal-purge.js";
import type { LiteralCollector, LiteralOrigin } from "./literal-purge.js";

/** Mask applied to redacted values (distinct from the errors module's bracket-style `[REDACTED]`). */
export { REDACTED_VALUE };

/**
 * How many times a string may be decoded inside another (a JSON string inside a
 * JSON string inside a log line, …). Real data needs about seven levels. Deeper
 * levels are still scanned and masked in place, only no longer decoded: without
 * a bound, escapes such as `\` would let nesting grow with the input and
 * the work with it.
 */
const MAX_DECODE_DEPTH = 10;

/** The hint for a string that starts a scrub: masks are quoted with `"`. */
const TOP_LEVEL: NestedHint = { markerQuote: '"' };

/**
 * Configuration for a {@link SecretScrubber}.
 */
export interface SecretScrubberOptions {
  /**
   * Additional key-name fragments to treat as sensitive (case-insensitive
   * substring match). These bypass the shared blocklist since they are
   * explicitly declared sensitive by the consumer.
   */
  readonly additionalKeys?: readonly string[];
  /**
   * Exact key names (case-insensitive) that are never redacted by key-based
   * matching, even when they contain a sensitive fragment — e.g. `public_key`
   * matches the `key` fragment but is not a secret. Values of allowlisted keys
   * still pass through the string/value-shape scrubbing.
   *
   * Applies wherever a key is judged: object keys, keys in text (`key=value`,
   * `key: value`, JSON and YAML pairs) and URL query parameters.
   *
   * Explicit rules (`dropKeys`, `sensitivePaths`, `maskWhenSibling`) are
   * consumer declarations and win over `allowKeys`.
   */
  readonly allowKeys?: readonly string[];

  // ── Declarative domain rules (object contexts: scrubObject / JSON-parsed
  // content). Text renderings of the same data are covered via the value
  // collector — see `scrubObject`'s `collector` parameter. ─────────────────

  /**
   * Exact key names (case-insensitive) whose field is REMOVED entirely from
   * scrubbed objects — for fields that are both secret-bearing and bulky
   * (e.g. post-interpolation deploy artifacts). String leaves under a dropped
   * field are still reported to the collector so derived text can be purged.
   * In text, where a field cannot be removed, the value of such a key is masked.
   */
  readonly dropKeys?: readonly string[];

  /**
   * Dot-path suffixes (case-insensitive) whose value is masked — for keys
   * that are innocuous by NAME but secret in a specific CONTEXT (e.g.
   * `endpoint.params.url`: every alerter webhook URL is a secret, but `url`
   * alone must not be). Matched against the key path from the scrub root;
   * array elements keep their parent's path, so rules apply inside arrays.
   */
  readonly sensitivePaths?: readonly string[];

  /**
   * Mask the named sibling `keys` when the object's `sibling` field strictly
   * equals `equals` (default `true`) — for API shapes that carry their own
   * sensitivity flag (e.g. `{ is_secret: true, value: "..." }`). The `sibling`
   * flag key itself is implicitly allowlisted: it is a declared control field
   * (its value drives the rule), so the key-name heuristics never mask it.
   */
  readonly maskWhenSibling?: readonly { sibling: string; equals?: unknown; keys: readonly string[] }[];
}

/** Normalized (lowercased) form of a `maskWhenSibling` rule. */
interface SiblingRule {
  readonly sibling: string;
  readonly equals: unknown;
  readonly keys: ReadonlySet<string>;
}

/**
 * Per-walk traversal state for {@link SecretScrubber.scrubObject}.
 *
 * Created fresh for every call — a scrubber instance is long-lived and its
 * inputs may be mutated between calls, so nothing here may outlive one walk.
 */
interface ScrubTraversalState {
  /** Nodes on the current path; membership means a genuine cycle. */
  readonly ancestors: WeakSet<object>;
  /** Already-scrubbed results per node, keyed by the path scope that produced them. */
  readonly memo: WeakMap<object, Map<string, unknown>>;
  /** Mask without changing a value's type; see {@link SecretScrubber.scrubStructured}. */
  readonly preserveTypes: boolean;
  /** How many encodings the walked value sat inside: 0 for a value passed in, more for an embedded document. */
  readonly depth: number;
}

/** A collector that adds to `own` and, when one is given, to the caller's `other` as well. */
function alsoInto(own: LiteralSet, other: LiteralCollector | undefined): LiteralCollector {
  if (other === undefined) return own;
  return {
    add: (literal, origin) => {
      own.add(literal, origin);
      other.add(literal, origin);
    },
  };
}

/**
 * Whether two parsed documents hold the same data. Parsed JSON and TOML are trees, never graphs,
 * so a plain recursive comparison is linear in their size.
 */
function sameDocument(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.toISOString() === b.toISOString();
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aEntries = Object.entries(a);
  if (aEntries.length !== Object.keys(b).length) return false;
  const bRecord = b as Record<string, unknown>;
  return aEntries.every(([key, value]) => key in bRecord && sameDocument(value, bRecord[key]));
}

/**
 * Secret Scrubber class for detecting and redacting sensitive information.
 *
 * Usage:
 * - Create a scrubber: `const scrubber = new SecretScrubber();`
 * - Configure: `new SecretScrubber({ additionalKeys: ["fernet"], allowKeys: ["public_key"] })`
 * - Scrub a string: `scrubber.scrub('token=secret123')` returns `'token=**********'`
 * - Scrub an object: `scrubber.scrubObject({ password: 'secret' })` returns `{ password: '**********' }`
 */
export class SecretScrubber {
  /**
   * Additional sensitive keys provided at construction time.
   * These bypass the shared blocklist since they are explicitly
   * provided by the consumer as known-sensitive patterns.
   */
  private readonly additionalKeys: readonly string[];

  /** Lowercased exact key names exempt from key-based redaction. */
  private readonly allowKeys: ReadonlySet<string>;

  /** Lowercased key names removed entirely from scrubbed objects. */
  private readonly dropKeys: ReadonlySet<string>;

  /** Lowercased dot-path suffixes whose value is masked. */
  private readonly sensitivePaths: readonly string[];

  /** Normalized sibling-conditioned masking rules. */
  private readonly siblingRules: readonly SiblingRule[];

  /**
   * How many trailing segments of a node's own path can still affect its subtree.
   *
   * `sensitivePaths` are matched as suffixes, so the deepest a rule can reach
   * from a node is the node's path plus one more key — meaning only the last
   * `longestRule - 1` segments above it can complete a rule. Everything further
   * up is irrelevant to the node's result. With no path rules configured this is
   * `0`: the path cannot influence anything, and results depend on the node alone.
   *
   * This is what makes the per-walk memo in `scrubObjectRecursive` sound.
   */
  private readonly pathScopeSegments: number;

  /**
   * Create a new SecretScrubber.
   * @param options - {@link SecretScrubberOptions}
   */
  constructor(options: SecretScrubberOptions = {}) {
    this.additionalKeys = options.additionalKeys ?? [];
    this.dropKeys = new Set((options.dropKeys ?? []).map((k) => k.toLowerCase()));
    this.sensitivePaths = (options.sensitivePaths ?? []).map((p) => p.toLowerCase());
    this.pathScopeSegments = Math.max(0, ...this.sensitivePaths.map((p) => p.split(".").length - 1));
    this.siblingRules = (options.maskWhenSibling ?? []).map((r) => ({
      sibling: r.sibling,
      equals: r.equals ?? true,
      keys: new Set(r.keys.map((k) => k.toLowerCase())),
    }));
    // Sibling flag keys are implicitly allowlisted — they are declared control
    // fields (their value drives the rule), never secrets themselves.
    this.allowKeys = new Set([
      ...(options.allowKeys ?? []).map((k) => k.toLowerCase()),
      ...this.siblingRules.map((r) => r.sibling.toLowerCase()),
    ]);
  }

  /**
   * Scrub secrets from a text string.
   *
   * Masks the values of sensitive keys in every form the text spells them —
   * `key=value`, `key: value`, JSON and YAML pairs, query parameters — however
   * they are quoted or escaped, and secrets recognisable by their shape: private
   * keys, JWTs, `Bearer`/`Basic` credentials, AWS key ids, URL credentials.
   *
   * @param text - The text to scrub
   * @param collector - Optional sink receiving every masked value, so other
   *   representations of the same data can be purged of it
   * @returns The scrubbed text
   */
  public scrub(text: string, collector?: LiteralCollector): string {
    return this.scrubDeclared(text, undefined, collector);
  }

  /**
   * Scrub text whose format is declared (a resource's MIME type), so a document without the usual
   * signs — a TOML file without tables — is still scrubbed as a document.
   *
   * Like every public scrub, consistent within itself: a secret masked in one place is removed
   * wherever else it occurs in the same text (`password=S … connected with S`).
   *
   * @internal Used by {@link scrubByMimeType} and the tool-result boundary.
   */
  public scrubDeclared(text: string, format: DocumentFormat | undefined, collector?: LiteralCollector): string {
    const own = new LiteralSet();
    const scrubbed = this.scrubString(text, 0, alsoInto(own, collector), { format, markerQuote: '"' });
    return createLiteralPurger(own.masked(), REDACTED_VALUE)?.text(scrubbed) ?? scrubbed;
  }

  /**
   * Scrub one string. A JSON or TOML document is scrubbed as an object, so the declarative rules
   * apply inside it; any other text gets its sensitive pairs masked, then what is recognisable by
   * shape. `depth` counts how many encodings the string sat inside.
   */
  private scrubString(text: string, depth: number, collector: LiteralCollector | undefined, hint: NestedHint): string {
    if (depth < MAX_DECODE_DEPTH) {
      const document = parseDocument(text, hint.format);
      if (document !== undefined) {
        const scrubbed = this.scrubDocument(text, document, depth, collector);
        if (scrubbed !== undefined) return scrubbed;
      }
    }
    return this.scrubText(text, depth, collector, hint);
  }

  /**
   * Scrub a document as an object and write it back — only when that changed something, so a
   * document without secrets keeps its formatting and comments. It still gets the text pass then,
   * which finds what the object pass cannot see: a secret in a comment.
   *
   * @returns The scrubbed document, or `undefined` when it cannot be walked or written back (too
   *   deep, not representable), in which case the caller scrubs it as text
   */
  private scrubDocument(
    text: string,
    document: ParsedDocument,
    depth: number,
    collector: LiteralCollector | undefined,
  ): string | undefined {
    try {
      const state = { ancestors: new WeakSet(), memo: new WeakMap(), preserveTypes: false, depth: depth + 1 };
      const scrubbed = this.scrubObjectRecursive(document.value, state, "", collector);
      if (sameDocument(document.value, scrubbed)) return this.scrubText(text, depth, collector, TOP_LEVEL);
      return serializeDocument(scrubbed, document.format, text);
    } catch {
      return undefined;
    }
  }

  /** Scrub one string as text: its sensitive pairs first, then what is recognisable by shape. */
  private scrubText(text: string, depth: number, collector: LiteralCollector | undefined, hint: NestedHint): string {
    const report = (literal: string): void => this.report(literal, "masked", collector);
    const scanned = scanText(text, {
      isSecretKey: (key) => this.isSensitiveKey(key) || this.dropKeys.has(key.toLowerCase()),
      isMetadataKey: isNumericMetadataKey,
      nested: (content, nestedHint) => this.scrubString(content, depth + 1, collector, nestedHint),
      report,
      markerQuote: hint.markerQuote,
      raw: depth >= MAX_DECODE_DEPTH,
    });
    return maskValueShapes(scanned, report);
  }

  /**
   * Recursively scrub sensitive keys from an object.
   *
   * Applies, in order per key: `dropKeys` (field removed), `maskWhenSibling`
   * and `sensitivePaths` (value masked), then the key-name heuristics
   * (`isSensitiveKey`); plain string values are scrubbed like any text
   * (e.g., "password=secret123" patterns).
   *
   * @param obj - The object to scrub
   * @param collector - Optional sink receiving every masked or dropped value
   *   (masked ones of at least {@link MIN_COLLECT_LENGTH} characters). Callers
   *   use it to purge the same literals from TEXT derived from this object
   *   (e.g. a rendered tool result), where object-level rules cannot reach.
   * @returns A new object with sensitive values redacted; a secret masked in one field is also
   *   removed from every other string of the object, and from numbers equal to it
   */
  public scrubObject(obj: unknown, collector?: LiteralCollector): unknown {
    return this.scrubValue(obj, false, collector);
  }

  /**
   * Like {@link scrubObject}, but every masked value keeps its type: strings become the marker,
   * numbers `0`, booleans under an explicit rule `false`, and containers stay. For data validated
   * after scrubbing — the SDK checks `structuredContent` against the tool's output schema, and a
   * type mismatch would turn a successful call into an error. Logs and audit records use
   * {@link scrubObject}, where `0` would read like a real value.
   */
  public scrubStructured(obj: unknown, collector?: LiteralCollector): unknown {
    return this.scrubValue(obj, true, collector);
  }

  /** Walk a value, then remove what the walk masked from the rest of it. */
  private scrubValue(obj: unknown, preserveTypes: boolean, collector: LiteralCollector | undefined): unknown {
    const own = new LiteralSet();
    const scrubbed = this.scrubObjectRecursive(
      obj,
      { ancestors: new WeakSet(), memo: new WeakMap(), preserveTypes, depth: 0 },
      "",
      alsoInto(own, collector),
    );
    // Dropped content is no secret by itself: it never leaves a field that keeps the same content.
    const purger = createLiteralPurger(own.masked(), REDACTED_VALUE);
    return purger === undefined ? scrubbed : purger.value(scrubbed, preserveTypes ? 0 : REDACTED_VALUE);
  }

  /** Report a masked or dropped literal to the collector, if it is long enough to purge safely. */
  private report(literal: string, origin: LiteralOrigin, collector: LiteralCollector | undefined): void {
    if (collector && literal.trim().length >= MIN_COLLECT_LENGTH) collector.add(literal, origin);
  }

  /** Report a masked or dropped leaf value (strings, numbers and dates). */
  private collect(value: unknown, origin: LiteralOrigin, collector: LiteralCollector | undefined): void {
    if (typeof value === "string") this.report(value, origin, collector);
    else if (typeof value === "number" || typeof value === "bigint") this.report(String(value), origin, collector);
    else if (value instanceof Date) this.report(value.toISOString(), origin, collector);
  }

  /**
   * Collect every leaf of a dropped or masked subtree (circular-safe).
   *
   * Walks with its OWN `seen` set rather than the caller's ancestor stack — a
   * dropped subtree is a side excursion, and marking its nodes on the main
   * traversal's stack would make a later, legitimate visit look circular.
   */
  private collectLeaves(
    value: unknown,
    origin: LiteralOrigin,
    collector: LiteralCollector | undefined,
    seen: WeakSet<object> = new WeakSet(),
  ): void {
    if (!collector) return;
    if (typeof value !== "object" || value === null || value instanceof Date) {
      this.collect(value, origin, collector);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      this.collectLeaves(child, origin, collector, seen);
    }
  }

  /**
   * Mask what lies below a masked key, keeping containers and reporting what it masks to the
   * collector. Under the name heuristics (`explicit` false) booleans cannot hold a secret and
   * stay, and a number stays only when its key names metadata ({@link isNumericMetadataKey}).
   * An explicit rule masks both. Null stays either way; a circular reference is masked like a
   * leaf, and so is a date, which has no fields of its own to keep.
   */
  private maskLeaves(
    value: unknown,
    key: string,
    collector: LiteralCollector | undefined,
    mode: { readonly preserveTypes: boolean; readonly explicit: boolean },
    ancestors: WeakSet<object> = new WeakSet(),
  ): unknown {
    if (value === null) return value;
    if (typeof value === "boolean") return mode.explicit ? false : value;
    if (typeof value === "number") {
      if (!mode.explicit && isNumericMetadataKey(key)) return value;
      this.collect(value, "masked", collector);
      return mode.preserveTypes ? 0 : REDACTED_VALUE;
    }
    if (typeof value !== "object" || value instanceof Date) {
      this.collect(value, "masked", collector);
      return REDACTED_VALUE;
    }
    if (ancestors.has(value)) return REDACTED_VALUE;
    ancestors.add(value);
    const masked = Array.isArray(value)
      ? value.map((item) => this.maskLeaves(item, key, collector, mode, ancestors))
      : Object.fromEntries(
          Object.entries(value).map(([childKey, item]) => [
            childKey,
            this.maskLeaves(item, childKey, collector, mode, ancestors),
          ]),
        );
    ancestors.delete(value);
    return masked;
  }

  /** Whether the (lowercased) key path from the scrub root matches a `sensitivePaths` rule. */
  private matchesSensitivePath(pathLower: string): boolean {
    return this.sensitivePaths.some((p) => pathLower === p || pathLower.endsWith(`.${p}`));
  }

  /**
   * The part of `path` that can still influence a node's subtree — its last
   * {@link pathScopeSegments} segments, and `""` when no path rules exist.
   * Two visits of the same node under the same scope must produce the same
   * result, which is exactly the memo key used below.
   */
  private pathScope(path: string): string {
    if (this.pathScopeSegments === 0) return "";
    return path.split(".").slice(-this.pathScopeSegments).join(".");
  }

  /**
   * Internal recursive scrub with circular reference protection and key-path
   * tracking (array elements keep their parent's path, so path rules apply
   * inside arrays).
   *
   * Two structures do the work:
   *
   * - `ancestors` holds only the nodes on the CURRENT path, so a genuine cycle
   *   is caught while a value merely referenced twice — a diamond, e.g. the same
   *   tag object on two resources — is not mistaken for one.
   * - `memo` remembers each node's scrubbed result, keyed by node and
   *   {@link pathScope}. Without it, a node reachable by K paths would be
   *   recomputed K times and a chain of shared references would cost time
   *   exponential in its depth; with it every distinct (node, scope) pair is
   *   computed once, so the walk is linear in the size of the graph.
   *
   * Repeated references therefore share one result object. That is safe here —
   * results are serialized, never mutated — and it is what keeps the walk
   * linear. One deliberate imprecision: a node first reached from inside a
   * cycle records the `"[Circular]"` marker its own walk produced, and reuses
   * it if reached again from outside that cycle. The marker only ever removes
   * information, so this errs towards less exposure, never more.
   */
  private scrubObjectRecursive(
    obj: unknown,
    state: ScrubTraversalState,
    path: string,
    collector: LiteralCollector | undefined,
  ): unknown {
    if (typeof obj !== "object" || obj === null) {
      // Scrub string values for embedded secrets (e.g., "token=abc123")
      if (typeof obj === "string") {
        return this.scrubString(obj, state.depth, collector, TOP_LEVEL);
      }
      return obj;
    }

    // Value objects that serialize to a primitive (Date — and therefore
    // smol-toml's TomlDate) carry no scrubbable keys. Walking them as plain
    // records would erase them to `{}`, so hand them back untouched.
    if (obj instanceof Date) {
      return obj;
    }

    // Circular reference protection — prevent stack overflow
    if (state.ancestors.has(obj)) {
      return "[Circular]";
    }

    const scope = this.pathScope(path);
    const byScope = state.memo.get(obj);
    if (byScope?.has(scope) === true) {
      return byScope.get(scope);
    }

    state.ancestors.add(obj);
    let result: unknown;
    try {
      result = this.scrubObjectNode(obj, state, path, collector);
    } finally {
      state.ancestors.delete(obj);
    }

    if (byScope === undefined) {
      state.memo.set(obj, new Map([[scope, result]]));
    } else {
      byScope.set(scope, result);
    }
    return result;
  }

  /** Scrub one already-cycle-checked array/object node. See {@link scrubObjectRecursive}. */
  private scrubObjectNode(
    obj: object,
    state: ScrubTraversalState,
    path: string,
    collector: LiteralCollector | undefined,
  ): unknown {
    if (Array.isArray(obj)) {
      return obj.map((item) => this.scrubObjectRecursive(item, state, path, collector));
    }

    const redacted: Record<string, unknown> = {};
    // @type-narrowing — After null-check and Array.isArray, obj is a plain object; TS cannot narrow unknown to Record
    const objRecord = obj as Record<string, unknown>;

    // Sibling-conditioned masking: which keys of THIS object are masked by an
    // active rule (e.g. mask `value` when `is_secret === true`)?
    let siblingMasked: ReadonlySet<string> | undefined;
    for (const rule of this.siblingRules) {
      if (objRecord[rule.sibling] === rule.equals) {
        siblingMasked = siblingMasked ? new Set([...siblingMasked, ...rule.keys]) : rule.keys;
      }
    }

    for (const key in objRecord) {
      if (!Object.prototype.hasOwnProperty.call(objRecord, key)) continue;
      const keyLower = key.toLowerCase();
      const value = objRecord[key];

      // 1. Dropped fields disappear entirely (leaves still reach the collector).
      if (this.dropKeys.has(keyLower)) {
        this.collectLeaves(value, "dropped", collector);
        continue;
      }

      // 2. Explicit masking rules: sibling-conditioned or path-scoped.
      const childPath = path ? `${path}.${keyLower}` : keyLower;
      if (siblingMasked?.has(keyLower) === true || this.matchesSensitivePath(childPath)) {
        if (state.preserveTypes) {
          redacted[key] = this.maskLeaves(value, key, collector, { preserveTypes: true, explicit: true });
        } else {
          this.collectLeaves(value, "masked", collector);
          redacted[key] = REDACTED_VALUE;
        }
        continue;
      }

      // 3. Key-name heuristics and recursion.
      if (this.isSensitiveKey(key)) {
        redacted[key] = this.maskLeaves(value, key, collector, {
          preserveTypes: state.preserveTypes,
          explicit: false,
        });
      } else if (typeof value === "object") {
        redacted[key] = this.scrubObjectRecursive(value, state, childPath, collector);
      } else if (typeof value === "string") {
        redacted[key] = this.scrubString(value, state.depth, collector, TOP_LEVEL);
      } else {
        redacted[key] = value;
      }
    }

    return redacted;
  }

  /**
   * Check if a key is sensitive.
   *
   * Allowlisted keys (exact, case-insensitive) are never sensitive — checked
   * first so consumer exemptions like `public_key` beat every heuristic.
   * Otherwise delegates to the shared utility for base sensitive keys
   * (including blocklist logic). Additional keys provided at construction are
   * checked separately — they bypass the blocklist since they are explicitly
   * declared as sensitive by the consumer.
   *
   * This is the one decision for every key the scrubber meets: object keys,
   * keys in text and URL query parameters.
   *
   * @param key - The key to check
   * @returns true if the key matches a sensitive pattern
   */
  public isSensitiveKey(key: string): boolean {
    // Consumer allowlist wins over every heuristic (exact match only, so an
    // allowlist entry like "key" can never exempt "api_key" wholesale).
    if (this.allowKeys.has(key.toLowerCase())) return false;

    // Delegate to shared utility for base sensitive keys (includes blocklist)
    if (baseSensitiveKeyCheck(key)) return true;

    // Check additional keys — explicitly provided, no blocklist needed
    if (this.additionalKeys.length === 0) return false;
    const lowerKey = key.toLowerCase();
    return this.additionalKeys.some((ak) => lowerKey.includes(ak.toLowerCase()));
  }
}

/**
 * Consumer-facing scrubbing configuration, shared by every framework surface
 * that accepts one (tool-result boundary, dynamic-resource registry):
 * - `undefined` / `true` → scrub with the base heuristics
 * - `false` → disable scrubbing entirely
 * - options object → scrub with `additionalKeys` / `allowKeys` applied
 */
export type SecretScrubberConfig = boolean | SecretScrubberOptions;

/**
 * Default secret scrubber instance.
 */
export const secretScrubber = new SecretScrubber();

/**
 * Build a `SecretScrubber` from a {@link SecretScrubberConfig}. Returns
 * `undefined` when scrubbing is disabled — callers skip their scrub stage
 * entirely in that case.
 */
export function createSecretScrubber(config: SecretScrubberConfig | undefined): SecretScrubber | undefined {
  if (config === false) return undefined;
  if (config === true || config === undefined) return secretScrubber;
  return new SecretScrubber(config);
}

/**
 * Scrub string content by declared mimeType — shared by every registry that stores
 * content ahead of read time (dynamic and static resources).
 *
 * A JSON or TOML document is scrubbed AS AN OBJECT (parse → scrub → re-serialize, the
 * latter only when something changed), so declarative rules (`dropKeys`,
 * `sensitivePaths`, `maskWhenSibling`) apply with full structural fidelity. That holds
 * whatever type is declared: a document is recognised by its content (`{…}`/`[…]`, TOML
 * table lines) as well. The declared type only matters for a document without those
 * signs, such as a TOML file without tables (mimeType containing `toml`). Anything
 * else is scrubbed as text.
 */
export function scrubByMimeType(content: string, mimeType: string, scrubber: SecretScrubber): string {
  return scrubber.scrubDeclared(content, formatOfMimeType(mimeType));
}

/**
 * Whether the scrubber reads `content` as a JSON or TOML document when it is declared as
 * `mimeType` — the condition for `dropKeys`, `sensitivePaths` and `maskWhenSibling` to apply to it.
 * Anything else, a document that does not parse included, is scrubbed as text, where those rules
 * cannot reach. {@link scrubByMimeType} stays lenient for that reason (a payload may carry the
 * wrong type); a consumer whose data needs the rules checks this first and withholds what fails.
 */
export function isStructuredDocument(content: string, mimeType: string): boolean {
  return parseDocument(content, formatOfMimeType(mimeType)) !== undefined;
}
