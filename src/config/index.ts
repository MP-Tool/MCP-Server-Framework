/**
 * Server Framework Configuration
 *
 * Aggregates all framework configuration into a single module.
 * This provides a central access point for all server framework settings.
 *
 * @module config
 */

// ============================================================================
// Environment Configuration
// ============================================================================

export { type FrameworkEnvConfig } from "./env.js";
export { getFrameworkConfig, readEnvironment } from "./config-cache.js";
export { registerConfigSection, registerEnvVariables, getAppConfig, type ConfigSectionOptions } from "./extensions.js";
