/**
 * Framework Config Cache
 *
 * Provides a cached, lazily-initialized accessor for the parsed
 * framework environment configuration. Single source of truth —
 * all modules delegate to this cache instead of caching locally.
 *
 * Config sources are applied in 12-Factor priority order (highest wins):
 * 1. Defaults (from Zod schema)
 * 2. `.env` file (parsed via `dotenv.parse()` — no `process.env` mutation)
 * 3. Config file (config.toml / config.yaml / config.yml / config.json)
 * 4. Environment variables (`process.env`)
 * 5. Programmatic overrides (via `applyConfigOverrides()`)
 *
 * This follows the 12-Factor App methodology: environment variables
 * always override config file values, enabling per-deploy overrides
 * without touching configuration files.
 *
 * Derived caches in middleware (DNS rebinding, rate limiter) register
 * their reset functions so `applyConfigOverrides()` invalidates everything.
 *
 * @module config/config-cache
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parse as parseDotenv } from "dotenv";
import { parseFrameworkEnv, validateConfigConstraints, type FrameworkEnvConfig } from "./env.js";
import {
  loadConfigFile,
  mapConfigToEnvKeys,
  reportIgnoredConfigFile,
  type AuthSectionData,
  type ConfigFileResult,
} from "./file/index.js";
import { clearRegisteredSectionData } from "./extensions.js";
import { markConfigInitialized } from "./init-state.js";
import { addStartupWarning } from "./startup-messages.js";
import { reportUnknownVariables } from "./unknown-variables.js";
import { ConfigurationError } from "../errors/categories/validation.js";
import { setErrorNodeEnv } from "../errors/core/base.js";
import { errorMessage } from "../utils/error-helpers.js";
// ============================================================================
// Deferred Logger (injected after logger initialization)
// ============================================================================

const LogMessages = {
  INITIALIZED: "Configuration initialized (source: %s)",
  INITIALIZED_FILE: "Configuration initialized from %s (%s format)",
  DOTENV_LOADED: ".env file loaded: %d variable(s)",
  DOTENV_NOT_FOUND: "No .env file found — using environment variables only",
  CONFIG_FILE_DETECTED: "Config file detected: %s (format: %s)",
  OVERRIDES_APPLIED: "Programmatic config overrides applied (%d key(s))",
} as const;

/**
 * Minimal logger interface for config module.
 * Avoids direct dependency on the framework logger.
 */
interface ConfigLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
}

/** Noop logger used before the real logger is injected */
const noopLogger: ConfigLogger = {
  debug: () => {},
  info: () => {},
};

/** Injected logger instance */
let logger: ConfigLogger = noopLogger;

/**
 * Inject the framework logger into the config module.
 *
 * Called once during server startup after the logger is initialized.
 * Before injection, log calls are silently dropped (startup-critical
 * warnings use `addStartupWarning()` which writes to stderr immediately).
 *
 * @param injectedLogger - A ConfigLogger instance (caller creates child logger)
 * @internal
 */
export function setConfigLogger(injectedLogger: ConfigLogger): void {
  logger = injectedLogger;
}

// ============================================================================
// Cached Config
// ============================================================================

/** Cached config instance (lazy initialization) */
let cachedConfig: FrameworkEnvConfig | undefined;

/** Parsed `[auth]` section from the config file (nested `providers` survive here). */
let rawAuthConfig: AuthSectionData | undefined;

/** Registered satellite cache reset functions */
const satelliteResets: Array<() => void> = [];

/** Stores the config and hands on what modules below the config need from it. */
function cacheConfig(config: FrameworkEnvConfig): Readonly<FrameworkEnvConfig> {
  cachedConfig = Object.freeze(config);
  markConfigInitialized();
  setErrorNodeEnv(config.NODE_ENV);
  return cachedConfig;
}

/**
 * Returns the parsed framework environment configuration.
 *
 * The config is lazily initialized on first access and cached
 * for the lifetime of the process. This avoids re-parsing
 * environment variables on every request.
 *
 * On first call, the initialization sequence is:
 * 1. Parse environment variables (defaults + env)
 * 2. Discover and load config file (if present)
 * 3. Merge config file and overrides env config
 * 4. Validate cross-field constraints on merged result
 *
 * @returns Parsed and validated framework environment configuration
 */
export function getFrameworkConfig(): Readonly<FrameworkEnvConfig> {
  if (!cachedConfig) {
    return cacheConfig(initializeConfig());
  }
  return cachedConfig;
}

/**
 * Returns the parsed `[auth]` config-file section, or `undefined` when no config
 * file (or no `[auth]` section) was loaded.
 *
 * Exposed because the nested `[auth].providers` table cannot be represented in the
 * flat `FrameworkEnvConfig`. Lazily triggers config initialization on first access.
 *
 * @internal — consumers use `resolveAuthConfig()` rather than this raw accessor.
 */
export function getRawAuthConfig(): AuthSectionData | undefined {
  // Ensure the config file has been loaded (populates rawAuthConfig as a side effect).
  getFrameworkConfig();
  return rawAuthConfig;
}

/**
 * Registers a satellite cache reset function.
 *
 * Modules that derive cached values from the framework config
 * (e.g., allowed hosts list, rate limiter instance) register their
 * reset functions here so `applyConfigOverrides()` can invalidate them.
 *
 * @param resetFn - Function that clears the satellite cache
 * @internal
 */
export function registerCacheReset(resetFn: () => void): void {
  if (!satelliteResets.includes(resetFn)) {
    satelliteResets.push(resetFn);
  }
}

/**
 * Applies programmatic overrides to the framework configuration cache.
 *
 * This bridges the gap between programmatic `createServer()` options and
 * the environment-based framework configuration. Called early in the server
 * startup sequence (before transport creation) to ensure all downstream
 * modules see consistent configuration.
 *
 * Only non-undefined values are applied — environment variables remain
 * the default source for any unspecified options.
 *
 * Automatically invalidates satellite caches (rate limiter, DNS rebinding, etc.)
 * since the underlying config has changed.
 *
 * After merging, cross-field constraints are re-validated to catch
 * invalid combinations (e.g., HTTPS mode without TLS paths).
 *
 * @param overrides - Partial config to merge into the cached configuration
 */
export function applyConfigOverrides(overrides: Partial<FrameworkEnvConfig>): void {
  // Ensure base config is initialized from environment + config file
  const base = getFrameworkConfig();

  const merged = mergeConfigValues(base, overrides);

  // Re-validate cross-field constraints after merge
  validateMergedConfig(merged);

  cacheConfig(merged);

  // Invalidate derived caches since underlying config changed
  for (const reset of satelliteResets) {
    reset();
  }

  const overrideCount = Object.values(overrides).filter((v) => v !== undefined).length;
  logger.debug(LogMessages.OVERRIDES_APPLIED, overrideCount);
}

// ============================================================================
// Initialization
// ============================================================================

/** Copy of an env record without its unset and blank values. */
function definedValues(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[1].trim() !== "",
    ),
  );
}

/** The `.env` file in the working directory, read once (see {@link loadDotenvFile}). */
let dotenvValues: Record<string, string> | undefined;

/**
 * The variables the framework reads its settings from, merged in its order of precedence: the
 * `.env` file in the working directory (lowest), then `fileValues`, then the process environment
 * (highest). An empty value in `.env` or the environment counts as unset — compose writes `${VAR}`
 * as "" when `VAR` is unset —, so it neither shadows a lower source nor fails a setting.
 *
 * For a consumer's own settings, so that they come from the same places as the framework's:
 * `fileValues` is its config-file section, mapped to variable names. Without this, a consumer
 * that reads only `process.env` silently ignores its settings in `.env`.
 *
 * @param fileValues - Config-file values by variable name
 * @returns The merged variables
 */
export function readEnvironment(fileValues: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> {
  dotenvValues ??= loadDotenvFile();
  return { ...definedValues(dotenvValues), ...fileValues, ...definedValues(process.env) };
}

/**
 * Initialize the framework config from all sources.
 *
 * 12-Factor Priority: Defaults → .env → Config File → env vars
 * (Programmatic overrides come later via `applyConfigOverrides()`)
 *
 * The `.env` file is read and parsed without mutating `process.env`.
 * Config file values are serialized back to string key-value pairs
 * and merged into the env source so that `process.env` always wins.
 *
 * This single-pass approach ensures Zod coercion (string → number,
 * string → boolean) happens exactly once, on the final merged source.
 */
function initializeConfig(): FrameworkEnvConfig {
  // Step 1: Name the variables nothing reads, before a start that fails on another setting ends
  reportUnknownVariables(readEnvironment());

  // Step 2: Try loading a config file
  const fileResult = loadConfigFile();
  if (fileResult) {
    logger.debug(LogMessages.CONFIG_FILE_DETECTED, fileResult.sourcePath, fileResult.format);
  }

  // Step 3: Merge .env, the config file and the environment, and parse them
  const { config, file } = parseSources(fileResult);

  // Retain the parsed [auth] section (nested providers can't live in flat config).
  rawAuthConfig = file?.rawAuth;

  // Log the initialization result
  if (file) {
    logger.info(LogMessages.INITIALIZED_FILE, file.sourcePath, file.format);
  } else {
    logger.info(LogMessages.INITIALIZED, "environment");
  }

  return config;
}

/**
 * Parse the merged sources. A file passed its own checks here, but can still be invalid
 * together with the environment. A discardable one must not stop the start then either.
 */
function parseSources(fileResult: ConfigFileResult | undefined): {
  config: FrameworkEnvConfig;
  file: ConfigFileResult | undefined;
} {
  try {
    return { config: parseMergedSources(fileResult), file: fileResult };
  } catch (error) {
    if (!fileResult?.discardable) throw error;

    // Without the file first: an invalid environment has to fail as itself, not as the file.
    const config = parseMergedSources(undefined);
    clearRegisteredSectionData();
    reportIgnoredConfigFile(
      fileResult.sourcePath,
      error instanceof ConfigurationError ? error.findings : [errorMessage(error)],
    );
    return { config, file: undefined };
  }
}

function parseMergedSources(fileResult: ConfigFileResult | undefined): FrameworkEnvConfig {
  // Merged env source in 12-Factor priority order: .env (lowest) → config file → process.env (highest)
  const fileEnvKeys = fileResult ? mapConfigToEnvKeys(fileResult.overrides) : {};

  // Parse merged source through Zod schema (single pass)
  const config = parseFrameworkEnv(readEnvironment(fileEnvKeys));

  // Validate cross-field constraints
  if (fileResult) {
    validateMergedConfig(config);
  }

  return config;
}

// ============================================================================
// dotenv Loader (Side-Effect-Free)
// ============================================================================

/**
 * Read and parse a `.env` file without mutating `process.env`.
 *
 * Uses `dotenv.parse()` (pure function) instead of `dotenv.config()`
 * to avoid global side effects. The returned object is merged with
 * `process.env` by the caller, ensuring real env vars always win.
 *
 * Silently returns an empty object when no `.env` file exists —
 * this is the normal case in Docker / CI environments.
 *
 * Security:
 * - Only reads `.env` in `process.cwd()` (no directory traversal)
 * - `.env` files should not be committed to version control
 *
 * @returns Parsed key-value pairs from the `.env` file, or empty object
 */
function loadDotenvFile(): Record<string, string> {
  // Fixed path: `.env` in the process working directory. Not derived from any request input.
  const dotenvPath = join(process.cwd(), ".env");

  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed cwd/.env path, trusted.
  if (!existsSync(dotenvPath)) {
    logger.debug(LogMessages.DOTENV_NOT_FOUND);
    return {};
  }

  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed cwd/.env path, trusted.
    const content = readFileSync(dotenvPath, "utf-8");
    const parsed = parseDotenv(content);
    logger.debug(LogMessages.DOTENV_LOADED, Object.keys(parsed).length);
    return parsed;
  } catch {
    // .env exists but can't be read (e.g., permission denied)
    addStartupWarning(`[config] .env file at ${dotenvPath} exists but could not be read — skipping`);
    return {};
  }
}

/**
 * Merges override values into a base config.
 *
 * Only non-undefined values from the overrides are applied.
 * Uses dynamic key access because the override source (env, file,
 * programmatic) is not statically known at compile time.
 *
 * @param base - The base configuration to merge into
 * @param overrides - Partial overrides to apply
 * @returns Merged configuration
 *
 * @type-narrowing Dynamic key iteration requires `Record<string, unknown>` cast
 * because `Object.entries()` erases the key type to `string`. The merged
 * result is typed as `FrameworkEnvConfig` — callers must only pass valid keys.
 */
function mergeConfigValues(base: FrameworkEnvConfig, overrides: Partial<FrameworkEnvConfig>): FrameworkEnvConfig {
  const merged = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      // @type-narrowing — Object.entries() erases key type; override keys are
      // constrained by Partial<FrameworkEnvConfig> at the call site.
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

/**
 * Validate cross-field constraints on a merged configuration.
 *
 * @throws {ConfigurationError} If constraints are violated
 */
function validateMergedConfig(config: FrameworkEnvConfig): void {
  const violations = validateConfigConstraints(config);
  if (violations.length > 0) {
    const fields = violations.flatMap((v) => [...v.path]);
    const messages = violations.map((v) => v.message).join("; ");
    throw ConfigurationError.constraintViolation(messages, fields);
  }
}
