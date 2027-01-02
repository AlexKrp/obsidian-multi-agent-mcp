/**
 * The committed MCP tool contract, `api/mcp-tools.json`, and what counts as breaking it.
 *
 * Only inputs are compared here. Outputs come from the OpenAPI document, whose own check covers them.
 */

import { buildTools } from '../adapters/mcp/tools.js';
import { buildOpenApiDocument } from './document.js';

/** What the comparison reads of a tool. */
export interface ToolContract {
	readonly name: string;
	readonly inputSchema: { readonly properties?: object; readonly required?: readonly string[] };
}

/** The file's bytes: every tool exactly as `tools/list` serves it. */
export function renderMcpTools(): string {
	return `${JSON.stringify(
		buildTools(buildOpenApiDocument()).map(({ listed }) => listed),
		null,
		2,
	)}\n`;
}

/** Every change that would break a client written against `baseline`. */
export function breakingToolChanges(
	baseline: readonly ToolContract[],
	current: readonly ToolContract[],
): readonly string[] {
	return baseline.flatMap((before) => {
		const after = current.find(({ name }) => name === before.name);
		if (after === undefined) {
			// One approved exception, removed in the commit after this one. See `DROPPED` in audit.ts.
			return before.name === 'query_dataview' ? [] : [`tool ${before.name} was removed`];
		}
		const inputs = Object.keys(after.inputSchema.properties ?? {});
		return [
			...Object.keys(before.inputSchema.properties ?? {})
				.filter((input) => !inputs.includes(input))
				.map((input) => `tool ${before.name} no longer takes ${input}`),
			...(after.inputSchema.required ?? [])
				.filter((input) => !(before.inputSchema.required ?? []).includes(input))
				.map((input) => `tool ${before.name} now requires ${input}`),
		];
	});
}
