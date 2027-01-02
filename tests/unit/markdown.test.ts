import { describe, expect, it } from 'vitest';

import {
	FRONT_MATTER_FENCE,
	parseNote,
	readHeadings,
	readInlineTags,
	readOutboundLinks,
	readProperties,
	readPropertyLinks,
	splitFrontMatter,
} from '../../src/core/vault/markdown.js';

/**
 * The module under test implements the snapshot guarantee from docs/internal/concurrency.md:
 * structure parsed from the bytes a response returns, never from the metadata cache.
 * These cases follow the module's own documented contract. Where a documented rule and
 * an observed result disagree, that is a finding about the module, not a threshold to
 * lower here.
 */

const FENCE = FRONT_MATTER_FENCE;

/** Newlines in a string, which is what a zero-based line number counts. */
function countNewlines(text: string): number {
	let count = 0;
	for (const character of text) {
		if (character === '\n') count += 1;
	}
	return count;
}

/** Join with LF and append a trailing newline, the way a file on disk reads. */
function note(...lines: readonly string[]): string {
	return `${lines.join('\n')}\n`;
}

describe('splitFrontMatter', () => {
	it('separates a complete block from the body', () => {
		const split = splitFrontMatter(note(FENCE, 'status: active', FENCE, '# Alpha', 'body'));

		expect(split.present).toBe(true);
		expect(split.warning).toBeNull();
		expect(split.raw.trim()).toBe('status: active');
		expect(split.body).toContain('# Alpha');
		expect(split.body).toContain('body');
	});

	it('reports no block when the first line is not a fence', () => {
		const split = splitFrontMatter(note('# Alpha', '', 'body'));

		expect(split.present).toBe(false);
		expect(split.warning).toBeNull();
		expect(split.bodyOffset).toBe(0);
		expect(split.body).toBe('# Alpha\n\nbody\n');
	});

	it('treats a --- on any later line as a thematic break, not frontmatter', () => {
		// This is the case that makes a body containing `---` safe: the fence is only
		// ever an opening fence on line one.
		const split = splitFrontMatter(note('intro', '', FENCE, 'still body'));

		expect(split.present).toBe(false);
		expect(split.warning).toBeNull();
		expect(split.body).toContain(FENCE);
	});

	it('does not close on a --- inside a fenced code block in the properties', () => {
		const split = splitFrontMatter(
			note(FENCE, 'example: |', '  before', '  ---', '  after', FENCE, 'body'),
		);

		expect(split.present).toBe(true);
		expect(split.raw).toContain('---');
		expect(split.body).toContain('body');
	});

	it('warns unterminated rather than silently dropping the note', () => {
		const split = splitFrontMatter(note(FENCE, 'status: active', 'body without a close'));

		expect(split.present).toBe(false);
		expect(split.warning).toBe('unterminated');
		// The whole input survives as the body: treating it as a block would drop half
		// the note, and treating it as clean would hide what the author meant.
		expect(split.body).toContain('body without a close');
	});

	it('tolerates a byte-order mark before the opening fence only', () => {
		// Written as an escape: a literal U+FEFF in source is irregular whitespace and
		// the linter is right to refuse it, even here where it is the subject under test.
		const withBom = splitFrontMatter(`\uFEFF${note(FENCE, 'a: 1', FENCE, 'body')}`);

		expect(withBom.present).toBe(true);
		expect(withBom.raw.trim()).toBe('a: 1');
	});

	it('reports an empty body offset for an absent block so offsets need no special case', () => {
		const split = splitFrontMatter('no properties here\n');

		expect(split.bodyOffset).toBe(0);
	});

	it('handles an empty properties block', () => {
		const split = splitFrontMatter(note(FENCE, FENCE, 'body'));

		expect(split.present).toBe(true);
		expect(split.raw.trim()).toBe('');
		expect(split.body).toBe('body\n');
	});
});

describe('readProperties', () => {
	it('reads a hash as text, and every real number as a number', () => {
		const yaml = ['a: 85310e5', 'b: 1.5', 'c: 12', 'd: 0x1f', 'e: 1e+21', 'f: [0E12, 1e-5]', 'g: "7e7"', 'h: -.inf'];
		expect(readProperties(note(FENCE, ...yaml, FENCE)).properties).toEqual({
			a: '85310e5', b: 1.5, c: 12, d: 31, e: 1e21, f: ['0E12', 1e-5], g: '7e7', h: Number.NEGATIVE_INFINITY,
		});
	});

	it('leaves text around a hash alone, and still reads the hash as text', () => {
		const yaml = ['a: 85310e5 # deployed', 'b: "see 12e7 there"', 'c: see 12e7 there', 'd: |', '  12e7', 'e: {f: [1e3, {g: 2e4}], h: 3}'];
		expect(readProperties(note(FENCE, ...yaml, FENCE)).properties).toEqual({
			a: '85310e5', b: 'see 12e7 there', c: 'see 12e7 there', d: '12e7\n', e: { f: ['1e3', { g: '2e4' }], h: 3 },
		});
	});

	it('gives sets and ordered maps as plain values, which JSON can carry', () => {
		const { properties } = readProperties(note(FENCE, 'a: !!set {x, y}', 'b: !!omap [{x: 1}]', FENCE));
		expect(JSON.parse(JSON.stringify(properties))).toEqual({ a: { x: null, y: null }, b: [{ x: 1 }] });
	});

	it('says so when an alias has nothing behind it, or points at itself', () => {
		for (const line of ['a: *missing', 'a: &x [*x]']) {
			expect(readProperties(note(FENCE, line, FENCE)).warnings).toEqual(['unparseable']);
		}
	});

	it('reads flat scalars', () => {
		const result = readProperties(note(FENCE, 'status: active', 'owner: gin', FENCE, 'body'));

		expect(result.present).toBe(true);
		expect(result.properties).toEqual({ status: 'active', owner: 'gin' });
		expect(result.warnings).toEqual([]);
	});

	it('reads nested maps and lists', () => {
		const result = readProperties(
			note(FENCE, 'owner:', '  name: gin', '  team: core', 'tags:', '  - a', '  - b', FENCE, 'body'),
		);

		expect(result.properties['owner']).toEqual({ name: 'gin', team: 'core' });
		expect(result.properties['tags']).toEqual(['a', 'b']);
		expect(result.warnings).toEqual([]);
	});

	it('keeps a colon inside a quoted value', () => {
		const result = readProperties(note(FENCE, 'title: "Release: the plan"', FENCE, 'body'));

		expect(result.properties['title']).toBe('Release: the plan');
	});

	it('reads an explicit null as null rather than as a missing key', () => {
		const result = readProperties(note(FENCE, 'owner: null', FENCE, 'body'));

		expect(result.properties).toHaveProperty('owner', null);
	});

	it('reports not_a_mapping for a block that is valid YAML but not properties', () => {
		// Every consumer of `properties` is a key lookup, so a list is not one.
		const result = readProperties(note(FENCE, '- one', '- two', FENCE, 'body'));

		expect(result.present).toBe(true);
		expect(result.properties).toEqual({});
		expect(result.warnings).toEqual(['not_a_mapping']);
	});

	it('yields readable properties AND a warning for malformed YAML, and never throws', () => {
		// A broken frontmatter block is a real note an agent is trying to read. A throw
		// here would answer INTERNAL_ERROR for user content.
		const result = readProperties(note(FENCE, 'status: active', '  bad: [unclosed', FENCE, 'body'));

		expect(result.present).toBe(true);
		expect(result.warnings).toEqual(['unparseable']);
		expect(result.properties['status']).toBe('active');
	});

	it('reports present=false with no warnings for a note with no block', () => {
		const result = readProperties('# Just a heading\n');

		expect(result.present).toBe(false);
		expect(result.properties).toEqual({});
		expect(result.warnings).toEqual([]);
	});

	it('propagates an unterminated block as a warning with present=false', () => {
		const result = readProperties(note(FENCE, 'status: active'));

		expect(result.present).toBe(false);
		expect(result.warnings).toEqual(['unterminated']);
	});
});

describe('readHeadings', () => {
	it('reads levels one through six with text and position', () => {
		const content = note(
			'# One',
			'## Two',
			'### Three',
			'#### Four',
			'##### Five',
			'###### Six',
		);

		expect(readHeadings(content).map((h) => [h.level, h.text])).toEqual([
			[1, 'One'],
			[2, 'Two'],
			[3, 'Three'],
			[4, 'Four'],
			[5, 'Five'],
			[6, 'Six'],
		]);
	});

	it('reports an offset that indexes the original input', () => {
		const content = note('intro', '', '# Alpha');

		expect(content.slice(readHeadings(content)[0]?.offset ?? 0)).toMatch(/^# Alpha/);
	});

	it('does not treat #hashtag as a heading', () => {
		// The mandatory space is what keeps a tag out of the heading list.
		expect(readHeadings(note('#hashtag', 'text'))).toEqual([]);
	});

	it('does not treat a seven-hash run as a heading', () => {
		expect(readHeadings(note('####### seven'))).toEqual([]);
	});

	it('strips a closing run of hashes from the text', () => {
		expect(readHeadings(note('## Alpha ##'))[0]?.text).toBe('Alpha');
	});

	it('accepts up to three spaces of indent and rejects four', () => {
		expect(readHeadings(note('   # Indented'))[0]?.text).toBe('Indented');
		expect(readHeadings(note('    # Too deep'))).toEqual([]);
	});

	it('ignores a heading inside a fenced code block', () => {
		const content = note('```md', '# Not a heading', '```', '# Real heading');

		expect(readHeadings(content).map((h) => h.text)).toEqual(['Real heading']);
	});

	it('ignores a heading inside a tilde fence', () => {
		const content = note('~~~', '# Not a heading', '~~~', '# Real');

		expect(readHeadings(content).map((h) => h.text)).toEqual(['Real']);
	});

	it('does not read headings out of the properties block', () => {
		const content = note(FENCE, 'status: active', FENCE, '# Body heading');

		expect(readHeadings(content).map((h) => h.text)).toEqual(['Body heading']);
	});

	it('reports a heading with no text', () => {
		expect(readHeadings(note('#')).map((h) => [h.level, h.text])).toEqual([[1, '']]);
	});

	it('does not extract setext headings, by design', () => {
		// Documented as accepted: under-reporting means "not addressable by heading",
		// whereas mislocating one points an edit at the wrong place.
		expect(readHeadings(note('Title', '====='))).toEqual([]);
	});
});

describe('readInlineTags', () => {
	it('reads a tag and keeps the source spelling', () => {
		const tags = readInlineTags(note('a line with #project in it'));

		expect(tags.map((t) => [t.tag, t.name])).toEqual([['#project', 'project']]);
	});

	it('reads a nested tag', () => {
		expect(readInlineTags(note('#project/obsidian')).map((t) => t.name)).toEqual([
			'project/obsidian',
		]);
	});

	it('reads a tag after markdown emphasis', () => {
		expect(readInlineTags(note('**#bold**')).map((t) => t.name)).toEqual(['bold']);
	});

	it('does not read a tag mid-word', () => {
		expect(readInlineTags(note('word#tag'))).toEqual([]);
	});

	it('does not read an all-numeric tag', () => {
		expect(readInlineTags(note('see #123 for details'))).toEqual([]);
	});

	it('does not read a tag inside an inline code span', () => {
		expect(readInlineTags(note('use `#hashtag` literally'))).toEqual([]);
	});

	it('does not read a tag inside a fenced code block, but does read one after it', () => {
		expect(readInlineTags(note('```', '#nope', '```', '#yes')).map((t) => t.name)).toEqual([
			'yes',
		]);
	});

	it('does not duplicate a tags: property as an inline tag', () => {
		// The caller must be able to tell "declares the tag" from "mentions the tag".
		const content = note(FENCE, 'tags:', '  - project', FENCE, 'mentions #other');

		expect(readInlineTags(content).map((t) => t.name)).toEqual(['other']);
	});

	it('drops a tag with a leading or trailing slash rather than normalising it', () => {
		// Dropped, not normalised: whether Obsidian would accept `#/foo` is not
		// documented, so guessing would invent a divergence. `#both` has neither and
		// is therefore kept.
		expect(readInlineTags(note('#/leading #trailing/ #both')).map((t) => t.name)).toEqual([
			'both',
		]);
	});

	it('reads a unicode tag', () => {
		expect(readInlineTags(note('#מדדיקה')).map((t) => t.name)).toEqual(['מדדיקה']);
	});

	it('reports offsets that index the original input, not the line', () => {
		// Regression: the offset omitted the line's own start, so every tag below
		// the first line pointed into an earlier one. A mislocated pointer sends an
		// agent to the wrong text, which is worse than omitting the tag.
		const content = note('intro line', '', '#tag');
		const offset = readInlineTags(content)[0]?.offset ?? -1;

		expect(offset).toBe(content.indexOf('#tag'));
		expect(content.slice(offset)).toMatch(/^#tag/);
	});
});

describe('parseNote', () => {
	it('derives properties, headings and tags from one string', () => {
		const parsed = parseNote(
			note(FENCE, 'status: active', FENCE, '# Alpha', '', 'body with #project'),
		);

		expect(parsed.properties['status']).toBe('active');
		expect(parsed.headings.map((h) => h.text)).toEqual(['Alpha']);
		expect(parsed.tags.map((t) => t.name)).toEqual(['project']);
		expect(parsed.warnings).toEqual([]);
	});

	it('surfaces a broken block as a warning rather than an exception', () => {
		const parsed = parseNote(note(FENCE, 'status: active', '  bad: [unclosed', FENCE, 'body'));

		expect(parsed.warnings).toEqual(['unparseable']);
		expect(parsed.properties['status']).toBe('active');
	});

	it('is safe on an empty note', () => {
		const parsed = parseNote('');

		expect(parsed.properties).toEqual({});
		expect(parsed.headings).toEqual([]);
		expect(parsed.tags).toEqual([]);
		expect(parsed.warnings).toEqual([]);
	});

	it('agrees with the three separate readers on the same input', () => {
		// The point of the single entry point is that they cannot disagree: they are
		// three views of one parse, not three reads of one file.
		const content = note(FENCE, 'status: active', FENCE, '# Alpha', '#tag');

		expect(parseNote(content).properties).toEqual(readProperties(content).properties);
		expect(parseNote(content).headings).toEqual(readHeadings(content));
		expect(parseNote(content).tags).toEqual(readInlineTags(content));
	});
});
describe('line numbering agrees with offsets', () => {
	// Both `offset` and `line` are published per heading and per tag, and a caller
	// quotes a range using the pair. If one counts the whole note and the other counts
	// only the body, they silently disagree for every note with properties — and the
	// caller gets a plausible-looking edit against the wrong lines.
	const content = note(FENCE, 'status: active', FENCE, '', '# Alpha', '', '#tag');

	it('numbers headings from the start of the note, not the body', () => {
		const headings = readHeadings(content);

		// The heading sits on the fifth line of the file and the first of the body.
		expect(headings[0]?.line).toBe(4);
		expect(content.slice(headings[0]?.offset ?? 0)).toMatch(/^# Alpha/);
	});

	it('numbers tags from the start of the note, not the body', () => {
		const tags = readInlineTags(content);

		expect(tags[0]?.line).toBe(6);
		expect(content.slice(tags[0]?.offset ?? 0)).toMatch(/^#tag/);
	});

	it('agrees with the offsets for a note with no properties', () => {
		const plain = note('', '# Plain', '', '#tag');
		const heading = readHeadings(plain)[0];
		const tag = readInlineTags(plain)[0];

		// With no block the two conventions coincide, which is why the bug survived the
		// simpler cases.
		// A zero-based `line` n means n newlines sit above it, so the count of newlines
		// in the prefix must equal the reported line. That is the whole agreement.
		expect(heading?.line).toBe(1);
		expect(countNewlines(plain.slice(0, heading?.offset ?? 0))).toBe(heading?.line);
		expect(tag?.line).toBe(3);
		expect(countNewlines(plain.slice(0, tag?.offset ?? 0))).toBe(tag?.line);
	});

	it('counts a byte-order mark before the fence as part of the first line', () => {
		// Written as an escape: a literal U+FEFF in source is irregular whitespace and
		// the linter is right to refuse it, even where it is the subject under test.
		const withBom = `\uFEFF${note(FENCE, 'a: 1', FENCE, '# Alpha')}`;

		expect(readHeadings(withBom)[0]?.line).toBe(3);
	});
});

describe('readOutboundLinks', () => {
	it('reads a wikilink and keeps the source spelling of the target', () => {
		const links = readOutboundLinks(note('See [[Projects/Research]] and [[Beta]]'));

		expect(links.map((link) => link.target)).toEqual(['Projects/Research', 'Beta']);
		// Nothing is resolved here and nothing is rewritten: no extension is added, no
		// case is folded, no path is made absolute.
		expect(links.every((link) => link.syntax === 'wikilink')).toBe(true);
		expect(links.every((link) => link.fragment === null)).toBe(true);
		expect(links.every((link) => link.text === link.target)).toBe(true);
		expect(links.every((link) => link.aliased === false)).toBe(true);
	});

	it('records the alias as the text and says there was one', () => {
		const [link] = readOutboundLinks(note('Read [[Projects/Research|the research note]]'));

		expect(link?.target).toBe('Projects/Research');
		expect(link?.text).toBe('the research note');
		expect(link?.aliased).toBe(true);
	});

	it('splits a heading fragment off the target', () => {
		// The resolver takes the target alone: `[[Beta#Heading]]` and `[[Beta]]` name
		// the same note, and a target carrying the fragment would resolve to nothing.
		const links = readOutboundLinks(note('[[Beta#Open Questions]] then [[Gamma]]'));

		expect(links.map((link) => [link.target, link.fragment])).toEqual([
			['Beta', 'Open Questions'],
			['Gamma', null],
		]);
	});

	it('keeps a block reference as a fragment rather than as a target', () => {
		const [link] = readOutboundLinks(note('![[Beta#^blockid]]'));

		expect(link?.target).toBe('Beta');
		expect(link?.fragment).toBe('^blockid');
		expect(link?.embed).toBe(true);
	});

	it('reads an embed of a wikilink and says it was one', () => {
		const links = readOutboundLinks(note('![[Diagram]] and [[Beta]]'));

		expect(links.map((link) => [link.target, link.embed])).toEqual([
			['Diagram', true],
			['Beta', false],
		]);
	});

	it('reads a markdown link with its text', () => {
		const [link] = readOutboundLinks(note('See [the research note](Projects/Research.md).'));

		expect(link?.target).toBe('Projects/Research.md');
		expect(link?.text).toBe('the research note');
		expect(link?.syntax).toBe('markdown');
		expect(link?.embed).toBe(false);
	});

	it('reads a path with spaces, written as a wikilink or in angle brackets', () => {
		const links = readOutboundLinks(note('[[Notes/My Note]] and [text](<Notes/My Note.md>)'));

		expect(links.map((link) => link.target)).toEqual(['Notes/My Note', 'Notes/My Note.md']);
	});

	it('removes a quoted title and a quoted destination, and keeps the rest verbatim', () => {
		const links = readOutboundLinks(
			note('[a](Notes/My Note.md "The title")', '[b]("Notes/Quoted.md")', '[c](Notes/A%20B.md)'),
		);

		expect(links.map((link) => link.target)).toEqual([
			'Notes/My Note.md',
			'Notes/Quoted.md',
			'Notes/A%20B.md',
		]);
		// Obsidian looks up the decoded form, and the written one is what an agent finds in the note.
		expect(links.map((link) => link.linkpath)).toEqual(['Notes/My Note.md', 'Notes/Quoted.md', 'Notes/A B.md']);
	});

	it.each([
		['[t](My%20Note.md)', 'My%20Note.md', null],
		['[t](<My Note.md#Part>)', 'My Note.md', 'Part'],
		['[t](<My Note.md> "title")', 'My Note.md', null],
		["[t](My%20Note.md 'title')", 'My%20Note.md', null],
		['[t](My%20Note.md#Part%20one "title")', 'My%20Note.md', 'Part%20one'],
		['| [[My Note.md\\|x]] |', 'My Note.md', null],
		['| [[My Note.md#Part\\|x]] |', 'My Note.md', 'Part'],
		['[[My\u00a0Note.md]]', 'My\u00a0Note.md', null],
		['[t](My%C2%A0Note.md)', 'My%C2%A0Note.md', null],
	])('looks up My Note.md for %s', (text, target, fragment) => {
		expect(readOutboundLinks(note(text))).toMatchObject([{ target, fragment, linkpath: 'My Note.md' }]);
	});

	it('leaves an encoded / or # or & as it is, as Obsidian does', () => {
		expect(readOutboundLinks(note('[t](A%2FB%23C%26D%20E.md)')).map((link) => link.linkpath)).toEqual(['A%2FB%23C%26D E.md']);
	});

	it('does not report a destination with a % that cannot be decoded, as Obsidian does not', () => {
		expect(readOutboundLinks(note('[t](100%.md)'))).toEqual([]);
		// In a wikilink a % is a character like any other.
		expect(readOutboundLinks(note('[[100%]] [[A%20B]]')).map((link) => link.linkpath)).toEqual(['100%', 'A%20B']);
	});

	it('does not report an unclosed bracket, and does not let it swallow a later link', () => {
		const links = readOutboundLinks(note('Broken [[Beta', ']] still open', 'Good [[Gamma]]'));

		expect(links.map((link) => link.target)).toEqual(['Gamma']);
	});

	it('reports every form in document order, wikilinks and markdown links together', () => {
		const links = readOutboundLinks(
			note('[[First]] then [second](Second.md) then ![[Third]] then [[Fourth|four]]'),
		);

		expect(links.map((link) => link.target)).toEqual(['First', 'Second.md', 'Third', 'Fourth']);
		expect(links.map((link) => link.line)).toEqual([0, 0, 0, 0]);
	});

	it('does not report a link inside a fenced code block', () => {
		const content = note('```md', '[[Not A Link]]', '```', 'but [[Real]] is');

		expect(readOutboundLinks(content).map((link) => link.target)).toEqual(['Real']);
	});

	it('does not report a link inside an inline code span', () => {
		const content = note('Write `[[Beta]]` to link, or [[Gamma]] to really link.');

		expect(readOutboundLinks(content).map((link) => link.target)).toEqual(['Gamma']);
	});

	it('leaves a link written in the properties to readPropertyLinks', () => {
		const content = note(FENCE, 'related: "[[Beta]]"', FENCE, 'body links [[Gamma]]');

		expect(readOutboundLinks(content).map((link) => link.target)).toEqual(['Gamma']);
	});

	it('drops a destination that cannot name a note in this vault', () => {
		// An external URL, a protocol-relative URL, a bare fragment, and an empty
		// destination are all links the note makes and none of them are vault
		// references, so none of them may appear as an unresolved one.
		const content = note(
			'[docs](https://example.com)',
			'[mail](mailto:someone@example.com)',
			'[also](//cdn.example.com/a.md)',
			'[here](#Open-Questions)',
			'[empty]()',
		);

		expect(readOutboundLinks(content)).toEqual([]);
	});

	it('drops a fragment-only wikilink, which points inside its own note', () => {
		expect(readOutboundLinks(note('[[#Open Questions]]'))).toEqual([]);
	});

	it('drops an empty target rather than reporting an empty one', () => {
		expect(readOutboundLinks(note('[[]] and [[   ]] and [[|alias only]]'))).toEqual([]);
	});

	it('treats an empty alias as no alias at all', () => {
		const [link] = readOutboundLinks(note('[[Beta|]]'));

		expect(link?.text).toBe('Beta');
		expect(link?.aliased).toBe(false);
	});

	it('reports an offset that indexes the original input', () => {
		const content = note('intro line', '', 'See [[Beta]] here.');
		const offset = readOutboundLinks(content)[0]?.offset ?? -1;

		expect(offset).toBe(content.indexOf('[[Beta]]'));
		expect(content.slice(offset)).toMatch(/^\[\[Beta\]\]/);
	});

	it('points an embed at the exclamation mark, so slicing yields the whole link', () => {
		const content = note('an ![[Diagram]] embed');
		const offset = readOutboundLinks(content)[0]?.offset ?? -1;

		expect(offset).toBe(content.indexOf('![[Diagram]]'));
		expect(content.slice(offset)).toMatch(/^!\[\[Diagram\]\]/);
	});

	it('is empty and frozen for a note with no links', () => {
		const links = readOutboundLinks(note('just prose', '', '# Heading'));

		expect(links).toEqual([]);
		expect(Object.isFrozen(links)).toBe(true);
	});

	it('is safe on an empty note', () => {
		expect(readOutboundLinks('')).toEqual([]);
	});
});

describe('readPropertyLinks', () => {
	const linkpaths = (...yaml: readonly string[]) =>
		readPropertyLinks(parseNote(note(FENCE, ...yaml, FENCE, '[[In the text]]'))).map((link) => link.linkpath);

	// What Obsidian 1.16.2 counts as a link. `task e2e:check` asks it again.
	it.each([
		['a wikilink', ['a: "[[Beta Note]]"']],
		['an alias', ['a: "[[Beta Note|x]]"']],
		['a heading', ['a: "[[Beta Note#Part]]"']],
		['an escaped pipe', ["a: '[[Beta Note\\|x]]'"]],
		['spaces inside the brackets', ['a: "[[ Beta Note ]]"']],
		['a markdown link', ['a: "[t](Beta%20Note)"']],
		['angle brackets', ['a: "[t](<Beta Note>)"']],
		['a title', ["a: '[t](Beta%20Note \"x\")'"]],
		['a markdown link with a heading', ['a: "[t](Beta%20Note#Part)"']],
		['a list', ['a:', '  - "[[Beta Note]]"']],
		['a list in a list', ['a: [["[[Beta Note]]"]]']],
		['a nested property', ['a:', '  b:', '    c: "[[Beta Note]]"']],
		['a folded text', ['a: >-', '  [[Beta Note]]']],
		['tags', ['tags: ["[[Beta Note]]"]']],
		['aliases', ['aliases: ["[[Beta Note]]"]']],
		['CRLF', ['a: "[[Beta Note]]"\r']],
	])('finds %s', (_, yaml) => {
		expect(linkpaths(...yaml)).toEqual(['Beta Note']);
	});

	it.each([
		['inside a longer text', ['a: "see [[Beta Note]]"']],
		['with a space around it', ['a: "[[Beta Note]] "']],
		['an embed', ['a: "![[Beta Note]]"']],
		['the name of a property', ['"[[Beta Note]]": 1']],
		['without quotes', ['a: [[Beta Note]]']],
		['two in one value', ['a: "[[Beta Note]] and [[Gamma]]"']],
		['a web address', ['a: "[t](https://example.com)"']],
		['its own heading', ['a: "[[#Part]]"']],
		['a number, a date, and nothing', ['a: 1', 'b: 2027-01-02', 'c:']],
	])('finds none: %s', (_, yaml) => {
		expect(linkpaths(...yaml)).toEqual([]);
	});

	it('finds none when the YAML is broken, although the value is still shown', () => {
		const broken = parseNote(note(FENCE, 'a: "[[Beta Note]]"', 'b: [', FENCE));

		expect(broken.properties).toEqual({ a: '[[Beta Note]]' });
		expect(readPropertyLinks(broken)).toEqual([]);
	});

	it('takes a % that cannot be decoded as it is written, as Obsidian does only here', () => {
		expect(linkpaths('a: "[t](100%.md)"')).toEqual(['100%.md']);
	});

	it('gives every link, in the order of the note', () => {
		expect(linkpaths('b: "[[One]]"', 'a: ["[[Two]]", "[[One]]"]')).toEqual(['One', 'Two', 'One']);
	});
});

describe('readOutboundLinks offsets and lines agree', () => {
	// Both numbers are published per link, and a caller quotes a range with the pair.
	// If one counts the whole note and the other counts only the body, they disagree
	// for every note with properties — and the caller edits the wrong lines.
	const content = note(FENCE, 'status: active', FENCE, '', '# Alpha', '', 'See [[Beta]].', '');

	it('numbers a link from the start of the note, not the body', () => {
		const [link] = readOutboundLinks(content);

		expect(link?.line).toBe(6);
		expect(content.slice(link?.offset ?? 0)).toMatch(/^\[\[Beta\]\]/);
	});

	it('keeps the pair in agreement for a note with no properties', () => {
		const plain = note('', '# Plain', '', 'See [[Beta]].');
		const [link] = readOutboundLinks(plain);

		// With no block the two conventions coincide, which is why the bug would
		// survive the simpler cases.
		expect(link?.line).toBe(3);
		expect(countNewlines(plain.slice(0, link?.offset ?? 0))).toBe(link?.line);
	});
});
