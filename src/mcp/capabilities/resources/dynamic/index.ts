/**
 * Dynamic Resources — Public Surface
 *
 * @module mcp/capabilities/resources/dynamic
 */

export {
  DynamicResourceRegistry,
  getDynamicResourceRegistry,
  configureDynamicResourceRegistry,
} from "./dynamic-resource-registry.js";

export type { DynamicResourceEntry } from "./dynamic-resource-registry.js";

export { defineDynamicResourceTemplate } from "./define-dynamic-resource-template.js";
