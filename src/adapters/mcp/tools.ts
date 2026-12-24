/**
 * The MCP tools, generated from the app's own OpenAPI document.
 *
 * A tool's name is its route's `operationId`. Only the descriptions, and the parameter wording that
 * is wrong outside a URL, are written by hand. See docs/agent-tools.md.
 */

import type { Tool } from '@modelcontextprotocol/server';

import { LIMITS } from '../../core/limits.js';

type Json = Record<string, unknown>;

interface ToolText {
	/** The route's `operationId`. */
	readonly name: string;
	readonly description: string;
	/** Whether the tool takes `session`. */
	readonly session: 'none' | 'optional' | 'required';
	/** Inputs left out because they do nothing useful for an agent. */
	readonly without?: readonly string[];
	/** Input descriptions that replace the route's. */
	readonly wording?: Readonly<Record<string, string>>;
}

const NOTE_PATH =
	'The note to read, as a vault-relative path with its extension, such as "Projects/Roadmap.md". ' +
	'Plain text: do not percent-encode it.';

const TOOL_TEXTS: readonly ToolText[] = [
	{
		name: 'open_session',
		description:
			'Open your own session on this Obsidian vault. Call it once, before any tool that reads notes, and ' +
			'pass the returned data.credential_id as "session" on every later call. Each agent opens its own, ' +
			'subagents included: never reuse or hand over an id, because the user sees one row per session. ' +
			'A session ends after an hour unused; if a call answers AUTH_REQUIRED, open another.',
		session: 'none',
	},
	{
		name: 'read_capabilities',
		description:
			'Report what this server can do: which features are on, the limits that apply, and, with a ' +
			'session, what you may access. Use it when a call is refused with FEATURE_DISABLED, ' +
			'PERMISSION_DENIED, or RATE_LIMITED, or to plan a large read. It reads no notes and costs no ' +
			'read budget. It does not describe the vault content.',
		session: 'optional',
	},
	{
		name: 'read_note',
		description:
			'Read one note whose path you know: its text, properties, tags, headings, link counts, and ' +
			'revision. Pass include="metadata" to get everything except the text, which is much smaller. ' +
			'Tags set in the properties are in properties.tags; the tags field lists only #tags in the text. ' +
			'Costs one file read. If meta.truncated is true the answer is partial, and meta.omitted says what ' +
			'is missing and why. It does not list the links themselves: use read_note_links.',
		session: 'required',
		without: ['max_results'],
		wording: { path: NOTE_PATH },
	},
	{
		name: 'read_note_links',
		description:
			'List the links of one note. direction="out", the default, is what it links to; "in" is what links ' +
			'to it; "both" is both. Use it to walk from one note to related ones. Incoming links walk the ' +
			'whole link index, so ask for them only when you need them. It returns paths, not note text.',
		session: 'required',
		without: ['max_results'],
		wording: { path: NOTE_PATH },
	},
	{
		name: 'search_text',
		description:
			'Find notes by the words in them. Every word must appear somewhere, in any order, and may be part ' +
			'of a longer word; there are no phrases and no search by meaning, so try other wordings before ' +
			'concluding that nothing exists. Filter by folder or tag when you can: each candidate costs a file ' +
			'read, and one search reads at most 2,000. Results are paths with short ' +
			'snippets: open the good ones with read_note. If meta.next_cursor is present, it gets the next page. ' +
			'If meta.scan.resume_at is present, not every note was read: wait meta.scan.retry_after_ms, then ' +
			'repeat the call with that value as resume_at. Only then can you say that nothing exists.',
		session: 'required',
		wording: {
			query:
				'Space-separated words, all of which must appear. An empty query is refused: use search_metadata ' +
				'to list notes without words.',
		},
	},
	{
		name: 'search_metadata',
		description:
			'Find notes by tags or by one property, such as {"name": "status", "equals": "draft"}, without ' +
			'reading any note text. Neither is needed: a folder in path_prefix, or nothing at all, lists notes. ' +
			'meta.scan.files_matched counts every match, so ask with max_results 1 when you only need the number. ' +
			'It is the cheap search: prefer it when the question is about how notes are labelled. It cannot ' +
			'match words inside a note: use search_text. Results are paths, paged with meta.next_cursor.',
		session: 'required',
	},
	{
		name: 'read_context',
		description:
			'Read one note together with what surrounds it, in one call: choose any of content, properties, ' +
			'headings, links, and neighbours. Use it instead of several read_note and read_note_links calls ' +
			'when you need a note and its place in the vault. State your purpose: it is logged for the user. ' +
			'Parts that do not fit are named in meta.omitted. "similar" is not available yet.',
		session: 'required',
		wording: { path: NOTE_PATH },
	},
];

/** Claude Code writes a result over 50,000 characters to a file unless the tool declares more. */
const MAX_RESULT_CHARS = LIMITS.max_bytes_per_response * 2;

const SESSION_INPUT = { type: 'string', description: 'The data.credential_id your own open_session call returned.' };

/** One tool as listed, and the request that serves it. */
export interface McpTool {
	readonly listed: Tool;
	readonly method: string;
	readonly path: string;
}

interface Operation {
	readonly operationId?: string;
	readonly parameters?: readonly {
		readonly in: string;
		readonly name: string;
		readonly required?: boolean;
		readonly schema: Json;
	}[];
	readonly requestBody?: { readonly content: Readonly<Record<string, { readonly schema: Json }>> };
	readonly responses: Readonly<Record<string, { readonly content?: Readonly<Record<string, { readonly schema: Json }>> }>>;
}

/** The parts of the generated document this module reads. */
export interface ToolSource {
	readonly paths?: object;
	readonly components?: { readonly schemas?: object };
}

const COMPONENT = '#/components/schemas/';

/** Build every tool, in the order an agent meets them. */
export function buildTools(document: ToolSource): readonly McpTool[] {
	const components: Readonly<Record<string, Json>> = { ...document.components?.schemas };
	const operations = Object.entries((document.paths ?? {}) as Record<string, Record<string, Operation>>).flatMap(
		([path, methods]) => Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
	);

	return TOOL_TEXTS.map((text) => {
		const found = operations.find(({ operation }) => operation.operationId === text.name);
		if (found === undefined) {
			throw new Error(`no route has the operationId ${text.name}, so the MCP tool cannot be built`);
		}
		const { path, method, operation } = found;
		const success = Object.entries(operation.responses).find(([status]) => status.startsWith('2'))?.[1];
		return {
			method: method.toUpperCase(),
			path,
			listed: {
				name: text.name,
				description: text.description,
				inputSchema: { ...selfContained(inputOf(operation, text, components), components), type: 'object' },
				outputSchema: selfContained(success?.content?.['application/json']?.schema ?? {}, components),
				annotations: { readOnlyHint: text.name !== 'open_session' },
				_meta: { 'anthropic/maxResultSizeChars': MAX_RESULT_CHARS },
			},
		};
	});
}

function inputOf(operation: Operation, text: ToolText, components: Readonly<Record<string, Json>>): Json {
	const query = (operation.parameters ?? []).filter((parameter) => parameter.in === 'query');
	const body = resolve(operation.requestBody?.content['application/json']?.schema ?? {}, components);

	const properties: Record<string, unknown> = {
		...(text.session === 'none' ? {} : { session: SESSION_INPUT }),
		...Object.fromEntries(query.map(({ name, schema }) => [name, schema])),
		...(body['properties'] as Json | undefined),
	};
	for (const name of text.without ?? []) {
		delete properties[name];
	}
	for (const [name, description] of Object.entries(text.wording ?? {})) {
		properties[name] = { ...(properties[name] as Json), description };
	}

	return {
		type: 'object',
		properties,
		required: [
			...(text.session === 'required' ? ['session'] : []),
			...query.filter(({ required }) => required === true).map(({ name }) => name),
			...((body['required'] as readonly string[] | undefined) ?? []),
		],
	};
}

function resolve(schema: Json, components: Readonly<Record<string, Json>>): Json {
	const ref = schema['$ref'];
	return typeof ref === 'string' ? (components[ref.slice(COMPONENT.length)] ?? {}) : schema;
}

/** Copy a schema so that it stands alone: every component it reaches moves into its own `$defs`. */
function selfContained(schema: Json, components: Readonly<Record<string, Json>>): Json {
	const defs: Record<string, unknown> = {};
	const copy = (value: unknown): unknown => {
		if (Array.isArray(value)) {
			return value.map(copy);
		}
		if (typeof value !== 'object' || value === null) {
			return value;
		}
		return Object.fromEntries(
			Object.entries(value).map(([key, inner]) => {
				if (key !== '$ref' || typeof inner !== 'string') {
					return [key, copy(inner)];
				}
				const name = inner.slice(COMPONENT.length);
				if (!(name in defs)) {
					defs[name] = {}; // Claimed first, so a schema that refers to itself ends.
					defs[name] = copy(name === 'Session' ? withoutToken(components[name]) : components[name]);
				}
				return [key, `#/$defs/${name}`];
			}),
		);
	};
	const root = copy(resolve(schema, components)) as Json;
	return Object.keys(defs).length === 0 ? root : { ...root, $defs: defs };
}

/** `Session` as MCP publishes it. The token is for REST, and an agent's transcript would keep it. */
function withoutToken(session: Json | undefined): Json {
	const { token: _token, ...properties } = (session?.['properties'] ?? {}) as Json;
	return {
		...session,
		properties,
		required: ((session?.['required'] ?? []) as readonly string[]).filter((name) => name !== 'token'),
	};
}
