// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MapNode } from '../shared/types';
import { putOnClipboard } from './clipboardWrite';
import { forgetHeldTopics, heldTopics, holdTopics, watchClipboard } from './topicClipboard';

const HERE = 'abcdefghijklmnopqrstu';
const ELSEWHERE = 'ABCDEFGHIJKLMNOPQRSTU';
const image = { key: `img/${HERE}/pic.png`, w: 200, h: 100 };
const n = (id: string, text: string, children: MapNode[] = [], extra: Partial<MapNode> = {}): MapNode => ({ id, text, children, ...extra });
function memory(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}
const ids = (nodes: MapNode[]): string[] => nodes.flatMap((node) => [node.id, ...ids(node.children)]);
const shape = (node: MapNode): unknown => ({ ...node, id: '', children: node.children.map(shape) });

beforeEach(() => forgetHeldTopics());

describe('holdTopics: the text that goes on the clipboard', () => {
  it('one topic without subtopics is its text alone', () => {
    expect(holdTopics([n('a', 'Alpha')], HERE, memory())).toBe('Alpha');
  });

  it('a branch, or several topics, are nested bullets, as the Markdown outline writes them', () => {
    const branch = n('a', 'Alpha', [n('a1', 'One', [n('a11', 'Deep')]), n('a2', 'Two', [], { emphasis: 'key', priority: 1 })]);
    expect(holdTopics([branch], HERE, memory())).toBe('- Alpha\n  - One\n    - Deep\n  - 🔴 **Two**');
    expect(holdTopics([n('a', 'Alpha'), n('b', 'Beta', [], { emoji: '💡' })], HERE, memory())).toBe('- Alpha\n- 💡 Beta');
  });

  it('a topic with nothing to write (an image alone) gets a word in its place, so no line is empty', () => {
    expect(holdTopics([n('p', '', [], { image })], HERE, memory())).toBe('(image)');
    expect(holdTopics([n('a', 'Alpha', [n('p', '', [], { image }), n('e', '')])], HERE, memory())).toBe('- Alpha\n  - (image)\n  - (no text)');
  });
});

describe('heldTopics: what a paste gets', () => {
  const branch = () => n('a', 'Alpha', [n('a1', 'One', [], { note: 'A note', wrap: 420 })], { emphasis: 'highlight', collapsed: true, color: '#e03131' });

  it('the topics that were copied, with everything a text cannot carry, when the clipboard holds their text', () => {
    const storage = memory();
    const text = holdTopics([branch()], HERE, storage);
    const got = heldTopics(text, HERE, storage)!;
    expect(got.imagesLeft).toBe(0);
    expect(got.nodes.map(shape)).toEqual([shape(branch())]);
  });

  it('every pasted topic gets an id of its own, new at every paste', () => {
    const storage = memory();
    const text = holdTopics([branch()], HERE, storage);
    const [first, second] = [heldTopics(text, HERE, storage)!, heldTopics(text, HERE, storage)!];
    const all = [...ids(first.nodes), ...ids(second.nodes)];
    expect(new Set(all).size).toBe(4);
    expect(all).not.toContain('a');
    expect(all).not.toContain('a1');
    for (const id of all) expect(id).toMatch(/^[A-Za-z0-9_-]{10}$/);
  });

  it('nothing when the clipboard holds another text: something was copied elsewhere since', () => {
    const storage = memory();
    holdTopics([branch()], HERE, storage);
    expect(heldTopics('- Alpha\n  - Two', HERE, storage)).toBeNull();
    expect(heldTopics('', HERE, storage)).toBeNull();
  });

  it('the text may come back with other line ends and with space around it (Windows, some apps)', () => {
    const storage = memory();
    const text = holdTopics([branch()], HERE, storage);
    expect(heldTopics(`${text.replace(/\n/g, '\r\n')}\r\n`, HERE, storage)).not.toBeNull();
    expect(heldTopics(`  ${text}\n\n`, HERE, storage)).not.toBeNull();
  });

  it('nothing before anything was copied', () => {
    expect(heldTopics('Alpha', HERE, memory())).toBeNull();
  });

  it('the side a main branch was on is not carried: where it is pasted decides', () => {
    const storage = memory();
    const text = holdTopics([n('a', 'Alpha', [], { side: 'left' })], HERE, storage);
    expect('side' in heldTopics(text, HERE, storage)!.nodes[0]).toBe(false);
  });

  it('later changes to the copied topics do not reach what was copied', () => {
    const storage = memory();
    const original = branch();
    const text = holdTopics([original], HERE, storage);
    original.children[0].note = 'Changed after the copy';
    original.text = 'Renamed';
    expect(heldTopics(text, HERE, storage)!.nodes.map(shape)).toEqual([shape(branch())]);
  });

  describe('images', () => {
    const withImages = () => n('a', 'Alpha', [n('p', '', [], { image }), n('q', 'Figure', [], { image })], { image });

    it('are kept in the map they were copied in', () => {
      const storage = memory();
      const text = holdTopics([withImages()], HERE, storage);
      const got = heldTopics(text, HERE, storage)!;
      expect(got.imagesLeft).toBe(0);
      expect(got.nodes[0].image).toEqual(image);
      expect(got.nodes[0].children.map((c) => c.image)).toEqual([image, image]);
    });

    it('are left behind in another map, which does not own them; a topic that was only an image says so', () => {
      const storage = memory();
      const text = holdTopics([withImages()], HERE, storage);
      const got = heldTopics(text, ELSEWHERE, storage)!;
      expect(got.imagesLeft).toBe(3);
      expect('image' in got.nodes[0]).toBe(false);
      expect(got.nodes[0].children.map((c) => [c.text, 'image' in c])).toEqual([['(image)', false], ['Figure', false]]);
    });
  });

  describe('across tabs (the browser’s storage)', () => {
    it('another tab gets what was copied here', () => {
      const storage = memory();
      const text = holdTopics([branch()], HERE, storage);
      forgetHeldTopics(); // another tab has its own memory
      expect(heldTopics(text, ELSEWHERE, storage)!.nodes.map(shape)).toEqual([shape(branch())]);
    });

    it('what another tab copied last wins over what this tab copied before', () => {
      const storage = memory();
      const text = holdTopics([n('a', 'Alpha', [], { note: 'from this tab' })], HERE, storage);
      // The other tab copies a topic with the same text and another note.
      storage.setItem('sketchmap:clipboard', JSON.stringify({ text, mapId: ELSEWHERE, nodes: [n('z', 'Alpha', [], { note: 'from the other tab' })] }));
      expect(heldTopics(text, HERE, storage)!.nodes[0].note).toBe('from the other tab');
    });

    it('with the storage full or blocked, copy and paste still work in this tab, and no older copy is left for other tabs', () => {
      const storage = memory();
      holdTopics([n('o', 'Older')], HERE, storage);
      const full: Storage = { ...storage, getItem: storage.getItem, removeItem: storage.removeItem, setItem: () => { throw new Error('QuotaExceededError'); } };
      const text = holdTopics([branch()], HERE, full);
      expect(storage.getItem('sketchmap:clipboard')).toBeNull();
      expect(heldTopics(text, HERE, full)!.nodes.map(shape)).toEqual([shape(branch())]);
      const blocked: Storage = { ...storage, getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('SecurityError'); }, removeItem: () => { throw new Error('SecurityError'); } };
      const again = holdTopics([branch()], HERE, blocked);
      expect(heldTopics(again, HERE, blocked)!.nodes.map(shape)).toEqual([shape(branch())]);
    });

    it('what the storage holds is not trusted: only fields a topic has are taken, and anything else is no topic', () => {
      const storage = memory();
      const put = (nodes: unknown) => storage.setItem('sketchmap:clipboard', JSON.stringify({ text: 'Alpha', mapId: HERE, nodes }));
      put([{ id: 'a', text: 'Alpha', children: [], script: 'x', note: 7, priority: 9, emphasis: 'loud', wrap: 5, image: { key: 'https://elsewhere.example/x.png', w: 1, h: 1 }, color: 'red', emoji: '🙂' }]);
      expect(heldTopics('Alpha', HERE, storage)!.nodes.map(shape)).toEqual([{ id: '', text: 'Alpha', children: [] }]);
      for (const bad of [null, 'x', [], [{ text: 'Alpha' }], [{ id: 'a', text: 7, children: [] }], [{ id: 'a', text: 'Alpha', children: [{ nope: 1 }] }]]) {
        put(bad);
        expect(heldTopics('Alpha', HERE, storage), JSON.stringify(bad)).toBeNull();
      }
      storage.setItem('sketchmap:clipboard', '{not json');
      expect(heldTopics('Alpha', HERE, storage)).toBeNull();
    });
  });
});

describe('watchClipboard: what is held stays true to the clipboard', () => {
  let stop: () => void;
  let storage: Storage;
  beforeEach(() => {
    storage = memory();
    stop = watchClipboard(storage);
  });
  afterEach(() => {
    stop();
    Reflect.deleteProperty(document, 'execCommand');
  });
  const topic = () => [n('a', 'Alpha', [], { note: 'A note' })];

  /** A field with the focus and, from `start` to `end`, selected text. */
  function field(start: number, end: number) {
    const el = document.body.appendChild(document.createElement('textarea'));
    el.value = 'Alpha and more';
    el.focus();
    el.setSelectionRange(start, end);
    return el;
  }
  /** Words selected on the page itself, as in a line of the Details panel. */
  function pageWords() {
    const el = document.body.appendChild(document.createElement('p'));
    el.textContent = 'Alpha';
    const range = document.createRange();
    range.selectNodeContents(el);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    return el;
  }

  it('a copy or a cut of text selected in a field ends it, in every tab', () => {
    for (const type of ['copy', 'cut']) {
      const text = holdTopics(topic(), HERE, storage);
      const el = field(0, 5);
      el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
      el.remove();
      expect(heldTopics(text, HERE, storage), type).toBeNull();
      expect(storage.getItem('sketchmap:clipboard')).toBeNull();
    }
  });

  it('so does a copy of words selected on the page', () => {
    const text = holdTopics(topic(), HERE, storage);
    const el = pageWords();
    document.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
    window.getSelection()!.removeAllRanges();
    el.remove();
    expect(heldTopics(text, HERE, storage)).toBeNull();
  });

  it('a copy or a cut that takes nothing (only a caret in a field, nothing selected on the page) leaves the clipboard as it was, and so what is held', () => {
    for (const type of ['copy', 'cut']) {
      const text = holdTopics(topic(), HERE, storage);
      const el = field(3, 3);
      el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
      el.remove();
      document.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
      expect(heldTopics(text, HERE, storage), type).not.toBeNull();
    }
  });

  it('the page’s own copy does not: its copy event is the one that puts the topics’ text on the clipboard', () => {
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => {
      const ev = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { setData: () => {} } });
      document.dispatchEvent(ev);
      return true;
    } });
    const text = holdTopics(topic(), HERE, storage);
    let ok = false;
    putOnClipboard(text, (done) => {
      ok = done;
    });
    expect(ok).toBe(true);
    expect(heldTopics(text, HERE, storage)).not.toBeNull();
    // And a copy after it is another one again.
    const el = pageWords();
    document.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
    window.getSelection()!.removeAllRanges();
    el.remove();
    expect(heldTopics(text, HERE, storage)).toBeNull();
  });

  it('what this tab holds is dropped when another tab copies, also when that tab could not store its copy', () => {
    const text = holdTopics(topic(), HERE, storage);
    // The other tab's storage was full: it took the stored copy away, and holds its own in its memory.
    storage.removeItem('sketchmap:clipboard');
    window.dispatchEvent(new StorageEvent('storage', { key: 'sketchmap:clipboard', newValue: null }));
    expect(heldTopics(text, HERE, storage)).toBeNull();
    // The storage emptied as a whole (site data cleared) counts too; another key does not.
    const again = holdTopics(topic(), HERE, storage);
    window.dispatchEvent(new StorageEvent('storage', { key: 'sketchmap:details', newValue: '0' }));
    expect(heldTopics(again, HERE, storage)).not.toBeNull();
    storage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(heldTopics(again, HERE, storage)).toBeNull();
  });

  it('after it is stopped, nothing is watched', () => {
    stop();
    const text = holdTopics(topic(), HERE, storage);
    const el = pageWords();
    document.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
    window.getSelection()!.removeAllRanges();
    el.remove();
    expect(heldTopics(text, HERE, storage)).not.toBeNull();
  });
});

