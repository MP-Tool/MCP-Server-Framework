/**
 * Server Framework Utilities
 *
 * Generic utilities for the MCP server framework.
 * Re-exports shared utilities from the main utils module.
 *
 * @module utils
 */

// Re-export shared env helpers from main utils

// Re-export validation helpers
export {
  validateNonEmptyString,
  validateFunction,
  validateZodSchema,
  validateObject,
  validateEnum,
  validateDefinitionBase,
} from "./validation.js";

// Re-export string helpers
export { interpolate, type MessageParams } from "./string-helpers.js";
export { FRAMEWORK_VERSION } from "./framework-version.js";

// Re-export Zod schema helpers
export { booleanFromEnv, optionalBooleanFromEnv, durationSchema, caseInsensitiveEnum } from "./zod-helpers.js";
