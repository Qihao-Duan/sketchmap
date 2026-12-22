import { MARKERS, type MapNode } from '../shared/types';
import { newNodeId } from '../model/ids';

const MAX_TEXT = 5000; // schema limit for topic text
/** Deepest topic level an outline can create (root = 0). Layout, render and schema all recurse per level. */
export const MAX_OUTLINE_DEPTH = 64;
const BULLET = /^(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;
const oneLine = (t: string) => t.replace(/\s*\n\s*/g, ' ').trim();

export const PRIORITY_MARK = { 1: '🔴', 2: '🟠', 3: '🔵' } as const;
const PRIORITY_FROM_MARK: Record<string, 1 | 2 | 3> = { '🔴': 1, '🟠': 2, '🔵': 3 };
const KEY_WITH_STARS = 'Key on topics whose text contains **';

/** One topic as one Markdown line: priority emoji, marker, then the text, bold for Key (spec §9). */
function topicLine(n: MapNode): string {
  let t = oneLine(n.text);
  // Text that already contains ** can't be wrapped unambiguously: it stays as is, and markdownLosses says so.
  if (n.emphasis === 'key' && t && !t.includes('**')) t = `**${t}**`;
  if (n.emoji) t = `${n.emoji} ${t}`;
  if (n.priority) t = `${PRIORITY_MARK[n.priority]} ${t}`;
  return t.trimEnd();
}

/**
 * Topics as text for the clipboard: one topic without subtopics is its line alone, anything else is nested
 * `- ` bullets, 2 spaces per level, which paste as a nested list elsewhere and read back as an outline
 * here. A topic with nothing to write (an image alone) gets a word in its place: an empty bullet would be
 * skipped when read back, and its subtopics would hang from the wrong topic.
 */
export function topicsToText(nodes: readonly MapNode[]): string {
  const line = (n: MapNode) => topicLine(n) || (n.image ? '(image)' : '(no text)');
  if (nodes.length === 1 && !nodes[0].children.length) return line(nodes[0]);
  const out: string[] = [];
  const walk = (node: MapNode, depth: number) => {
    out.push(`${'  '.repeat(depth)}- ${line(node)}`);
    for (const c of node.children) walk(c, depth + 1);
  };
  for (const n of nodes) walk(n, 0);
  return out.join('\n');
}

/** Reads back what `topicLine` writes: a leading 🔴/🟠/🔵, a leading marker and a space, and a whole item in **…** (spec §9). */
export function readDecorations(raw: string): Pick<MapNode, 'text' | 'priority' | 'emoji' | 'emphasis'> {
  let text = raw;
  const out: Pick<MapNode, 'priority' | 'emoji' | 'emphasis'> = {};
  const p = /^(🔴|🟠|🔵)\s*/u.exec(text);
  if (p) {
    out.priority = PRIORITY_FROM_MARK[p[1]];
    text = text.slice(p[0].length);
  }
  const marker = MARKERS.find((m) => text === m || text.startsWith(`${m} `));
  if (marker) {
    out.emoji = marker;
    text = text.slice(marker.length).replace(/^ /, '');
  }
  const bold = /^\*\*([\s\S]+)\*\*$/.exec(text);
  if (bold && bold[1].trim() && !bold[1].includes('**')) {
    out.emphasis = 'key';
    text = bold[1];
  }
  return { text, ...out };
}

/**
 * What Markdown can't carry, for the "not kept" notice (spec §9): Highlight, Aside, notes, images and text
 * widths set by hand. Images are listed here even when `toMarkdown` is asked to inline them (`imageBase`):
 * pasting that text back into the Outline panel and applying it turns `![](…)` into inert text, never back
 * into a topic image (spec §9 ruling).
 */
export function markdownLosses(root: MapNode): string[] {
  const found = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.emphasis === 'highlight') found.add('Highlight');
    if (n.emphasis === 'aside') found.add('Aside');
    if (n.note?.trim()) found.add('notes');
    if (n.image) found.add('images');
    if (n.wrap !== undefined) found.add('text widths');
    if (n.emphasis === 'key' && n.text.includes('**')) found.add(KEY_WITH_STARS);
    stack.push(...n.children);
  }
  return ['Highlight', 'Aside', 'notes', 'images', 'text widths', KEY_WITH_STARS].filter((x) => found.has(x));
}

/** `# Root`, then nested `- ` bullets, 2 spaces per level. Pastes into Notion as a nested list.
 * With `imageBase` set, a topic that has an image gets ` ![](${imageBase}/${key})` appended to its line (spec §9). */
export function toMarkdown(root: MapNode, opts: { imageBase?: string } = {}): string {
  const line = (node: MapNode): string => {
    const text = topicLine(node);
    return opts.imageBase && node.image ? `${text} ![](${opts.imageBase}/${node.image.key})` : text;
  };
  const out = [`# ${line(root)}`];
  const walk = (node: MapNode, depth: number) => {
    for (const c of node.children) {
      out.push(`${'  '.repeat(depth)}- ${line(c)}`);
      walk(c, depth + 1);
    }
  };
  walk(root, 0);
  return `${out.join('\n')}\n`;
}

export interface ParsedOutline {
  root: MapNode;
  /** True when several top-level items were wrapped in a generated "Outline" root. */
  synthetic: boolean;
}

/**
 * The text each main branch comes back with after a trip through the outline, which is not always the
 * stored one (a line break becomes a space, a leading emoji is read as a marker, …). Null when the trip
 * does not give the main branches back one for one.
 */
export function mainBranchTextsInOutline(root: MapNode): string[] | null {
  const back = parseOutline(toMarkdown(root));
  if (!back || back.synthetic || back.root.children.length !== root.children.length) return null;
  return back.root.children.map((c) => c.text);
}

/** One topic line of an outline: its level (the least one is 0), its text without the bullet, and the line it stands on. */
export interface OutlineItem {
  depth: number;
  text: string;
  line: number;
}

/** The topic lines of headings and indented bullets (any indent width; a tab counts as 4 spaces). */
export function outlineItems(lines: readonly string[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  let headingDepth = -1;
  let indents: number[] = [];
  lines.forEach((raw, line) => {
    if (!raw.trim()) return;
    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(raw);
    if (heading) {
      if (!heading[2].trim()) return;
      headingDepth = heading[1].length - 1;
      indents = [];
      items.push({ depth: headingDepth, text: heading[2].trim(), line });
      return;
    }
    const body = raw.trimStart().replace(BULLET, '').trim();
    if (!body) return;
    const indent = /^[\t ]*/.exec(raw)![0].replace(/\t/g, '    ').length;
    while (indents.length && indent < indents[indents.length - 1]) indents.pop();
    if (!indents.length || indent >= indents[indents.length - 1] + 2) indents.push(indent);
    items.push({ depth: headingDepth + indents.length, text: body, line });
  });
  const base = items.reduce((m, i) => Math.min(m, i.depth), Infinity);
  for (const i of items) i.depth -= base;
  return items;
}

/** Hangs the items under `root`, the first level being its main branches. A level that skips one is pulled in. */
export function hangItems(root: MapNode, items: readonly OutlineItem[], make: (item: OutlineItem) => MapNode): void {
  const chain: MapNode[] = [root];
  for (const it of items) {
    const depth = Math.max(1, Math.min(it.depth, chain.length, MAX_OUTLINE_DEPTH));
    const node = make(it);
    chain.length = depth;
    chain[depth - 1].children.push(node);
    chain[depth] = node;
  }
}

/** Headings and indented bullets (any indent width; a tab counts as 4 spaces) → a topic tree. */
export function parseOutline(text: string): ParsedOutline | null {
  const items = outlineItems(text.replace(/\r\n?/g, '\n').split('\n'));
  if (!items.length) return null;
  const synthetic = !(items[0].depth === 0 && items.filter((i) => i.depth === 0).length === 1);
  const make = (t: string): MapNode => {
    const { text: body, ...rest } = readDecorations(t);
    return { id: newNodeId(), text: body.slice(0, MAX_TEXT), children: [], ...rest };
  };
  const root = synthetic ? make('Outline') : make(items.shift()!.text);
  hangItems(root, synthetic ? items.map((i) => ({ ...i, depth: i.depth + 1 })) : items, (i) => make(i.text));
  return { root, synthetic };
}
