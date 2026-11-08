/**
 * The version of mcp-server-framework itself — for a server that reports what it runs on,
 * e.g. in a health check. (The server's own version is `VERSION` in the config.)
 *
 * @module utils/framework-version
 */

import { readFileSync } from "node:fs";

/**
 * The framework's version, from its own `package.json` — which every install of the package
 * ships next to `build/`. The path is fixed: two levels up from this module, in `src/` and
 * `build/` alike.
 */
export const FRAMEWORK_VERSION: string = (
  JSON.parse(
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed path inside this package
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;
