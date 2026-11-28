/**
 * Config Extensions
 *
 * Allows consumer projects to register custom config sections that
 * are recognized during config file loading and validated with
 * consumer-provided Zod schemas.
 *
 * This enables consumer-specific config file sections (e.g., `[myapp]`)
 * without the framework rejecting the file for "unknown sections".
 *
 * @example
 * ```typescript
 * import { registerConfigSection, getAppConfig, z } from 'mcp-server-framework';
 *
 * // Register a custom section with a Zod schema
 * registerConfigSection('myapp', z.object({
 *   url: z.url(),
 *   timeout_ms: z.number().int().positive().optional(),
 * }));
 *
 * // After config is loaded, retrieve the validated section data
 * const appConfig = getAppConfig<{ url: string; timeout_ms?: number }>('myapp');
 * ```
 *
 * @module config/extensions
 */

import type { ZodObject, ZodType } from "zod";
import { ConfigurationError } from "../errors/categories/validation.js";
import { isConfigInitialized } from "./init-state.js";
import { CONFIG_FILE_SECTIONS } from "./file/schema.js";

// ============================================================================
// Types
// ============================================================================

/**
 * A registered config section with its schema and parsed data.
 *
 * @internal
 */
interface RegisteredSection {
  /** Zod schema for validation */
  readonly schema: ZodType;
  /** Whether losing the section could lift a limit the server enforces (see {@link ConfigSectionOptions}) */
  readonly protective: boolean;
  /** Parsed and validated data (set after config file loading) */
  data: unknown;
}

/** How the framework treats a registered config section. */
export interface ConfigSectionOptions {
  /**
   * The section limits what the server offers, allows or reveals — a tool allowlist, extra
   * redaction rules. A config file found in the working directory is normally ignored when it is
   * invalid, because it may belong to another program. One that sets a protective section stops
   * the start instead, as one with `[auth]` or `[security]` does: ignoring it would quietly lift
   * the limit.
   *
   * @default false
   */
  readonly protective?: boolean | undefined;
}

// ============================================================================
// Registry
// ============================================================================

/** Registered consumer config sections */
const registeredSections = new Map<string, RegisteredSection>();

/** Reserved section names derived from the framework config file schema */
const RESERVED_SECTIONS = new Set(Object.keys(CONFIG_FILE_SECTIONS));

/** Environment variables consumers read themselves (see {@link registerEnvVariables}). */
const registeredEnvVariables = new Set<string>();

/**
 * Make a plain object schema strict. Recognized through its definition, because `instanceof` fails
 * when the consumer has its own copy of zod. `catchall` is what `z.strictObject()`, `z.looseObject()`
 * and `.catchall()` set.
 */
function rejectUnknownKeys(schema: ZodType): ZodType {
  // @type-narrowing — the definition of an object schema has `catchall`, the base type does not say so
  const def = schema.def as { type: string; catchall?: ZodType };
  // @type-narrowing — the check established that this is a ZodObject
  return def.type === "object" && def.catchall === undefined ? (schema as ZodObject).strict() : schema;
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Register a custom config section for consumer use.
 *
 * Must be called **before** config initialization (i.e., before the
 * first call to `getFrameworkConfig()`). Registered sections:
 *
 * 1. Are recognized in config files (no "unknown section" error)
 * 2. Are validated against the provided Zod schema. A plain `z.object()` also rejects unknown
 *    keys at its top level, so typos do not go unnoticed. Everything else is up to the schema:
 *    nested objects, and schemas using `z.looseObject()`, `.catchall()`
 * 3. Can be retrieved via `getAppConfig(name)`
 *
 * @param name - Section name as it appears in the config file (e.g., 'myapp')
 * @param schema - Zod schema to validate the section data
 * @param options - Whether the section is protective; see {@link ConfigSectionOptions}
 * @throws {ConfigurationError} If the section name is reserved, already registered,
 *   or config has already been initialized
 *
 * @example
 * ```typescript
 * registerConfigSection('myapp', z.object({
 *   url: z.url(),
 *   api_key: z.string().optional(),
 * }));
 *
 * // A section that limits what the server offers:
 * registerConfigSection('tools', z.object({ allowed: z.array(z.string()) }), { protective: true });
 * ```
 */
export function registerConfigSection(name: string, schema: ZodType, options: ConfigSectionOptions = {}): void {
  const sectionName = name.toLowerCase();

  // Guard: Must be called before config initialization
  if (isConfigInitialized()) {
    throw ConfigurationError.invalid(
      `Cannot register config section '${sectionName}': config has already been initialized. ` +
        "Call registerConfigSection() before the first getFrameworkConfig() call.",
    );
  }

  if (RESERVED_SECTIONS.has(sectionName)) {
    throw ConfigurationError.invalid(`Cannot register config section '${sectionName}': reserved by the framework`);
  }

  if (registeredSections.has(sectionName)) {
    throw ConfigurationError.invalid(`Config section '${sectionName}' is already registered`);
  }

  registeredSections.set(sectionName, {
    schema: rejectUnknownKeys(schema),
    protective: options.protective === true,
    data: undefined,
  });
}

/**
 * Name the environment variables the consumer reads itself, so that they count as known.
 *
 * At start-up the framework reports every `MCP_*` variable it does not know, with the closest name
 * it does know: a mistyped name otherwise does nothing, and nobody notices. A consumer whose own
 * settings use the `MCP_` prefix names them here. Variables with other prefixes are not checked.
 *
 * Must be called **before** config initialization, like {@link registerConfigSection}.
 *
 * @param names - Variable names, exactly as they are spelled
 * @throws {ConfigurationError} If config has already been initialized
 *
 * @example
 * ```typescript
 * registerEnvVariables(["MCP_MYAPP_TIMEOUT", "MCP_MYAPP_MODE"]);
 * ```
 */
export function registerEnvVariables(names: Iterable<string>): void {
  if (isConfigInitialized()) {
    throw ConfigurationError.invalid(
      "Cannot register environment variables: config has already been initialized. " +
        "Call registerEnvVariables() before the first getFrameworkConfig() call.",
    );
  }
  for (const name of names) registeredEnvVariables.add(name);
}

/**
 * The environment variables consumers registered.
 *
 * @internal
 */
export function getRegisteredEnvVariables(): ReadonlySet<string> {
  return registeredEnvVariables;
}

/**
 * Retrieve the validated data for a registered config section.
 *
 * Returns `undefined` if:
 * - The section was not present in the config file
 * - Config has not been loaded yet
 *
 * @param name - Section name (case-insensitive)
 * @returns The validated section data, or `undefined`
 *
 * @example
 * ```typescript
 * interface MyAppConfig {
 *   url: string;
 *   timeout_ms?: number;
 * }
 * const config = getAppConfig<MyAppConfig>('myapp');
 * if (config) {
 *   console.log(config.url);
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- Intentional: T enables consumer-side type inference
export function getAppConfig<T = unknown>(name: string): T | undefined {
  const section = registeredSections.get(name.toLowerCase());
  // @type-narrowing — section.data is `unknown`; caller provides generic T for domain-specific typing
  return section?.data as T | undefined;
}

// ============================================================================
// Internal API (used by loader)
// ============================================================================

/**
 * Get all registered consumer section names.
 *
 * Used by the config file loader to recognize consumer sections
 * instead of reporting them as unknown sections.
 *
 * @internal
 */
export function getRegisteredSectionNames(): ReadonlySet<string> {
  return new Set(registeredSections.keys());
}

/**
 * Get the names of the registered sections that are protective.
 *
 * Used by the config file loader to decide whether an invalid discovered file may be ignored.
 *
 * @internal
 */
export function getProtectiveSectionNames(): readonly string[] {
  return [...registeredSections].filter(([, section]) => section.protective).map(([name]) => name);
}

/**
 * Get the Zod schema for a registered section.
 *
 * @internal
 */
export function getRegisteredSectionSchema(name: string): ZodType | undefined {
  return registeredSections.get(name.toLowerCase())?.schema;
}

/**
 * Store validated data for a registered section.
 *
 * Called by the config file loader after parsing and validating
 * a consumer section from the config file.
 *
 * @internal
 */
export function setRegisteredSectionData(name: string, data: unknown): void {
  const section = registeredSections.get(name.toLowerCase());
  if (section) {
    section.data = data;
  }
}

/**
 * Drop the data of all registered sections. For a config file that gets discarded after its
 * sections were stored.
 *
 * @internal
 */
export function clearRegisteredSectionData(): void {
  for (const section of registeredSections.values()) {
    section.data = undefined;
  }
}
