import { parse, stringify } from 'yaml';

import { useYaml } from '../src/core/vault/yaml.js';

/** As `parseYaml` and `stringifyYaml` in Obsidian 1.13.4 and 1.16.2 answered for 180 values. `task e2e:check` asks the real ones. */
export const obsidianYaml = {
	parse: (text: string): unknown => parse(text, { logLevel: 'error' }),
	stringify: (value: unknown): string => stringify(value, { lineWidth: 0, nullStr: '' }),
};

useYaml(obsidianYaml);

// Obsidian runs in a window, where it is the same object. Fake timers then work for both names.
Object.assign(globalThis, { window: globalThis });
