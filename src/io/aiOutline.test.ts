import { describe, expect, it } from 'vitest';
import type { MapNode } from '../shared/types';
import { AI_OUTLINE_MAX, OutlineError, parseAiOutline, readTitle, readTopicText, toAiOutline } from './aiOutline';

const n = (id: string, text: string, children: MapNode[] = [], more: Partial<MapNode> = {}): MapNode => ({ id, text, children, ...more });
/** A tree without its ids, for comparing what a round trip kept. */
const bare = ({ id: _id, children, ...rest }: MapNode): unknown => ({ ...rest, children: children.map(bare) });

describe('toAiOutline', () => {
  it('writes one bullet per topic with its id, nested by two spaces', () => {
    const root = n('r', 'Plan', [n('a', 'First', [n('b', 'Deep')]), n('c', 'Second')]);
    expect(toAiOutline(root).text).toBe('- [#r] Plan\n  - [#a] First\n    - [#b] Deep\n  - [#c] Second');
  });

  it('writes priority, marker, importance, folding and images', () => {
    const root = n('r', 'R', [
      n('a', 'A', [n('x', 'X')], { priority: 1, emoji: '⭐', emphasis: 'key', collapsed: true }),
      n('b', 'B', [], { emphasis: 'highlight' }),
      n('c', '', [], { emphasis: 'aside', image: { key: 'img/aaaaaaaaaaaaaaaaaaaaa/b.png', w: 20, h: 20 } }),
    ]);
    expect(toAiOutline(root).text.split('\n').slice(1)).toEqual([
      '  - [#a] 🔴 ⭐ **A** {folded}', '    - [#x] X', '  - [#b] B {highlight}', '  - [#c] {aside} {image}',
    ]);
  });

  it('writes a note as quoted lines under its topic, before the subtopics, and a line break in a topic as <br>', () => {
    const root = n('r', 'two\nlines', [n('a', 'A')], { note: 'one\n\ntwo' });
    expect(toAiOutline(root).text).toBe('- [#r] two<br>lines\n  > one\n  >\n  > two\n  - [#a] A');
  });

  it('leaves notes out, or shortens them and says by how much, when asked', () => {
    const root = n('r', 'R', [], { note: 'x'.repeat(1000) });
    expect(toAiOutline(root, { notes: 'none' }).text).toBe('- [#r] R {note}');
    const short = toAiOutline(root, { notes: 'short' }).text;
    expect(short.length).toBeLessThan(500);
    expect(short).toMatch(/note shortened, 700 more characters/);
  });

  it('stops at the depth asked for and counts what is below', () => {
    const root = n('r', 'R', [n('a', 'A', [n('b', 'B', [n('c', 'C')])])]);
    expect(toAiOutline(root, { depth: 1 }).text).toBe('- [#r] R\n  - [#a] A {2 more topics inside}');
  });

  it('keeps a huge map under the limit, first by shortening notes, then by leaving out deep levels, and says so', () => {
    const noted = n('r', 'R', Array.from({ length: 40 }, (_, i) => n(`a${i}`, 'A', [], { note: 'y'.repeat(4000) })));
    const one = toAiOutline(noted);
    expect(one.text.length).toBeLessThanOrEqual(AI_OUTLINE_MAX);
    expect(one.text).toContain('[#a39]');
    expect(one.left).toMatch(/notes are shortened/i);

    const deep = n('r', 'R', Array.from({ length: 50 }, (_, i) => n(`a${i}`, 'A', Array.from({ length: 60 }, (_, j) => n(`b${i}_${j}`, 'some longer text here')))));
    const two = toAiOutline(deep);
    expect(two.text.length).toBeLessThanOrEqual(AI_OUTLINE_MAX);
    expect(two.text).toContain('[#a49] A {60 more topics inside}');
    expect(two.left).toMatch(/levels/i);

    const wide = n('r', 'R', Array.from({ length: 5000 }, (_, i) => n(`a${i}`, 'some longer text here')));
    const three = toAiOutline(wide);
    expect(three.text.length).toBeLessThanOrEqual(AI_OUTLINE_MAX);
    expect(three.left).toMatch(/cut/i);
    expect(toAiOutline(n('r', 'R')).left).toBeNull();

    // Chinese takes about a token a character, so far fewer characters fit into one answer.
    const chinese = n('r', 'R', Array.from({ length: 50 }, (_, i) => n(`a${i}`, 'A', Array.from({ length: 30 }, (_, j) => n(`b${i}_${j}`, '这是一个比较长的主题文字内容')))));
    expect(toAiOutline(chinese).left).toMatch(/levels/i);
  });

  it('shows one topic with the longest allowed note in full', () => {
    const root = n('r', 'R', [], { note: 'z'.repeat(50_000) });
    expect(toAiOutline(root).left).toBeNull();
    expect(toAiOutline(root).text).toContain('z'.repeat(50_000));
    // Also one of thousands of lines, on a topic with a large branch: `depth: 0` is what the advice says.
    const lines = n('r', 'R', Array.from({ length: 3000 }, (_, i) => n(`a${i}`, 'some longer text here')), { note: Array(5000).fill('12345678').join('\n') });
    expect(toAiOutline(lines).left).toContain('depth 0');
    expect([toAiOutline(lines, { depth: 0 }).left, toAiOutline(lines, { depth: 0 }).text.split('\n').length]).toEqual([null, 5001]);
  });
});

const ids = (node: MapNode): Set<string> => new Set([node.id, ...node.children.flatMap((c) => [...ids(c)])]);

describe('parseAiOutline', () => {
  it('reads top-level bullets as a list of topics', () => {
    expect(parseAiOutline('- A\n  - B\n- C').map(bare)).toEqual([
      { text: 'A', children: [{ text: 'B', children: [] }] }, { text: 'C', children: [] },
    ]);
    expect(parseAiOutline('- Only').map(bare)).toEqual([{ text: 'Only', children: [] }]);
  });

  it('reads headings above bullets', () => {
    expect(parseAiOutline('# A\n- x\n# B\n- y').map(bare)).toEqual([
      { text: 'A', children: [{ text: 'x', children: [] }] }, { text: 'B', children: [{ text: 'y', children: [] }] },
    ]);
  });

  it('reads quoted lines as the note of the topic above, wherever they are indented', () => {
    const [a] = parseAiOutline('- A\n  > one\n  >\n  > two\n  - B\n> for B');
    expect([a.note, a.children[0].note, a.children.length]).toEqual(['one\n\ntwo', 'for B', 1]);
  });

  it('keeps what stands before the first topic as a topic when it is quoted: there is nothing it could be a note of', () => {
    expect(() => parseAiOutline('> lonely\n- A')).toThrow(OutlineError);
  });

  it('gives a round trip back unchanged, with new ids', () => {
    const root = n('r', 'two\nlines', [
      n('a', 'A', [n('x', 'X [docs](https://example.org/a)')], { priority: 2, emoji: '✅', emphasis: 'key', collapsed: true, note: '- not a topic\n> quoted\n\nend' }),
      n('b', '- dashed', [], { emphasis: 'highlight' }),
      n('c', '# not a heading', [], { emphasis: 'aside', priority: 3 }),
    ]);
    const [back] = parseAiOutline(toAiOutline(root).text, ids(root));
    expect(bare(back)).toEqual(bare(root));
    expect(back.id).not.toBe('r');
  });

  it('refuses an empty outline and a topic that is too long, instead of cutting it', () => {
    expect(() => parseAiOutline(' \n')).toThrow(/no topics/i);
    expect(() => parseAiOutline(`- ${'x'.repeat(5001)}`)).toThrow(/5000/);
  });

  it('gives texts back unchanged that look like signs, tags, ids or line breaks', () => {
    const awkward = [
      'Use {key}', 'Footnote {note}', 'React {folded}', 'The {image}', 'x {3 more topics inside}', 'Use <br> to break', '**bold**', '⭐ Star', '🔴 red', '⭐', '{key}',
      '[#k3Jd82lsQp] in text', '[#123] Fix login', '[x] done', '- dash', '1. one', '# head', '> quote', '"quoted"', '{text:"x"}', '{text:"x', 'back\\slash {key}',
      ' padded ', 'a  \n  b', 'a\rb', 'a\u2028b', '中文 {highlight}', '[label](https://example.org/a_(b))', '`code` <b>', '{', '✅', '✅ ', 'tab\tin',
    ];
    const root = n('r', 'R', awkward.map((text, i) => n(`t${i}`, text, [], i % 2 ? { emphasis: 'key', priority: 1 } : { emoji: '📌' })));
    const [back] = parseAiOutline(toAiOutline(root).text, ids(root));
    expect(back.children.map((c) => c.text)).toEqual(awkward);
    expect(bare(back)).toEqual(bare(root));
    // An ordinary text is not dressed up for it.
    expect(toAiOutline(n('r', 'Costs: 3 < 4, "so" {maybe} [a]')).text).toBe('- [#r] Costs: 3 < 4, "so" {maybe} [a]');
  });

  it('gives notes back whole, whatever kind of line break they hold', () => {
    const note = '  indented\n\n- a\n> b\nu\u2028v\u2029w\n\ttab ';
    const root = n('r', 'R', [n('a', 'A', [n('b', 'B')], { note: `${note}x` }), n('c', 'C', [], { note: 'one\rtwo\r\nthree' })]);
    const [back] = parseAiOutline(toAiOutline(root).text, ids(root));
    expect([back.children[0].note, back.children[0].children.length, back.children[1].note]).toEqual([`${note}x`, 1, 'one\ntwo\nthree']);
  });

  it('takes off the ids of the map, refuses one it does not know, and leaves any other text alone', () => {
    const texts = (outline: string, known?: Set<string>) => parseAiOutline(outline, known).map((x) => x.text);
    expect(texts('- [#123] Fix login\n- [#bug] Blue\n- [#k3Jd82lsQp] Copied', new Set(['k3Jd82lsQp']))).toEqual(['[#123] Fix login', '[#bug] Blue', 'Copied']);
    expect(texts('- [#123] Fix login', new Set(['123']))).toEqual(['Fix login']);
    // An id of another map, and a word or a number just as long, look the same: neither is cut or kept on a guess.
    for (const start of ['[#k3Jd82lsQp]', '[#hfnmjjdedw]', '[#Discussion]', '[#1234567890]', '[#2026-12-22]']) {
      expect(() => texts(`- a\n- ${start} part`), start).toThrow(/Line 2: .*\{text:/);
      expect(texts(`- {text:"${start} part"}`)).toEqual([`${start} part`]);
    }
  });

  it('makes a done checkbox a ✅, and still reads the id and the signs after it', () => {
    expect(parseAiOutline('- [x] done\n- [ ] open').map(bare)).toEqual([{ text: 'done', emoji: '✅', children: [] }, { text: 'open', children: [] }]);
    expect(parseAiOutline('- [x] [#k3Jd82lsQp] 🔴 **task**\n- [#k3Jd82lsQp] [X] task\n- [x] ✅ task', new Set(['k3Jd82lsQp'])).map(bare)).toEqual([
      { text: 'task', emoji: '✅', priority: 1, emphasis: 'key', children: [] }, { text: 'task', emoji: '✅', children: [] }, { text: 'task', emoji: '✅', children: [] },
    ]);
    expect(() => parseAiOutline('- [x] ⭐ task')).toThrow(/one marker/);
  });

  it('gives texts back unchanged also when the ids are left out, as an AI is told to do', () => {
    const root = n('r', 'R', ['[ ] buy milk', '[x] buy milk', '[x]', '[ ]', '- dash', '1. one', '# head', '> quote', '[#123] Fix', '[#k3Jd82lsQp] x'].map((text, i) => n(`t${i}`, text)));
    const [back] = parseAiOutline(toAiOutline(root).text.replace(/^( *- )\[#\w+\] /gm, '$1'), new Set(['123', 'k3Jd82lsQp']));
    expect(back.children.map((c) => [c.text, c.emoji])).toEqual(root.children.map((c) => [c.text, undefined]));
  });

  it('gives a folded topic back whose whole text is a checkbox', () => {
    const root = n('r', 'R', [n('a', '[x]', [n('b', '[ ]', [n('c', 'C')], { collapsed: true })], { collapsed: true })]);
    expect(bare(parseAiOutline(toAiOutline(root).text, ids(root))[0])).toEqual(bare(root));
  });

  it('keeps an open checkbox in a title and in a text given on its own', () => {
    expect([readTitle('[ ] Buy milk').text, readTopicText('[ ] Buy milk')]).toEqual(['[ ] Buy milk', '[ ] Buy milk']);
    expect(readTitle('[x] Buy milk')).toMatchObject({ text: 'Buy milk', emoji: '✅' });
    expect(parseAiOutline('- [#k3Jd82lsQp] [ ] open', new Set(['k3Jd82lsQp']))[0].text).toBe('open');
  });

  it('claims nothing about an id it cannot know', () => {
    for (const read of [() => readTitle('[#k3Jd82lsQp] A'), () => readTopicText('[#k3Jd82lsQp] A'), () => parseAiOutline('- [#k3Jd82lsQp] A')]) {
      expect(read).toThrow(/looks like the id of a topic/);
      expect(read).not.toThrow(/is not the id/);
    }
  });

  it('shows {folded} only where there is something to fold, so that it can be written back', () => {
    const leaf = n('a', 'A', [], { collapsed: true });
    expect(toAiOutline(leaf).text).toBe('- [#a] A');
    expect(toAiOutline(n('a', 'A', [n('b', 'B')], { collapsed: true })).text).toContain('A {folded}');
  });

  it('names the way to write a text that looks like a sign or a tag', () => {
    for (const outline of ['- Footnote {note}', '- Layer {image}', '- A {folded}', '- ⭐', '- ✅', '- [#Discussion] part']) expect(() => parseAiOutline(outline), outline).toThrow(/\{text:"…"\}/);
    expect(() => readTitle('⭐')).toThrow(/\{text:"…"\}/);
  });

  it('refuses what it would otherwise lose: a copied part of a shortened reading, a picture, a fold of nothing, too many levels', () => {
    for (const outline of ['- B {note}', '- B {3 more topics inside}', '- B {image}', '- A {folded}', '- A\n  > start… (note shortened, 700 more characters)']) {
      expect(() => parseAiOutline(outline), outline).toThrow(OutlineError);
    }
    const deep = (levels: number) => Array.from({ length: levels }, (_, i) => `${'  '.repeat(i)}- t`).join('\n');
    expect(() => parseAiOutline(deep(65))).toThrow(/64/);
    expect(parseAiOutline(deep(64))).toHaveLength(1);
  });
});

describe('readTopicText', () => {
  it('reads <br> as a line break, and takes {text:"…"} literally', () => {
    expect(readTopicText('one<br>three')).toBe('one\nthree');
    expect(readTopicText('plain\ntwo  ')).toBe('plain\ntwo');
    expect(readTopicText('{text:"Use <br> {key}"}')).toBe('Use <br> {key}');
    expect(readTopicText('')).toBe('');
  });
  it('refuses signs and tags, which have properties of their own', () => {
    for (const text of ['🔴 Alpha', '⭐ Alpha', '**Alpha**', 'Alpha {highlight}', '[#k3Jd82lsQp] Alpha', '[x] Alpha', 'Alpha {folded}']) expect(() => readTopicText(text), text).toThrow(OutlineError);
  });
});
