/**
 * Validation Error Classes
 *
 * Errors related to input validation and configuration:
 * - ValidationError: Input validation failures
 * - ConfigurationError: Configuration/environment errors
 *
 * @module errors/categories/validation
 */

import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { ZodError } from "zod";
import { AppError, ErrorCodes, VALIDATION_LIMITS, REDACTED_PLACEHOLDER } from "../core/index.js";
import { isSensitiveKey } from "../../utils/sensitive-keys.js";
import { formatZodIssues } from "../../utils/zod-helpers.js";
import type { ValidationErrorOptions, ValidationIssue, BaseErrorOptions } from "../core/index.js";

// ============================================================================
// Validation Error
// ============================================================================

/**
 * Error thrown when input validation fails.
 *
 * Integrates with Zod for schema validation errors.
 *
 * @example
 * ```typescript
 * // From Zod error
 * throw ValidationError.fromZodError(zodError, 'Invalid server configuration');
 *
 * // Manual validation
 * throw new ValidationError('Server name is required', {
 *   field: 'server',
 *   value: undefined
 * });
 *
 * // Using factory methods
 * throw ValidationError.fieldRequired('server');
 * ```
 */
export class ValidationError extends AppError {
  /** The field that failed validation */
  readonly field?: string | undefined;

  /** The invalid value (sanitized) */
  readonly value?: unknown;

  /** All validation issues (for multi-field validation) */
  readonly issues?: ValidationIssue[] | undefined;

  constructor(message: string, options: ValidationErrorOptions = {}) {
    super(message, {
      code: ErrorCodes.VALIDATION_ERROR,
      statusCode: 400,
      mcpCode: ErrorCode.InvalidParams,
      cause: options.cause,
      recoveryHint: options.recoveryHint,
      context: {
        ...options.context,
        field: options.field,
        // Don't include actual value in context to avoid sensitive data leaks
        hasValue: options.value !== undefined,
      },
    });

    this.field = options.field;
    // Sanitize the value - don't store sensitive information
    this.value = this.sanitizeValue(options.value, options.field);
    this.issues = options.issues;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Value Sanitization
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Sanitize a value for safe storage/logging.
   * Removes potential sensitive data.
   */
  private sanitizeValue(value: unknown, fieldName?: string): unknown {
    if (value === undefined || value === null) {
      return value;
    }

    // Check for potential secrets based on field name
    if (fieldName && isSensitiveKey(fieldName)) {
      return REDACTED_PLACEHOLDER;
    }

    // For strings, truncate and indicate type
    if (typeof value === "string") {
      if (value.length > VALIDATION_LIMITS.MAX_STRING_DISPLAY_LENGTH) {
        return `[string:${value.length} chars]`;
      }
      return value;
    }

    // For objects/arrays, indicate structure only
    if (typeof value === "object") {
      if (Array.isArray(value)) {
        return `[array:${value.length} items]`;
      }
      return `[object:${Object.keys(value).length} keys]`;
    }

    return value;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a ValidationError from a Zod error.
   */
  static fromZodError(zodError: ZodError, message?: string): ValidationError {
    const issues: ValidationIssue[] = zodError.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
      code: issue.code,
    }));

    const primaryIssue = issues[0];
    const errorMessage = message || primaryIssue?.message || "Validation failed";

    return new ValidationError(errorMessage, {
      field: primaryIssue?.path,
      issues,
      cause: zodError,
      recoveryHint: "Check the input parameters against the expected schema.",
    });
  }

  /**
   * Create a ValidationError for a required field.
   */
  static fieldRequired(field: string): ValidationError {
    return new ValidationError(`Field '${field}' is required`, {
      field,
      recoveryHint: `Provide a value for the required field '${field}'.`,
    });
  }

  /**
   * Create a ValidationError for an invalid field value.
   */
  static fieldInvalid(field: string, value?: unknown): ValidationError {
    return new ValidationError(`Invalid value for field '${field}'`, {
      field,
      value,
      recoveryHint: `Check the value provided for '${field}' and ensure it meets the requirements.`,
    });
  }

  /**
   * Create a ValidationError for a type mismatch.
   */
  static fieldTypeMismatch(field: string, expectedType: string): ValidationError {
    return new ValidationError(`Field '${field}' must be of type ${expectedType}`, {
      field,
      recoveryHint: `Field '${field}' must be of type '${expectedType}'.`,
    });
  }

  /**
   * Create a ValidationError for minimum value constraint.
   */
  static fieldMin(field: string, min: number): ValidationError {
    return new ValidationError(`Field '${field}' must be at least ${min}`, {
      field,
      recoveryHint: `Provide a value of at least ${min} for '${field}'.`,
    });
  }

  /**
   * Create a ValidationError for maximum value constraint.
   */
  static fieldMax(field: string, max: number): ValidationError {
    return new ValidationError(`Field '${field}' must be at most ${max}`, {
      field,
      recoveryHint: `Provide a value of at most ${max} for '${field}'.`,
    });
  }

  /**
   * Create a ValidationError for pattern mismatch.
   */
  static fieldPattern(field: string): ValidationError {
    return new ValidationError(`Field '${field}' does not match the required pattern`, {
      field,
      recoveryHint: `Ensure '${field}' matches the expected format.`,
    });
  }
}

// ============================================================================
// Configuration Error
// ============================================================================

/**
 * Error thrown when configuration is invalid.
 *
 * @example
 * ```typescript
 * throw new ConfigurationError('Missing required environment variable: API_URL');
 *
 * // Using factory methods
 * throw ConfigurationError.missingEnvVar('API_URL');
 * throw ConfigurationError.invalidEnvVar('API_PORT', 'must be a number');
 * ```
 */
export class ConfigurationError extends AppError {
  /** The configuration key that is invalid */
  readonly configKey?: string | undefined;

  /** Everything wrong with the configuration, one entry per problem */
  readonly findings: readonly string[];

  constructor(
    message: string,
    options: Omit<BaseErrorOptions, "code"> & {
      configKey?: string | undefined;
      findings?: readonly string[] | undefined;
    } = {},
  ) {
    super(message, {
      code: ErrorCodes.CONFIGURATION_ERROR,
      statusCode: 500, // Configuration errors are server-side
      mcpCode: ErrorCode.InternalError,
      cause: options.cause,
      recoveryHint: options.recoveryHint,
      context: {
        ...options.context,
        configKey: options.configKey,
      },
    });

    this.configKey = options.configKey;
    this.findings = options.findings ?? [message];
  }

  /** A message with its findings listed below it. */
  private static listFindings(heading: string, findings: readonly string[]): string {
    return `${heading}:\n${findings.map((finding) => `  - ${finding}`).join("\n")}`;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a ConfigurationError for a missing environment variable.
   */
  static missingEnvVar(varName: string): ConfigurationError {
    return new ConfigurationError(`Missing required environment variable: ${varName}`, {
      configKey: varName,
      recoveryHint: `Set the environment variable '${varName}' in your configuration.`,
    });
  }

  /**
   * Create a ConfigurationError for an invalid environment variable value.
   */
  static invalidEnvVar(varName: string, reason: string): ConfigurationError {
    return new ConfigurationError(`Invalid value for environment variable ${varName}: ${reason}`, {
      configKey: varName,
      recoveryHint: `Check the value of '${varName}': ${reason}.`,
    });
  }

  /**
   * Create a ConfigurationError with a custom message.
   */
  static invalid(message: string): ConfigurationError {
    return new ConfigurationError(`Invalid configuration: ${message}`, {
      recoveryHint: "Review your configuration settings and correct any issues.",
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Config File Factory Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a ConfigurationError for an explicitly specified config file that doesn't exist.
   */
  static fileNotFound(filePath: string): ConfigurationError {
    return new ConfigurationError(`Config file not found: ${filePath}`, {
      configKey: "MCP_CONFIG_FILE_PATH",
      recoveryHint: `Ensure the file '${filePath}' exists or remove the MCP_CONFIG_FILE_PATH environment variable.`,
    });
  }

  /**
   * Create a ConfigurationError for a file that could not be read.
   */
  static fileReadFailed(filePath: string, cause?: Error): ConfigurationError {
    return new ConfigurationError(`Failed to read config file: ${filePath}`, {
      configKey: "MCP_CONFIG_FILE_PATH",
      cause,
      recoveryHint: `Check file permissions and path for '${filePath}'.`,
    });
  }

  /**
   * Create a ConfigurationError for a TOML/YAML parse failure.
   */
  static fileParseFailed(filePath: string, cause?: Error): ConfigurationError {
    return new ConfigurationError(`Failed to parse config file: ${filePath}`, {
      configKey: "MCP_CONFIG_FILE_PATH",
      cause,
      recoveryHint: `Check the syntax of '${filePath}' — ensure it is valid TOML or YAML.`,
    });
  }

  /**
   * Create a ConfigurationError for a config file that cannot be used and must not be skipped:
   * one set via `MCP_CONFIG_FILE_PATH`, or a discovered one that sets a protective part
   * (`[auth]`, `[security]`, the audit trail, or a consumer section registered as protective).
   *
   * @param findings - Everything wrong with the file, one entry per problem
   * @param options.discovered - Whether the file was found in the working directory
   * @param options.protects - The protective parts a discovered file sets, as `[auth]` or `[logging] audit_file`
   */
  static invalidFile(
    filePath: string,
    findings: readonly string[],
    { discovered, protects = [] }: { readonly discovered: boolean; readonly protects?: readonly string[] },
  ): ConfigurationError {
    const source = discovered ? "found in the working directory" : "set via MCP_CONFIG_FILE_PATH";
    const what =
      protects.length > 0
        ? new Intl.ListFormat("en", { type: "conjunction" }).format(protects)
        : "settings that protect the server";
    return new ConfigurationError(
      ConfigurationError.listFindings(`Invalid config file '${filePath}' (${source})`, findings),
      {
        configKey: "MCP_CONFIG_FILE_PATH",
        findings,
        recoveryHint: discovered
          ? `Fix the listed problems. The file sets ${what}, so the server does not start without it. ` +
            "If it is not meant for this server, move it, point MCP_CONFIG_FILE_PATH at the right file, " +
            "or set MCP_CONFIG_DISCOVERY=false to start without looking for one."
          : "Fix the listed problems, or unset MCP_CONFIG_FILE_PATH to start without this file.",
      },
    );
  }

  /**
   * Create a ConfigurationError for schema validation failures in the ENVIRONMENT.
   *
   * Without it a single mistyped variable — a non-numeric port, an unknown log level — surfaces as
   * a raw `ZodError` stack trace pointing into `node_modules/zod`, which tells an
   * operator nothing about which variable is wrong.
   *
   * Cross-field constraints report both offending names in `path`, so those are joined
   * rather than shown as a single key.
   */
  static envValidationFailed(zodError: ZodError): ConfigurationError {
    const findings = formatZodIssues(zodError, { separator: " / " });
    const keys = [...new Set(zodError.issues.flatMap((i) => i.path.map(String)))];

    return new ConfigurationError(ConfigurationError.listFindings("Invalid environment configuration", findings), {
      ...(keys.length === 1 && keys[0] !== undefined && { configKey: keys[0] }),
      findings,
      recoveryHint: "Correct the listed environment variables (or the matching keys in your config file).",
    });
  }

  /**
   * Create a ConfigurationError for an unsupported config file extension.
   */
  static unsupportedFormat(extension: string): ConfigurationError {
    return new ConfigurationError(
      `Unsupported config file format: ${extension}. Supported: .toml, .yaml, .yml, .json`,
      {
        configKey: "MCP_CONFIG_FILE_PATH",
        recoveryHint: `Supported formats: .toml, .yaml, .yml, .json`,
      },
    );
  }

  /**
   * Create a ConfigurationError for cross-field validation failures.
   *
   * Used after merging all config sources (env + file + overrides)
   * to validate constraints that span multiple fields.
   */
  static constraintViolation(message: string, fields: string[]): ConfigurationError {
    return new ConfigurationError(message, {
      context: { fields },
      recoveryHint: `Check the relationship between: ${fields.join(", ")}`,
    });
  }
}
