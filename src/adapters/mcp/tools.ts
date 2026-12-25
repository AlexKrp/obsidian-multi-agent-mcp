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
	readonly changesNotes?: true;
	/** It changes something, but no note. */
	readonly acts?: true;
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
		acts: true,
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
			'is missing and why. A text over about 50,000 bytes does not fit: read it in parts with content_from, ' +
			'starting at 0. With the offset of a heading, content_from reads from that heading on. It does not ' +
			'list the links themselves: use read_note_links.',
		session: 'required',
		without: ['max_results'],
		wording: { path: NOTE_PATH },
	},
	{
		name: 'read_note_links',
		description:
			'List the links of one note. direction="out", the default, is what it links to; "in" is what links ' +
			'to it; "both" is both. Use it to walk from one note to related ones. Incoming links walk the ' +
			'whole link index, so ask for them only when you need them. path_prefix keeps the notes of one folder. ' +
			'It returns paths, not note text, paged with meta.next_cursor.',
		session: 'required',
		wording: { path: NOTE_PATH },
	},
	{
		name: 'search_text',
		description:
			'Find notes by the words in them. Every word must appear somewhere, in any order, and may be part ' +
			'of a longer word; there are no phrases and no search by meaning, so try other wordings, or ' +
			'search_semantic, before concluding that nothing exists. Filter by folder or tag when you can: each candidate costs a file ' +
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
	{
		name: 'list_folder',
		description:
			'List what is directly inside one folder: subfolders, each with how many notes it holds, and files, ' +
			'also ones that are not notes. Leave out path for the top of the vault. Use it to learn how a vault is ' +
			'organised, or where a new note belongs. It costs no read budget. To list all notes under a folder, ' +
			'use search_metadata with path_prefix.',
		session: 'required',
	},
	{
		name: 'list_tags',
		description:
			'List the tags in use and how many notes have each, most used first. Use it before filtering by tag, ' +
			'or before tagging a note, so that you use the spelling this vault uses. It reads no notes.',
		session: 'required',
	},
	{
		name: 'list_properties',
		description:
			'List the property names in use and how many notes have each, most used first. Use it before searching ' +
			'by property or setting one, so that you use the name this vault uses. Names only, not values.',
		session: 'required',
	},
	{
		name: 'find_daily_note',
		description:
			"Say where the user's daily note is, for today or another day, and whether it exists. Use it whenever " +
			'the user says "today\'s note", and never guess the path. It creates nothing: if exists is false and ' +
			'you should write to it, create it at that path with plan_changes: create_from_template with template_path if ' +
			'there is one, or else create_file. If the template cannot be used, read it and fill it in yourself.',
		session: 'required',
	},
	{
		name: 'read_workspace',
		description:
			'Say which note the user has in front of them, and what else is open. Use it when they say "this note" ' +
			'or "the note I have open". Paths only: read the text with read_note.',
		session: 'required',
	},
	{
		name: 'open_note',
		description:
			'Show a note to the user in Obsidian. It changes what is on their screen, so do it only when they ask ' +
			'to see or open something, not after every edit.',
		session: 'required',
		acts: true,
	},
	{
		name: 'search_semantic',
		description:
			'Find notes by meaning when you do not know the words they use, or pass related_to to find notes close to ' +
			'one note, linked or not. Each result names its closest section: read just that with read_note and ' +
			'content_from set to offset. The closest notes come back even when none fits, so judge the text, not the ' +
			'score. For exact words, names, or codes use search_text. It needs a plugin the user may not have: on ' +
			'FEATURE_DISABLED or INTEGRATION_UNAVAILABLE, use search_text.',
		session: 'required',
	},
	{
		name: 'change_note',
		description:
			'Make one change to one note, in one step. Read the note first, or only the section you will change, and ' +
			'pass its revision. Choose the smallest operation that does the job. The answer confirms the change, so ' +
			'there is no need to read the note again, and its new_revision is the expected_revision of your next ' +
			'change to it. On REVISION_CONFLICT nothing was written: read and try again, at most twice, then report ' +
			'it. After a lost answer send exactly the same call: it is never made twice. Report the change_id, ' +
			'because undo_changes needs it.',
		session: 'required',
		changesNotes: true,
	},
	{
		name: 'plan_changes',
		description:
			'Work out one change to one note and see it as a diff. Nothing is written until apply_changes. Read ' +
			'the note first and pass its revision as expected_revision; null is only for creating a note. Choose the ' +
			'smallest operation that does the job: replace_file needs the whole text and is rarely right. ' +
			'create_from_template runs one of the user\'s own templates; find them with list_folder. If it ' +
			'asks something, the refusal names the question: answer from what the user said, or ask them. One ' +
			'plan is one operation on one note. For another change to the same note, apply the first, then plan ' +
			'with the new_revision it returned. A plan lasts ten minutes.',
		session: 'required',
		wording: {
			expected_revision:
				'The revision from read_note, or new_revision from your last change to this note. Null means the ' +
				'note must not exist, which only create_file and create_from_template take.',
		},
	},
	{
		name: 'apply_changes',
		description:
			'Write a planned change to the vault. It is written only if the note is still as it was when you ' +
			'planned. On REVISION_CONFLICT nothing was written: read the note again, plan again on the new text, ' +
			'and after two more failures stop and report it. If an answer is lost, repeat the same call with the ' +
			'same key: it is never applied twice. Report the change_id with your result, because undoing needs it.',
		session: 'required',
		changesNotes: true,
		wording: {
			idempotency_key:
				'Unique text for this one change: use its change_id. Send the same key again after a lost answer.',
		},
	},
	{
		name: 'undo_changes',
		description:
			"Put a note back as it was before an applied change, yours or another agent's. It is refused with " +
			'REVISION_CONFLICT if the note changed since, so undo several changes to one note newest first. An ' +
			'undo is a change too, and its own change_id undoes it. Undoing create_file deletes the note, so it ' +
			'needs the "delete" feature.',
		session: 'required',
		changesNotes: true,
		wording: {
			idempotency_key:
				'Unique text for this one undo: use "undo " and the change_id. Send the same key again after a lost answer.',
		},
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
				annotations:
					text.changesNotes === true
						? { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
						: { readOnlyHint: text.acts !== true, ...(text.name === 'open_note' ? { destructiveHint: false, idempotentHint: true } : {}) },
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
		// As the routes answer: a misspelt limit that is ignored costs an agent the whole note.
		additionalProperties: false,
	};
}

function resolve(schema: Json, components: Readonly<Record<string, Json>>): Json {
	const ref = schema['$ref'];
	return typeof ref === 'string' ? (components[ref.slice(COMPONENT.length)] ?? {}) : schema;
}

/**
 * Copy a schema so that it stands alone: every component it reaches moves into its own `$defs`.
 *
 * `discriminator` is left out: it is an OpenAPI keyword, and its mapping points at components a tool lacks.
 */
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
			Object.entries(value).filter(([key]) => key !== 'discriminator').map(([key, inner]) => {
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
