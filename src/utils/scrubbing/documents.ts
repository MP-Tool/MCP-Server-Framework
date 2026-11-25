/**
 * Structured Documents in Strings
 *
 * A JSON or TOML document often travels as a string: a resource body, a config file kept in a
 * field (a sync's `file_contents`), a fenced block in a rendered result. Scrubbed as text, the
 * consumer's declarative rules — sibling flags, paths, dropped fields — cannot reach it, because
 * they need structure. These adapters let the scrubber recognise such a document, parse it, and
 * write it back after scrubbing it as an object.
 *
 * Format adapters only: nothing here knows what is secret.
 *
 * @module utils/scrubbing/documents
 */

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { DocumentFormat } from "./text-scan.js";

/** A parsed document and the format it was written in. */
export interface ParsedDocument {
  readonly format: DocumentFormat;
  readonly value: object;
}

/** The format a MIME type declares (`application/json`, `text/x-toml`, …), if a structured one. */
export function formatOfMimeType(mimeType: string): DocumentFormat | undefined {
  const type = mimeType.toLowerCase();
  if (type.includes("json")) return "json";
  if (type.includes("toml")) return "toml";
  return undefined;
}

/**
 * Parse `text` as a document, if it is one.
 *
 * Without a declared format, JSON is tried for text wrapped in `{…}` or `[…]`, TOML for text with a
 * table line (`[name]`, `[[name]]`) — anything else is left to the text scan. A declared format is
 * tried even without these signs, so a TOML file without tables still counts when its type says so.
 *
 * @returns The document, or `undefined` when `text` does not parse as one
 */
export function parseDocument(text: string, declared: DocumentFormat | undefined): ParsedDocument | undefined {
  if (declared !== "toml") {
    const json = parseJson(text);
    if (json !== undefined) return json;
    if (declared === "json") return undefined;
  }
  if (declared === "toml" || hasTableLine(text)) {
    try {
      return { format: "toml", value: parseToml(text) };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Write a scrubbed document back in its format. JSON keeps the indentation and the surrounding
 * whitespace of `original`; TOML is written in smol-toml's normal form, comments dropped — which is
 * why a document is only written back when scrubbing changed it.
 */
export function serializeDocument(value: unknown, format: DocumentFormat, original: string): string {
  if (format === "toml") return stringifyToml(value as Parameters<typeof stringifyToml>[0]);
  let start = 0;
  while (start < original.length && /\s/.test(original[start] as string)) start++;
  let end = original.length;
  while (end > start && /\s/.test(original[end - 1] as string)) end--;
  const body = JSON.stringify(value, null, firstIndent(original));
  return `${original.slice(0, start)}${body}${original.slice(end)}`;
}

/** A JSON object or array, if `text` (trimmed) is one. */
function parseJson(text: string): ParsedDocument | undefined {
  const trimmed = text.trim();
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return value !== null && typeof value === "object" ? { format: "json", value } : undefined;
  } catch {
    return undefined;
  }
}

/** The indentation of the first indented line, which `JSON.stringify` repeats per level; none for one line. */
function firstIndent(text: string): string | undefined {
  for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", newline + 1)) {
    let end = newline + 1;
    while (text[end] === " " || text[end] === "\t") end++;
    if (end > newline + 1 && end < text.length && !/\s/.test(text[end] as string)) {
      return text.slice(newline + 1, end);
    }
  }
  return undefined;
}

/** Whether some line of `text` is a TOML table header. */
function hasTableLine(text: string): boolean {
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    if (text[start] === "[" || text[start] === " " || text[start] === "\t") {
      if (isTableHeader(text.slice(start, end))) return true;
    }
    start = end + 1;
  }
  return false;
}

/** `[name]` or `[[name]]`, optionally indented and followed by a comment. */
function isTableHeader(line: string): boolean {
  let header = line.trim();
  const comment = header.indexOf("#");
  if (comment !== -1) header = header.slice(0, comment).trimEnd();
  const brackets = header.startsWith("[[") ? 2 : header.startsWith("[") ? 1 : 0;
  if (brackets === 0 || !header.endsWith("]".repeat(brackets))) return false;
  const name = header.slice(brackets, header.length - brackets).trim();
  return /^[\w"']/.test(name) && !name.includes("[") && !name.includes("]");
}
