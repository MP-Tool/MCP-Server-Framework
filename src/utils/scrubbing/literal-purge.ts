/**
 * Known Secret Literals
 *
 * Every pass of the scrubber reports the secrets it masked, so the same secret can be removed from
 * the other representations of the same data: the text rendered from a structured result, another
 * block of the same result, a second occurrence in a log line. This module holds what was collected.
 *
 * @module utils/scrubbing/literal-purge
 */

/**
 * Masked or dropped strings shorter than this are not collected. Replacing tiny literals (`"1"`,
 * `"on"`) everywhere else would corrupt unrelated content far more than it protects.
 */
export const MIN_COLLECT_LENGTH = 4;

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
    if (origin === "dropped") {
      this.droppedLiterals.add(literal);
      return;
    }
    this.maskedLiterals.add(literal);
    if (!literal.includes("\n")) return;
    for (const line of literal.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length >= MIN_COLLECT_LENGTH && /[A-Za-z0-9]/.test(trimmed) && !ARMOR_LINE.test(trimmed)) {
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
