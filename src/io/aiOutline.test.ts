import { describe, expect, it } from 'vitest';
import type { MapNode } from '../shared/types';
import { AI_OUTLINE_MAX_CHARS, OutlineError, parseAiOutline, toAiOutline } from './aiOutline';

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
    expect(one.text.length).toBeLessThanOrEqual(AI_OUTLINE_MAX_CHARS);
    expect(one.text).toContain('[#a39]');
    expect(one.left).toMatch(/notes are shortened/i);

    const deep = n('r', 'R', Array.from({ length: 50 }, (_, i) => n(`a${i}`, 'A', Array.from({ length: 60 }, (_, j) => n(`b${i}_${j}`, 'some longer text here')))));
    const two = toAiOutline(deep);
    expect(two.text.length).toBeLessThanOrEqual(AI_OUTLINE_MAX_CHARS);
    expect(two.text).toContain('[#a49] A {60 more topics inside}');
    expect(two.left).toMatch(/levels/i);

    const wide = n('r', 'R', Array.from({ length: 5000 }, (_, i) => n(`a${i}`, 'some longer text here')));
    const three = toAiOutline(wide);
    expect(three.text.length).toBeLessThanOrEqual(AI_OUTLINE_MAX_CHARS);
    expect(three.left).toMatch(/cut/i);
    expect(toAiOutline(n('r', 'R')).left).toBeNull();
  });

  it('shows one topic with the longest allowed note in full', () => {
    const root = n('r', 'R', [], { note: 'z'.repeat(50_000) });
    expect(toAiOutline(root).left).toBeNull();
    expect(toAiOutline(root).text).toContain('z'.repeat(50_000));
  });
});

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
    const [back] = parseAiOutline(toAiOutline(root).text);
    expect(bare(back)).toEqual(bare(root));
    expect(back.id).not.toBe('r');
  });

  it('refuses an empty outline and a topic that is too long, instead of cutting it', () => {
    expect(() => parseAiOutline(' \n')).toThrow(/no topics/i);
    expect(() => parseAiOutline(`- ${'x'.repeat(5001)}`)).toThrow(/5000/);
  });

  it('folds only a topic that has subtopics, and drops the tags that say something about a read', () => {
    const [a, b] = parseAiOutline('- A {folded}\n- B {note} {3 more topics inside}');
    expect([bare(a), bare(b)]).toEqual([{ text: 'A', children: [] }, { text: 'B', children: [] }]);
  });
});
