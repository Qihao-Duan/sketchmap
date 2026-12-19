import { topicsToText } from '../io/markdown';
import { isWritingClipboard } from './clipboardWrite';
import { newNodeId } from '../model/ids';
import { IMAGE_KEY_RE, MARKERS, WRAP_MAX_PX, WRAP_MIN_PX, type MapNode } from '../shared/types';

/**
 * Copy and cut of topics. The system clipboard gets the topics as text (see `topicsToText`), which is all
 * that every browser and every other app is sure to hand back. The topics themselves, with what a text
 * cannot carry (notes, Highlight and Aside, images, text widths, folds, line breaks), are held here: in
 * this tab, and in the browser's storage for the other tabs of this site. A paste gets them back when
 * the clipboard still holds the text that was put there for them; any other text on the clipboard means
 * that something else was copied since. The same text can also get there another way (the word copied
 * from a field): `watchClipboard` drops what is held when the page sees such a copy, and the editor
 * takes a clipboard that also holds HTML as written by something else.
 */
const KEY = 'sketchmap:clipboard';

interface Held {
  text: string;
  /** The map the topics were copied in: their images belong to it. */
  mapId: string;
  nodes: unknown;
}

/** What this tab copied last, as JSON: it cannot change when the copied topics do. */
let inTab: string | null = null;

type ClipboardStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Line ends and the space around a text differ between systems and apps; the text itself does not. */
const settled = (text: string) => text.replace(/\r\n?/g, '\n').trim();

/** Holds the topics for a later paste and returns the text to put on the clipboard for them. */
export function holdTopics(nodes: readonly MapNode[], mapId: string, storage: ClipboardStorage): string {
  const text = topicsToText(nodes);
  const held: Held = { text, mapId, nodes };
  inTab = JSON.stringify(held);
  try {
    storage.setItem(KEY, inTab);
  } catch {
    // Full or blocked: this tab still has them. What another copy left there is out of date now.
    try {
      storage.removeItem(KEY);
    } catch {
      // blocked
    }
  }
  return text;
}

/**
 * Nothing is held any more: in this tab, and, with `storage`, for the other tabs too. Without it only
 * this tab forgets (in tests: a tab that never copied).
 */
export function forgetHeldTopics(storage?: ClipboardStorage): void {
  inTab = null;
  try {
    storage?.removeItem(KEY);
  } catch {
    // blocked
  }
}

/**
 * Keeps what is held true to the clipboard while the editor is open. A copy or cut made any other way
 * on the page (text selected in a field, words selected in a panel) puts something else on the
 * clipboard, so nothing is held after it. And when another tab copies, what this tab holds in its own memory is out
 * of date: the storage has the newer copy, or, when that tab could not store it, nothing. Returns what
 * stops the watching.
 */
export function watchClipboard(storage: ClipboardStorage): () => void {
  const onCopy = () => {
    if (isWritingClipboard()) return;
    // A browser fires the event also when there is nothing to copy (only a caret in a field), and then
    // leaves the clipboard as it was: what is held stays true.
    const active = document.activeElement;
    const inField = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement;
    const taken = inField ? active.selectionStart !== active.selectionEnd : !!window.getSelection()?.toString();
    if (taken) forgetHeldTopics(storage);
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) inTab = null;
  };
  document.addEventListener('copy', onCopy, true);
  document.addEventListener('cut', onCopy, true);
  window.addEventListener('storage', onStorage);
  return () => {
    document.removeEventListener('copy', onCopy, true);
    document.removeEventListener('cut', onCopy, true);
    window.removeEventListener('storage', onStorage);
  };
}

const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * One held topic as a topic to paste: a new id, and only the fields a topic has, each as a saved map may
 * hold it (what the storage gives back is not trusted, and may be from an older version of this page).
 * The side of a main branch is left out: where the topic is pasted decides. Null for what is no topic.
 */
function fresh(raw: unknown, keepImages: boolean, left: { images: number }): MapNode | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.text !== 'string' || !Array.isArray(r.children)) return null;
  const children: MapNode[] = [];
  for (const c of r.children) {
    const child = fresh(c, keepImages, left);
    if (!child) return null;
    children.push(child);
  }
  const node: MapNode = { id: newNodeId(), text: r.text.slice(0, 5000), children };
  if (r.collapsed === true) node.collapsed = true;
  if (typeof r.note === 'string' && r.note.length <= 50_000) node.note = r.note;
  if (typeof r.emoji === 'string' && (MARKERS as readonly string[]).includes(r.emoji)) node.emoji = r.emoji;
  if (r.emphasis === 'key' || r.emphasis === 'highlight' || r.emphasis === 'aside') node.emphasis = r.emphasis;
  if (r.priority === 1 || r.priority === 2 || r.priority === 3) node.priority = r.priority;
  if (typeof r.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(r.color)) node.color = r.color;
  if (isInt(r.wrap, WRAP_MIN_PX, WRAP_MAX_PX)) node.wrap = r.wrap;
  const img = r.image as Record<string, unknown> | null | undefined;
  if (typeof img === 'object' && img !== null && typeof img.key === 'string' && IMAGE_KEY_RE.test(img.key) && isInt(img.w, 16, 2048) && isInt(img.h, 16, 2048)) {
    if (keepImages) {
      node.image = { key: img.key, w: img.w, h: img.h };
    } else {
      // An image is deleted with the map it was added to, so another map must not point at it.
      left.images++;
      if (!node.text) node.text = '(image)';
    }
  }
  return node;
}

function read(json: string | null): Held | null {
  if (!json) return null;
  try {
    const held = JSON.parse(json) as Partial<Held> | null;
    return held && typeof held.text === 'string' && typeof held.mapId === 'string' ? (held as Held) : null;
  } catch {
    return null;
  }
}

/**
 * The topics that were copied, ready to paste into map `mapId`, when `text` (what the clipboard holds
 * now) is the text that was put there for them; null when it is any other text. `imagesLeft`: how many
 * images were left behind, because the topics come from another map.
 */
export function heldTopics(text: string, mapId: string, storage: ClipboardStorage): { nodes: MapNode[]; imagesLeft: number } | null {
  const wanted = settled(text);
  if (!wanted) return null;
  let stored: string | null = null;
  try {
    stored = storage.getItem(KEY);
  } catch {
    // blocked
  }
  // The storage first: it holds what was copied last in any tab.
  for (const json of [stored, inTab]) {
    const held = read(json);
    if (!held || settled(held.text) !== wanted || !Array.isArray(held.nodes) || !held.nodes.length) continue;
    const left = { images: 0 };
    const nodes = held.nodes.map((n) => fresh(n, held.mapId === mapId, left));
    if (nodes.every((n): n is MapNode => n !== null)) return { nodes, imagesLeft: left.images };
  }
  return null;
}
