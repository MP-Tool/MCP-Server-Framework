/**
 * Server Routes
 *
 * Express route handlers for server-level endpoints (health, readiness, metrics)
 * and MCP transport routers (Streamable HTTP, legacy SSE).
 *
 * @module server/routes
 */

// ===== Health & Readiness =====

export { createHealthRouter } from "./health.js";

// ===== Prometheus Metrics =====

export { createMetricsRouter } from "./metrics.js";

// ===== MCP Transport Routers =====

// ===== OAuth Router =====

export { createOAuthRouter, protectedResourceMetadataUrl } from "./oauth-router.js";
