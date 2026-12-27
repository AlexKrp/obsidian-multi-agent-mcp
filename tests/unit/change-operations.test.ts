import { describe, expect, it } from 'vitest';

import { diffOf, editNote, scopesOf, type EditOperation, type NoteEdit } from '../../src/core/changes/operations.js';

const NOTE = `---
# kept
title: "Alpha"
tags:
- one
- two
done: false
---
# Alpha
intro

## Tasks
- a

### Later
- b

## Notes
text

# Beta
## Tasks
- c
`;

const refusal = (content: string, operation: EditOperation): Record<string, unknown> => {
	try {
		editNote(content, operation);
	} catch (error: unknown) {
		return (error as { recovery: { parameters: Record<string, unknown> } }).recovery.parameters;
	}
	throw new Error('expected a refusal');
};

describe('several edits', () => {
	const several = (...edits: readonly NoteEdit[]) => ({ type: 'edit_note', edits }) as const;

	it('are made in order, each on the result of the one before', () => {
		const next = editNote(NOTE.replace(/\n/g, '\r\n'), several(
			{ type: 'set_properties', properties: { done: true } },
			{ type: 'insert_after', heading: ['Notes'], content: '## New\nx' },
			{ type: 'append_to_section', heading: ['New'], content: 'y' },
			{ type: 'replace_text', find: 'y', replace: 'z', expected_count: 1 },
		));
		expect(next).toBe(NOTE.replace('done: false', 'done: true').replace('## Notes\ntext\n', '## Notes\ntext\n## New\nx\nz\n').replace(/\n/g, '\r\n'));
	});

	it.each<[string, NoteEdit, string]>([
		['a heading that is not there', { type: 'append_to_section', heading: ['No'], content: 'x' }, 'operation.edits[1].heading'],
		['a text that is gone by then', { type: 'replace_text', find: 'intro', replace: 'x', expected_count: 1 }, 'operation.edits[1].expected_count'],
	])('refuse all for %s, and name the edit', (_, edit, field) => {
		const operation = several({ type: 'replace_text', find: 'intro', replace: 'start', expected_count: 1 }, edit);
		expect(refusal(NOTE, operation)).toMatchObject({ field });
		expect(() => editNote(NOTE, operation)).toThrow(/^Edit 2 does not fit, so none was made\. /);
	});

	it('need the rights of all of them', () => {
		const line = { type: 'append_to_section', content: 'x' } as const;
		expect(scopesOf(several(line, line))).toEqual(['vault:update']);
		expect(scopesOf(several(line, { type: 'remove_properties', names: ['a'] }))).toEqual(['vault:update', 'metadata:write']);
	});
});

describe('sections', () => {
	it('appends to the text of a heading, above its first subheading', () => {
		const next = editNote(NOTE, { type: 'append_to_section', heading: ['Alpha', 'Tasks'], content: '- new\n' });
		expect(next).toBe(NOTE.replace('- a\n', '- a\n- new\n'));
	});

	it('appends to the end of the note without a heading, with or without a last line break', () => {
		const append = { type: 'append_to_section', content: 'end' } as const;
		expect(editNote('a\n', append)).toBe('a\nend\n');
		expect(editNote('a', append)).toBe('a\nend');
		expect(editNote('', append)).toBe('end');
	});

	it('stops a nested heading at its own parent, unlike the reference project', () => {
		expect(refusal(NOTE, { type: 'append_to_section', heading: ['Beta', 'Notes'], content: 'x' })).toMatchObject({
			available_headings: expect.arrayContaining([['Beta', 'Tasks']]) as unknown,
		});
	});

	it('refuses a heading that matches twice, and says which there are', () => {
		expect(refusal(NOTE, { type: 'replace_section', heading: ['Tasks'], content: 'x' })).toMatchObject({
			field: 'operation.heading',
			available_headings: expect.arrayContaining([['Alpha', 'Tasks'], ['Beta', 'Tasks']]) as unknown,
		});
	});

	it('replaces everything under a heading, and keeps the heading and what follows', () => {
		const next = editNote(NOTE, { type: 'replace_section', heading: ['Alpha', 'Tasks'], content: '- only' });
		expect(next).toBe(NOTE.replace('- a\n\n### Later\n- b\n', '- only\n'));
		expect(editNote('# A\nx\n# B\n', { type: 'replace_section', heading: ['A'], content: '' })).toBe('# A\n# B\n');
	});

	it('inserts around a whole section', () => {
		const heading = ['Alpha', 'Tasks'];
		expect(editNote(NOTE, { type: 'insert_before', heading, content: 'x' })).toBe(NOTE.replace('## Tasks\n- a', 'x\n\n## Tasks\n- a'));
		expect(editNote(NOTE, { type: 'insert_after', heading, content: 'x' })).toBe(NOTE.replace('- b\n', '- b\nx\n'));
	});

	it.each([
		['a blank line above, and none sent', 'a\n\n# B\n', 'x', 'a\n\nx\n\n# B\n'],
		['a blank line above, and a last line break sent', 'a\n\n# B\n', 'x\n', 'a\n\nx\n\n# B\n'],
		['a blank line above, and one sent', 'a\n\n# B\n', 'x\n\n', 'a\n\nx\n\n# B\n'],
		['a blank line above, and only that sent', 'a\n\n# B\n', '', 'a\n\n\n# B\n'],
		['a line of spaces above', 'a\n \t\n# B\n', 'x', 'a\n \t\nx\n\n# B\n'],
		['text above', 'a\n# B\n', 'x', 'a\nx\n# B\n'],
		['nothing above', '# B\n', 'x', 'x\n# B\n'],
		['properties above', '---\na: 1\n---\n# B\n', 'x', '---\na: 1\n---\nx\n# B\n'],
	])('insert_before keeps the blank line above a heading: %s', (_, note, content, wanted) => {
		const insert = { type: 'insert_before', heading: ['B'], content } as const;
		expect(editNote(note, insert)).toBe(wanted);
		const windows = (text: string): string => text.replace(/\n/g, '\r\n');
		expect(editNote(windows(note), insert)).toBe(windows(wanted));
	});

	it('keeps Windows line endings', () => {
		const next = editNote('# A\r\none\r\n', { type: 'append_to_section', heading: ['A'], content: 'two\nthree' });
		expect(next).toBe('# A\r\none\r\ntwo\r\nthree\r\n');
	});
});

describe('where a section really ends', () => {
	const replace = (content: string) => editNote(content, { type: 'replace_section', heading: ['A'], content: 'NEW' });

	it.each([
		['- ```bash\n  # comment\n  ```', 'a list'],
		['- [ ] ```\n  # comment\n  ```', 'a task'],
		['1. ~~~\n   echo\n   ~~~', 'a numbered list'],
		['- a\n    - ```js\n      x\n      ```', 'a nested list'],
	])('sees code that starts on the line of a list item: %j', (code) => {
		expect(replace(`# A\n${code}\n\n# B\nimportant\n`)).toBe('# A\nNEW\n\n# B\nimportant\n');
	});

	it('is not moved by a rule under a list, or by closed comments and code', () => {
		expect(replace('# A\n- a\n---\n<!-- x -->\n`<!--` $$x$$\n<br>\n\n# B\n')).toBe('# A\nNEW\n\n# B\n');
	});

	it.each([
		['a heading underlined with =', '# A\ntext\n\nB\n===\nkeep\n'],
		['a heading underlined with -', '# A\ntext\n\nB\n---\nkeep\n'],
		['a heading in an HTML comment', '# A\n<!--\n# old\nsecret\n-->\n'],
		['a heading in an Obsidian comment', '# A\n%%\n# old\nsecret\n%%\n'],
		['a heading in a formula', '# A\n$$\n# x\n$$\n'],
		['a heading in an HTML element', '# A\n<div>\n# x\n</div>\n\n# B\n'],
		['a heading in preformatted text', '# A\n<pre>\n\n# x\n</pre>\n\n# B\n'],
		['code that never ends', '# A\n```\n# B\nkeep\n'],
		['code in a comment', '# A\n<!--\n```\n-->\n# B\nkeep\n'],
		['list code that leaves the list', '# A\n- ```\necho\n```\n# B\nkeep\n'],
	])('is refused when unsure: %s', (_name, content) => {
		for (const type of ['replace_section', 'append_to_section', 'insert_after'] as const) {
			expect(refusal(content, { type, heading: ['A'], content: 'x' })).toMatchObject({ use: 'replace_text' });
		}
	});
});

describe('replace_text', () => {
	it('replaces every occurrence, literally', () => {
		expect(editNote('a.b a.b axb', { type: 'replace_text', find: 'a.b', replace: '$&', expected_count: 2 })).toBe('$& $& axb');
	});

	it('refuses another count, and says how many there are', () => {
		expect(refusal('x x', { type: 'replace_text', find: 'x', replace: 'y', expected_count: 1 })).toMatchObject({ found: 2 });
		expect(refusal('| a | a |', { type: 'replace_text', find: '| a |', replace: '| b |', expected_count: 1 })).toMatchObject({ found: 2 });
	});
});

describe('properties', () => {
	it('changes one and leaves every other byte alone', () => {
		const next = editNote(NOTE, { type: 'set_properties', properties: { done: true, owner: 'me: "x"' } });
		expect(next).toBe(NOTE.replace('done: false\n', "done: true\nowner: 'me: \"x\"'\n"));
	});

	it('keeps the comments and blank lines around the one it changes', () => {
		const text = '---\na: 1\n\n  # note\nb: |\n  # text\nc: 1\n---\n';
		expect(editNote(text, { type: 'set_properties', properties: { a: 2, b: 'x' } })).toBe('---\na: 2\n\n  # note\nb: x\nc: 1\n---\n');
	});

	it('writes a hash with quotes, so Obsidian does not read it as a number', () => {
		const next = editNote('---\nold: 85310e5\n---\n', { type: 'set_properties', properties: { hash: '12e7', count: 1e21 } });
		expect(next).toBe("---\nold: 85310e5\nhash: \"12e7\"\ncount: 1e+21\n---\n");
	});

	it('never touches the text below, whatever the line endings', () => {
		const text = '---\ra: 1\r---\rbody\nrest of the note';
		expect(editNote(text, { type: 'set_properties', properties: { a: 2 } })).toMatch(/\r---\rbody\nrest of the note$|\n---\rbody\nrest of the note$/);
	});

	it('removes one, and the whole block with the last one', () => {
		expect(editNote(NOTE, { type: 'remove_properties', names: ['done'] })).toBe(NOTE.replace('done: false\n', ''));
		expect(editNote('---\na: 1\n---\ntext\n', { type: 'remove_properties', names: ['a'] })).toBe('text\n');
	});

	it('adds a block where there is none', () => {
		expect(editNote('---\nmade: 2026-01-02\n---\n', { type: 'set_properties', properties: { due: '2026-12-25' } })).toBe('---\nmade: 2026-01-02\ndue: 2026-12-25\n---\n');
		expect(editNote('text\n', { type: 'set_properties', properties: { a: [1, 'b'] } })).toBe('---\na:\n  - 1\n  - b\n---\ntext\n');
	});

	it.each([
		['an anchor used further down', '---\na: &x 1\nb: *x\n---\n'],
		['YAML that does not parse', '---\na: [1\n---\n'],
		['a mapping on one line', '---\n{ a: 1 }\n---\n'],
	])('refuses %s rather than damage it', (_name, content) => {
		expect(refusal(content, { type: 'set_properties', properties: { a: 2 } })).toMatchObject({ use: 'replace_text' });
	});
});

describe('the diff', () => {
	it('shows one hunk with three lines around it', () => {
		const lines = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
		const diff = diffOf(lines.join('\n'), lines.map((line) => (line === '5' ? 'five' : line)).join('\n'));
		expect(diff).toEqual({ text: '@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8', additions: 1, deletions: 1 });
	});

	it('gives far-apart edits a hunk each, and close ones a shared hunk', () => {
		const lines = Array.from({ length: 500 }, (_, index) => `line ${String(index)}`);
		const edited = (...at: number[]): string => lines.map((line, index) => (at.includes(index) ? `${line}!` : line)).join('\n');
		const far = diffOf(lines.join('\n'), edited(1, 498));
		expect(far).toMatchObject({ additions: 2, deletions: 2 });
		expect(far.text.split('\n').filter((line) => line.startsWith('@@'))).toEqual(['@@ -1,5 +1,5 @@', '@@ -496,5 +496,5 @@']);
		const near = diffOf(lines.join('\n'), edited(10, 14));
		expect(near).toMatchObject({ additions: 2, deletions: 2 });
		expect(near.text.match(/@@ /g)).toHaveLength(1);
		expect(near.text).toContain(' line 12\n');
	});

	it('shows a new note, and nothing for no change', () => {
		expect(diffOf('', 'a\nb').text).toBe('@@ -0,0 +1,2 @@\n+a\n+b');
		expect(diffOf('a', 'a').text).toBe('');
	});
});
