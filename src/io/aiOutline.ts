// The outline an AI reads and writes through the connector (worker/mcp.ts): the Outline panel's bullets,
// plus what that text leaves out. A topic carries its id, so that it can be named in a later change, its
// note as quoted lines under it, and a tag for each property that has no sign of its own. What is read can
// be written back.
//
//   - [#k3Jd82lsQp] 🔴 ⭐ **Topic** {folded}
//     > its note
//     - [#mm02ksLp1x] Subtopic {highlight}

import type { MapNode } from '../shared/types';
import { newNodeId } from '../model/ids';
import { countDescendants, levelsBelow } from '../model/tree';
import { hangItems, outlineItems, PRIORITY_MARK, readDecorations, type OutlineItem } from './markdown';

export class OutlineError extends Error {}

/** The most one read returns. Claude Code takes 25,000 tokens per answer; with an id on every line that is about this many characters. */
export const AI_OUTLINE_MAX_CHARS = 60_000;
const SHORT_NOTE = 300;
const MAX_TEXT = 5000; // schema limit for topic text

const more = (count: number) => `{${count} more ${count === 1 ? 'topic' : 'topics'} inside}`;
/** Everything `line` may write after the text. `note`, `image` and the count only describe; they are dropped when read back. */
const TAG = /\s*\{(key|highlight|aside|folded|image|note|\d+ more topics? inside)\}$/;
const ID = /^\[#[A-Za-z0-9_-]{1,64}\](?:\s+|$)/;

type Notes = 'full' | 'short' | 'none';

export interface AiOutline {
  text: string;
  /** What was left out to stay under the limit, and how to get it; null when nothing was. */
  left: string | null;
}

function line(n: MapNode, notes: Notes, hidden: number): string {
  const parts = [`[#${n.id}]`];
  if (n.priority) parts.push(PRIORITY_MARK[n.priority]);
  if (n.emoji) parts.push(n.emoji);
  const text = n.text.trim().replace(/\s*\n\s*/g, '<br>');
  const bold = n.emphasis === 'key' && !!text && !text.includes('**');
  if (text) parts.push(bold ? `**${text}**` : text);
  if (n.emphasis && !bold) parts.push(`{${n.emphasis}}`);
  if (n.collapsed) parts.push('{folded}');
  if (n.image) parts.push('{image}');
  if (n.note && notes === 'none') parts.push('{note}');
  if (hidden) parts.push(more(hidden));
  return parts.join(' ');
}

function noteText(note: string, notes: Notes): string {
  if (notes !== 'short' || note.length <= SHORT_NOTE) return note;
  const start = note.slice(0, SHORT_NOTE).replace(/[\uD800-\uDBFF]$/, ''); // not half an emoji
  return `${start}… (note shortened, ${note.length - start.length} more characters)`;
}

/** The lines of the branch down to `depth` levels below it, or null as soon as they pass `limit` characters. */
function render(root: MapNode, depth: number, notes: Notes, limit: number): string | null {
  const out: string[] = [];
  let size = -1; // no line break before the first line
  const push = (text: string) => {
    size += text.length + 1;
    out.push(text);
    return size <= limit;
  };
  const walk = (n: MapNode, level: number): boolean => {
    const pad = '  '.repeat(level);
    if (!push(`${pad}- ${line(n, notes, level === depth ? countDescendants(n) : 0)}`)) return false;
    if (n.note && notes !== 'none') {
      for (const l of noteText(n.note, notes).split('\n')) if (!push(`${pad}  >${l ? ` ${l}` : ''}`)) return false;
    }
    return level === depth || n.children.every((c) => walk(c, level + 1));
  };
  return walk(root, 0) ? out.join('\n') : null;
}

export function toAiOutline(root: MapNode, opts: { depth?: number; notes?: Notes } = {}): AiOutline {
  const depth = opts.depth ?? Infinity;
  const notes = opts.notes ?? 'full';
  const all = render(root, depth, notes, AI_OUTLINE_MAX_CHARS);
  if (all !== null) return { text: all, left: null };

  const shorter = 'Long notes are shortened. Read a topic on its own (topic_id) for its whole note.';
  const brief = notes === 'none' ? 'none' : 'short';
  const short = render(root, depth, brief, AI_OUTLINE_MAX_CHARS);
  if (short !== null) return { text: short, left: shorter };

  const deep = 'Read a topic marked {… more topics inside} with its topic_id to see the rest.';
  for (let d = Math.min(depth, levelsBelow(root)) - 1; d >= 1; d--) {
    const text = render(root, d, brief, AI_OUTLINE_MAX_CHARS);
    if (text !== null) return { text, left: `Only the first ${d + 1} levels are shown. ${deep}${brief === 'short' ? ` ${shorter}` : ''}` };
  }
  const lines = render(root, 1, 'none', Infinity)!.split('\n');
  let size = 0;
  const kept = lines.filter((l) => (size += l.length + 1) <= AI_OUTLINE_MAX_CHARS);
  return {
    text: kept.join('\n'),
    left: kept.length < lines.length
      ? `The list is cut: it shows ${kept.length - 1} of ${lines.length - 1} subtopics, without notes. Use search_maps to find the others. ${deep}`
      : `Only the first 2 levels are shown, without notes. ${deep}`,
  };
}

/** The topics of an outline, new ids and all. Throws `OutlineError` with what to correct: nothing is cut or guessed. */
export function parseAiOutline(text: string): MapNode[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const quoted: Array<{ line: number; text: string }> = [];
  const topics = lines.map((raw, i) => {
    const quote = /^\s*>\s?(.*)$/.exec(raw);
    if (!quote) return raw;
    quoted.push({ line: i, text: quote[1].trimEnd() });
    return '';
  });
  const items = outlineItems(topics);
  if (!items.length) throw new OutlineError('The outline has no topics. Write one topic per line, as nested "- " bullets.');
  if (quoted.length && quoted[0].line < items[0].line) throw new OutlineError('A "> " line is the note of the topic above it, but the outline starts with one.');

  const notes = new Map<number, string[]>(); // by the line of the topic they belong to
  let at = 0;
  for (const q of quoted) {
    while (at + 1 < items.length && items[at + 1].line < q.line) at++;
    const own = notes.get(items[at].line);
    if (own) own.push(q.text);
    else notes.set(items[at].line, [q.text]);
  }

  const folded: MapNode[] = [];
  const make = (item: OutlineItem): MapNode => {
    let body = item.text.replace(ID, '');
    const tags = new Set<string>();
    for (let m = TAG.exec(body); m; m = TAG.exec(body)) {
      tags.add(m[1]);
      body = body.slice(0, m.index);
    }
    const { text: plain, ...signs } = readDecorations(body);
    const words = plain.replace(/<br\s*\/?>/gi, '\n').trim() || (tags.has('image') ? '(image)' : '');
    if (!words) throw new OutlineError(`Line ${item.line + 1} has a topic without text.`);
    if (words.length > MAX_TEXT) throw new OutlineError(`The topic on line ${item.line + 1} has ${words.length} characters; a topic may have ${MAX_TEXT}. Put long text in its note ("> " lines).`);
    const node: MapNode = { id: newNodeId(), text: words, children: [], ...signs };
    for (const e of ['key', 'highlight', 'aside'] as const) if (tags.has(e)) node.emphasis = e;
    const note = notes.get(item.line)?.join('\n').trim();
    if (note) node.note = note;
    if (tags.has('folded')) folded.push(node);
    return node;
  };
  const holder: MapNode = { id: '', text: '', children: [] };
  hangItems(holder, items.map((i) => ({ ...i, depth: i.depth + 1 })), make);
  for (const node of folded) if (node.children.length) node.collapsed = true;
  return holder.children;
}
