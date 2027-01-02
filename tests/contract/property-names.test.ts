/** One property, though its accent is stored in two ways that look the same. */

import { describe, expect, it } from 'vitest';

import { setUp } from '../support/mcp-harness.js';

const ONE = 'Caf\u00e9';
const TWO = 'Cafe\u0301';
const note = (...lines: readonly string[]): string => `---\n${lines.join('\n')}\n---\nBody\n`;

const start = async () => {
	const { connect, changes } = await setUp(undefined, ['changes'], 'writer', [
		{ path: 'One.md', content: note(`${ONE}: x`), properties: { [ONE]: 'x' } },
		{ path: 'Two.md', content: note(`${TWO}: x`), properties: { [TWO]: 'x' } },
		{ path: 'Both.md', content: note(`${ONE}: 1`, `${TWO}: 2`), properties: { [ONE]: 1, [TWO]: 2 } },
		{ path: 'Plain.md', content: note('Cafe: x'), properties: { Cafe: 'x' } },
	]);
	const { call, open } = await connect();
	const session = await open();
	const change = async (path: string, operation: object) =>
		call('change_note', { session, path, expected_revision: (await call('read_note', { session, path })).data['revision'], operation });
	return { call, session, change, text: (path: string) => changes.text(path) };
};

describe('a property name with an accent stored in another way', () => {
	it.each([['one character', ONE], ['two characters', TWO]])('is found, asked for as %s, and comes back under that name', async (_, name) => {
		const { call, session } = await start();
		const found = [
			{ path: 'One.md', properties: { [name]: 'x' } },
			{ path: 'Two.md', properties: { [name]: 'x' } },
		];
		const byProperty = await call('search_metadata', { session, property: { name, equals: 'x' } });
		expect(byProperty.data['results']).toMatchObject(found);
		const byText = await call('search_text', { session, query: 'Body', filters: { properties: { [name]: 'x' } } });
		expect(byText.data['results']).toMatchObject(found);
	});

	it('is changed and removed where it is, and never added a second time', async () => {
		const { call, session, change, text } = await start();
		const before = text('Two.md');
		const set = await change('Two.md', { type: 'set_properties', properties: { [ONE]: 'y' } });
		expect(text('Two.md')).toBe(note(`${TWO}: y`));
		expect((await call('undo_changes', { session, change_id: set.data['change_id'], idempotency_key: 'u' })).ok).toBe(true);
		expect(text('Two.md')).toBe(before);
		await change('One.md', { type: 'remove_properties', names: [TWO] });
		expect(text('One.md')).toBe('Body\n');
	});

	it('means the one spelled as sent, when a note has both', async () => {
		const { change, text } = await start();
		await change('Both.md', { type: 'set_properties', properties: { [TWO]: 3 } });
		expect(text('Both.md')).toBe(note(`${ONE}: 1`, `${TWO}: 3`));
		await change('Both.md', { type: 'set_properties', properties: { [ONE]: 4, [TWO]: 5 } });
		expect(text('Both.md')).toBe(note(`${ONE}: 4`, `${TWO}: 5`));
	});

	it('is one property when a change names it both ways', async () => {
		const { change } = await start();
		const { error } = await change('Two.md', { type: 'set_properties', properties: { [ONE]: 1, [TWO]: 2 } });
		expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
	});
});
