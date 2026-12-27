/**
 * Obsidian's own YAML functions, so a value read here is the value Obsidian shows.
 *
 * `src/core/` imports nothing from `obsidian`, so the plugin hands them over when it loads. The tests hand over the `yaml`
 * package, which is what Obsidian uses inside.
 */
export interface Yaml {
	readonly parse: (text: string) => unknown;
	readonly stringify: (value: unknown) => string;
}

let current: Yaml | null = null;

export function useYaml(yaml: Yaml): void {
	current = yaml;
}

export function yamlFunctions(): Yaml {
	if (current === null) {
		throw new Error('useYaml has not been called.');
	}
	return current;
}
