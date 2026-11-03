/**
 * Zod Schema Helpers
 *
 * Reusable Zod schema primitives for environment variable parsing.
 * These helpers eliminate repetition in `env.ts` and ensure consistent
 * coercion behavior for common patterns:
 *
 * - Boolean env vars (`"true"` / `"false"` strings)
 * - Enum settings in any case (`"INFO"` → `"info"`)
 * - Comma-separated lists (`"a,b,c"` → `string[]`)
 *
 * @module utils/zod-helpers
 */

import { z } from "zod";
import type { ZodError } from "zod";
import { splitCommaSeparated, parseByteSize, parseDuration } from "./string-helpers.js";
import { lookupEnvBoolean } from "./env-helpers.js";
import { errorMessage } from "./error-helpers.js";

// ============================================================================
// Boolean Coercion
// ============================================================================

/** A native boolean or a strictly parsed spelling; an empty string reads as `undefined`. */
function strictEnvBoolean() {
  return z.boolean().or(
    z.string().transform((val, ctx): boolean | undefined => {
      if (val.trim() === "") return undefined;
      const parsed = lookupEnvBoolean(val);
      if (parsed === undefined) {
        ctx.addIssue({ code: "custom", message: "Expected one of true, false, 1, 0, yes, no, on, off" });
        return z.NEVER;
      }
      return parsed;
    }),
  );
}

/**
 * Zod schema for boolean environment variables.
 *
 * Accepts both native booleans (from config files) and string values from process.env:
 * `true/false/1/0/yes/no/on/off`, case-insensitive. An empty value means unset, so the default
 * applies; anything else fails validation, because reading a typo as `false` could silently
 * switch off a security setting.
 *
 * @param defaultValue - Default value when the env var is not set
 * @returns Zod schema that outputs a `boolean`
 *
 * @example
 * ```typescript
 * // In env schema:
 * OTEL_ENABLED: booleanFromEnv(false),
 * MCP_LEGACY_SSE_ENABLED: booleanFromEnv(false),
 * ```
 */
export function booleanFromEnv(defaultValue: boolean) {
  return strictEnvBoolean()
    .optional()
    .transform((val) => val ?? defaultValue);
}

/**
 * Zod schema for optional (tri-state) boolean environment variables.
 *
 * Like {@link booleanFromEnv}, but returns `undefined` when unset instead of coercing
 * to a default. Use for precedence chains (env → config file → fallback) where "not
 * set" must be distinguishable from "explicitly false".
 *
 * @returns Zod schema that outputs `boolean | undefined`
 *
 * @example
 * ```typescript
 * // In env schema:
 * MCP_AUTH_ENABLED: optionalBooleanFromEnv(),
 * ```
 */
export function optionalBooleanFromEnv() {
  return strictEnvBoolean().optional();
}

// ============================================================================
// Enums
// ============================================================================

/**
 * Zod schema for a setting with fixed options, accepted in any case and normalized to the option's
 * own spelling. A setting from a shared environment or someone else's config file has no reason to
 * follow our spelling, and `level: INFO` is no different from `level: info`.
 *
 * @param options - The options, in the spelling the framework works with
 * @returns Zod schema that accepts `string` and outputs one of the options
 *
 * @example
 * ```typescript
 * // In env schema:
 * LOG_LEVEL: caseInsensitiveEnum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
 * ```
 */
export function caseInsensitiveEnum<const TOptions extends readonly [string, ...string[]]>(options: TOptions) {
  return z
    .string()
    .transform((val) => options.find((option) => option.toLowerCase() === val.toLowerCase()) ?? val)
    .pipe(z.enum(options));
}

// ============================================================================
// Comma-Separated Lists
// ============================================================================

/**
 * Zod schema for comma-separated string list env vars.
 *
 * Splits on `,`, trims whitespace, removes empty segments.
 * Optionally lowercases all values.
 *
 * Use for **required** list fields that always produce a `string[]`.
 * For optional fields that should return `undefined` when empty,
 * use {@link optionalCommaSeparatedList}.
 *
 * @param options - Configuration for list parsing
 * @param options.lowercase - Lowercase all values (default: false)
 * @returns Zod schema that outputs `string[]`
 *
 * @example
 * ```typescript
 * // In env schema:
 * OTEL_METRICS_EXPORTER: commaSeparatedList({ lowercase: true }).prefault('otlp,prometheus'),
 * ```
 */
export function commaSeparatedList(options: { lowercase?: boolean } = {}) {
  return z.string().transform((val) => splitCommaSeparated(val, options));
}

/**
 * Zod schema for optional comma-separated string list env vars.
 *
 * Like {@link commaSeparatedList}, but returns `undefined` when the
 * input is empty or produces no items after trimming. The resulting
 * field type is `string[] | undefined`.
 *
 * Use for optional list fields where absence has semantic meaning
 * (e.g., "use defaults" for allowed origins/hosts).
 *
 * @returns Zod schema that outputs `string[] | undefined`
 *
 * @example
 * ```typescript
 * // In env schema:
 * MCP_ALLOWED_ORIGINS: optionalCommaSeparatedList(),
 * MCP_ALLOWED_HOSTS: optionalCommaSeparatedList(),
 * ```
 */
export function optionalCommaSeparatedList() {
  return z
    .string()
    .transform((val) => {
      const list = splitCommaSeparated(val);
      return list.length > 0 ? list : undefined;
    })
    .optional();
}

// ============================================================================
// Parsed Strings
// ============================================================================

/**
 * Zod schema for a string a parser turns into a value.
 *
 * A parser's error surfaces as a Zod issue (→ ZodError) instead of a bare Error, so an invalid
 * value flows through the same ConfigurationError taxonomy as every other schema field.
 *
 * @param parse - Turns the string into the value; throws when it is invalid
 * @param invalidMessage - The issue's message when the parser throws something without one
 * @returns Zod schema that accepts `string` and outputs what `parse` returns
 */
export function parsedSchema<T>(parse: (value: string) => T, invalidMessage: string) {
  return z.string().transform((val, ctx): T => {
    try {
      return parse(val);
    } catch (err) {
      ctx.addIssue({ code: "custom", message: errorMessage(err, invalidMessage) });
      return z.NEVER;
    }
  });
}

// ============================================================================
// Byte Size
// ============================================================================

/**
 * Zod schema for human-readable byte size environment variables.
 *
 * Accepts strings like `"10mb"`, `"500kb"`, `"1.5gb"`, or plain byte
 * counts like `"1048576"`. Transforms the input to a `number` (bytes)
 * via {@link parseByteSize}.
 *
 * @param defaultValue - Default value as human-readable string (e.g. `'10mb'`)
 * @returns Zod schema that accepts `string` and outputs `number` (bytes)
 *
 * @example
 * ```typescript
 * // In env schema:
 * LOG_MAX_FILE_SIZE: byteSizeSchema('10mb').pipe(z.number().int().min(1024)),
 * ```
 */
export function byteSizeSchema(defaultValue: string) {
  return parsedSchema(parseByteSize, "invalid byte size").prefault(defaultValue);
}

// ============================================================================
// Duration
// ============================================================================

const durationValue = () => parsedSchema(parseDuration, "invalid duration");

/**
 * Zod schema for human-readable duration environment variables.
 *
 * Accepts strings like `"15m"`, `"1.5h"`, `"500ms"`, `"2d"`, or plain
 * millisecond counts like `"900000"`. Transforms the input to a `number`
 * (milliseconds) via {@link parseDuration}.
 *
 * @param defaultValue - Default value as human-readable string (e.g. `'15m'`)
 * @returns Zod schema that accepts `string` and outputs `number` (milliseconds)
 *
 * @example
 * ```typescript
 * // In env schema:
 * MCP_RATE_LIMIT_WINDOW_MS: durationSchema('15m').pipe(z.number().int().min(1000)),
 * ```
 */
export function durationSchema(defaultValue: string) {
  return durationValue().prefault(defaultValue);
}

/**
 * Like {@link durationSchema} without a default: a positive duration, or `undefined` when unset.
 *
 * @example
 * ```typescript
 * // In env schema:
 * OTEL_METRIC_EXPORT_INTERVAL: optionalDurationSchema(),
 * ```
 */
export function optionalDurationSchema() {
  return durationValue().pipe(z.number().int().positive()).optional();
}

/**
 * One readable line per Zod issue: `path: message`, or just the message for the schema's root.
 *
 * @param error - The validation error
 * @param options.section - Path of the validated value inside a larger document
 * @param options.separator - Joins the path segments (default `.`)
 */
export function formatZodIssues(
  error: ZodError,
  { section, separator = "." }: { readonly section?: string; readonly separator?: string } = {},
): string[] {
  return error.issues.map((issue) => {
    const path = [...(section === undefined ? [] : [section]), ...issue.path].join(separator);
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}
