import obsidianmd from 'eslint-plugin-obsidianmd';
import globals from 'globals';
import { globalIgnores, defineConfig } from 'eslint/config';

export default defineConfig(
	globalIgnores([
		'node_modules',
		'dist',
		'build',
		'main.js',
		'coverage',
		'esbuild.config.mjs',
		'version-bump.mjs',
		'versions.json',
		'package.json',
		'package-lock.json',
		'manifest.json',
		'tsconfig.json',
	]),
	{
		languageOptions: {
			globals: {
				...globals.browser,
				...globals.node,
			},
			parserOptions: {
				projectService: {
					// The contract tooling under tools/ is plain ESM the bundler runs, so
					// it sits outside tsconfig's include. It is linted through the default
					// project rather than ignored: a generator that never fails a lint run
					// is a generator nobody is checking.
					allowDefaultProject: [
						'eslint.config.mts',
						'commitlint.config.cjs',
						'tools/openapi-spec.mjs',
					],
				},
				tsconfigRootDir: import.meta.dirname,
				extraFileExtensions: ['.json'],
			},
		},
	},
	...obsidianmd.configs.recommended,
);
