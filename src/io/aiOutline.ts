// The outline an AI reads and writes through the connector (worker/mcp.ts): the Outline panel's bullets,
// plus what that text leaves out. A topic carries its id, so that it can be named in a later change, its
// note as quoted lines under it, and a tag for each property that has no sign of its own. What is read can
// be written back: a text that would be taken for a sign or a tag is written as {text:"…"}, a JSON string.
//
//   - [#k3Jd82lsQp] 🔴 ⭐ **Topic** {folded}
//     > its note
//     - [#mm02ksLp1x] Subtopic {highlight}

import type { MapNode } from '../shared/types';
import { newNodeId, NODE_ID_LENGTH } from '../model/ids';
import { countDescendants, levelsBelow } from '../model/tree';
import { hangItems, MAX_OUTLINE_DEPTH, outlineItems, PRIORITY_MARK, readDecorations, type OutlineItem } from './markdown';

export class OutlineError extends Error {}

/**
 * The most one read returns, in the units of `cost`. Claude Code takes 25,000 tokens per answer. This aims
 * well below, by a rough estimate, not a count: a token is about 4 units.
 */
export const AI_OUTLINE_MAX = 80_000;
/** A character is 1 unit; one outside ASCII (Chinese, emoji) 3, for it often is a token of its own; an id, being random, 16 more. */
const cost = (line: string) => line.length + 1 + 2 * (line.match(/[^\x00-\x7f]/g)?.length ?? 0) + (line.includes('- [#') ? 16 : 0);
const SHORT_NOTE = 300;
const MAX_TEXT = 5000; // schema limit for topic text
const LINE_BREAK = /\r\n?|\n/;

const more = (count: number) => `{${count} more ${count === 1 ? 'topic' : 'topics'} inside}`;
/** Tags that set something. */
const TAG = /\s*\{(key|highlight|aside|folded)\}$/;
/** Tags that only say something about what was read. */
const REMARK = /\s*\{(image|note|\d+ more topics? inside)\}$/;
const SHORTENED = /… \(note shortened, \d+ more characters\)\s*$/;
const ID = /^\[#([A-Za-z0-9_-]{1,64})\](?:\s+|$)/;
/** A task's checkbox, open or done. */
const CHECKBOX = /^\[([ xX])\]\s+/;
const DONE = '✅';
/** A text that starts like an id or a checkbox. */
const LIKE_START = /^\[(?:#[A-Za-z0-9_-]{1,64}|[ xX])\](?:\s|$)/;
const LITERAL = /^\{text:("(?:[^"\\]|\\.)*")\}$/s;

type Notes = 'full' | 'short' | 'none';

export interface AiOutline {
  text: string;
  /** What was left out to stay under the limit, and how to get it; null when nothing was. */
  left: string | null;
}

interface Body extends Pick<MapNode, 'text' | 'priority' | 'emoji' | 'emphasis'> {
  /** Whether anything but the text stood there: an id, a sign or a tag. */
  dressed: boolean;
  folded: boolean;
}

const AS_TEXT = 'If it belongs to the text itself, write the text as {text:"…"}, a JSON string.';

/**
 * Reads what stands after the bullet of a topic's line. `done`: a ticked checkbox stood before it.
 * `[#…]` at the start is an id when the map has it. Another one of an id's length may be the id of a topic
 * elsewhere or a word of the text ("[#Discussion]"): that is refused, not guessed. The rest is text ("[#123]").
 * An open checkbox says nothing: it goes with the id before it, and is text where there is none.
 */
function readBody(raw: string, known: ReadonlySet<string>, done = false): Body {
  let body = raw.trim();
  const id = ID.exec(body);
  const own = !!id && known.has(id[1]);
  if (own) body = body.slice(id[0].length);
  else if (id && id[1].length === NODE_ID_LENGTH) throw new OutlineError(`"[#${id[1]}]" looks like the id of a topic. Leave ids out here: new topics get their own. ${AS_TEXT}`);
  const box = CHECKBOX.exec(body);
  if (box && (own || box[1] !== ' ')) {
    body = body.slice(box[0].length);
    if (box[1] !== ' ') done = true;
  }
  const tags = new Set<string>();
  for (let m = TAG.exec(body); m; m = TAG.exec(body)) {
    tags.add(m[1]);
    body = body.slice(0, m.index);
  }
  const remark = REMARK.exec(body);
  if (remark) {
    throw new OutlineError(
      remark[1] === 'image' ? `A picture cannot be written: leave out {image}. To move a topic with its picture, use move_topics. ${AS_TEXT}`
      : `"${remark[0].trim()}" marks something a reading left out. Read that topic in full first, then write all of it. ${AS_TEXT}`,
    );
  }
  const { text, ...signs } = readDecorations(body);
  for (const e of ['key', 'highlight', 'aside'] as const) if (tags.has(e)) signs.emphasis = e;
  if (done) {
    if (signs.emoji && signs.emoji !== DONE) throw new OutlineError(`A topic has one marker: ${signs.emoji}, or ${DONE} for the ticked checkbox, not both.`);
    signs.emoji = DONE;
  }
  const rest = { ...signs, folded: tags.has('folded'), dressed: body !== raw.trim() || Object.keys(signs).length > 0 };
  const literal = LITERAL.exec(text);
  if (literal) {
    try {
      return { ...rest, text: JSON.parse(literal[1]) as string };
    } catch {
      // not a JSON string after all: a text like any other
    }
  }
  return { ...rest, text: text.replace(/<br\s*\/?>/gi, '\n').trim() };
}

/** Signs and text. Plain when that reads back as this very topic, else with the text as a JSON string. */
function signsAndText(n: MapNode): string {
  const signs = [...(n.priority ? [PRIORITY_MARK[n.priority]] : []), ...(n.emoji ? [n.emoji] : [])];
  const tag = n.emphasis ? [`{${n.emphasis}}`] : [];
  if (!n.text.trim()) return [...signs, ...tag].join(' ');
  const text = n.text.replace(/\n/g, '<br>');
  const plain = n.emphasis === 'key' ? [...signs, `**${text}**`].join(' ') : [...signs, text, ...tag].join(' ');
  try {
    const back = readBody(plain, new Set());
    const same = back.text === n.text && back.priority === n.priority && back.emoji === n.emoji && back.emphasis === n.emphasis && !back.folded;
    // One that starts like an id or a checkbox would be taken for it once the topic's own id is left out.
    if (same && !LINE_BREAK.test(plain) && !LIKE_START.test(plain)) return plain;
  } catch {
    // it holds a tag of ours
  }
  return [...signs, `{text:${JSON.stringify(n.text)}}`, ...tag].join(' ');
}

function line(n: MapNode, notes: Notes, hidden: number): string {
  const parts = [`[#${n.id}]`, signsAndText(n)];
  if (n.collapsed && n.children.length) parts.push('{folded}');
  if (n.image) parts.push('{image}');
  if (n.note && notes === 'none') parts.push('{note}');
  if (hidden) parts.push(more(hidden));
  return parts.filter(Boolean).join(' ');
}

function noteText(note: string, notes: Notes): string {
  if (notes !== 'short' || note.length <= SHORT_NOTE) return note;
  const start = note.slice(0, SHORT_NOTE).replace(/[\uD800-\uDBFF]$/, ''); // not half an emoji
  return `${start}… (note shortened, ${note.length - start.length} more characters)`;
}

const NO_TEXT = (what: string) => `The ${what} has no text. If a sign is the text itself, write it as {text:"…"}, a JSON string.`;

/** The text of a note an AI wrote. A shortened one copied from a reading is refused: the rest would be lost. */
export function readNote(note: string): string {
  if (SHORTENED.test(note)) throw new OutlineError('This note is one a reading had shortened. Read its topic with depth 0 for the whole note first.');
  return note.replace(/\s+$/, '');
}

/**
 * A topic's text given on its own, not in an outline. `<br>` is a line break there too, for that is how a
 * reading shows one. Signs and tags are refused: they have properties of their own.
 */
export function readTopicText(raw: string): string {
  const body = readBody(raw, new Set());
  if (body.dressed) throw new OutlineError(`The text holds an id, a sign or a tag. Give the text alone, and use priority, marker, importance and folded for the rest. ${AS_TEXT}`);
  return body.text;
}

/** The central topic of a new map: its text and signs, written as in an outline. */
export function readTitle(raw: string): MapNode {
  const { text, folded: _folded, dressed: _dressed, ...signs } = readBody(raw, new Set());
  if (!text.trim()) throw new OutlineError(NO_TEXT('title'));
  return { id: newNodeId(), text, children: [], ...signs };
}

/** The lines of the branch down to `depth` levels below it, or null as soon as they cost more than `limit`. */
function render(root: MapNode, depth: number, notes: Notes, limit: number): string | null {
  const out: string[] = [];
  let size = 0;
  const push = (text: string) => {
    size += cost(text);
    out.push(text);
    return size <= limit;
  };
  const walk = (n: MapNode, level: number): boolean => {
    const pad = '  '.repeat(level);
    if (!push(`${pad}- ${line(n, notes, level === depth ? countDescendants(n) : 0)}`)) return false;
    if (n.note && notes !== 'none') {
      for (const l of noteText(n.note, notes).split(LINE_BREAK)) if (!push(`${pad}  >${l ? ` ${l}` : ''}`)) return false;
    }
    return level === depth || n.children.every((c) => walk(c, level + 1));
  };
  return walk(root, 0) ? out.join('\n') : null;
}

export function toAiOutline(root: MapNode, opts: { depth?: number; notes?: Notes } = {}): AiOutline {
  const depth = opts.depth ?? Infinity;
  const notes = opts.notes ?? 'full';
  // One topic alone always comes whole: there would be no other way to get the rest of its note.
  const alone = depth === 0 || !root.children.length;
  const all = render(root, depth, notes, alone ? Infinity : AI_OUTLINE_MAX);
  if (all !== null) return { text: all, left: null };

  const whole = 'Read a topic with its topic_id and depth 0 for its whole note.';
  const shorter = `Long notes are shortened. ${whole}`;
  const brief = notes === 'none' ? 'none' : 'short';
  const short = render(root, depth, brief, AI_OUTLINE_MAX);
  if (short !== null) return { text: short, left: shorter };

  const deep = 'Read a topic marked {… more topics inside} with its topic_id to see the rest.';
  for (let d = Math.min(depth, levelsBelow(root)) - 1; d >= 1; d--) {
    const text = render(root, d, brief, AI_OUTLINE_MAX);
    if (text !== null) return { text, left: `Only the first ${d + 1} levels are shown. ${deep}${brief === 'short' ? ` ${shorter}` : ''}` };
  }
  const lines = render(root, 1, 'none', Infinity)!.split('\n');
  let size = 0;
  const kept = lines.filter((l) => (size += cost(l)) <= AI_OUTLINE_MAX);
  return {
    text: kept.join('\n'),
    left: kept.length < lines.length
      ? `The list is cut: it shows ${kept.length - 1} of ${lines.length - 1} subtopics, without notes. Use search_maps to find the others. ${deep} ${whole}`
      : `Only the first 2 levels are shown, without notes. ${deep} ${whole}`,
  };
}

/**
 * The topics of an outline, with new ids. `known`: the ids in the map they go to, taken off where they were
 * copied along. Throws `OutlineError` with what to correct: nothing is cut or guessed.
 */
export function parseAiOutline(text: string, known: ReadonlySet<string> = new Set()): MapNode[] {
  const quoted: Array<{ line: number; text: string }> = [];
  const done = new Set<number>(); // lines with a ticked checkbox, which `outlineItems` takes off
  const lines = text.split(LINE_BREAK).map((raw, i) => {
    const quote = /^\s*>\s?(.*)$/s.exec(raw);
    if (!quote) {
      if (/^\s*(?:[-*+•]|\d+[.)])\s+\[[xX]\]\s+/.test(raw)) done.add(i);
      return raw;
    }
    quoted.push({ line: i, text: quote[1] });
    return '';
  });
  const items = outlineItems(lines);
  if (!items.length) throw new OutlineError('The outline has no topics. Write one topic per line, as nested "- " bullets.');
  if (quoted.length && quoted[0].line < items[0].line) throw new OutlineError('A "> " line is the note of the topic above it, but the outline starts with one.');
  if (items.some((i) => i.depth >= MAX_OUTLINE_DEPTH)) throw new OutlineError(`The outline has more than ${MAX_OUTLINE_DEPTH} levels, the most a map can have.`);

  const notes = new Map<number, string[]>(); // by the line of the topic they belong to
  let at = 0;
  for (const q of quoted) {
    while (at + 1 < items.length && items[at + 1].line < q.line) at++;
    const own = notes.get(items[at].line);
    if (own) own.push(q.text);
    else notes.set(items[at].line, [q.text]);
  }

  const folded: Array<{ node: MapNode; line: number }> = [];
  const make = (item: OutlineItem): MapNode => {
    const wrong = (why: string) => new OutlineError(`Line ${item.line + 1}: ${why}`);
    try {
      const { text: words, folded: fold, dressed: _dressed, ...signs } = readBody(item.text, known, done.has(item.line));
      if (!words.trim()) throw new OutlineError(NO_TEXT('topic'));
      if (words.length > MAX_TEXT) throw new OutlineError(`The topic has ${words.length} characters; a topic may have ${MAX_TEXT}. Put long text in its note ("> " lines).`);
      const node: MapNode = { id: newNodeId(), text: words, children: [], ...signs };
      const note = readNote(notes.get(item.line)?.join('\n') ?? '');
      if (note) node.note = note;
      if (fold) folded.push({ node, line: item.line });
      return node;
    } catch (e) {
      throw e instanceof OutlineError ? wrong(e.message) : e;
    }
  };
  const holder: MapNode = { id: '', text: '', children: [] };
  hangItems(holder, items.map((i) => ({ ...i, depth: i.depth + 1 })), make);
  for (const { node, line: at } of folded) {
    if (!node.children.length) throw new OutlineError(`Line ${at + 1}: {folded} is for a topic with subtopics. ${AS_TEXT}`);
    node.collapsed = true;
  }
  return holder.children;
}
