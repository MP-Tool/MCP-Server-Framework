/**
 * Unknown Environment Variables
 *
 * A mistyped variable name does nothing, and nobody notices: `MCP_TOOLS_EXCLUDED_TOOL` without the
 * S leaves the tool in place. At start-up every `MCP_*` variable the server does not know is
 * reported as a warning, with the closest name it does know. Only the name: the value may be a
 * secret. The start goes on, as other programs may share the environment and the prefix.
 *
 * Only `MCP_` is checked: `LOG_*` and `OTEL_*` are common to many programs, and a consumer's own
 * prefix may be shared too (Komodo Core reads dozens of `KOMODO_*` variables).
 *
 * @module config/unknown-variables
 */

import { frameworkEnvSchema } from "./env.js";
import { getRegisteredEnvVariables } from "./extensions.js";
import { CONFIG_DISCOVERY_ENV_VAR, CONFIG_FILE_ENV_VAR } from "./file/schema.js";
import { addStartupWarning } from "./startup-messages.js";
import { editDistance } from "../utils/string-helpers.js";

/** The prefix of the variables that are checked. */
const CHECKED_PREFIX = "MCP_";

/**
 * Variables read by the MCP SDK itself, outside the framework's settings: an `http://` issuer URL
 * for development (`@modelcontextprotocol/sdk` `server/auth/router.js`).
 */
const SDK_VARIABLES = ["MCP_DANGEROUSLY_ALLOW_INSECURE_ISSUER_URL"];

/** A known name this close to an unknown one is offered as what was meant. */
const MAX_SUGGESTION_DISTANCE = 2;

/** Every variable the server knows: the framework's settings, its meta switches, the SDK's and the consumer's. */
function knownVariables(): ReadonlySet<string> {
  return new Set([
    ...Object.keys(frameworkEnvSchema.shape),
    CONFIG_FILE_ENV_VAR,
    CONFIG_DISCOVERY_ENV_VAR,
    ...SDK_VARIABLES,
    ...getRegisteredEnvVariables(),
  ]);
}

/** The known name closest to `name`, if one is close enough to be what was meant. */
function closestKnown(name: string, known: ReadonlySet<string>): string | undefined {
  let best: { readonly name: string; readonly distance: number } | undefined;
  for (const candidate of [...known].sort()) {
    const distance = editDistance(name, candidate);
    if (distance <= MAX_SUGGESTION_DISTANCE && (best === undefined || distance < best.distance)) {
      best = { name: candidate, distance };
    }
  }
  return best?.name;
}

/**
 * Report every `MCP_*` variable in `environment` that the server does not know.
 *
 * @param environment - The variables the server reads, as `readEnvironment()` returns them
 */
export function reportUnknownVariables(environment: Readonly<Record<string, string>>): void {
  const known = knownVariables();
  const unknown = Object.keys(environment)
    .filter((name) => name.startsWith(CHECKED_PREFIX) && !known.has(name))
    .sort();
  for (const name of unknown) {
    const suggestion = closestKnown(name, known);
    addStartupWarning(
      `[config] ${name} is not a setting of this server and has no effect.` +
        (suggestion === undefined ? "" : ` Did you mean ${suggestion}?`),
    );
  }
}
