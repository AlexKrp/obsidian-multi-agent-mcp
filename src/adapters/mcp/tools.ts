/**
 * The MCP tools, generated from the app's own OpenAPI document.
 *
 * A tool's name is its route's `operationId`. Only the descriptions, and the parameter wording that
 * is wrong outside a URL, are written by hand. See docs/internal/agent-tools.md.
 */

import type { Tool } from '@modelcontextprotocol/server';

import { LIMITS, MAX_BYTES_PER_RESPONSE } from '../../core/limits.js';
import type { FeatureId } from '../../toggles.js';

type Json = Record<string, unknown>;

interface ToolText {
	/** The route's `operationId`. */
	readonly name: string;
	readonly description: string;
	/** With `opened`, a call without a session gets one. */
	readonly session: 'optional' | 'opened';
	/** Inputs left out because they do nothing useful for an agent. */
	readonly without?: readonly string[];
	/** Input descriptions that replace the route's and the shared ones. */
	readonly wording?: Readonly<Record<string, string>>;
	/** Listed only for a role that may change notes. */
	readonly forWriters?: true;
	readonly changesNotes?: true;
	/** It changes something, but no note. */
	readonly acts?: true;
	/** Input schemas that replace the route's, where that would repeat another tool. The app still checks the real one. */
	readonly schemas?: Readonly<Record<string, Json>>;
	/** Listed only while this feature is on. */
	readonly feature?: FeatureId;
	/** Added to the description for a role that may change notes. */
	readonly whenWriting?: string;
	/** Added after that, for the same roles, while its feature is on. */
	readonly whenOn?: { readonly feature: FeatureId; readonly text: string };
}

// Every agent pays for every word below at every step, so each one is here because an agent goes wrong without it.

const EXPECTED_REVISION = 'The revision you read, or new_revision of your last change to this note. Null only to create a note.';

/** Inputs that mean the same in every tool that takes them. */
const SHARED_WORDING: Readonly<Record<string, string>> = {
	path: 'Vault-relative path, such as "Projects/Roadmap.md".',
	path_prefix: 'Only this folder, subfolders included.',
	max_response_bytes: `Content bytes, at most ${String(MAX_BYTES_PER_RESPONSE)}.`,
	max_results: 'Most entries a page.',
	cursor: 'meta.next_cursor of the page before.',
	expected_revision: EXPECTED_REVISION,
	idempotency_key: 'Use the change_id.',
};

const TOOL_TEXTS: readonly ToolText[] = [
	{
		name: 'open_session',
		description:
			'Optional: the first answer of any tool opens a session for you. Use this to name yours, to ask for the ' +
			'right to change notes, or, with your own session, to open one for a subagent with fewer rights: put its ' +
			'data.credential_id in that subagent\'s task, and never your own. If waiting_for_user is true, tell the ' +
			'user to press Allow in Obsidian, then stop. A session ends after an hour without a call.',
		session: 'optional',
		acts: true,
		schemas: {
			session: { type: 'string', description: 'Yours, when opening one for a subagent. Leave it out to get one for yourself.' },
			rights: { type: 'string', enum: ['read', 'write'] },
			folder: { type: 'string', description: 'With "write": changes only in this folder.' },
		},
		wording: { name: 'What the user sees, such as "research-2".' },
	},
	{
		name: 'read_capabilities',
		description:
			'Which features are on, the limits, and what you may do. Use it after FEATURE_DISABLED, ' +
			'PERMISSION_DENIED, or RATE_LIMITED. It says nothing about the notes.',
		session: 'optional',
	},
	{
		name: 'read_note',
		description:
			'Read one note: its text, properties, tags, headings, link counts, and the revision a change needs. If you ' +
			'need one part of a note, read just that with section. If you do not know its headings, ' +
			'include="metadata" gives everything but the text. "tags" holds the #tags in the text; the others are in ' +
			'properties.tags. If meta.truncated is true, meta.omitted names what is missing.',
		session: 'opened',
		without: ['max_results'],
		wording: {
			include: '"metadata" for everything but the text.',
			section:
				'Only the text under this heading, subheadings included. Exactly as written, without the hashes. If ' +
				'several headings read the same, put the ones above first: "Project A > Tasks".',
			content_from:
				'Only the text from this character on: content_range.to of the answer before, until it equals total. With ' +
				'section, total is where that ends.',
		},
	},
	{
		name: 'read_note_links',
		description:
			'List what one note links to (direction "out", the default), what links to it ("in"), or "both". Links in ' +
			'properties are included. When only one folder matters, set path_prefix. Paths, not text. If ' +
			'meta.next_cursor is present there are more.',
		session: 'opened',
		wording: {
			direction: '"out", "in", or "both".',
			max_inbound_rows: 'Leave it out.',
		},
	},
	{
		name: 'search_text',
		description:
			'Find notes by words. Every word must appear, in any order, and may be part of a longer word. Words in ' +
			'double quotes must stand together. Filter by folder or tag when you can: every candidate costs a file read. ' +
			'If meta.next_cursor is present there are more. If meta.scan.resume_at is present, not every ' +
			'note was read: wait meta.scan.retry_after_ms and repeat the call with that resume_at before you say that ' +
			'nothing exists. If nothing is found, try other words, or search_semantic.',
		session: 'opened',
		wording: {
			query: 'Words, separated by spaces. Not empty: search_metadata lists notes without words.',
			resume_at: 'meta.scan.resume_at of a search that stopped early, with everything else unchanged.',
		},
	},
	{
		name: 'search_metadata',
		description:
			'Find notes by file name, folder, tags, or one property, such as {"name": "status", "equals": "draft"}, without ' +
			'reading them. With no filter it lists every note. meta.scan.files_matched counts all matches, so ask for ' +
			'max_results 1 when you only need the number. For words inside notes use search_text.',
		session: 'opened',
		wording: { name: 'Part of the file name.', tags: 'Tags a note must all have. "project" also finds "project/obsidian".' },
	},
	{
		name: 'read_context',
		description:
			'Read one note with what surrounds it, in one call: any of content, properties, headings, links, and ' +
			'neighbours, which are the notes linked with it, with excerpts.',
		session: 'opened',
		wording: {
			purpose: 'Why you read it. The user can see this.',
			include: 'Any of content, properties, headings, links, neighbours.',
			max_results: 'Most neighbours.',
		},
	},
	{
		name: 'list_folder',
		description:
			'List what is directly in one folder: subfolders with their number of notes, and files. For every note ' +
			'under a folder use search_metadata with path_prefix.',
		session: 'opened',
		wording: { path: 'The folder. Leave it out for the top of the vault.' },
	},
	{
		name: 'list_tags',
		description:
			'Tags in use and how many notes have each, most used first. Look here before you filter by a tag or add one, ' +
			'to use the spelling this vault uses.',
		session: 'opened',
	},
	{
		name: 'list_properties',
		description:
			'Property names in use and how many notes have each, most used first. Look here before you search by a ' +
			'property or set one.',
		session: 'opened',
	},
	{
		name: 'find_daily_note',
		description:
			'Where the daily note is, for today or another day, and whether it exists. Never guess its path. It ' +
			'creates nothing.',
		whenWriting:
			'If exists is false and you should write to it, create it at that path with create_file. ' +
			'If there is a template_path, read that template and write its text filled in.',
		whenOn: { feature: 'templates', text: 'Try create_from_template with template_path first.' },
		session: 'opened',
		wording: { date: "YYYY-MM-DD. Leave it out for the user's today." },
	},
	{
		name: 'read_workspace',
		description: 'Which note the user has in front of them ("this note"), and what else is open. Paths only.',
		session: 'opened',
	},
	{
		name: 'open_note',
		description: 'Show a note to the user in Obsidian. It changes their screen, so only when they ask to see something.',
		session: 'opened',
		acts: true,
	},
	{
		name: 'search_semantic',
		description:
			'Find notes by meaning, or with related_to the ones closest to a note. Each result names its closest ' +
			'section: read just that with read_note and content_from set to its offset. The closest come back even ' +
			'when none fits, so judge the text, not the score. For exact words, or on FEATURE_DISABLED or ' +
			'INTEGRATION_UNAVAILABLE, use search_text.',
		session: 'opened',
		wording: {
			query: 'A question or a sentence. Send this or related_to.',
			related_to: 'Path of a note.',
			max_results: 'Most notes to return. There are no pages.',
		},
	},
	{
		name: 'query_dataview',
		feature: 'dataview',
		description:
			'Ask Dataview for tasks, or for a table of notes by their fields. Use it for tasks, inline fields such as ' +
			'"Due:: 2026-01-05", comparisons, sorting, and totals; for one property use search_metadata. Start with TABLE, ' +
			'LIST, or TASK, then FROM "Folder" or #tag, as narrow as you can. A missing field counts as smaller than any ' +
			'value, so write "due AND due <= date(today)". A task without a field shows the one of its note. A row whose ' +
			'calculation fails is left out without notice. To change a task, replace the text in its "task" column; "more" is the ' +
			'rest of a task of several lines.',
		session: 'opened',
		wording: { query: 'Such as TASK FROM "Projects" WHERE !completed.', max_results: 'Most rows. There are no pages.' },
	},
	{
		name: 'change_note',
		description:
			'Change one note, in one step. Read the note first, or only the section you will change, unless ' +
			'expected_revision can be "any". Choose the smallest operation that does the job, and edit_note for several. The ' +
			'answer confirms the change, so do not read again. On ' +
			'REVISION_CONFLICT try again with "any" if recovery offers it, else after a read, at most twice, then report it. After a lost ' +
			'answer send exactly the same call: it is never made twice. Report the change_id, because undo_changes ' +
			'needs it.',
		session: 'opened',
		changesNotes: true,
		forWriters: true,
		wording: { expected_revision: `${EXPECTED_REVISION} "any" for append_to_section, or replace_text with expected_count 1.` },
	},
	{
		name: 'plan_changes',
		description:
			'The first of two steps, for replace_file and delete_file, or to see a diff before anything is written. For ' +
			'everything else use change_note, whose operations this takes too. Then call apply_changes. A plan lasts ' +
			'ten minutes.',
		session: 'opened',
		forWriters: true,
		schemas: {
			operation: {
				type: 'object',
				properties: { type: { type: 'string' } },
				required: ['type'],
				description: '{"type": "replace_file", "content": the whole new text}, {"type": "delete_file"}, or any operation of change_note.',
			},
		},
		wording: { max_response_bytes: 'Longest diff to show, in bytes. A longer one is left out.' },
	},
	{
		name: 'apply_changes',
		description:
			'Write a planned change. On REVISION_CONFLICT nothing was written: read the note and plan again, at most ' +
			'twice, then report it. After a lost answer repeat the call. Report the change_id, because undo_changes needs it.',
		session: 'opened',
		changesNotes: true,
		forWriters: true,
	},
	{
		name: 'undo_changes',
		description:
			"Put a note back as it was before one change, yours or another agent's. It is refused if the note changed " +
			'since, so undo several changes to one note newest first. An undo can be undone. Undoing create_file ' +
			'deletes the note, which needs the "delete" feature.',
		session: 'opened',
		changesNotes: true,
		forWriters: true,
		wording: { idempotency_key: 'Use "undo " and the change_id. The same key again never does it twice.' },
	},
];

/** Claude Code writes a result over 50,000 characters to a file unless the tool declares more. */
const MAX_RESULT_CHARS = LIMITS.max_bytes_per_response * 2;

/** Operations that are a feature's own. While it is off, no schema offers them. */
const OPERATION_FEATURES: Readonly<Record<string, FeatureId>> = { CreateFromTemplate: 'templates' };

const SESSION_INPUT = { type: 'string', description: 'Yours, once you have one.' };

/** One tool as listed, and the request that serves it. */
export interface McpTool {
	readonly listed: Tool;
	readonly method: string;
	readonly path: string;
	/** Whether a call without a session gets one. */
	readonly opensSession: boolean;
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

/** Build the tools, in the order an agent meets them. Without `isOn` and `mayChange`, every one of them in full. */
export function buildTools(document: ToolSource, isOn: (id: FeatureId) => boolean = () => true, mayChange = true): readonly McpTool[] {
	const components: Readonly<Record<string, Json>> = { ...document.components?.schemas };
	const operations = Object.entries((document.paths ?? {}) as Record<string, Record<string, Operation>>).flatMap(
		([path, methods]) => Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
	);

	return TOOL_TEXTS.filter(({ feature, forWriters }) => (feature === undefined || isOn(feature)) && (mayChange || forWriters !== true)).map((text) => {
		const found = operations.find(({ operation }) => operation.operationId === text.name);
		if (found === undefined) {
			throw new Error(`no route has the operationId ${text.name}, so the MCP tool cannot be built`);
		}
		const { path, method, operation } = found;
		const success = Object.entries(operation.responses).find(([status]) => status.startsWith('2'))?.[1];
		return {
			method: method.toUpperCase(),
			path,
			opensSession: text.session === 'opened',
			listed: {
				name: text.name,
				description: [
					text.description,
					...(mayChange ? [text.whenWriting, text.whenOn !== undefined && isOn(text.whenOn.feature) ? text.whenOn.text : undefined] : []),
				].filter((part) => part !== undefined).join(' '),
				inputSchema: { ...concise(selfContained(inputOf(operation, text, components), components, isOn)), type: 'object' },
				outputSchema: selfContained(success?.content?.['application/json']?.schema ?? {}, components, isOn),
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
		session: SESSION_INPUT,
		...Object.fromEntries(query.map(({ name, schema }) => [name, schema])),
		...(body['properties'] as Json | undefined),
		...text.schemas,
	};
	for (const name of text.without ?? []) {
		delete properties[name];
	}
	for (const [name, description] of Object.entries({ ...SHARED_WORDING, ...text.wording })) {
		if (properties[name] !== undefined) {
			properties[name] = { ...(properties[name] as Json), description };
		}
	}

	return {
		type: 'object',
		properties,
		required: [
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
 * So is a choice from a list, such as one operation, whose feature is off.
 */
function selfContained(schema: Json, components: Readonly<Record<string, Json>>, isOn: (id: FeatureId) => boolean): Json {
	const defs: Record<string, unknown> = {};
	const isListed = (entry: unknown): boolean => {
		const ref = (entry as Json | null)?.['$ref'];
		const feature = typeof ref === 'string' ? OPERATION_FEATURES[ref.slice(COMPONENT.length)] : undefined;
		return feature === undefined || isOn(feature);
	};
	const copy = (value: unknown): unknown => {
		if (Array.isArray(value)) {
			return value.filter(isListed).map(copy);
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

/** Keywords that tell an agent nothing its description does not. The app checks them all the same. */
const LEFT_TO_THE_APP = new Set(['example', 'examples', 'minLength', 'minItems', 'minimum', 'maxItems']);

/** Schemas that are long to write and short to say. */
const IN_SHORT: Readonly<Record<string, Json>> = {
	// A property may hold any value.
	NoteProperty: {},
	MarkdownText: { type: 'string', description: 'Markdown. Start it with a blank line to begin a new paragraph.' },
	NoteEdit: { type: 'object', description: 'Any operation here that changes text or properties.' },
};

/** An input schema without what an agent does not need. Only the top level still says that it takes no other field. */
function concise(schema: Json): Json {
	const copy = (value: unknown): unknown => {
		if (Array.isArray(value)) {
			return value.map(copy);
		}
		if (typeof value !== 'object' || value === null) {
			return value;
		}
		return Object.fromEntries(
			Object.entries(value)
				.filter(
					([key, inner]) =>
						!LEFT_TO_THE_APP.has(key) &&
						!(key === 'additionalProperties' && inner === false) &&
						!(key === 'required' && Array.isArray(inner) && inner.length === 0),
				)
				.map(([key, inner]) => [key, IN_SHORT[key] ?? copy(inner)]),
		);
	};
	return { ...(copy(schema) as Json), additionalProperties: false };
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
