/**
 * Option → Config Mapping
 *
 * Config files and programmatic options both end up as overrides of the framework config. Each
 * source declares a table of which of its options sets which config key, and this applies it:
 * only values that are set become overrides, so they do not clobber other sources.
 *
 * @module config/option-mapping
 */

import type { FrameworkEnvConfig } from "./env.js";

/**
 * One option and the config key it sets. `transform` is required when the option's type is not
 * the config key's, so a table cannot hand a key a value of the wrong type.
 */
export type OptionMapping<TSource> = {
  [TOption in keyof TSource]-?: {
    [TKey in keyof FrameworkEnvConfig]: [NonNullable<TSource[TOption]>] extends [FrameworkEnvConfig[TKey]]
      ? {
          readonly option: TOption;
          readonly env: TKey;
          readonly transform?: (value: NonNullable<TSource[TOption]>) => FrameworkEnvConfig[TKey];
        }
      : {
          readonly option: TOption;
          readonly env: TKey;
          readonly transform: (value: NonNullable<TSource[TOption]>) => FrameworkEnvConfig[TKey];
        };
  }[keyof FrameworkEnvConfig];
}[keyof TSource];

/**
 * Applies a mapping table to a set of options.
 *
 * @param source - The options; `undefined` when the section is absent
 * @returns An override for every option that is set
 */
export function mapOptions<TSource extends object>(
  source: TSource | undefined,
  mappings: readonly OptionMapping<TSource>[],
): Partial<FrameworkEnvConfig> {
  if (!source) return {};

  const overrides: Record<string, unknown> = {};
  // @type-erasure — each entry is checked where the table is declared; the loop handles any of them
  for (const { option, env, transform } of mappings as readonly {
    option: keyof TSource;
    env: string;
    transform?: (value: unknown) => unknown;
  }[]) {
    const value = source[option];
    if (value !== undefined) overrides[env] = transform ? transform(value) : value;
  }
  return overrides;
}
