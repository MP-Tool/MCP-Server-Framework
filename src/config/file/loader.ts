/**
 * Config File Loader
 *
 * Orchestrates the config file loading pipeline:
 * 1. Discover config file (explicit path or auto-discovery)
 * 2. Parse raw content (TOML, YAML, or JSON)
 * 3. Validate: unknown sections and keys, invalid values
 * 4. Map nested structure to flat `FrameworkEnvConfig` overrides
 *
 * A file that fails any of this is a config error and is never used in part: a file found
 * by auto-discovery may not be ours, so it is discarded with a
 * logged error and the server starts without it. A file named by `MCP_CONFIG_FILE_PATH` is
 * what the operator asked for, so it aborts the start. So does a discovered file that sets a
 * protective part — `[auth]`, `[security]`, the audit trail or a consumer section registered as
 * protective: starting without it could leave the server open, or quietly stop its audit trail.
 *
 * Returns `undefined` when no config file is found — this is the
 * normal case for servers that rely solely on environment variables.
 *
 * @module config/file/loader
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, extname } from "node:path";
import { parse as tomlParse } from "smol-toml";
import { parse as yamlParse } from "yaml";
import { ConfigurationError } from "../../errors/categories/validation.js";
import { formatZodIssues } from "../../utils/zod-helpers.js";
import { addStartupError, addStartupWarning } from "../startup-messages.js";
import {
  getProtectiveSectionNames,
  getRegisteredSectionNames,
  getRegisteredSectionSchema,
  setRegisteredSectionData,
} from "../extensions.js";
import {
  configFileSchema,
  CONFIG_FILE_SECTIONS,
  mapConfigToOverrides,
  CONFIG_DISCOVERY_ENV_VAR,
  CONFIG_FILE_ENV_VAR,
  DISCOVERY_FILENAMES,
  EXTENSION_FORMAT_MAP,
} from "./schema.js";
import type { ConfigFileData, ConfigFileFormat, ConfigFileResult } from "./schema.js";
import { errorMessage } from "../../utils/error-helpers.js";
import { lookupEnvBoolean } from "../../utils/env-helpers.js";
import { escapeRegex } from "../../utils/string-helpers.js";

// ============================================================================
// Loader (Public API)
// ============================================================================

/**
 * Load and validate a config file.
 *
 * This is the single entry point for the config file subsystem.
 * The result contains `Partial<FrameworkEnvConfig>` overrides that
 * can be applied via `applyConfigOverrides()`.
 *
 * Consumer sections are only stored once the whole file passed, so a discarded file leaves
 * nothing behind.
 *
 * @returns Config file result with overrides and metadata, or `undefined` if no file was found
 *   or a discovered file was discarded
 * @throws {ConfigurationError} If an invalid file cannot be discarded (see the module comment)
 */
export function loadConfigFile(): ConfigFileResult | undefined {
  const found = discoverConfigFile();
  if (!found) {
    return undefined;
  }

  const validation = validateConfigFile(found.path);
  const discardable = found.discovered && validation.protects.length === 0;
  if ("findings" in validation) {
    if (!discardable) {
      throw ConfigurationError.invalidFile(found.path, validation.findings, {
        discovered: found.discovered,
        protects: validation.protects,
      });
    }
    reportIgnoredConfigFile(found.path, validation.findings);
    return undefined;
  }

  const { format, data, overrides, consumerSections } = validation;
  for (const [name, sectionData] of consumerSections) {
    setRegisteredSectionData(name, sectionData);
  }

  // Retain the nested [auth] section — its `providers` table cannot be flattened
  // into env-style overrides, so resolveAuthConfig() reads it from here.
  return { overrides, sourcePath: found.path, discardable, format, rawAuth: data.auth };
}

/**
 * Report a discovered config file that is not used at all.
 *
 * @param filePath - Path of the discarded file
 * @param findings - Everything wrong with it, one entry per problem
 * @internal
 */
export function reportIgnoredConfigFile(filePath: string, findings: readonly string[]): void {
  addStartupError(
    `[config] Ignoring auto-discovered config file ${filePath}, starting with environment variables and ` +
      `defaults only. It is invalid, or not meant for this server. To use a config file on purpose, set ` +
      `${CONFIG_FILE_ENV_VAR}; an invalid file then stops the start. To stop looking for one, set ` +
      `${CONFIG_DISCOVERY_ENV_VAR}=false.`,
  );
  for (const finding of findings) {
    addStartupError(`[config] ${filePath}: ${finding}`);
  }
}

// ============================================================================
// Validation
// ============================================================================

/** Framework sections whose loss could leave a server unprotected. */
const PROTECTIVE_SECTIONS = ["auth", "security"];

/** Framework keys whose loss would stop the audit trail without a word, by section. */
const PROTECTIVE_KEYS: Readonly<Record<string, readonly string[]>> = { logging: ["audit_file", "audit_tool_io"] };

/** All protective sections: the framework's and those consumers registered as protective. */
function protectiveSections(): readonly string[] {
  return [...PROTECTIVE_SECTIONS, ...getProtectiveSectionNames()];
}

/**
 * The protective parts a parsed config file sets, the way an operator writes them: `[auth]`,
 * `[logging] audit_file`. Only the top level counts for sections: a foreign file may well have
 * an `auth` key somewhere inside its own settings.
 */
function protectivePartsOf(root: Readonly<Record<string, unknown>>): string[] {
  const parts = protectiveSections()
    .filter((section) => Object.hasOwn(root, section))
    .map((section) => `[${section}]`);
  for (const [section, keys] of Object.entries(PROTECTIVE_KEYS)) {
    const table = root[section];
    if (typeof table !== "object" || table === null) continue;
    parts.push(...keys.filter((key) => Object.hasOwn(table, key)).map((key) => `[${section}] ${key}`));
  }
  return parts;
}

/**
 * The same question for a file that does not parse, so it can only be read as text: broad on
 * purpose, as a false match stops a start and a miss could leave a server open.
 */
function protectivePartsInText(content: string): string[] {
  const mentions = (pattern: string): boolean => {
    // eslint-disable-next-line security/detect-non-literal-regexp -- built from escaped names only
    return new RegExp(pattern, "m").test(content);
  };
  const parts = protectiveSections()
    .filter((section) => {
      const name = escapeRegex(section);
      return mentions(String.raw`^\s*\[?\s*${name}\b|"${name}"\s*:`);
    })
    .map((section) => `[${section}]`);
  for (const [section, keys] of Object.entries(PROTECTIVE_KEYS)) {
    const named = keys.filter((key) => mentions(String.raw`\b${escapeRegex(key)}\b`));
    parts.push(...named.map((key) => `[${section}] ${key}`));
  }
  return parts;
}

/** A config file that failed its checks. */
interface InvalidConfigFile {
  readonly findings: readonly string[];
  /** The protective parts it sets (see {@link protectivePartsOf}); empty if none */
  readonly protects: readonly string[];
}

/** A config file that passed all checks. Nothing from it has been applied yet. */
interface ValidatedConfigFile {
  readonly protects: readonly string[];
  readonly format: ConfigFileFormat;
  readonly data: ConfigFileData;
  readonly overrides: ConfigFileResult["overrides"];
  readonly consumerSections: ReadonlyMap<string, unknown>;
}

/**
 * Run all checks on a config file and collect every problem, so that one pass over the
 * file fixes it.
 */
function validateConfigFile(filePath: string): ValidatedConfigFile | InvalidConfigFile {
  let content: string;
  try {
    content = readFileSafe(filePath);
  } catch (error) {
    return { findings: [describeParseFailure(error)], protects: [] };
  }

  let parsed: ReturnType<typeof parseConfigFile>;
  try {
    parsed = parseConfigFile(filePath, content);
  } catch (error) {
    return { findings: [describeParseFailure(error)], protects: protectivePartsInText(content) };
  }

  const root = parsed.data;
  const protects = protectivePartsOf(root);
  const findings = findUnknownSections(root);

  const frameworkResult = configFileSchema.safeParse(parsed.data);
  if (!frameworkResult.success) {
    findings.push(...formatZodIssues(frameworkResult.error));
  }

  const consumerSections = new Map<string, unknown>();
  for (const name of getRegisteredSectionNames()) {
    const sectionData = parsed.data[name];
    const schema = getRegisteredSectionSchema(name);
    if (sectionData === undefined || !schema) continue;

    const sectionResult = schema.safeParse(sectionData);
    if (sectionResult.success) {
      consumerSections.set(name, sectionResult.data);
    } else {
      findings.push(...formatZodIssues(sectionResult.error, { section: name }));
    }
  }

  if (!frameworkResult.success || findings.length > 0) {
    return { findings, protects };
  }

  try {
    return {
      protects,
      format: parsed.format,
      data: frameworkResult.data,
      overrides: mapConfigToOverrides(frameworkResult.data),
      consumerSections,
    };
  } catch (error) {
    return { findings: [errorMessage(error)], protects };
  }
}

/**
 * Describe why a file could not be read or parsed. Parsers quote the surrounding lines of the
 * file below their first line, and `JSON.parse` quotes the start of the input. Those can hold
 * secrets, and this text ends up in logs.
 */
function describeParseFailure(error: unknown): string {
  const cause = error instanceof ConfigurationError && error.cause instanceof Error ? error.cause : error;
  const message = errorMessage(cause);
  return message.includes("is not valid JSON") ? "Not valid JSON" : (message.split("\n", 1)[0] ?? message);
}

// ============================================================================
// Discovery
// ============================================================================

/**
 * Discover the config file path.
 *
 * Resolution order:
 * 1. `MCP_CONFIG_FILE_PATH` env var — explicit path (must exist, must be supported format)
 * 2. Auto-discovery in `process.cwd()` — first match from {@link DISCOVERY_FILENAMES}, unless
 *    `MCP_CONFIG_DISCOVERY` switches it off
 *
 * @returns Absolute path to the config file and how it was found, or `undefined` if none found
 * @throws {ConfigurationError} If the explicit path has an unsupported extension, or
 *   `MCP_CONFIG_DISCOVERY` is no yes/no value
 */
function discoverConfigFile(): { readonly path: string; readonly discovered: boolean } | undefined {
  const explicitPath = process.env[CONFIG_FILE_ENV_VAR];
  if (explicitPath) {
    const path = resolveExplicitPath(explicitPath);
    return path === undefined ? undefined : { path, discovered: false };
  }
  if (!discoveryEnabled()) return undefined;
  const path = autoDiscover();
  return path === undefined ? undefined : { path, discovered: true };
}

/**
 * Whether to look for a config file in the working directory: on unless `MCP_CONFIG_DISCOVERY` says
 * no. Read strictly like every switch, so a typo stops the start instead of being taken as either.
 */
function discoveryEnabled(): boolean {
  const raw = process.env[CONFIG_DISCOVERY_ENV_VAR];
  if (raw === undefined || raw.trim() === "") return true;
  const enabled = lookupEnvBoolean(raw);
  if (enabled === undefined) {
    throw ConfigurationError.invalidEnvVar(CONFIG_DISCOVERY_ENV_VAR, "expected true/false, 1/0, yes/no or on/off");
  }
  return enabled;
}

/**
 * Resolve an explicitly specified config file path.
 *
 * An explicit path MUST have a supported extension — an unsupported
 * extension is always a hard error (typo in env var).
 *
 * A missing file is treated as a soft warning: the consumer may have
 * set `MCP_CONFIG_FILE_PATH` for a file that doesn't exist yet in
 * the current environment (e.g. Docker volume not mounted). The server
 * continues without config-file values.
 */
function resolveExplicitPath(rawPath: string): string | undefined {
  const absolutePath = resolve(rawPath);
  const ext = extname(absolutePath).toLowerCase();

  if (!EXTENSION_FORMAT_MAP[ext]) {
    throw ConfigurationError.unsupportedFormat(ext);
  }

  // Check existence and file-type
  let isFile = false;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- config path from trusted env var
    isFile = statSync(absolutePath).isFile();
  } catch {
    // file doesn't exist or is inaccessible — handled below
  }

  if (!isFile) {
    addStartupWarning(
      `Config file not found: ${absolutePath} (set via ${CONFIG_FILE_ENV_VAR}). ` +
        `Continuing without config file — using environment variables only.`,
    );
    return undefined;
  }

  return absolutePath;
}

/**
 * Auto-discover a config file in the current working directory.
 *
 * Iterates {@link DISCOVERY_FILENAMES} in priority order.
 * Returns `undefined` if no config file is found — this is the normal
 * case for servers that rely solely on environment variables.
 */
function autoDiscover(): string | undefined {
  const cwd = process.cwd();

  for (const filename of DISCOVERY_FILENAMES) {
    const candidate = resolve(cwd, filename);

    // eslint-disable-next-line security/detect-non-literal-fs-filename -- candidate is resolved from safe DISCOVERY_FILENAMES list
    if (existsSync(candidate)) {
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- same as above
        const stat = statSync(candidate);
        if (stat.isFile()) {
          return candidate;
        }
      } catch {
        continue;
      }
    }
  }

  return undefined;
}

// ============================================================================
// Parser
// ============================================================================

/**
 * Parse a config file into a raw object.
 *
 * Delegates to the appropriate parser based on file extension.
 * Returns a plain object — validation/mapping happens in the schema layer.
 *
 * @param filePath - Absolute path to the config file
 * @param content - The file's text
 * @returns Parsed raw object and detected format
 * @throws {ConfigurationError} On unsupported format or parse failures
 */
function parseConfigFile(
  filePath: string,
  content: string,
): {
  data: Record<string, unknown>;
  format: ConfigFileFormat;
} {
  const ext = extname(filePath).toLowerCase();
  const format = EXTENSION_FORMAT_MAP[ext];

  if (!format) {
    throw ConfigurationError.unsupportedFormat(ext);
  }

  const data = parseContent(content, format, filePath);

  return { data, format };
}

/** Read file content with error wrapping */
function readFileSafe(filePath: string): string {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is pre-validated by resolveExplicitPath / autoDiscover
    return readFileSync(filePath, "utf-8");
  } catch (cause) {
    throw ConfigurationError.fileReadFailed(filePath, cause instanceof Error ? cause : undefined);
  }
}

/** Parse content based on format */
function parseContent(content: string, format: ConfigFileFormat, filePath: string): Record<string, unknown> {
  try {
    switch (format) {
      case "toml":
        return tomlParse(content);
      case "yaml":
        return requireMapping(yamlParse(content), filePath);
      case "json":
        return requireMapping(JSON.parse(content), filePath);
    }
  } catch (cause) {
    if (cause instanceof ConfigurationError) throw cause;
    throw ConfigurationError.fileParseFailed(filePath, cause instanceof Error ? cause : undefined);
  }
}

/**
 * A parsed config file has to be a mapping: YAML and JSON can also parse to scalars, arrays or
 * null. TOML cannot.
 */
function requireMapping(parsed: unknown, filePath: string): Record<string, unknown> {
  if (parsed === null || parsed === undefined || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw ConfigurationError.fileParseFailed(
      filePath,
      new Error("Config file must contain a mapping (object), not a scalar or array"),
    );
  }

  // @type-narrowing — runtime check above validates object type, but TS keeps `unknown`
  return parsed as Record<string, unknown>;
}

// ============================================================================
// Unknown Section Detection
// ============================================================================

/**
 * Known section names derived from the config file schema.
 *
 * This ensures sync with `configFileSchema` — no manual duplication needed.
 */
const KNOWN_SECTIONS: ReadonlySet<string> = new Set(Object.keys(CONFIG_FILE_SECTIONS));

/**
 * Find sections that neither the framework nor a registered consumer knows. Unknown keys inside
 * a known section are reported by its own strict schema.
 *
 * @param root - Raw parsed config file data
 * @returns One finding per unknown section
 */
function findUnknownSections(root: Record<string, unknown>): string[] {
  const consumerSections = getRegisteredSectionNames();
  return Object.keys(root)
    .filter((name) => !KNOWN_SECTIONS.has(name) && !consumerSections.has(name))
    .map((name) => `Unknown section '${name}'`);
}
