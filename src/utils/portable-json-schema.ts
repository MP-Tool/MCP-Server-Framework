/**
 * Tool schemas in the forms every client understands.
 *
 * Zod 4 writes two shapes that are valid JSON Schema but not portable, and that a schema author
 * cannot spell differently:
 *
 * - `{}` — "any value" — where a free-form object allows further properties. Clients and linters
 *   (MCP Inspector) want the explicit `additionalProperties: true`.
 * - `type: ["string", "null"]` for a nullable primitive. A client that maps tool schemas onto a
 *   single-`type` dialect (such as the OpenAPI subset of Gemini function declarations) may reject
 *   the tool or drop the constraint; `anyOf` branches with one `type` each are understood
 *   everywhere.
 *
 * {@link portableJsonSchema} rewrites both into their equivalent portable form and leaves
 * everything else as it is.
 *
 * @module utils/portable-json-schema
 */

type JsonSchema = Record<string, unknown>;

/** Keywords whose subschema may be the bare boolean `true`. */
const BOOLEAN_KEYWORDS = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "additionalItems",
  "unevaluatedItems",
]);
/** Keywords holding one subschema (`items` may also hold a list). */
const SINGLE_KEYWORDS = new Set([
  "items",
  "contains",
  "not",
  "propertyNames",
  "if",
  "then",
  "else",
  "additionalProperties",
  "unevaluatedProperties",
  "additionalItems",
  "unevaluatedItems",
  "contentSchema",
]);
/** Keywords holding a list of subschemas. */
const LIST_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
/** Keywords holding named subschemas. */
const MAP_KEYWORDS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]);

const JSON_TYPES = new Set(["null", "boolean", "object", "array", "number", "string", "integer"]);

const NUMBER_KEYWORDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"];
/** The keywords that only constrain values of one type — they go with that type's branch. */
const TYPE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  string: ["minLength", "maxLength", "pattern", "format", "contentEncoding", "contentMediaType", "contentSchema"],
  number: NUMBER_KEYWORDS,
  integer: NUMBER_KEYWORDS,
  array: [
    "items",
    "prefixItems",
    "contains",
    "minContains",
    "maxContains",
    "minItems",
    "maxItems",
    "uniqueItems",
    "additionalItems",
    "unevaluatedItems",
  ],
  object: [
    "properties",
    "patternProperties",
    "additionalProperties",
    "unevaluatedProperties",
    "propertyNames",
    "required",
    "minProperties",
    "maxProperties",
    "dependentRequired",
    "dependentSchemas",
  ],
};

function isSchemaObject(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A `type` array of distinct JSON types — the form that is split into `anyOf` branches. */
function isTypeUnion(type: unknown): type is string[] {
  return (
    Array.isArray(type) &&
    type.length > 0 &&
    type.every((t) => typeof t === "string" && JSON_TYPES.has(t)) &&
    new Set(type).size === type.length
  );
}

/** `{ type: [a, b] }` → `{ anyOf: [{ type: a, …a's keywords }, { type: b, … }] }`. */
function splitTypeUnion(node: JsonSchema): JsonSchema {
  const { type, ...rest } = node;
  if (!isTypeUnion(type)) return node;
  if (type.length === 1) return { ...rest, type: type[0] };

  const moved = new Set(type.flatMap((t) => TYPE_KEYWORDS[t] ?? []));
  const branches = type.map((t) => {
    const branch: JsonSchema = { type: t };
    for (const keyword of TYPE_KEYWORDS[t] ?? []) if (keyword in rest) branch[keyword] = rest[keyword];
    return branch;
  });
  const kept = Object.fromEntries(Object.entries(rest).filter(([keyword]) => !moved.has(keyword)));
  if (kept["anyOf"] === undefined) return { ...kept, anyOf: branches };
  // An anyOf of its own stays; the split joins it through allOf.
  const allOf = Array.isArray(kept["allOf"]) ? kept["allOf"] : [];
  return { ...kept, allOf: [...allOf, { anyOf: branches }] };
}

function rewrite(node: unknown, keyword: string | undefined): unknown {
  if (!isSchemaObject(node)) return node;
  // "Any further property": an empty schema says the same as `true`, but less clearly.
  if (keyword !== undefined && BOOLEAN_KEYWORDS.has(keyword) && Object.keys(node).length === 0) return true;

  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (MAP_KEYWORDS.has(key) && isSchemaObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, rewrite(child, key)]));
    } else if (LIST_KEYWORDS.has(key) && Array.isArray(value)) {
      out[key] = value.map((child) => rewrite(child, key));
    } else if (SINGLE_KEYWORDS.has(key)) {
      out[key] = Array.isArray(value) ? value.map((child) => rewrite(child, key)) : rewrite(value, key);
    } else {
      // Annotations and values (enum, const, default, examples) are data, not schemas.
      out[key] = value;
    }
  }
  return splitTypeUnion(out);
}

/**
 * The portable form of a JSON Schema: `{}` under `additionalProperties` (and the other keywords
 * that take a boolean) becomes `true`, and a `type` array becomes `anyOf` branches with one
 * `type` each, carrying that type's keywords. Both rewrites keep the meaning. Returns a new
 * schema; the one given is not changed.
 */
export function portableJsonSchema<T>(schema: T): T {
  return rewrite(schema, undefined) as T;
}
