// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '../api/client';
import { buildExcalidraw } from '../io/excalidraw';
import { buildSvg, download } from '../io/exportImage';
import { ImageError, prepareImage } from '../io/imagePrep';
import { layoutMap } from '../layout';
import type { LayoutKind, MapNode, MindMap } from '../shared/types';
import { draftKey } from './autosave';
import { Editor, EditorPage } from './EditorPage';
import { forgetHeldTopics } from './topicClipboard';

// jsdom can't decode images (createImageBitmap/OffscreenCanvas aren't implemented): stub prepareImage,
// keeping the real displaySize/IMAGE_SIZES so the rest of the image flow behaves like production.
vi.mock('../io/imagePrep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../io/imagePrep')>();
  return { ...actual, prepareImage: vi.fn() };
});

// buildExcalidraw lazily imports the real @excalidraw/excalidraw library; stub it so unit tests never pull
// that in, keeping excalidrawLosses and EXCALIDRAW_MIME real.
vi.mock('../io/excalidraw', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../io/excalidraw')>();
  return { ...actual, buildExcalidraw: vi.fn(async () => ({ json: '{"type":"excalidraw"}', missingImages: 0 })) };
});
vi.mock('../io/exportImage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../io/exportImage')>();
  return { ...actual, download: vi.fn(), buildSvg: vi.fn(actual.buildSvg) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const map: MindMap = { id: 'abcdefghijklmnopqrstu', title: 'Root', layout: 'map', version: 1, updatedAt: 't', root: { id: 'root000001', text: 'Root', children: [] } };
const measure = () => (t: string, s: number) => t.length * s * 0.5;
let container: HTMLDivElement;
// Every editor a test mounts is unmounted afterwards. An editor left alive keeps listening for keys on the
// window and keeps saving, so it would act on the next test's key presses and clear the shared local draft.
const roots: Root[] = [];
function rootIn(el: HTMLElement): Root {
  const root = createRoot(el);
  roots.push(root);
  return root;
}

function fakeApi(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    listMaps: vi.fn(), createMap: vi.fn(), deleteMap: vi.fn(), saveTheme: vi.fn(async () => {}),
    allowApp: vi.fn(), listApps: vi.fn(), disconnectApp: vi.fn(),
    uploadImage: vi.fn(async () => ({ key: 'img/abcdefghijklmnopqrstu/k.png' })),
    getMap: vi.fn(async () => ({ map, etag: '"server"' })),
    saveMap: vi.fn(async (m: MindMap) => ({ map: { ...m, version: m.version + 1, title: m.root.text }, etag: '"e2"' })),
    ...overrides,
  };
}
function mount(api: ApiClient, initial: MindMap = map, etag = '"e1"') {
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => rootIn(container).render(<Editor initial={initial} etag={etag} api={api} measureFactory={measure} />));
}
const keydown = (init: KeyboardEventInit, target: EventTarget = window) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })));
function type(ta: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function typeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function paste(text: string, html = '') {
  const ev = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { getData: (type: string) => (type === 'text/html' ? html : text) } });
  act(() => void window.dispatchEvent(ev));
}
async function pasteFile(file: File) {
  const ev = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { files: [file], getData: () => '' } });
  await act(async () => {
    window.dispatchEvent(ev);
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function chooseImage(file: File) {
  const input = container.querySelector('input[aria-label="Image file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function dropFile(el: Element, file: File) {
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
  await act(async () => {
    el.dispatchEvent(ev);
    await vi.advanceTimersByTimeAsync(0);
  });
}
/** An `uploadImage` that resolves only when the returned `release` is called; one entry in `releases` per call. */
function deferredUploads() {
  const releases: Array<() => void> = [];
  const uploadImage = vi.fn(
    () =>
      new Promise<{ key: string }>((resolve) => {
        releases.push(() => resolve({ key: `img/abcdefghijklmnopqrstu/${releases.length}.png` }));
      }),
  );
  return { uploadImage, releases };
}
const pressed = () => container.querySelector('[aria-label="Layout"] button[aria-pressed="true"]')!.textContent;
const topics = () => container.querySelectorAll('g.topic').length;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = (text: string) => act(async () => {
  [...container.querySelectorAll('button')].find((b) => b.textContent === text)!.click();
  await vi.advanceTimersByTimeAsync(0); // let the async handler finish
});
const clickLabel = (label: string) => act(async () => {
  (container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click();
  await vi.advanceTimersByTimeAsync(0);
});
const pressedIn = (group: string) =>
  [...container.querySelectorAll(`[aria-label="${group}"] button[aria-pressed="true"]`)].map((b) => b.getAttribute('aria-label') ?? b.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.mocked(prepareImage).mockReset();
  vi.mocked(prepareImage).mockResolvedValue({ blob: new Blob(['x'], { type: 'image/png' }), width: 200, height: 100 });
  vi.mocked(buildExcalidraw).mockReset();
  vi.mocked(buildExcalidraw).mockResolvedValue({ json: '{"type":"excalidraw"}', missingImages: 0 });
  vi.mocked(download).mockReset();
});
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  container.remove();
  vi.useRealTimers();
});

describe('Editor', () => {
  it('Tab adds a child, typing + Enter names it, and it autosaves 1 s later', async () => {
    const api = fakeApi();
    mount(api);
    keydown({ key: 'Tab' });
    const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    type(ta, 'Child');
    keydown({ key: 'Enter' }, ta);
    expect(topics()).toBe(2);
    await advance(1000);
    expect(api.saveMap).toHaveBeenCalledTimes(1);
    const [saved, etag] = vi.mocked(api.saveMap).mock.calls[0];
    expect([saved.root.children[0].text, etag]).toEqual(['Child', '"e1"']);
    expect(container.querySelector('[data-testid="save-status"]')!.textContent).toBe('Saved');
  });

  it('has the site theme picker in the toolbar; a click saves through the API and leaves the map keys working', async () => {
    const api = fakeApi();
    mount(api);
    const system = [...container.querySelectorAll('.toolbar .theme-pick button')].find((b) => b.textContent === 'System') as HTMLButtonElement;
    expect(system).toBeDefined();
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    system.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // the click does not take the focus away from the map
    await act(async () => system.click());
    expect(api.saveTheme).toHaveBeenCalledWith('system');
    keydown({ key: 'Tab' });
    expect(topics()).toBe(2);
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-site-theme');
  });

  it('Delete removes the selected topic and ⌘Z brings it back', async () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'Temp');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    keydown({ key: 'Delete' });
    expect(topics()).toBe(1);
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(2);
  });

  it('saves at once when the browser reports the connection is back, instead of waiting out the backoff', async () => {
    let calls = 0;
    const api = fakeApi({
      saveMap: vi.fn(async (m: MindMap) => {
        if (++calls === 1) throw new ApiError(0, 'offline');
        return { map: { ...m, version: m.version + 1 }, etag: '"e2"' };
      }),
    });
    mount(api);
    keydown({ key: 'Tab' });
    const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    type(ta, 'Child');
    keydown({ key: 'Enter' }, ta);
    await advance(1000);
    expect(container.querySelector('[data-testid="save-status"]')!.textContent).toBe('Not saved, retrying');
    act(() => void window.dispatchEvent(new Event('online')));
    await advance(0);
    expect(api.saveMap).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="save-status"]')!.textContent).toBe('Saved');
  });

  it('shows an alert banner with the server message when a save is rejected for good, and stops retrying', async () => {
    const api = fakeApi({ saveMap: vi.fn(async () => { throw new ApiError(400, 'Topic text is too long'); }) });
    mount(api);
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'Child');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    await advance(1000);
    expect(container.querySelector('[data-testid="save-status"]')!.textContent).toBe('Not saved: rejected by the server');
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Topic text is too long');
    expect(alert?.textContent).toContain('kept in this browser');
    await advance(60_000);
    expect(api.saveMap).toHaveBeenCalledTimes(1);
  });

  it('on a conflict, "Load the newer version" replaces the map and stops saving mine', async () => {
    const api = fakeApi({ saveMap: vi.fn(async () => { throw new ApiError(409, 'changed', '"x"'); }) });
    mount(api);
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'Mine');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    await advance(1000);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await click('Load the newer version');
    expect(api.getMap).toHaveBeenCalledWith(map.id);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(topics()).toBe(1);
    await advance(5000);
    expect(api.saveMap).toHaveBeenCalledTimes(1);
  });

  it('offers to restore a local draft that differs from the server copy', async () => {
    const draftMap = { ...map, root: { ...map.root, children: [{ id: 'draft00001', text: 'From draft', children: [] }] } };
    localStorage.setItem(draftKey(map.id), JSON.stringify({ map: draftMap, etag: '"old"', savedAt: 1 }));
    const api = fakeApi();
    mount(api);
    expect(container.textContent).toContain('unsaved changes');
    await click('Restore');
    expect(topics()).toBe(2);
    await advance(1000);
    expect(vi.mocked(api.saveMap).mock.calls[0][0].root.children[0].text).toBe('From draft');
    expect(vi.mocked(api.saveMap).mock.calls[0][1]).toBe('"old"');
  });

  it('restoring a draft based on an old ETag asks via the conflict dialog instead of silently overwriting a newer server version', async () => {
    const draftMap = { ...map, root: { ...map.root, children: [{ id: 'draft00001', text: 'From draft', children: [] }] } };
    localStorage.setItem(draftKey(map.id), JSON.stringify({ map: draftMap, etag: '"old"', savedAt: 1 }));
    const api = fakeApi({ saveMap: vi.fn(async () => { throw new ApiError(409, 'changed', '"x"'); }) });
    mount(api);
    await click('Restore');
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await advance(1000);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('on a 401, asks for the owner key and retries the save once it is entered', async () => {
    let calls = 0;
    const api = fakeApi({
      saveMap: vi.fn(async (m: MindMap) => {
        calls++;
        if (calls === 1) throw new ApiError(401, 'Unauthorized');
        return { map: { ...m, version: m.version + 1, title: m.root.text }, etag: '"e2"' };
      }),
    });
    mount(api);
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'Child');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    localStorage.setItem('sketchmap:owner-key', 'stale-key');
    await advance(1000);
    const dialog = container.querySelector('.dialog-backdrop')!;
    expect(dialog.querySelector('[role="alert"]')!.textContent).toBe('The owner key was rejected. Enter it again to keep saving.');
    expect(dialog.querySelector('a.google-button')).toBeNull();
    expect(container.querySelector('[data-testid="save-status"]')!.textContent).toBe('Not saved: sign in again');
    expect(localStorage.getItem('sketchmap:owner-key')).toBeNull(); // the refused key is dropped at once
    const input = container.querySelector('#owner-key') as HTMLInputElement;
    expect(input).not.toBeNull();
    typeInput(input, 'new-owner-key');
    await click('Continue');
    expect(calls).toBe(2);
  });

  it('"Keep mine and overwrite" saves the current map with the fresh ETag returned by getMap', async () => {
    let calls = 0;
    const api = fakeApi({
      saveMap: vi.fn(async (m: MindMap) => {
        calls++;
        if (calls === 1) throw new ApiError(409, 'changed', '"x"');
        return { map: { ...m, version: m.version + 1, title: m.root.text }, etag: '"e3"' };
      }),
    });
    mount(api);
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'Mine');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    await advance(1000);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await click('Keep mine and overwrite');
    expect(api.getMap).toHaveBeenCalledWith(map.id);
    expect(vi.mocked(api.saveMap).mock.calls[1][1]).toBe('"server"');
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('offers a draft that differs from the server copy only in its layout', async () => {
    const draftMap = { ...map, layout: 'org' as const };
    localStorage.setItem(draftKey(map.id), JSON.stringify({ map: draftMap, etag: '"old"', savedAt: 1 }));
    mount(fakeApi());
    expect(container.textContent).toContain('unsaved changes');
    await click('Restore');
    expect(pressed()).toBe('Org chart');
  });

  it('warns that the draft is older than the saved map when its timestamp precedes updatedAt', async () => {
    const draftMap = { ...map, root: { ...map.root, children: [{ id: 'draft00001', text: 'From draft', children: [] }] } };
    localStorage.setItem(draftKey(map.id), JSON.stringify({ map: draftMap, etag: '"old"', savedAt: 1000 }));
    const newerInitial = { ...map, updatedAt: new Date(2000).toISOString() };
    mount(fakeApi(), newerInitial);
    expect(container.textContent).toContain('older than the saved map');
  });

  it('switches to the org chart as an undoable, autosaved change', async () => {
    const api = fakeApi();
    mount(api);
    expect(pressed()).toBe('Mind map');
    await click('Org chart');
    expect(pressed()).toBe('Org chart');
    await advance(1000);
    expect(vi.mocked(api.saveMap).mock.calls[0][0].layout).toBe('org');
    keydown({ key: 'z', metaKey: true });
    expect(pressed()).toBe('Mind map');
  });

  it('ends an empty new-topic edit before switching layout, so the layout switch is not reverted by Esc', async () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    expect(topics()).toBe(2);
    await click('Org chart');
    expect(topics()).toBe(1);
    expect(pressed()).toBe('Org chart');
    keydown({ key: 'Escape' });
    expect(pressed()).toBe('Org chart');
  });

  it('ends a named new-topic edit before switching layout, so undo steps through the edit and then the add', async () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    type(ta, 'Hello');
    await click('Org chart');
    expect(topics()).toBe(2);
    expect(container.textContent).toContain('Hello');
    expect(pressed()).toBe('Org chart');
    keydown({ key: 'z', metaKey: true });
    expect(pressed()).toBe('Mind map');
    expect(topics()).toBe(2);
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(1);
  });

  it('pasting an outline adds topics under the selection as one undo step', () => {
    mount(fakeApi());
    paste('- Alpha\n  - Alpha 1\n- Beta');
    expect(topics()).toBe(4);
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(1);
  });

  it('prefers the HTML list structure when the clipboard has one (XMind, Notion)', () => {
    mount(fakeApi());
    paste('flat fallback text', '<ul><li><p>Topic</p><ul><li><p>Line one</p><p>Line two</p></li></ul></li></ul>');
    expect(topics()).toBe(3);
    expect(container.textContent).toContain('Line two');
    expect(container.textContent).not.toContain('flat fallback text');
  });

  it('ignores a window paste while the Outline panel is open', async () => {
    mount(fakeApi());
    await click('Outline');
    paste('- Alpha\n- Beta');
    expect(topics()).toBe(1);
  });

  it('replaces the map from the Outline panel; undo brings the old map back', async () => {
    mount(fakeApi());
    await click('Outline');
    const ta = container.querySelector('textarea[aria-label="Outline text"]') as HTMLTextAreaElement;
    expect(ta.value).toBe('# Root\n');
    type(ta, '# New root\n- X\n- Y');
    await click('Replace map with this');
    expect(container.querySelector('textarea[aria-label="Outline text"]')).toBeNull();
    expect(topics()).toBe(3);
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(1);
  });

  it('shows an error for an empty outline and keeps the panel open', async () => {
    mount(fakeApi());
    await click('Outline');
    type(container.querySelector('textarea[aria-label="Outline text"]') as HTMLTextAreaElement, '   ');
    await click('Replace map with this');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('The outline is empty.');
    expect(topics()).toBe(1);
  });

  it('focuses the Outline textarea on open, and Escape closes the panel', async () => {
    mount(fakeApi());
    await click('Outline');
    const ta = container.querySelector('textarea[aria-label="Outline text"]') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(ta);
    keydown({ key: 'Escape' }, ta);
    expect(container.querySelector('textarea[aria-label="Outline text"]')).toBeNull();
  });

  it('copies the map as Markdown', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      mount(fakeApi());
      await click('Copy as Markdown');
      expect(writeText).toHaveBeenCalledWith('# Root\n');
      expect(container.textContent).toContain('Markdown copied');
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('Alt ↑ raises importance and Alt+2 (read from the key code) sets priority 2', async () => {
    const api = fakeApi();
    mount(api);
    keydown({ key: 'ArrowUp', altKey: true });
    keydown({ key: '™', code: 'Digit2', altKey: true });
    await advance(1100);
    const saved = vi.mocked(api.saveMap).mock.calls.at(-1)![0];
    expect(saved.root).toMatchObject({ emphasis: 'highlight', priority: 2 });
  });

  it('says what Copy as Markdown leaves out, and the Outline panel says it too', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      mount(fakeApi(), { ...map, root: { ...map.root, emphasis: 'highlight', note: 'n' } });
      await click('Copy as Markdown');
      expect(container.textContent).toContain('Not kept in Markdown: Highlight, notes.');
      await click('Outline');
      expect(container.querySelector('[aria-label="Markdown outline"]')!.textContent).toContain('Not kept in Markdown: Highlight, notes.');
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('⌘K on the selected topic links it; Remove link takes it off; each is one undo step', async () => {
    mount(fakeApi());
    keydown({ key: 'k', metaKey: true });
    const input = () => container.querySelector('[aria-label="Link"] input[aria-label="Link URL"]') as HTMLInputElement;
    typeInput(input(), 'example.com');
    keydown({ key: 'Enter' }, input());
    expect(container.querySelector('[aria-label="Link"]')).toBeNull();
    expect(container.querySelector('g.topic a')!.getAttribute('href')).toBe('https://example.com');
    const listed = container.querySelector('[aria-label="Topic details"] .links a')!;
    expect(listed.textContent).toBe('Root ↗');
    expect(listed.getAttribute('rel')).toBe('noopener noreferrer');
    keydown({ key: 'k', metaKey: true });
    await click('Remove link');
    expect(container.querySelector('g.topic a')).toBeNull();
    keydown({ key: 'z', metaKey: true });
    expect(container.querySelector('g.topic a')).not.toBeNull();
  });

  it('⌘K refuses a non-web address and Escape closes the prompt', () => {
    mount(fakeApi());
    keydown({ key: 'k', ctrlKey: true });
    const input = container.querySelector('input[aria-label="Link URL"]') as HTMLInputElement;
    typeInput(input, 'javascript:alert(1)');
    keydown({ key: 'Enter' }, input);
    expect(container.querySelector('[aria-label="Link"] [role="alert"]')!.textContent).toContain('http://');
    expect(container.querySelector('g.topic a')).toBeNull();
    keydown({ key: 'Escape' }, input);
    expect(container.querySelector('[aria-label="Link"]')).toBeNull();
  });

  it('the details panel shows the plain title of a linked topic', () => {
    mount(fakeApi(), { ...map, root: { ...map.root, text: '[Plan](https://a.com) ahead' } });
    expect(container.querySelector('[aria-label="Topic details"] .topic-title')!.textContent).toBe('Plan ahead');
  });

  it('closes the link prompt when its topic goes away, and the keys work again', async () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'X');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    keydown({ key: 'k', metaKey: true });
    expect(container.querySelector('[aria-label="Link"]')).not.toBeNull();
    await click('Undo');
    expect(container.querySelector('[aria-label="Link"]')).toBeNull();
    expect(topics()).toBe(1);
    keydown({ key: 'Tab' });
    expect(topics()).toBe(2);
  });

  it('keeps the link prompt open with a reason when the link would make the topic too long', () => {
    mount(fakeApi(), { ...map, root: { ...map.root, text: 'x'.repeat(4990) } });
    keydown({ key: 'k', metaKey: true });
    const input = container.querySelector('[aria-label="Link"] input') as HTMLInputElement;
    typeInput(input, 'example.com');
    keydown({ key: 'Enter' }, input);
    expect(container.querySelector('[aria-label="Link"] [role="alert"]')!.textContent).toContain('5000');
    expect(container.querySelector('g.topic a')).toBeNull();
  });

  it('closes the link prompt when a topic is opened for editing', () => {
    mount(fakeApi());
    keydown({ key: 'k', metaKey: true });
    const hit = container.querySelector('g.topic rect.hit')!;
    const press = (type: string) => act(() => void hit.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0, clientX: 10, clientY: 10 })));
    press('pointerdown'); press('pointerup'); press('pointerdown'); press('pointerup');
    expect(container.querySelector('textarea.inline-editor')).not.toBeNull();
    expect(container.querySelector('[aria-label="Link"]')).toBeNull();
  });

  it('⌘K opens the prompt; clicking Outline closes it, and the Outline panel is open', async () => {
    mount(fakeApi());
    keydown({ key: 'k', metaKey: true });
    expect(container.querySelector('[aria-label="Link"]')).not.toBeNull();
    await click('Outline');
    expect(container.querySelector('[aria-label="Link"]')).toBeNull();
    expect(container.querySelector('textarea[aria-label="Outline text"]')).not.toBeNull();
  });
});

describe('Details panel', () => {
  it('the ▸ on the panel folds it into a slim tab; the tab opens it again; the choice is remembered', async () => {
    mount(fakeApi());
    await clickLabel('Fold the details panel');
    expect(container.querySelector('[aria-label="Topic details"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Show topic details"]')!.textContent).toContain('Details');
    expect(localStorage.getItem('sketchmap:details')).toBe('0');
    await clickLabel('Show topic details');
    expect(container.querySelector('[aria-label="Topic details"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Show topic details"]')).toBeNull();
    expect(localStorage.getItem('sketchmap:details')).toBe('1');
  });

  it('sets importance, priority and marker on the selected topic, each one undo step', async () => {
    mount(fakeApi());
    expect(pressedIn('Importance')).toEqual(['Normal']);
    expect(pressedIn('Priority')).toEqual(['No priority']);
    await click('Key');
    await clickLabel('Priority 2');
    await clickLabel('Marker 💡');
    expect(pressedIn('Importance')).toEqual(['Key']);
    expect(pressedIn('Priority')).toEqual(['Priority 2']);
    expect(pressedIn('Marker')).toEqual(['Marker 💡']);
    expect(container.querySelector('g.badge text')!.textContent).toBe('2');
    keydown({ key: 'z', metaKey: true });
    expect(pressedIn('Marker')).toEqual([]);
    expect(pressedIn('Priority')).toEqual(['Priority 2']);
    await clickLabel('Priority 2'); // pressing the active priority again keeps it
    expect(pressedIn('Priority')).toEqual(['Priority 2']);
  });

  it('a second click on the active marker removes it', async () => {
    mount(fakeApi());
    await clickLabel('Marker ✅');
    await clickLabel('Marker ✅');
    expect(pressedIn('Marker')).toEqual([]);
  });

  it('saves a note after a pause, as one undo step, and shows the note icon', async () => {
    mount(fakeApi());
    const ta = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    type(ta, 'Remember');
    await advance(800);
    type(ta, 'Remember this');
    await advance(800);
    expect(container.querySelector('g.note-icon title')!.textContent).toBe('Remember this');
    keydown({ key: 'z', metaKey: true });
    expect(container.querySelector('g.note-icon')).toBeNull();
    expect(ta.value).toBe('');
  });

  it('saves a note still waiting for its pause when a toolbar button adds a topic', async () => {
    const api = fakeApi();
    mount(api);
    const ta = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => ta.focus());
    type(ta, 'Lost?');
    await click('+ Child');
    await advance(1100);
    expect(vi.mocked(api.saveMap).mock.calls.at(-1)![0].root.note).toBe('Lost?');
  });

  it('shows the undone note after Undo from the toolbar, even if the note box had focus', async () => {
    mount(fakeApi());
    const ta = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => ta.focus());
    type(ta, 'Remember this');
    await advance(800);
    await click('Undo');
    expect(ta.value).toBe('');
  });

  it('asks before closing while a note is unsaved, and dispatches it', () => {
    mount(fakeApi());
    type(container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement, 'Quick thought');
    const ev = new Event('beforeunload', { cancelable: true });
    act(() => void window.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(container.querySelector('g.note-icon title')!.textContent).toBe('Quick thought');
  });

  it('does nothing to the parent when the sidebar is used while a new topic is still empty', async () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    await click('Key');
    expect(topics()).toBe(1);
    expect(pressedIn('Importance')).toEqual(['Normal']);
    keydown({ key: 'Tab' });
    await clickLabel('Priority 1');
    expect(topics()).toBe(1);
    expect(pressedIn('Priority')).toEqual(['No priority']);
  });

  it('keeps the note box out of reach while a new topic is open', () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => void note.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    expect(note.readOnly).toBe(true);
  });

  it('closes an open topic edit first, keeping the typed text', async () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea.inline-editor') as HTMLTextAreaElement, 'Hi');
    await click('Key');
    expect(container.querySelector('textarea.inline-editor')).toBeNull();
    expect(topics()).toBe(2);
    expect(pressedIn('Importance')).toEqual(['Key']);
    expect(container.querySelector('[aria-label="Topic details"] .topic-title')!.textContent).toBe('Hi');
  });

  it('the Details button hides the panel and remembers the choice', async () => {
    mount(fakeApi());
    await click('Details');
    expect(container.querySelector('[aria-label="Topic details"]')).toBeNull();
    expect(localStorage.getItem('sketchmap:details')).toBe('0');
  });

  it('a listed link keeps keyboard focus off itself on a mouse click, so shortcuts keep working', () => {
    mount(fakeApi(), { ...map, root: { ...map.root, text: '[Plan](https://a.com) ahead' } });
    const a = container.querySelector('[aria-label="Topic details"] .links a') as HTMLAnchorElement;
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => void a.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
  });
});

describe('Images', () => {
  const file = () => new File(['x'], 'photo.png', { type: 'image/png' });
  const topicImage = () => container.querySelector('image.topic-image');

  it('choosing a file in the Image row draws image.topic-image', async () => {
    mount(fakeApi());
    expect(topicImage()).toBeNull();
    await chooseImage(file());
    expect(topicImage()).not.toBeNull();
    expect(topicImage()!.getAttribute('width')).toBe('200');
  });

  it('S, M and L change its width', async () => {
    mount(fakeApi());
    await chooseImage(file());
    await click('S');
    expect(topicImage()!.getAttribute('width')).toBe('120');
    await click('L');
    expect(topicImage()!.getAttribute('width')).toBe('300');
    await click('M');
    expect(topicImage()!.getAttribute('width')).toBe('200');
  });

  describe('dragging the corner of the image', () => {
    const handle = () => container.querySelector<HTMLElement>('.image-handle')!;
    const sizeOf = () => [topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')];
    /** Presses the handle where it is, moves by (dx, dy) and lets go. The view is not moved: jsdom has no size. */
    function dragCorner(dx: number, dy: number) {
      const x = parseFloat(handle().style.left);
      const y = parseFloat(handle().style.top);
      const fire = (type: string, cx: number, cy: number, buttons: number) =>
        act(() => void handle().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: cx, clientY: cy })));
      fire('pointerdown', x, y, 1);
      fire('pointermove', x + dx, y + dy, 1);
      fire('pointerup', x + dx, y + dy, 0);
    }

    it('gives it the new size, which is saved; one undo brings the old size back', async () => {
      const api = fakeApi();
      mount(api);
      await chooseImage(file());
      expect(sizeOf()).toEqual(['200', '100']);
      await advance(1500);
      vi.mocked(api.saveMap).mockClear();
      dragCorner(60, 30);
      expect(sizeOf()).toEqual(['260', '130']);
      await advance(1500);
      expect(vi.mocked(api.saveMap).mock.calls.at(-1)![0].root.image).toEqual({ key: 'img/abcdefghijklmnopqrstu/k.png', w: 260, h: 130 });
      keydown({ key: 'z', metaKey: true });
      expect(sizeOf()).toEqual(['200', '100']);
    });

    it('leaves the handle on the image’s new corner, and no S, M or L marked', async () => {
      mount(fakeApi());
      await chooseImage(file());
      expect(pressedIn('Image size')).toEqual(['M']);
      dragCorner(60, 30);
      const image = topicImage()!;
      const corner = (name: 'x' | 'y', side: 'width' | 'height') => Number(image.getAttribute(name)) + Number(image.getAttribute(side));
      expect([parseFloat(handle().style.left), parseFloat(handle().style.top)]).toEqual([corner('x', 'width'), corner('y', 'height')]);
      expect(pressedIn('Image size')).toEqual([]);
      expect(container.querySelector('.details .image-size')!.textContent).toContain('260 × 130 px');
    });

    it('while the topic’s text is open, keeps the typed text and resizes', async () => {
      mount(fakeApi());
      await chooseImage(file());
      keydown({ key: 'F2' });
      const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
      act(() => ta.focus());
      type(ta, 'Typed');
      dragCorner(60, 30);
      expect(container.querySelector('textarea.inline-editor')).toBeNull();
      expect(container.querySelector('g.topic')!.textContent).toContain('Typed');
      expect(sizeOf()).toEqual(['260', '130']);
    });

    it('there is no handle while an image is uploading, as S, M and L are locked then; it is back afterwards', async () => {
      const { uploadImage, releases } = deferredUploads();
      mount(fakeApi({ uploadImage }));
      await chooseImage(file());
      await act(async () => {
        releases[0]();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(handle().hidden).toBe(false);
      await chooseImage(file()); // a replacement, still on its way
      expect(handle().hidden).toBe(true);
      await act(async () => {
        releases[1]();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(handle().hidden).toBe(false);
    });
  });

  it('S, M and L while the topic’s text is open keep the typed text and resize', async () => {
    mount(fakeApi());
    await chooseImage(file());
    keydown({ key: 'F2' });
    const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    act(() => ta.focus());
    type(ta, 'Typed');
    await click('L');
    expect(container.querySelector('textarea.inline-editor')).toBeNull();
    expect(container.querySelector('g.topic')!.textContent).toContain('Typed');
    expect(topicImage()!.getAttribute('width')).toBe('300');
  });

  it('a long thin picture is added whole: wide enough that its short side is 16px, where 200 wide would cut its ends off', async () => {
    vi.mocked(prepareImage).mockResolvedValue({ blob: new Blob(['x'], { type: 'image/png' }), width: 1600, height: 100 });
    mount(fakeApi());
    await chooseImage(file());
    expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['256', '16']);
    await click('S');
    expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['256', '16']);
    await click('L');
    expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['300', '19']);
  });

  describe('the picture’s own proportions', () => {
    class FakeImage {
      static made: FakeImage[] = [];
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = '';
      naturalWidth = 0;
      naturalHeight = 0;
      constructor() {
        FakeImage.made.push(this);
      }
    }
    afterEach(() => vi.unstubAllGlobals());

    it('S, M and L keep them once the browser knows them, where the size on show alone would be a pixel off', async () => {
      FakeImage.made = [];
      vi.stubGlobal('Image', FakeImage);
      // A 1000×328 picture is shown at 200×66 (65.6 in whole pixels).
      vi.mocked(prepareImage).mockResolvedValue({ blob: new Blob(['x'], { type: 'image/png' }), width: 1000, height: 328 });
      mount(fakeApi({ uploadImage: vi.fn(async () => ({ key: 'img/abcdefghijklmnopqrstu/wide.png' })) }));
      await chooseImage(file());
      expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['200', '66']);
      const loading = FakeImage.made.find((i) => i.src === '/img/abcdefghijklmnopqrstu/wide.png')!;
      Object.assign(loading, { naturalWidth: 1000, naturalHeight: 328 });
      loading.onload?.();
      await click('L');
      // 300 × 0.328 = 98.4; going by 200×66 it would be 99.
      expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['300', '98']);
      await click('S');
      // 120 × 0.328 = 39.36; going by 300×98 it would be 39.2, and by 200×66 39.6.
      expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['120', '39']);
    });

    it('S, M and L go by the size on show until the browser has loaded the picture', async () => {
      FakeImage.made = [];
      vi.stubGlobal('Image', FakeImage);
      vi.mocked(prepareImage).mockResolvedValue({ blob: new Blob(['x'], { type: 'image/png' }), width: 1000, height: 328 });
      mount(fakeApi({ uploadImage: vi.fn(async () => ({ key: 'img/abcdefghijklmnopqrstu/unloaded.png' })) }));
      await chooseImage(file());
      await click('L');
      expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['300', '99']);
    });

    it('a click on the size the image already has changes nothing, not even by the pixel its height is off', async () => {
      FakeImage.made = [];
      vi.stubGlobal('Image', FakeImage);
      // Shown at 200×66; the picture's own proportions would make that 200×70.
      vi.mocked(prepareImage).mockResolvedValue({ blob: new Blob(['x'], { type: 'image/png' }), width: 1000, height: 328 });
      const api = fakeApi({ uploadImage: vi.fn(async () => ({ key: 'img/abcdefghijklmnopqrstu/same.png' })) });
      mount(api);
      await chooseImage(file());
      const loading = FakeImage.made.find((i) => i.src === '/img/abcdefghijklmnopqrstu/same.png')!;
      Object.assign(loading, { naturalWidth: 1000, naturalHeight: 350 });
      loading.onload?.();
      await advance(1500);
      vi.mocked(api.saveMap).mockClear();
      await click('M');
      expect([topicImage()!.getAttribute('width'), topicImage()!.getAttribute('height')]).toEqual(['200', '66']);
      await advance(1500);
      expect(api.saveMap).not.toHaveBeenCalled();
    });
  });

  it('Remove takes the image away, and undo brings it back', async () => {
    mount(fakeApi());
    await chooseImage(file());
    expect(topicImage()).not.toBeNull();
    await click('Remove');
    expect(topicImage()).toBeNull();
    keydown({ key: 'z', metaKey: true });
    expect(topicImage()).not.toBeNull();
  });

  it('a rejected prepareImage shows the banner and adds nothing', async () => {
    // Message updated for the user's decision (2026-11-13): SVG is no longer refused outright, so
    // "SVG images aren't supported" is no longer something prepareImage can reject with; "couldn't be
    // drawn" (a decode failure) is a real rejection message now in its place.
    vi.mocked(prepareImage).mockRejectedValue(new ImageError('That SVG couldn’t be drawn.'));
    mount(fakeApi());
    await chooseImage(file());
    expect(topicImage()).toBeNull();
    const banner = container.querySelector('[role="alert"]')!;
    expect(banner.textContent).toContain('Image not added: That SVG couldn’t be drawn.');
    act(() => void (banner.querySelector('button') as HTMLButtonElement).click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('pasting a clipboard with an image file attaches it to the selected topic', async () => {
    mount(fakeApi());
    await pasteFile(file());
    expect(topicImage()).not.toBeNull();
  });

  it('an uploadImage rejection (413, too large) shows the banner and adds nothing', async () => {
    const api = fakeApi({ uploadImage: vi.fn(async () => { throw new ApiError(413, 'Image is larger than 5 MB'); }) });
    mount(api);
    await chooseImage(file());
    expect(topicImage()).toBeNull();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('Image not added: Image is larger than 5 MB');
  });

  it('a non-image dropped on the canvas shows the banner and never calls uploadImage', async () => {
    const api = fakeApi();
    vi.mocked(prepareImage).mockRejectedValue(new ImageError('That file isn’t a PNG, JPEG, WebP or GIF image.'));
    mount(api);
    const svg = container.querySelector('svg')!;
    await dropFile(svg, new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    expect(topicImage()).toBeNull();
    expect(container.querySelector('[role="alert"]')!.textContent)
      .toContain('Image not added: That file isn’t a PNG, JPEG, WebP or GIF image.');
    expect(api.uploadImage).not.toHaveBeenCalled();
  });

  it('a window drop carrying files is defaultPrevented, so the browser never navigates away from the editor', () => {
    mount(fakeApi());
    const ev = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [] } });
    act(() => void window.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
  });

  it('a finished upload never blurs the inline editor; the image is added once the edit commits', async () => {
    const { uploadImage, releases } = deferredUploads();
    mount(fakeApi({ uploadImage }));
    await chooseImage(file());
    keydown({ key: 'F2' });
    const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    type(ta, 'Hello');
    await act(async () => {
      releases[0]();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(document.activeElement).toBe(ta);
    expect(topicImage()).toBeNull();
    keydown({ key: 'Enter' }, ta);
    expect(topicImage()).not.toBeNull();
    expect(container.textContent).toContain('Hello');
  });

  it('a finished upload while the Note box is focused keeps its focus and draws the image at once', async () => {
    const { uploadImage, releases } = deferredUploads();
    mount(fakeApi({ uploadImage }));
    await chooseImage(file());
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => note.focus());
    type(note, 'A photo of my cat');
    await act(async () => {
      releases[0]();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(document.activeElement).toBe(note);
    expect(topicImage()).not.toBeNull();
    expect(note.value).toBe('A photo of my cat');
  });

  it('two overlapping uploads keep Remove locked until both finish', async () => {
    const { uploadImage, releases } = deferredUploads();
    mount(fakeApi({ uploadImage }));
    await chooseImage(file());
    await chooseImage(file());
    expect(releases).toHaveLength(2);
    const remove = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Remove') as HTMLButtonElement | undefined;
    await act(async () => {
      releases[0]();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(remove()?.disabled).toBe(true);
    await act(async () => {
      releases[1]();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(remove()?.disabled).toBe(false);
  });

  it('Copy as Markdown does not claim images are lost, even though the Outline panel leaves them out', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      mount(fakeApi(), { ...map, root: { ...map.root, image: { key: 'img/abcdefghijklmnopqrstu/a.png', w: 200, h: 100 } } });
      await click('Copy as Markdown');
      expect(container.textContent).not.toContain('Not kept in Markdown');
      await click('Outline');
      expect(container.querySelector('[aria-label="Markdown outline"]')!.textContent).toContain('Not kept in Markdown: images.');
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('Add image… is disabled with an explanatory title while a new topic is open', async () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    const add = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add image…') as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(add.title).toBe('Finish the new topic first (Enter)');
  });

  it('dropping an image on the canvas while a new topic is open is refused with a banner, and never uploads', async () => {
    const api = fakeApi();
    mount(api);
    keydown({ key: 'Tab' });
    const svg = container.querySelector('svg')!;
    await dropFile(svg, file());
    expect(topicImage()).toBeNull();
    expect(container.querySelector('[role="alert"]')!.textContent)
      .toContain('Image not added: finish the new topic first (Enter), then add the image.');
    expect(api.uploadImage).not.toHaveBeenCalled();
  });
});

describe('Excalidraw export', () => {
  const exportButtons = () => [...container.querySelectorAll('button')].filter((b) => ['SVG', 'PNG', 'Excalidraw'].includes(b.textContent ?? ''));

  it('clicking Excalidraw downloads a .excalidraw blob and shows what was left out', async () => {
    mount(fakeApi(), { ...map, root: { ...map.root, note: 'Remember' } });
    await click('Excalidraw');
    expect(buildExcalidraw).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(1);
    const [blob, filename] = vi.mocked(download).mock.calls[0];
    expect(blob.type).toBe('application/vnd.excalidraw+json');
    expect(filename).toBe('Root.excalidraw');
    expect(container.textContent).toContain('Downloaded. Not kept in .excalidraw: notes.');
  });

  it('adds the missing-image count to the notice, after any other losses', async () => {
    vi.mocked(buildExcalidraw).mockResolvedValue({ json: '{"type":"excalidraw"}', missingImages: 2 });
    mount(fakeApi(), { ...map, root: { ...map.root, note: 'Remember' } });
    await click('Excalidraw');
    expect(container.textContent).toContain('Downloaded. Not kept in .excalidraw: notes, 2 images that could not be loaded.');
  });

  it('disables all three export buttons while the build is pending, and ignores a second click', async () => {
    let release!: () => void;
    vi.mocked(buildExcalidraw).mockReturnValue(new Promise((resolve) => { release = () => resolve({ json: '{"type":"excalidraw"}', missingImages: 0 }); }));
    mount(fakeApi());
    act(() => {
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Excalidraw')!.click();
    });
    expect(exportButtons().every((b) => b.disabled)).toBe(true);
    act(() => {
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Excalidraw')!.click();
    });
    expect(buildExcalidraw).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(exportButtons().every((b) => b.disabled)).toBe(false);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('commits an open inline edit before building the file', async () => {
    mount(fakeApi());
    keydown({ key: 'F2' });
    type(container.querySelector('textarea.inline-editor') as HTMLTextAreaElement, 'Changed');
    await click('Excalidraw');
    expect(vi.mocked(buildExcalidraw).mock.calls.at(-1)![0].byId.get('root000001')!.lines.join(' ')).toContain('Changed');
    expect(container.querySelector('textarea.inline-editor')).toBeNull();
    expect(download).toHaveBeenCalledTimes(1);
    expect(vi.mocked(download).mock.calls[0][1]).toBe('Changed.excalidraw'); // named from the text on screen, not the last saved title
  });

  it('includes an image whose upload finished during an edit that changed nothing', async () => {
    const { uploadImage, releases } = deferredUploads();
    mount(fakeApi({ uploadImage }));
    await chooseImage(new File(['x'], 'photo.png', { type: 'image/png' }));
    keydown({ key: 'F2' });
    await act(async () => {
      releases[0]();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('image.topic-image')).toBeNull();
    await click('Excalidraw');
    expect(vi.mocked(buildExcalidraw).mock.calls.at(-1)![0].byId.get('root000001')!.node.image).toBeDefined();
  });

  it('includes a note still waiting for its pause', async () => {
    mount(fakeApi());
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => note.focus());
    type(note, 'Remember');
    await click('Excalidraw');
    const banners = [...container.querySelectorAll('[role="status"]')].map((e) => e.textContent); // the save badge is a status too
    expect(banners.some((t) => t?.startsWith('Downloaded. Not kept in .excalidraw: notes.'))).toBe(true);
  });

  it('SVG export takes the same path', async () => {
    mount(fakeApi());
    keydown({ key: 'F2' });
    type(container.querySelector('textarea.inline-editor') as HTMLTextAreaElement, 'Changed');
    await click('SVG');
    expect(vi.mocked(buildSvg).mock.calls.at(-1)![0].byId.get('root000001')!.lines.join(' ')).toContain('Changed');
  });

  it('shows "Export failed: boom" and re-enables the buttons when buildExcalidraw rejects', async () => {
    vi.mocked(buildExcalidraw).mockRejectedValue(new Error('boom'));
    mount(fakeApi());
    await click('Excalidraw');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Export failed: boom');
    expect(exportButtons().every((b) => b.disabled)).toBe(false);
    expect(download).not.toHaveBeenCalled();
  });
});

describe('Text width', () => {
  /** 24 words: in the central topic (28 px text, 14 px a character, wraps at 300 px) six lines of four words. */
  const long = Array.from({ length: 24 }, () => 'word').join(' ');
  const wordy: MindMap = { ...map, root: { ...map.root, text: long, children: [{ id: 'child00001', text: long, children: [] }] } };
  const handle = () => container.querySelector<HTMLElement>('.wrap-handle')!;
  const lines = (id = 'root000001') => container.querySelectorAll(`g.topic[data-id="${id}"] text`).length;
  const hint = () => container.querySelector('.details .text-width')!.textContent;
  const lastSaved = (api: ApiClient) => vi.mocked(api.saveMap).mock.calls.at(-1)![0];
  const fire = (type: string, x: number, y: number, buttons: number) =>
    act(() => void handle().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: y })));
  /** Presses the handle where it is, moves it `dx` sideways and lets go. The view is not moved: jsdom has no size. */
  function dragSide(dx: number) {
    const x = parseFloat(handle().style.left);
    const y = parseFloat(handle().style.top);
    fire('pointerdown', x, y, 1);
    fire('pointermove', x + dx, y, 1);
    fire('pointerup', x + dx, y, 0);
  }

  it('dragging the bar on the topic’s side wraps its text at the new width, which is saved; one undo brings the old lines back', async () => {
    const api = fakeApi();
    mount(api, wordy);
    expect(lines()).toBe(6);
    expect(hint()).toContain('Automatic: the text wraps at 300 px.');
    // The central topic grows to both sides: 100 px further out makes it 200 px wider, 518 px, of which 52 px are not text.
    dragSide(100);
    expect(lines()).toBe(4);
    expect(hint()).toContain('The text wraps at 466 px.');
    await advance(1500);
    expect(lastSaved(api).root.wrap).toBe(466);
    keydown({ key: 'z', metaKey: true });
    expect(lines()).toBe(6);
    await advance(1500);
    expect('wrap' in lastSaved(api).root).toBe(false);
  });

  it('the bar is on the topic’s new edge afterwards', () => {
    mount(fakeApi(), wordy);
    const before = parseFloat(handle().style.left);
    dragSide(100);
    // Six words a line now: 29 characters, 406 px, and 52 px that are not text; the topic is centred on 0.
    expect(parseFloat(handle().style.left)).toBe(458 / 2);
    expect(parseFloat(handle().style.left)).toBeGreaterThan(before);
  });

  it('Wider, Narrower and Automatic in the Details panel do it in steps, from the keyboard too', async () => {
    const api = fakeApi();
    mount(api, wordy);
    await click('Wider');
    expect(hint()).toContain('The text wraps at 380 px.');
    expect(lines()).toBe(5);
    await click('Wider');
    expect(hint()).toContain('The text wraps at 480 px.');
    await click('Narrower');
    expect(hint()).toContain('The text wraps at 380 px.');
    await advance(1500);
    expect(lastSaved(api).root.wrap).toBe(380);
    await click('Automatic');
    expect(hint()).toContain('Automatic: the text wraps at 300 px.');
    expect(lines()).toBe(6);
    expect(pressedIn('Text width')).toEqual(['Automatic']);
    await advance(1500);
    expect('wrap' in lastSaved(api).root).toBe(false);
  });

  it('a double press on the bar opens the topic’s text, as it does anywhere on the topic, and keeps the width', async () => {
    mount(fakeApi(), wordy);
    await click('Wider');
    expect(lines()).toBe(5);
    const x = parseFloat(handle().style.left);
    const y = parseFloat(handle().style.top);
    for (let i = 0; i < 2; i++) {
      fire('pointerdown', x, y, 1);
      fire('pointerup', x, y, 0);
    }
    expect(container.querySelector('textarea.inline-editor')).not.toBeNull();
    keydown({ key: 'Escape' }, container.querySelector('textarea.inline-editor')!);
    expect(hint()).toContain('The text wraps at 380 px.');
  });

  it('pressed from the keyboard, a button keeps the focus: the next Enter is the button’s again, not a new topic', async () => {
    mount(fakeApi(), wordy);
    const wider = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Wider')!;
    act(() => wider.focus());
    await act(async () => {
      wider.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hint()).toContain('The text wraps at 380 px.');
    expect(document.activeElement).toBe(wider);
    keydown({ key: 'Enter' }, document.activeElement!);
    expect(topics()).toBe(2);
    expect(container.querySelector('textarea.inline-editor')).toBeNull();
  });

  it('a note still being typed is saved before a step, although the button is in the same panel', async () => {
    const api = fakeApi();
    mount(api, wordy);
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => note.focus());
    type(note, 'Keep this');
    await click('Wider');
    await advance(1500);
    expect(lastSaved(api).root).toMatchObject({ note: 'Keep this', wrap: 380 });
  });

  it('a step that would show nothing is not offered', async () => {
    // One short word: it cannot get narrower, and it is on one line already.
    mount(fakeApi());
    const off = (t: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === t)!.getAttribute('aria-disabled') === 'true';
    expect([off('Wider'), off('Narrower'), off('Automatic')]).toEqual([true, true, false]);
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    container.remove();
    mount(fakeApi(), wordy);
    expect([off('Wider'), off('Narrower')]).toEqual([false, false]);
    // With several topics selected each may differ: both are offered.
    keydown({ key: 'a', metaKey: true });
    expect([off('Wider'), off('Narrower')]).toEqual([false, false]);
  });

  it('a button that goes off under the keyboard keeps the focus: more presses do nothing, and none adds a topic', async () => {
    mount(fakeApi(), wordy);
    const wider = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Wider')!;
    act(() => wider.focus());
    for (let i = 0; i < 14; i++) {
      await act(async () => {
        wider.click();
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    // At the most a map may hold (1600 px) the central topic's 24 words are on two lines: no wider than that.
    expect(wider.getAttribute('aria-disabled')).toBe('true');
    expect(hint()).toContain('The text wraps at 1600 px.');
    expect(lines()).toBe(2);
    expect(document.activeElement).toBe(wider);
    keydown({ key: 'Enter' }, document.activeElement!);
    expect(topics()).toBe(2);
  });

  it('with the keyboard on a button of the panel, undo and redo still work on the map, and Escape gives the keyboard back to the map', async () => {
    mount(fakeApi(), wordy);
    const wider = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Wider')!;
    act(() => wider.focus());
    await act(async () => {
      wider.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(lines()).toBe(5);
    keydown({ key: 'z', metaKey: true }, wider);
    expect(lines()).toBe(6);
    keydown({ key: 'z', metaKey: true, shiftKey: true }, wider);
    expect(lines()).toBe(5);
    expect(document.activeElement).toBe(wider);
    // Any other key is the button's: an arrow does not move the selection.
    keydown({ key: 'ArrowRight' }, wider);
    expect(container.querySelector('g.topic.selected')!.getAttribute('data-id')).toBe('root000001');
    keydown({ key: 'Escape' }, wider);
    expect(document.activeElement).toBe(document.body);
    keydown({ key: 'ArrowRight' });
    expect(container.querySelector('g.topic.selected')!.getAttribute('data-id')).toBe('child00001');
  });

  it('with several topics selected, a step leaves a topic alone on which it would not show', async () => {
    const api = fakeApi();
    mount(api, { ...wordy, root: { ...wordy.root, children: [...wordy.root.children, { id: 'child00002', text: 'Short', children: [] }] } });
    keydown({ key: 'a', metaKey: true });
    await click('Wider');
    await advance(1500);
    expect(lastSaved(api).root.children.map((c) => c.wrap)).toEqual([290, undefined]);
  });

  it('there is no bar while the topic’s text is open; it is back afterwards', () => {
    mount(fakeApi(), wordy);
    expect(handle().hidden).toBe(false);
    keydown({ key: 'F2' });
    expect(container.querySelector('textarea.inline-editor')).not.toBeNull();
    expect(handle().hidden).toBe(true);
    keydown({ key: 'Escape' }, container.querySelector('textarea.inline-editor')!);
    expect(handle().hidden).toBe(false);
  });

  it('Wider while the topic’s text is open keeps the typed text and widens', async () => {
    mount(fakeApi(), wordy);
    keydown({ key: 'F2' });
    const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    act(() => ta.focus());
    type(ta, `${long} more`);
    await click('Wider');
    expect(container.querySelector('textarea.inline-editor')).toBeNull();
    expect(container.querySelector('g.topic[data-id="root000001"]')!.textContent).toContain('more');
    expect(hint()).toContain('The text wraps at 380 px.');
  });

  it('with several topics selected, a step goes to each of them from its own width, as one undo step', async () => {
    const api = fakeApi();
    mount(api, wordy);
    keydown({ key: 'a', metaKey: true });
    expect(handle().hidden).toBe(true);
    await click('Wider');
    await advance(1500);
    // The central topic wraps at 300 px by itself, a main branch at 230 px.
    expect([lastSaved(api).root.wrap, lastSaved(api).root.children[0].wrap]).toEqual([380, 290]);
    keydown({ key: 'z', metaKey: true });
    await advance(1500);
    expect(['wrap' in lastSaved(api).root, 'wrap' in lastSaved(api).root.children[0]]).toEqual([false, false]);
  });

  it('the box a text is typed into stays clear of the Details panel as it grows: the canvas moves', () => {
    const spy = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, width: 600, height: 500, top: 0, left: 0, right: 600, bottom: 500, toJSON: () => ({}),
    } as DOMRect);
    try {
      mount(fakeApi());
      keydown({ key: 'Tab' });
      const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
      const right = () => parseFloat(ta.style.left) + parseFloat(ta.style.width);
      const world = () => container.querySelector('g.world')!.getAttribute('transform');
      const before = world();
      // The panel is 296 px wide: the canvas shows up to 304 px, and the box keeps 24 px from there.
      type(ta, long);
      expect(world()).not.toBe(before);
      expect(right()).toBeCloseTo(600 - 296 - 24, 6);
    } finally {
      spy.mockRestore();
    }
  });

  it('a box wider than the canvas keeps the side it grows towards in view: on the left of the map, its left edge', () => {
    const spy = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, width: 600, height: 500, top: 0, left: 0, right: 600, bottom: 500, toJSON: () => ({}),
    } as DOMRect);
    try {
      const sides: MindMap = { ...map, root: { ...map.root, children: [
        { id: 'child00001', text: 'A', side: 'right', children: [] },
        { id: 'child00002', text: 'B', side: 'left', children: [{ id: 'child00003', text: 'word', wrap: 1600, children: [] }] },
      ] } };
      mount(fakeApi(), sides);
      act(() => void container.querySelector('g.topic[data-id="child00003"] rect.hit')!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1 }),
      ));
      keydown({ key: 'F2' });
      const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
      const left = () => parseFloat(ta.style.left);
      // Typed a few words at a time: the box grows to the left, far past the 304 px the canvas shows.
      const seen: number[] = [];
      for (let words = 20; words <= 120; words += 20) {
        type(ta, Array.from({ length: words }, () => 'word').join(' '));
        seen.push(left());
      }
      expect(parseFloat(ta.style.width)).toBeGreaterThan(600);
      // Its left edge, where the text goes on, stays 24 px inside the canvas, and never jumps away from there.
      for (const x of seen) expect(Math.abs(x - 24)).toBeLessThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('the box a text is typed into grows with the text, up to where the topic’s text wraps', () => {
    mount(fakeApi());
    keydown({ key: 'Tab' });
    const ta = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    expect(parseFloat(ta.style.width)).toBe(140);
    // A main branch: 20 px text, 10 px a character, 2 × 16 px beside the text, and 5 px for the border and some air.
    type(ta, 'word word word word');
    expect(parseFloat(ta.style.width)).toBe(190 + 32 + 5);
    // It wraps at 230 px: four of these words to a line, however many are typed.
    type(ta, long);
    expect(parseFloat(ta.style.width)).toBe(190 + 32 + 5);
  });
});

describe('Undo and redo leave the view where it is', () => {
  const chain: MindMap = { ...map, root: { ...map.root, children: [
    { id: 'child00001', text: 'Alpha', children: [
      { id: 'child00002', text: 'A topic some way to the right', children: [
        { id: 'child00003', text: 'A deep topic, further to the right still', children: [] },
      ] },
    ] },
  ] } };
  /** A canvas of which the Details panel covers 296 px. At 600 px wide only a part of the map fits. */
  const sized = (width = 600, height = 500) => vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height, toJSON: () => ({}),
  } as DOMRect);
  /** Where topic `id` is on the canvas, in px: left, top, right, bottom. */
  const onScreen = (id: string) => {
    const [, tx, ty, k] = /translate\(([-\d.e]+) ([-\d.e]+)\) scale\(([\d.]+)\)/.exec(view()!)!.map(Number);
    const hit = container.querySelector(`g.topic[data-id="${id}"] rect.hit`)!;
    const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((a) => Number(hit.getAttribute(a)));
    return [tx + k * x, ty + k * y, tx + k * (x + w), ty + k * (y + h)];
  };
  const view = () => container.querySelector('g.world')!.getAttribute('transform');
  const selected = () => container.querySelector('g.topic.selected')?.getAttribute('data-id') ?? null;
  const select = (id: string) => {
    const hit = container.querySelector(`g.topic[data-id="${id}"] rect.hit`)!;
    for (const type of ['pointerdown', 'pointerup']) {
      act(() => void hit.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0 })));
    }
  };
  /** The wheel moves the canvas without touching the selection. */
  const wheel = (deltaX: number) =>
    act(() => void container.querySelector('.canvas')!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX, deltaY: 0 })));
  afterEach(() => vi.restoreAllMocks());

  it('the view follows the selection when a key moves it, as before', () => {
    sized();
    mount(fakeApi(), chain);
    const before = view();
    select('child00003');
    keydown({ key: 'ArrowLeft' });
    keydown({ key: 'ArrowRight' });
    expect(selected()).toBe('child00003');
    expect(view()).not.toBe(before);
  });

  it('undoing an added topic leaves the view, and selects the topic it was added from instead of the central one', async () => {
    sized(1400, 700);
    mount(fakeApi(), chain);
    select('child00003');
    keydown({ key: 'Enter' });
    const box = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    type(box, 'New');
    keydown({ key: 'Enter' }, box);
    expect(topics()).toBe(5);
    const seen = view();
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(4);
    expect(selected()).toBe('child00003');
    expect(view()).toBe(seen);
    // Nor a moment later, when the save and a new measuring of the text have come back.
    await advance(1500);
    expect(view()).toBe(seen);
    keydown({ key: 'z', metaKey: true, shiftKey: true });
    expect(topics()).toBe(5);
    expect(view()).toBe(seen);
  });

  it('the view stays also when the selected topic is out of it after the step; the next key that moves the selection brings it into view again', async () => {
    sized();
    mount(fakeApi(), chain);
    select('child00003');
    await click('Key');
    // Look somewhere else: the selected topic is far outside the view now.
    wheel(-900);
    const seen = view();
    keydown({ key: 'z', metaKey: true });
    expect(pressedIn('Importance')).toEqual(['Normal']);
    expect(view()).toBe(seen);
    await advance(1500);
    expect(view()).toBe(seen);
    keydown({ key: 'z', metaKey: true, shiftKey: true });
    expect(pressedIn('Importance')).toEqual(['Key']);
    expect(view()).toBe(seen);
    // The toolbar's buttons are the same undo and redo.
    await click('Undo');
    await click('Redo');
    expect(view()).toBe(seen);
    keydown({ key: 'ArrowLeft' });
    expect(selected()).toBe('child00002');
    expect(view()).not.toBe(seen);
  });

  it('the view is held until the next change the user makes: not just once, and a save coming back does not end it', async () => {
    // A font that takes 2 s to arrive: the text is measured again then, which lays the map out anew.
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load: () => new Promise((resolve) => setTimeout(resolve, 2000)) } });
    try {
      sized();
      mount(fakeApi(), chain);
      await advance(2500);
      // A topic with letters the map did not have, so that taking it away asks for the fonts again.
      select('child00001');
      keydown({ key: 'Enter' });
      const box = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
      type(box, 'XYZ');
      keydown({ key: 'Enter' }, box);
      await advance(2500);
      select('child00003');
      wheel(-900);
      const seen = view();
      keydown({ key: 'z', metaKey: true });
      expect(topics()).toBe(4);
      expect(selected()).toBe('child00003');
      expect(view()).toBe(seen);
      // The save comes back after a second, the fonts after two: the map is laid out again, and the view stays.
      await advance(1500);
      expect(view()).toBe(seen);
      await advance(1500);
      expect(view()).toBe(seen);
    } finally {
      Reflect.deleteProperty(document, 'fonts');
    }
  });

  it('when the step takes away everything that was selected, the topic selected instead is brought into view, by the least move: undoing a large paste does not leave an empty canvas', async () => {
    // A font that takes 2 s to arrive, so that the map is laid out once more some time after the undo.
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load: () => new Promise((resolve) => setTimeout(resolve, 2000)) } });
    try {
      sized(1400, 500);
      mount(fakeApi(), chain);
      await advance(2500);
      select('child00003');
      paste(Array.from({ length: 40 }, (_, i) => `- Line ${i + 1}`).join('\n'));
      expect(topics()).toBe(44);
      await advance(2500);
      // The view went to the first pasted topic, at the top of a block far higher than the canvas.
      const pasted = view();
      keydown({ key: 'z', metaKey: true });
      expect(topics()).toBe(4);
      expect(selected()).toBe('child00003');
      expect(view()).not.toBe(pasted);
      const [left, top, right, bottom] = onScreen('child00003');
      expect(left).toBeGreaterThanOrEqual(0);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(1400 - 296);
      expect(bottom).toBeLessThanOrEqual(500);
      // Once: from there on the view is held, like after any undo. A look somewhere else is not undone
      // when the map is laid out again (the fonts for the text that is left arrive).
      wheel(-900);
      const away = view();
      await advance(2500);
      expect(view()).toBe(away);
      keydown({ key: 'z', metaKey: true, shiftKey: true });
      expect(topics()).toBe(44);
      expect(view()).toBe(away);
    } finally {
      Reflect.deleteProperty(document, 'fonts');
    }
  });

  it('an image that finishes uploading after an undo is no change of the user’s: the view stays', async () => {
    const { uploadImage, releases } = deferredUploads();
    sized();
    mount(fakeApi({ uploadImage }), chain);
    select('child00003');
    await click('Key');
    await chooseImage(new File(['x'], 'photo.png', { type: 'image/png' }));
    wheel(-900);
    const seen = view();
    keydown({ key: 'z', metaKey: true });
    expect(view()).toBe(seen);
    await act(async () => {
      releases[0]();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('image.topic-image')).not.toBeNull();
    expect(view()).toBe(seen);
  });

  it('an undo with nothing to undo holds nothing: the next change still brings the selected topic into view', async () => {
    sized();
    mount(fakeApi(), chain);
    select('child00003');
    wheel(-900);
    const away = view();
    keydown({ key: 'z', metaKey: true });
    keydown({ key: 'z', metaKey: true, shiftKey: true });
    expect(view()).toBe(away);
    await click('Key');
    expect(view()).not.toBe(away);
  });

  it('any other change still brings the selected topic into view: only undo and redo hold the view', async () => {
    sized();
    mount(fakeApi(), chain);
    select('child00003');
    wheel(-900);
    const away = view();
    await click('Key');
    expect(view()).not.toBe(away);
  });
});

describe('Copy, cut and paste of topics', () => {
  const image = { key: 'img/abcdefghijklmnopqrstu/k.png', w: 200, h: 100 };
  const rich: MindMap = { ...map, root: { ...map.root, children: [
    { id: 'child00001', text: 'Alpha', emphasis: 'highlight', note: 'A note', wrap: 420, children: [
      { id: 'child00003', text: 'One\nwith a second line', children: [] },
      { id: 'child00004', text: '', image, children: [] },
    ] },
    { id: 'child00002', text: 'Beta', children: [] },
  ] } };
  const ALPHA_TEXT = '- Alpha\n  - One with a second line\n  - (image)';
  let clip: string | null;
  let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  beforeEach(() => {
    forgetHeldTopics();
    clip = null;
    writeText = vi.fn(async (text: string) => {
      clip = text;
    });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
    vi.restoreAllMocks();
  });

  /** A press of ⌘C or ⌘X, and the time the clipboard takes to answer. */
  const press = async (key: 'c' | 'x', target: EventTarget = window) => {
    const ev = new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true });
    act(() => void target.dispatchEvent(ev));
    await advance(0);
    return ev;
  };
  const pointer = (id: string, init: MouseEventInit = {}) => {
    const hit = container.querySelector(`g.topic[data-id="${id}"] rect.hit`)!;
    for (const type of ['pointerdown', 'pointerup']) {
      act(() => void hit.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0, ...init })));
    }
  };
  const select = (id: string) => pointer(id);
  const alsoSelect = (id: string) => pointer(id, { shiftKey: true });
  /** Types a note for the selected topic and leaves the field, which saves it. */
  const dispatchNote = (text: string) => {
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    note.focus();
    type(note, text);
    note.blur();
  };
  const banner = () => container.querySelector('.banner[role="status"]')?.textContent ?? null;
  const lastSaved = async (api: ApiClient) => {
    await advance(1500);
    return vi.mocked(api.saveMap).mock.calls.at(-1)![0];
  };
  const bare = (node: MapNode): unknown => ({ ...node, id: '', children: node.children.map(bare) });
  const allIds = (node: MapNode): string[] => [node.id, ...node.children.flatMap(allIds)];

  it('⌘C puts the selected topic, with its branch, on the clipboard as text, and changes nothing in the map', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00001');
    const ev = await press('c');
    expect(ev.defaultPrevented).toBe(true);
    expect(clip).toBe(ALPHA_TEXT);
    expect(topics()).toBe(5);
    await advance(1500);
    expect(api.saveMap).not.toHaveBeenCalled();
    expect(banner()).toBeNull();
  });

  it('Ctrl C does the same (Windows, Linux)', async () => {
    mount(fakeApi(), rich);
    select('child00002');
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })));
    await advance(0);
    expect(clip).toBe('Beta');
  });

  it('⌘V then pastes the copy under the selected topic, with what a text cannot carry, as one undo step', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00001');
    await press('c');
    select('child00002');
    paste(clip!);
    expect(topics()).toBe(8);
    const saved = await lastSaved(api);
    const [alpha, beta] = saved.root.children;
    // The note, the importance, the text width, the line break and the image are all there, under Beta.
    expect(beta.children.map(bare)).toEqual([bare(rich.root.children[0])]);
    // The original is untouched, and the copy has ids of its own.
    expect(bare(alpha)).toEqual(bare(rich.root.children[0]));
    expect(new Set(allIds(saved.root)).size).toBe(8);
    // The first pasted topic is the selected one.
    expect(container.querySelector('g.topic.selected')!.getAttribute('data-id')).toBe(beta.children[0].id);
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(5);
  });

  it('pasted twice, every topic still has an id of its own', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00001');
    await press('c');
    select('child00002');
    paste(clip!);
    select('child00002');
    paste(clip!);
    const saved = await lastSaved(api);
    expect(saved.root.children[1].children).toHaveLength(2);
    expect(new Set(allIds(saved.root)).size).toBe(11);
  });

  it('⌘X puts the topics on the clipboard and removes them; undo brings them back; ⌘V puts them somewhere else', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00001');
    await press('x');
    expect(clip).toBe(ALPHA_TEXT);
    expect(topics()).toBe(2);
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(5);
    keydown({ key: 'z', metaKey: true, shiftKey: true });
    expect(topics()).toBe(2);
    select('child00002');
    paste(clip!);
    const saved = await lastSaved(api);
    expect(saved.root.children).toHaveLength(1);
    expect(saved.root.children[0].children.map(bare)).toEqual([bare(rich.root.children[0])]);
  });

  it('where the browser’s own copy command works (it needs no permission), a cut removes its topics in the same key press', () => {
    const written: Record<string, string> = {};
    Object.defineProperty(document, 'execCommand', { configurable: true, value: (command: string) => {
      if (command !== 'copy') return false;
      const ev = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { setData: (type: string, value: string) => void (written[type] = value) } });
      document.dispatchEvent(ev);
      return true;
    } });
    try {
      mount(fakeApi(), rich);
      select('child00001');
      keydown({ key: 'x', metaKey: true });
      expect(written).toEqual({ 'text/plain': ALPHA_TEXT });
      expect(topics()).toBe(2);
      expect(writeText).not.toHaveBeenCalled();
      // And the paste gets the topics back whole, as with the other way of copying.
      select('child00002');
      paste(written['text/plain']);
      expect(topics()).toBe(5);
      expect(container.querySelector('image.topic-image')).not.toBeNull();
    } finally {
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('a key held down cuts once: its repeats do not go on to cut the next topic, and the next, over what was cut first', async () => {
    mount(fakeApi(), rich);
    select('child00003');
    await press('x');
    expect(topics()).toBe(4);
    expect(clip).toBe('One with a second line');
    for (const key of ['x', 'c']) {
      const held = new KeyboardEvent('keydown', { key, metaKey: true, repeat: true, bubbles: true, cancelable: true });
      act(() => void window.dispatchEvent(held));
      await advance(0);
      // Still the editor's key: the browser does nothing with it either.
      expect(held.defaultPrevented).toBe(true);
    }
    expect(topics()).toBe(4);
    expect(clip).toBe('One with a second line');
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it('with several topics selected, the top-most of them go, in the order of the map', async () => {
    mount(fakeApi(), rich);
    select('child00002');
    alsoSelect('child00003');
    alsoSelect('child00001');
    await press('c');
    expect(clip).toBe(`${ALPHA_TEXT}\n- Beta`);
    await press('x');
    expect(topics()).toBe(1);
  });

  it('the central topic is never cut: alone it is left as it is, with others they go and it stays; copied, it is the whole map', async () => {
    mount(fakeApi(), rich);
    await press('x');
    expect(writeText).not.toHaveBeenCalled();
    expect(topics()).toBe(5);
    await press('c');
    expect(clip).toBe(`- Root\n${`${ALPHA_TEXT}\n- Beta`.replace(/^/gm, '  ')}`);
    keydown({ key: 'a', metaKey: true });
    await press('x');
    expect(clip).toBe(`${ALPHA_TEXT}\n- Beta`);
    expect(topics()).toBe(1);
  });

  it('a cut waits for the clipboard: when the browser refuses, nothing is removed, and a notice says so', async () => {
    writeText.mockRejectedValue(new Error('NotAllowedError'));
    mount(fakeApi(), rich);
    select('child00001');
    await press('x');
    expect(topics()).toBe(5);
    expect(banner()).toContain('Not cut');
    expect(banner()).toContain('Nothing was removed');
    await press('c');
    expect(banner()).toContain('Not copied');
    // The next copy that works takes the notice away.
    writeText.mockImplementation(async (text: string) => {
      clip = text;
    });
    await press('c');
    expect(banner()).toBeNull();
  });

  it('a cut removes only what it copied: if the selection moves on before the clipboard answers, nothing is removed', async () => {
    let answer!: () => void;
    writeText.mockImplementation(() => new Promise<void>((resolve) => {
      answer = resolve;
    }));
    mount(fakeApi(), rich);
    select('child00001');
    await press('x');
    select('child00002');
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(topics()).toBe(5);
  });

  it('where the browser gives a page no clipboard (not a secure page), a notice says so and a cut removes nothing', async () => {
    Reflect.deleteProperty(navigator, 'clipboard');
    mount(fakeApi(), rich);
    select('child00001');
    await press('x');
    expect(topics()).toBe(5);
    expect(banner()).toContain('Not cut');
  });

  it('text selected on the page is the browser’s to copy: the keys are left to it', async () => {
    mount(fakeApi(), rich);
    select('child00001');
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'some words of the panel' } as Selection);
    for (const key of ['c', 'x'] as const) expect((await press(key)).defaultPrevented).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(topics()).toBe(5);
  });

  it('in a text field the keys are the field’s: the note, and a topic’s open text box', async () => {
    mount(fakeApi(), rich);
    select('child00001');
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => note.focus());
    expect((await press('x', note)).defaultPrevented).toBe(false);
    act(() => note.blur());
    keydown({ key: 'F2' });
    const box = container.querySelector('textarea.inline-editor') as HTMLTextAreaElement;
    expect((await press('c', box)).defaultPrevented).toBe(false);
    expect((await press('x', box)).defaultPrevented).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(topics()).toBe(5);
  });

  it('with the keyboard on a button, the keys still copy and cut topics', async () => {
    mount(fakeApi(), rich);
    select('child00002');
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Automatic')!;
    act(() => button.focus());
    await press('c', button);
    expect(clip).toBe('Beta');
    await press('x', button);
    expect(topics()).toBe(4);
  });

  it('with nothing selected the keys do nothing', async () => {
    mount(fakeApi(), rich);
    const svg = container.querySelector('svg')!;
    for (const type of ['pointerdown', 'pointerup']) {
      act(() => void svg.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0 })));
    }
    expect(container.querySelector('g.topic.selected')).toBeNull();
    await press('c');
    await press('x');
    expect(writeText).not.toHaveBeenCalled();
    expect(topics()).toBe(5);
  });

  it('a text copied somewhere else since is pasted as that text', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00001');
    await press('c');
    select('child00002');
    paste('- Alpha\n  - Something else');
    const saved = await lastSaved(api);
    expect(saved.root.children[1].children.map((c) => [c.text, c.note, c.children.map((d) => d.text)])).toEqual([['Alpha', undefined, ['Something else']]]);
  });

  it('a clipboard that also holds HTML was written by something else since: its text is pasted as text, even when it is the same as a copied topic’s', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00002');
    keydown({ key: 'F2' });
    keydown({ key: 'Escape' }, container.querySelector('textarea.inline-editor')!);
    act(() => void dispatchNote('Private note'));
    await press('c');
    expect(clip).toBe('Beta');
    // The word "Beta" copied from a page (this one's Details panel, or any other) comes with HTML.
    select('child00001');
    paste('Beta', '<div class="topic-title">Beta</div>');
    const saved = await lastSaved(api);
    const pasted = saved.root.children[0].children.at(-1)!;
    expect([pasted.text, pasted.note]).toEqual(['Beta', undefined]);
  });

  it('a copy made any other way on the page since ends what was held: the same text from the note is pasted as text', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00002');
    act(() => void dispatchNote('Private note'));
    await press('c');
    // "Beta" typed into the note, selected and copied there: text only, like the topic's own copy.
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => note.focus());
    type(note, 'Beta');
    note.setSelectionRange(0, 4);
    act(() => void note.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true })));
    act(() => note.blur());
    select('child00001');
    paste('Beta');
    const saved = await lastSaved(api);
    const pasted = saved.root.children[0].children.at(-1)!;
    expect([pasted.text, pasted.note]).toEqual(['Beta', undefined]);
  });

  it('⌘C in a field with nothing selected there copies nothing, and the copied topic is still pasted whole', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00001');
    await press('c');
    select('child00002');
    const note = container.querySelector('textarea[aria-label="Note"]') as HTMLTextAreaElement;
    act(() => note.focus());
    // The browser fires the event although there is nothing to copy; the clipboard stays as it was.
    act(() => void note.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true })));
    act(() => note.blur());
    paste(ALPHA_TEXT);
    const saved = await lastSaved(api);
    expect(saved.root.children[1].children.map(bare)).toEqual([bare(rich.root.children[0])]);
  });

  it('a copy the browser refuses leaves the copy before it as it was: the clipboard still holds that one', async () => {
    const api = fakeApi();
    mount(api, rich);
    select('child00001');
    await press('c');
    expect(clip).toBe(ALPHA_TEXT);
    writeText.mockRejectedValue(new Error('NotAllowedError'));
    select('child00002');
    await press('c');
    expect(banner()).toContain('Not copied');
    paste(ALPHA_TEXT);
    const saved = await lastSaved(api);
    expect(saved.root.children[1].children.map(bare)).toEqual([bare(rich.root.children[0])]);
  });

  it('pasted with nothing selected, the topics are not added and the notice says to select a topic', async () => {
    mount(fakeApi(), rich);
    select('child00001');
    await press('c');
    const svg = container.querySelector('svg')!;
    for (const type of ['pointerdown', 'pointerup']) {
      act(() => void svg.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0 })));
    }
    paste(clip!);
    expect(topics()).toBe(5);
    expect(banner()).toContain('Not pasted');
  });

  it('pasted into another map (another tab), everything comes along but the images, and a notice says so', async () => {
    mount(fakeApi(), rich);
    select('child00001');
    await press('c');
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    container.remove();
    forgetHeldTopics(); // the other tab has only what the browser's storage holds

    const api = fakeApi();
    const other: MindMap = { ...map, id: 'ABCDEFGHIJKLMNOPQRSTU', root: { id: 'root000009', text: 'Other map', children: [] } };
    mount(api, other);
    paste(clip!);
    expect(topics()).toBe(4);
    expect(container.querySelector('image.topic-image')).toBeNull();
    expect(banner()).toContain('1 image was not pasted: an image stays with the map it was added to. Add it here again.');
    const saved = await lastSaved(api);
    const alpha = saved.root.children[0];
    expect([alpha.note, alpha.emphasis, alpha.wrap]).toEqual(['A note', 'highlight', 420]);
    expect(alpha.children.map((c) => [c.text, 'image' in c])).toEqual([['One\nwith a second line', false], ['(image)', false]]);
  });
});

describe('Editor: several topics selected', () => {
  const three: MindMap = {
    ...map,
    root: { id: 'root000001', text: 'Root', children: [{ id: 'kidA000001', text: 'Alpha', children: [] }, { id: 'kidB000001', text: 'Beta', children: [] }] },
  };
  const selectedOnScreen = () => [...container.querySelectorAll('g.topic.selected')].map((g) => g.getAttribute('data-id')).sort();
  const hitOf = (id: string) => container.querySelector(`g.topic[data-id="${id}"] rect.hit`)!;
  const pointer = (el: Element, type: string, init: MouseEventInit = {}) =>
    act(() => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: 5, ...init })));
  const click = (id: string, init: MouseEventInit = {}) => {
    pointer(hitOf(id), 'pointerdown', init);
    pointer(hitOf(id), 'pointerup', init);
  };
  const panel = () => container.querySelector('[aria-label="Topic details"]')!;

  it('⌘A selects every topic, Delete removes all but the central one as one step, and ⌘Z brings them back', () => {
    mount(fakeApi(), three);
    keydown({ key: 'a', metaKey: true });
    expect(selectedOnScreen()).toEqual(['kidA000001', 'kidB000001', 'root000001']);
    keydown({ key: 'Delete' });
    expect(container.querySelectorAll('g.topic')).toHaveLength(1);
    keydown({ key: 'z', metaKey: true });
    expect(container.querySelectorAll('g.topic')).toHaveLength(3);
  });

  it('Shift-click adds a topic; the panel then covers them all, and a priority goes to each', () => {
    mount(fakeApi(), three);
    click('kidA000001');
    click('kidB000001', { shiftKey: true });
    expect(selectedOnScreen()).toEqual(['kidA000001', 'kidB000001']);
    expect(panel().querySelector('h2')!.textContent).toBe('2 topics selected');
    expect(panel().querySelector('[aria-label="Note"]')).toBeNull();
    expect(panel().querySelector('[aria-label="Image file"]')).toBeNull();
    act(() => (panel().querySelector('[aria-label="Priority 2"]') as HTMLButtonElement).click());
    expect([...container.querySelectorAll('g.badge text')].map((t) => t.textContent)).toEqual(['2', '2']);
    expect(selectedOnScreen()).toEqual(['kidA000001', 'kidB000001']);
    keydown({ key: 'z', metaKey: true });
    expect(container.querySelectorAll('g.badge')).toHaveLength(0);
  });

  it('Shift-click on a selected topic takes it out again', () => {
    mount(fakeApi(), three);
    click('kidA000001');
    click('kidB000001', { shiftKey: true });
    click('kidA000001', { shiftKey: true });
    expect(selectedOnScreen()).toEqual(['kidB000001']);
    expect(panel().querySelector('h2')!.textContent).toBe('Topic details');
  });

  it('Escape and a plain click on a topic go back to one selected topic; a click on the background selects nothing', () => {
    mount(fakeApi(), three);
    keydown({ key: 'a', metaKey: true });
    keydown({ key: 'Escape' });
    expect(selectedOnScreen()).toEqual(['root000001']);
    keydown({ key: 'Escape' }); // one topic selected: Escape leaves it
    expect(selectedOnScreen()).toEqual(['root000001']);
    keydown({ key: 'a', metaKey: true });
    click('kidB000001');
    expect(selectedOnScreen()).toEqual(['kidB000001']);
    keydown({ key: 'a', metaKey: true });
    const svg = container.querySelector('.canvas svg')!;
    pointer(svg, 'pointerdown', { clientX: 4000, clientY: 4000 });
    pointer(svg, 'pointerup', { clientX: 4000, clientY: 4000 });
    expect(selectedOnScreen()).toEqual([]);
  });

  it('Tab on several selected topics adds the child to the current one and selects only the new topic', () => {
    mount(fakeApi(), three);
    click('kidA000001');
    click('kidB000001', { shiftKey: true }); // Beta is now the current topic
    keydown({ key: 'Tab' });
    expect(container.querySelectorAll('g.topic')).toHaveLength(4);
    expect(selectedOnScreen()).toHaveLength(1);
    type(container.querySelector('textarea')!, 'Child');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    act(() => ([...container.querySelectorAll('button')].find((b) => b.textContent === 'Outline') as HTMLButtonElement).click());
    const outline = (container.querySelector('textarea[aria-label="Outline text"]') as HTMLTextAreaElement).value;
    expect(outline).toMatch(/- Alpha\n- Beta\n {2}- Child\n/);
  });

  it('the Delete button is offered when the central topic is the current one but other topics are selected with it', () => {
    mount(fakeApi(), three);
    const del = () => container.querySelector('button[title^="Delete topic"]') as HTMLButtonElement;
    expect(del().disabled).toBe(true); // the central topic alone can't be deleted
    keydown({ key: 'a', metaKey: true }); // the central topic stays the current one
    expect(panel().querySelector('h2')!.textContent).toBe('3 topics selected');
    expect(del().disabled).toBe(false);
    act(() => del().click());
    expect(container.querySelectorAll('g.topic')).toHaveLength(1);
  });
});

describe('Editor: nothing selected', () => {
  const three: MindMap = {
    ...map,
    root: { id: 'root000001', text: 'Root', children: [{ id: 'kidA000001', text: 'Alpha', children: [] }, { id: 'kidB000001', text: 'Beta', children: [] }] },
  };
  const selectedOnScreen = () => [...container.querySelectorAll('g.topic.selected')].map((g) => g.getAttribute('data-id')).sort();
  const hitOf = (id: string) => container.querySelector(`g.topic[data-id="${id}"] rect.hit`)!;
  const pointer = (el: Element, type: string, init: MouseEventInit = {}) =>
    act(() => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: 5, ...init })));
  const pick = (id: string, init: MouseEventInit = {}) => {
    pointer(hitOf(id), 'pointerdown', init);
    pointer(hitOf(id), 'pointerup', init);
  };
  const svg = () => container.querySelector('.canvas svg')!;
  /** A click on the background, far from every topic. */
  const clickAway = () => {
    pointer(svg(), 'pointerdown', { clientX: 4000, clientY: 4000 });
    pointer(svg(), 'pointerup', { clientX: 4000, clientY: 4000 });
  };
  const panel = () => container.querySelector('[aria-label="Topic details"]');
  const tool = (title: string) => container.querySelector(`button[title^="${title}"]`) as HTMLButtonElement;
  const file = () => new File(['x'], 'photo.png', { type: 'image/png' });
  const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((e) => e.textContent ?? '');
  const notices = () => [...container.querySelectorAll('.banner[role="status"]')].map((e) => e.textContent ?? '');

  it('a click on the background takes the selection mark off the topic, and changes nothing in the map', async () => {
    const api = fakeApi();
    mount(api, three);
    pick('kidA000001');
    expect(selectedOnScreen()).toEqual(['kidA000001']);
    clickAway();
    expect(selectedOnScreen()).toEqual([]);
    expect(topics()).toBe(3);
    await advance(5000);
    expect(api.saveMap).not.toHaveBeenCalled();
  });

  it('the Details panel stays open and says that no topic is selected; the toolbar offers no child, sibling or delete', () => {
    mount(fakeApi(), three);
    pick('kidA000001');
    expect(panel()!.querySelector('.topic-title')!.textContent).toBe('Alpha');
    clickAway();
    expect(panel()).not.toBeNull();
    expect(panel()!.textContent).toContain('No topic selected');
    expect(panel()!.querySelector('[aria-label="Importance"]')).toBeNull();
    expect(panel()!.querySelector('[aria-label="Note"]')).toBeNull();
    expect(container.querySelector('main')!.className).toContain('details-open');
    expect([tool('Add child').disabled, tool('Add sibling').disabled, tool('Delete topic').disabled]).toEqual([true, true, true]);
    pick('kidB000001');
    expect(panel()!.querySelector('.topic-title')!.textContent).toBe('Beta');
    expect([tool('Add child').disabled, tool('Add sibling').disabled, tool('Delete topic').disabled]).toEqual([false, false, false]);
  });

  it('the panel can still be folded and opened again with nothing selected', () => {
    mount(fakeApi(), three);
    clickAway();
    act(() => (panel()!.querySelector('[aria-label="Fold the details panel"]') as HTMLButtonElement).click());
    expect(panel()).toBeNull();
    act(() => (container.querySelector('[aria-label="Show topic details"]') as HTMLButtonElement).click());
    expect(panel()!.textContent).toContain('No topic selected');
  });

  it('keys that act on a topic do nothing: no topic is added, removed, edited, folded, marked or linked', async () => {
    const api = fakeApi();
    mount(api, three);
    pick('kidA000001');
    clickAway();
    for (const key of [
      { key: 'Tab' }, { key: 'Enter' }, { key: 'Delete' }, { key: 'Backspace' }, { key: 'F2' }, { key: ' ' }, { key: 'x' }, { key: '/' },
      { key: 'ArrowUp', altKey: true }, { key: '1', code: 'Digit1', altKey: true }, { key: 'k', metaKey: true }, { key: 'ArrowDown', metaKey: true },
    ]) {
      keydown(key);
    }
    expect(topics()).toBe(3);
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('[aria-label="Link"]')).toBeNull();
    expect(container.querySelectorAll('g.badge')).toHaveLength(0);
    expect(selectedOnScreen()).toEqual([]);
    await advance(5000);
    expect(api.saveMap).not.toHaveBeenCalled();
  });

  it('those keys are still taken by the editor, so Tab moves no focus and Backspace sends the browser nowhere', () => {
    mount(fakeApi(), three);
    clickAway();
    for (const key of ['Tab', 'Backspace', ' ']) {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      act(() => void window.dispatchEvent(ev));
      expect(ev.defaultPrevented, key).toBe(true);
    }
  });

  it('a letter typed with nothing selected does not turn up in the next new topic', () => {
    mount(fakeApi(), three);
    clickAway();
    keydown({ key: 'x' });
    pick('kidA000001');
    keydown({ key: 'Tab' });
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  });

  it('an arrow key selects the topic that was selected last, without moving on from it', async () => {
    mount(fakeApi(), three);
    pick('kidB000001');
    keydown({ key: 'ArrowRight' }); // there is a topic that way: the central one
    expect(selectedOnScreen()).toEqual(['root000001']);
    await advance(600); // so the next click on the same topic is no double click
    pick('kidB000001');
    clickAway();
    keydown({ key: 'ArrowRight' });
    expect(selectedOnScreen()).toEqual(['kidB000001']);
    keydown({ key: 'ArrowRight' });
    expect(selectedOnScreen()).toEqual(['root000001']);
  });

  it('undo and redo work with nothing selected, and leave nothing selected', () => {
    mount(fakeApi(), three);
    pick('kidB000001');
    keydown({ key: 'Delete' });
    expect(topics()).toBe(2);
    clickAway();
    keydown({ key: 'z', metaKey: true });
    expect(topics()).toBe(3);
    keydown({ key: 'z', metaKey: true, shiftKey: true });
    expect(topics()).toBe(2);
    expect(selectedOnScreen()).toEqual([]);
  });

  it('an arrow key selects the central topic when the topic selected last is gone', () => {
    mount(fakeApi(), three);
    pick('kidB000001');
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'Child');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    expect(topics()).toBe(4); // the new topic is the selected one
    clickAway();
    keydown({ key: 'z', metaKey: true }); // undo removes it, and still selects nothing
    expect(topics()).toBe(3);
    expect(selectedOnScreen()).toEqual([]);
    keydown({ key: 'ArrowLeft' });
    expect(selectedOnScreen()).toEqual(['root000001']);
  });

  it('an arrow key selects the central topic when the topic selected last is now hidden by a fold', () => {
    const deep: MindMap = { ...three, root: { ...three.root, children: [{ id: 'kidA000001', text: 'Alpha', children: [{ id: 'kidC000001', text: 'Gamma', children: [] }] }, three.root.children[1]] } };
    mount(fakeApi(), deep);
    pick('kidC000001');
    clickAway();
    pointer(container.querySelector('[data-fold="kidA000001"]')!, 'pointerdown');
    expect(topics()).toBe(3);
    keydown({ key: 'ArrowUp' });
    expect(selectedOnScreen()).toEqual(['root000001']);
  });

  it('⌘A selects every topic again', () => {
    mount(fakeApi(), three);
    clickAway();
    keydown({ key: 'a', metaKey: true });
    expect(selectedOnScreen()).toEqual(['kidA000001', 'kidB000001', 'root000001']);
  });

  it('a pasted outline is not added, and a notice says to select a topic first', () => {
    mount(fakeApi(), three);
    clickAway();
    paste('- One\n- Two');
    expect(topics()).toBe(3);
    expect(notices().join(' ')).toMatch(/Not pasted: no topic is selected/);
    pick('kidA000001');
    paste('- One\n- Two');
    expect(topics()).toBe(5);
    expect(notices()).toEqual([]); // the paste worked: the notice is gone
  });

  it('a paste that works leaves a notice about something else alone', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
    try {
      mount(fakeApi(), { ...three, root: { ...three.root, children: [{ ...three.root.children[0], note: 'kept only here' }, three.root.children[1]] } });
      await click('Copy as Markdown');
      expect(notices().join(' ')).toMatch(/^Copied\. Not kept in Markdown: notes\./);
      pick('kidA000001');
      paste('- One');
      expect(topics()).toBe(4);
      expect(notices().join(' ')).toMatch(/^Copied\. Not kept in Markdown: notes\./);
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('text on the clipboard that is no outline gives no notice', () => {
    mount(fakeApi(), three);
    clickAway();
    paste('   ');
    expect(notices()).toEqual([]);
  });

  it('a pasted image, or one dropped on the background, is not uploaded and a banner says why; dropped on a topic it goes to that topic', async () => {
    const api = fakeApi();
    mount(api, three);
    clickAway();
    await pasteFile(file());
    expect(api.uploadImage).not.toHaveBeenCalled();
    expect(alerts().join(' ')).toMatch(/Image not added: no topic is selected/);
    act(() => (container.querySelector('[role="alert"] button') as HTMLButtonElement).click());
    await dropFile(svg(), file());
    expect(api.uploadImage).not.toHaveBeenCalled();
    expect(alerts().join(' ')).toMatch(/Image not added: no topic is selected/);
    await dropFile(hitOf('kidA000001'), file());
    expect(api.uploadImage).toHaveBeenCalledTimes(1);
    expect(container.querySelector('image.topic-image')).not.toBeNull();
    expect(selectedOnScreen()).toEqual([]);
  });

  it('a branch folds from its badge while nothing is selected, and still nothing is selected', () => {
    const deep: MindMap = { ...three, root: { ...three.root, children: [{ id: 'kidA000001', text: 'Alpha', children: [{ id: 'kidC000001', text: 'Gamma', children: [] }] }, three.root.children[1]] } };
    mount(fakeApi(), deep);
    clickAway();
    pointer(container.querySelector('[data-fold="kidA000001"]')!, 'pointerdown');
    expect(topics()).toBe(3);
    expect(selectedOnScreen()).toEqual([]);
  });

  it('a click on the background closes the ⌘K link prompt, as a click on another topic does', () => {
    mount(fakeApi(), three);
    pick('kidA000001');
    keydown({ key: 'k', metaKey: true });
    expect(container.querySelector('[aria-label="Link"]')).not.toBeNull();
    clickAway();
    expect(container.querySelector('[aria-label="Link"]')).toBeNull();
    expect(selectedOnScreen()).toEqual([]);
  });

  describe('a finger, whose tap reaches the editor before the text box loses focus', () => {
    /** A tap on the background that takes no focus away, as on a phone. */
    const tapAway = () => {
      for (const type of ['pointerdown', 'pointerup']) {
        const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 4000, clientY: 4000 });
        Object.defineProperty(ev, 'pointerType', { value: 'touch' });
        act(() => void svg().dispatchEvent(ev));
      }
    };

    it('a tap on the background while a topic is typed keeps the text, closes the text box and selects nothing', () => {
      mount(fakeApi(), three);
      pick('kidA000001');
      keydown({ key: 'Tab' });
      type(container.querySelector('textarea')!, 'Child');
      tapAway();
      expect(container.querySelector('textarea')).toBeNull();
      expect(topics()).toBe(4);
      expect([...container.querySelectorAll('g.topic text')].some((t) => t.textContent === 'Child')).toBe(true);
      expect(selectedOnScreen()).toEqual([]);
    });

    it('a tap on the background while a new topic is still empty drops that topic and selects nothing', () => {
      mount(fakeApi(), three);
      pick('kidA000001');
      keydown({ key: 'Tab' });
      expect(topics()).toBe(4);
      tapAway();
      expect(container.querySelector('textarea')).toBeNull();
      expect(topics()).toBe(3);
      expect(selectedOnScreen()).toEqual([]);
    });
  });
});

describe('getting into the editor', () => {
  const stored = { ...map, root: { id: 'root000001', text: 'Root', children: [{ id: 'kidA000001', text: 'Alpha', children: [] }] } };
  /** A server that knows one map. `session` is what /api/session answers. */
  /** Saves are refused (401), as when a session has ended. */
  function stubServer(session: object | (() => Response)) {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push(`${init.method ?? 'GET'} ${url}`);
      if (url === '/api/session') return typeof session === 'function' ? session() : Response.json(session);
      if (init.method === 'PUT') return Response.json({ error: 'Unauthorized' }, { status: 401 });
      return new Response(JSON.stringify(stored), { headers: { ETag: '"e1"' } });
    }));
    return calls;
  }
  async function editAndWait() {
    keydown({ key: 'Tab' });
    type(container.querySelector('textarea')!, 'A');
    keydown({ key: 'Enter' }, container.querySelector('textarea')!);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await act(async () => {});
  }

  it('opened with a Google session, a refused save offers Google again at once', async () => {
    stubServer({ signedIn: true, email: 'me@example.com', google: true });
    await open();
    await editAndWait();
    const dialog = container.querySelector('.dialog-backdrop')!;
    expect(dialog.querySelector('a.google-button')).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')!.textContent).toMatch(/^Your sign-in has ended\./);
  });

  it('opened with the owner key on a site that offers Google, a refused key offers Google as well as the key', async () => {
    localStorage.setItem('sketchmap:owner-key', 'old-key');
    const calls = stubServer({ signedIn: false, email: null, google: true });
    await open();
    await editAndWait();
    const dialog = container.querySelector('.dialog-backdrop')!;
    expect(calls).toContain('GET /api/session');
    expect(dialog.querySelector('a.google-button')).not.toBeNull();
    expect(dialog.querySelector('#owner-key')).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')!.textContent).toMatch(/^The owner key was rejected\./);
  });

  it('when the sign-in check cannot reach the server, says so and offers Try again, which opens the map once it answers', async () => {
    let up = false;
    stubServer(() => (up ? Response.json({ signedIn: true, email: 'me@example.com', google: true }) : Response.json({ error: 'Bad gateway' }, { status: 502 })));
    await open();
    expect(container.querySelector('[role="alert"]')!.textContent).toMatch(/Couldn’t reach the server/);
    up = true;
    const retry = container.querySelector('button.retry') as HTMLButtonElement;
    await act(async () => retry.click());
    await act(async () => {});
    expect(container.querySelectorAll('g.topic')).toHaveLength(2);
  });
  async function open() {
    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => rootIn(container).render(<EditorPage id={stored.id} />));
    await act(async () => {});
    await act(async () => {});
  }
  afterEach(() => vi.unstubAllGlobals());

  it('with a Google session and no key, opens the map', async () => {
    const calls = stubServer({ signedIn: true, email: 'me@example.com', google: true });
    await open();
    expect(calls.slice(0, 2)).toEqual(['GET /api/session', `GET /api/maps/${stored.id}`]);
    expect(container.querySelectorAll('g.topic')).toHaveLength(2);
  });

  it('signed out, offers Google with this map as the page to come back to, and loads nothing', async () => {
    const calls = stubServer({ signedIn: false, email: null, google: true });
    await open();
    expect((container.querySelector('a.google-button') as HTMLAnchorElement).getAttribute('href')).toBe(`/auth/google?next=%2Fe%2F${stored.id}`);
    expect(calls).toEqual(['GET /api/session']);
  });

  it('with a stored key, opens the map at once without asking about a session', async () => {
    localStorage.setItem('sketchmap:owner-key', 'k');
    const calls = stubServer({ signedIn: false, email: null, google: true });
    await open();
    expect(calls).toEqual([`GET /api/maps/${stored.id}`]);
    expect(container.querySelectorAll('g.topic')).toHaveLength(2);
  });

  describe('when a save is refused in a Google session', () => {
    const refusing = () => fakeApi({ saveMap: vi.fn(async () => { throw new ApiError(401, 'Unauthorized'); }) });
    async function editAndBeRefused(storage?: Storage) {
      container = document.createElement('div');
      document.body.appendChild(container);
      act(() => rootIn(container).render(<Editor initial={map} etag={'"e1"'} api={refusing()} measureFactory={measure} googleSession storage={storage} />));
      keydown({ key: 'Tab' });
      type(container.querySelector('textarea')!, 'A');
      keydown({ key: 'Enter' }, container.querySelector('textarea')!);
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      return container.querySelector('.dialog-backdrop')!;
    }
    /** Whether the browser would ask "Leave site?". */
    const leaveWarning = () => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const follow = (link: Element) => {
      link.addEventListener('click', (e) => e.preventDefault()); // jsdom has no navigation
      act(() => void link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    };
    beforeEach(() => vi.useFakeTimers());

    it('the dialog offers Google at once, back to this map, and says the changes are kept; following the link then raises no "Leave site?"', async () => {
      const dialog = await editAndBeRefused();
      const link = dialog.querySelector('a.google-button') as HTMLAnchorElement;
      expect(link.getAttribute('href')).toBe(`/auth/google?next=%2Fe%2F${map.id}`);
      expect(dialog.querySelector('[role="alert"]')!.textContent).toMatch(/^Your sign-in has ended\. Sign in again to keep saving\. Your changes are kept in this browser/);
      expect(dialog.querySelector('#owner-key')).not.toBeNull();
      expect(leaveWarning()).toBe(true); // unsaved work, and nobody is leaving on purpose yet
      follow(link);
      expect(leaveWarning()).toBe(false);
    });

    it('when this browser kept only an older copy (it filled up), says the changes are not kept, and leaving still warns', async () => {
      // The first draft (the new, still empty topic) is written; then storage is full and the text "A" is not.
      const data = new Map<string, string>();
      const full = {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => { if (data.size > 0) throw new Error('quota'); data.set(k, v); },
        removeItem: (k: string) => void data.delete(k), clear: () => data.clear(), key: () => null, get length() { return data.size; },
      } as Storage;
      const dialog = await editAndBeRefused(full);
      expect(data.size).toBe(1); // an older copy is there
      expect(dialog.querySelector('[role="alert"]')!.textContent).toMatch(/could not keep a copy of your changes\. Copy what you need first/);
      follow(dialog.querySelector('a.google-button')!);
      expect(leaveWarning()).toBe(true);
    });

    it('opening Google in a new tab (⌘/Ctrl-click) leaves the warning in place, and so does staying after all', async () => {
      const dialog = await editAndBeRefused();
      const link = dialog.querySelector('a.google-button')!;
      link.addEventListener('click', (e) => e.preventDefault());
      act(() => void link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })));
      expect(leaveWarning()).toBe(true);
      follow(link);
      expect(leaveWarning()).toBe(false);
      // Back to the key instead: the dialog closes, and the page warns again while changes are unsaved.
      typeInput(dialog.querySelector('#owner-key') as HTMLInputElement, 'k');
      act(() => void dialog.querySelector('.key-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
      expect(leaveWarning()).toBe(true);
    });

    it('when this browser could not keep any copy, says so instead, and leaving still warns', async () => {
      const blocked = { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {}, clear: () => {}, key: () => null, length: 0 } as Storage;
      const dialog = await editAndBeRefused(blocked);
      expect(dialog.querySelector('[role="alert"]')!.textContent).toMatch(/could not keep a copy of your changes\. Copy what you need first/);
      follow(dialog.querySelector('a.google-button')!);
      expect(leaveWarning()).toBe(true);
    });
  });
});

describe('Editor: moving topics among their siblings', () => {
  const kid = (id: string, children: MapNode[] = []): MapNode => ({ id, text: id.toUpperCase(), children });
  /** r → a (a1 a2 a3), b, c, d. Balanced by height, the map layout shows a and b on the right, d above c on the left. */
  const tree = (layout: LayoutKind): MindMap => ({
    ...map, layout, root: { id: 'r', text: 'Root', children: [kid('a', [kid('a1'), kid('a2'), kid('a3')]), kid('b'), kid('c'), kid('d')] },
  });
  const svg = () => container.querySelector('.canvas svg')!;
  const hitOf = (id: string) => container.querySelector(`g.topic[data-id="${id}"] rect.hit`)!;
  const pointer = (el: Element, type: string, x: number, y: number, buttons = 0) =>
    act(() => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: y })));
  /** Selects a topic with a click on it. */
  const pick = (id: string) => {
    pointer(hitOf(id), 'pointerdown', 0, 0);
    pointer(svg(), 'pointerup', 0, 0);
  };
  /** Where the topics are drawn: jsdom gives the canvas no size, so the view never moves and screen points are map points. */
  const boxes = (m: MindMap) => layoutMap(m.root, m.layout, measure()).byId;
  /** Drags topic `id` to a point and lets go. The pointer is captured by the drawing, which gets the move and the release. */
  const drag = (m: MindMap, id: string, x: number, y: number) => {
    const b = boxes(m).get(id)!;
    pointer(hitOf(id), 'pointerdown', b.x + b.w / 2, b.y + b.h / 2);
    pointer(svg(), 'pointermove', x, y, 1);
    pointer(svg(), 'pointerup', x, y);
  };
  const saved = async (api: ApiClient) => {
    await advance(1100);
    return vi.mocked(api.saveMap).mock.calls.at(-1)![0];
  };
  const kids = (m: MindMap, id = 'r') => {
    const find = (node: MapNode): MapNode | null => (node.id === id ? node : node.children.reduce<MapNode | null>((f, c) => f ?? find(c), null));
    return find(m.root)!.children.map((c) => (c.side ? `${c.id}:${c.side}` : c.id));
  };
  /** Topics in drawing order; in a logic chart that is the order of the outline. */
  const drawn = () => [...container.querySelectorAll('g.topic')].map((g) => g.getAttribute('data-id'));

  it('⌘/Ctrl ↓ and ↑ move the selected topic one place among its siblings, one undo step each; at the end of the list nothing happens', async () => {
    const api = fakeApi();
    mount(api, tree('logic'));
    pick('a2');
    keydown({ key: 'ArrowDown', metaKey: true });
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a3', 'a2', 'b', 'c', 'd']);
    keydown({ key: 'ArrowDown', metaKey: true }); // already last
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a3', 'a2', 'b', 'c', 'd']);
    keydown({ key: 'ArrowUp', ctrlKey: true });
    keydown({ key: 'ArrowUp', ctrlKey: true });
    expect(drawn()).toEqual(['r', 'a', 'a2', 'a1', 'a3', 'b', 'c', 'd']);
    expect(container.querySelector('g.topic.selected')!.getAttribute('data-id')).toBe('a2');
    expect(kids(await saved(api), 'a')).toEqual(['a2', 'a1', 'a3']);
    // three moves, three undo steps
    keydown({ key: 'z', metaKey: true });
    keydown({ key: 'z', metaKey: true });
    keydown({ key: 'z', metaKey: true });
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a2', 'a3', 'b', 'c', 'd']);
    keydown({ key: 'z', metaKey: true });
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a2', 'a3', 'b', 'c', 'd']);
  });

  it('a topic dragged while nothing is selected moves, and is the selected one afterwards', async () => {
    const api = fakeApi();
    const m = tree('logic');
    mount(api, m);
    pointer(svg(), 'pointerdown', 4000, 4000);
    pointer(svg(), 'pointerup', 4000, 4000);
    expect(container.querySelector('g.topic.selected')).toBeNull();
    const b = boxes(m).get('b')!;
    drag(m, 'd', b.x + b.w / 2, b.y + b.h / 2);
    expect(kids(await saved(api), 'b')).toEqual(['d']);
    expect([...container.querySelectorAll('g.topic.selected')].map((g) => g.getAttribute('data-id'))).toEqual(['d']);
  });

  it('⌘/Ctrl ← and → do nothing in a logic chart, and the arrows alone still only move the selection', () => {
    mount(fakeApi(), tree('logic'));
    pick('b');
    keydown({ key: 'ArrowLeft', metaKey: true });
    keydown({ key: 'ArrowRight', metaKey: true });
    keydown({ key: 'ArrowDown' });
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a2', 'a3', 'b', 'c', 'd']);
    expect(container.querySelector('g.topic.selected')!.getAttribute('data-id')).toBe('c');
  });

  it('in an org chart the main branches move with ⌘/Ctrl ← and →', async () => {
    const api = fakeApi();
    mount(api, tree('org'));
    pick('b');
    keydown({ key: 'ArrowUp', metaKey: true });
    keydown({ key: 'ArrowRight', metaKey: true });
    expect(kids(await saved(api))).toEqual(['a', 'c', 'b', 'd']);
  });

  it('with several topics selected the keys move only the current one, and the selection stays', async () => {
    const api = fakeApi();
    mount(api, tree('logic'));
    pick('a1');
    act(() => void hitOf('c').dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, shiftKey: true })));
    keydown({ key: 'ArrowDown', metaKey: true });
    expect(kids(await saved(api))).toEqual(['a', 'b', 'd', 'c']);
    expect([...container.querySelectorAll('g.topic.selected')].map((g) => g.getAttribute('data-id')).sort()).toEqual(['a1', 'c']);
  });

  it('dragging a topic to the top edge of another one puts it just before that one', async () => {
    const api = fakeApi();
    const m = tree('logic');
    mount(api, m);
    const b = boxes(m).get('b')!;
    drag(m, 'd', b.x + b.w / 2, b.y + 2);
    const after = await saved(api);
    expect(kids(after)).toEqual(['a', 'd', 'b', 'c']);
    keydown({ key: 'z', metaKey: true });
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a2', 'a3', 'b', 'c', 'd']);
  });

  it('map layout: moving a main branch up or down fixes the side every main branch is shown on', async () => {
    const api = fakeApi();
    mount(api, tree('map'));
    pick('a');
    keydown({ key: 'ArrowDown', metaKey: true });
    expect(kids(await saved(api))).toEqual(['b:right', 'a:right', 'c:left', 'd:left']);
    // the left side runs from the bottom up: c is below d, and moving it up puts it after d in order
    pick('c');
    keydown({ key: 'ArrowUp', metaKey: true });
    expect(kids(await saved(api))).toEqual(['b:right', 'a:right', 'd:left', 'c:left']);
  });

  it('map layout: ⌘/Ctrl ← takes a main branch to the left side, → back to the right', async () => {
    const api = fakeApi();
    mount(api, tree('map'));
    pick('b');
    keydown({ key: 'ArrowRight', metaKey: true }); // already on the right
    keydown({ key: 'ArrowLeft', metaKey: true });
    const left = await saved(api);
    expect(left.root.children.map((c) => `${c.id}:${c.side}`).sort()).toEqual(['a:right', 'b:left', 'c:left', 'd:left']);
    expect(api.saveMap).toHaveBeenCalledTimes(1);
    keydown({ key: 'ArrowRight', metaKey: true });
    expect((await saved(api)).root.children.map((c) => `${c.id}:${c.side}`).sort()).toEqual(['a:right', 'b:right', 'c:left', 'd:left']);
  });

  it('map layout: dropping a branch on the left half of the central topic puts it on the left, and no other branch changes sides', async () => {
    const api = fakeApi();
    const m = tree('map');
    mount(api, m);
    const r = boxes(m).get('r')!;
    drag(m, 'a', r.x + r.w * 0.25, r.y + r.h / 2);
    expect(kids(await saved(api))).toEqual(['b:right', 'c:left', 'd:left', 'a:left']);
    // without the fixed sides, b alone on the right would no longer be half the map: c would have joined it
    const shownNow = layoutMap((await saved(api)).root, 'map', measure());
    expect(['b', 'c', 'd', 'a'].map((id) => shownNow.byId.get(id)!.side)).toEqual([1, -1, -1, -1]);
  });

  it('map layout: a topic from deeper in the map dropped next to a main branch becomes one, on that side', async () => {
    const api = fakeApi();
    const m = tree('map');
    mount(api, m);
    const c = boxes(m).get('c')!;
    drag(m, 'a2', c.x + c.w / 2, c.y + c.h - 2); // the bottom edge of c, the lower branch on the left
    const after = await saved(api);
    expect(kids(after)).toEqual(['a:right', 'b:right', 'a2:left', 'c:left', 'd:left']);
    expect(kids(after, 'a')).toEqual(['a1', 'a3']);
  });

  it('⌘/Ctrl with an arrow also works while a header button has focus, where ⌘← would otherwise send the browser back; other keys stay with the button', async () => {
    const api = fakeApi();
    mount(api, tree('logic'));
    pick('a2');
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Details')!;
    act(() => button.focus());
    const ev = new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true, bubbles: true, cancelable: true });
    act(() => void button.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a3', 'a2', 'b', 'c', 'd']);
    const back = new KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, bubbles: true, cancelable: true });
    act(() => void button.dispatchEvent(back));
    expect(back.defaultPrevented).toBe(true); // nothing to move that way in a logic chart, but the browser does not go back
    keydown({ key: 'Delete' }, button);
    keydown({ key: 'Enter' }, button);
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a3', 'a2', 'b', 'c', 'd']);
    // a link is like a button
    const link = [...container.querySelectorAll('a')].find((a) => a.textContent === 'All maps')!;
    const onLink = new KeyboardEvent('keydown', { key: 'ArrowUp', metaKey: true, bubbles: true, cancelable: true });
    act(() => void link.dispatchEvent(onLink));
    expect(onLink.defaultPrevented).toBe(true);
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a2', 'a3', 'b', 'c', 'd']);
    keydown({ key: 'ArrowDown', metaKey: true }, link);
    // in a text field the keys belong to the field
    const input = document.createElement('input');
    container.appendChild(input);
    const inField = new KeyboardEvent('keydown', { key: 'ArrowUp', metaKey: true, bubbles: true, cancelable: true });
    act(() => void input.dispatchEvent(inField));
    expect(inField.defaultPrevented).toBe(false);
    expect(drawn()).toEqual(['r', 'a', 'a1', 'a3', 'a2', 'b', 'c', 'd']);
  });

  it('map layout: replacing the map from the Outline panel keeps the side of every main branch whose text is still there', async () => {
    const api = fakeApi();
    const m = tree('map');
    mount(api, m);
    const r = boxes(m).get('r')!;
    drag(m, 'a', r.x + r.w * 0.25, r.y + r.h / 2);
    expect(kids(await saved(api))).toEqual(['b:right', 'c:left', 'd:left', 'a:left']);
    await click('Outline');
    const panel = container.querySelector('[aria-label="Markdown outline"]')!;
    const ta = panel.querySelector('textarea')!;
    // B and A swap places and a new branch is added after B
    type(ta, '# Root\n- A\n  - A1\n- C\n- D\n- B\n- New\n');
    await click('Replace map with this');
    const after = await saved(api);
    expect(after.root.children.map((c) => `${c.text}:${c.side}`)).toEqual(['A:left', 'C:left', 'D:left', 'B:right', 'New:right']);
  });

  it('Outline replace also keeps the side of a branch whose text reads differently in the outline (a line break, a leading marker)', async () => {
    const api = fakeApi();
    const m: MindMap = {
      ...map,
      root: { id: 'r', text: 'Root', children: [
        { id: 'a', text: 'Before', children: [], side: 'right' },
        { id: 'b', text: 'First line\nSecond line', children: [], side: 'left' },
        { id: 'c', text: '💡 not a marker', children: [], side: 'left' },
        { id: 'd', text: 'After', children: [], side: 'right' },
      ] },
    };
    mount(api, m);
    await click('Outline');
    await click('Replace map with this');
    const after = await saved(api);
    expect(after.root.children.map((c) => c.side)).toEqual(['right', 'left', 'left', 'right']);
    expect(after.root.children[1].text).toBe('First line Second line');
  });
});

describe('A map changed elsewhere, by an AI app say', () => {
  const alpha: MindMap = { ...map, root: { ...map.root, children: [{ id: 'child00001', text: 'Alpha', children: [] }] } };
  const theirs: MindMap = { ...alpha, version: 7, root: { ...alpha.root, children: [...alpha.root.children, { id: 'ai00000001', text: 'From the AI', children: [] }] } };
  const shown = () => [...container.querySelectorAll('g.topic')].map((g) => g.getAttribute('data-id'));
  const notice = () => container.textContent!.includes('changed outside this tab');
  const comeBack = async () => {
    act(() => void window.dispatchEvent(new Event('focus')));
    await advance(0);
  };
  const serving = (etag = '"theirs"', m = theirs) => fakeApi({ getMap: vi.fn(async () => ({ map: m, etag })) });

  it('is shown when the user comes back to the tab, without moving the view or saving anything', async () => {
    const api = serving();
    mount(api, alpha);
    const view = container.querySelector('g.world')!.getAttribute('transform');
    expect(shown()).not.toContain('ai00000001');
    await comeBack();
    expect(shown()).toContain('ai00000001');
    expect([notice(), container.querySelector('g.world')!.getAttribute('transform')]).toEqual([true, view]);
    await advance(5000);
    expect(api.saveMap).not.toHaveBeenCalled();
  });

  it('is what the next change is saved on, and one undo takes it back', async () => {
    const api = serving();
    mount(api, alpha);
    await comeBack();
    keydown({ key: 'z', metaKey: true });
    expect(shown()).not.toContain('ai00000001');
    await advance(1000);
    const [saved, etag] = vi.mocked(api.saveMap).mock.calls[0];
    expect([saved.root.children.length, etag]).toEqual([1, '"theirs"']);
  });

  it('is not looked at again while it is the version shown, also when the server marks its tag as weak', async () => {
    for (const etag of ['"e1"', 'W/"e1"']) {
      mount(serving(etag), alpha);
      await comeBack();
      expect([shown().includes('ai00000001'), notice()]).toEqual([false, false]);
    }
  });

  it('waits while a change here is unsaved: the save then asks, as before', async () => {
    const api = fakeApi({ getMap: vi.fn(async () => ({ map: theirs, etag: '"theirs"' })), saveMap: vi.fn(async () => { throw new ApiError(409, 'changed'); }) });
    mount(api, alpha);
    paste('Mine');
    expect(container.querySelector('textarea.inline-editor')).toBeNull();
    await comeBack();
    expect(api.getMap).not.toHaveBeenCalled();
    await advance(1000);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await comeBack();
    expect([vi.mocked(api.getMap).mock.calls.length, shown().includes('ai00000001')]).toEqual([0, false]);
  });

  it('never swallows an image that finishes uploading at the same moment', async () => {
    const uploads = deferredUploads();
    let arrive!: () => void;
    const api = fakeApi({
      uploadImage: uploads.uploadImage,
      getMap: vi.fn(() => new Promise<{ map: MindMap; etag: string }>((res) => (arrive = () => res({ map: theirs, etag: '"theirs"' })))),
      saveMap: vi.fn(async () => { throw new ApiError(409, 'changed'); }),
    });
    vi.mocked(prepareImage).mockResolvedValue({ blob: new Blob(['x'], { type: 'image/png' }), width: 40, height: 20 });
    mount(api, alpha);
    await chooseImage(new File(['x'], 'a.png', { type: 'image/png' }));
    await comeBack();
    await act(async () => {
      uploads.releases[0]();
      arrive();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('image.topic-image')).not.toBeNull();
    // Whichever came first, the image is saved: on their version when that is shown, else on the old one, which asks.
    await advance(1000);
    const [saved, etag] = vi.mocked(api.saveMap).mock.calls[0];
    expect([!!saved.root.image, etag === '"theirs"']).toEqual([true, saved.root.children.length === 2]);
    expect(notice()).toBe(shown().includes('ai00000001')); // never says a map is shown that is not
  });

  it('does not move the view, even when it takes the selected topic away or folds it in', async () => {
    const deep = (more: Partial<MapNode>, children: MapNode[]): MindMap => ({ ...map, root: { ...map.root, children: [
      { id: 'child00001', text: 'A first topic of some length', ...more, children },
      { id: 'child00009', text: 'Another', children: [] },
    ] } });
    const kid: MapNode = { id: 'child00002', text: 'A second topic of some length', children: [{ id: 'child00003', text: 'A third topic, far to the right', children: [] }] };
    const rect = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, width: 500, height: 400, top: 0, left: 0, right: 500, bottom: 400, toJSON: () => ({}) } as DOMRect);
    for (const after of [deep({ collapsed: true }, [kid]), deep({}, [])]) {
      mount(serving('"theirs"', { ...after, version: 7 }), deep({}, [kid]));
      // Selecting redraws the topic, so it is looked up again for the second event.
      const hit = () => container.querySelector('g.topic[data-id="child00003"] rect.hit')!;
      for (const type of ['pointerdown', 'pointerup']) act(() => void hit().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0 })));
      for (let i = 0; i < 2; i++) act(() => void container.querySelector('.canvas')!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 300, deltaY: 0 })));
      const view = container.querySelector('g.world')!.getAttribute('transform');
      await comeBack();
      expect(shown()).not.toContain('child00003');
      expect(container.querySelector('g.world')!.getAttribute('transform')).toBe(view);
    }
    rect.mockRestore();
  });

  it('is dropped when the user changed something while it was being fetched', async () => {
    let arrive!: () => void;
    const api = fakeApi({ getMap: vi.fn(() => new Promise<{ map: MindMap; etag: string }>((res) => (arrive = () => res({ map: theirs, etag: '"theirs"' })))) });
    mount(api, alpha);
    await comeBack();
    keydown({ key: 'Tab' });
    arrive();
    await advance(0);
    expect(shown()).not.toContain('ai00000001');
  });

  it('waits while the cursor is in a text field', async () => {
    const api = serving();
    mount(api, alpha);
    const note = container.querySelector('.details textarea') as HTMLTextAreaElement;
    act(() => note.focus());
    await comeBack();
    expect(api.getMap).not.toHaveBeenCalled();
  });

  it('waits while a dialog is open, also with the cursor in none of its fields', async () => {
    const api = serving();
    mount(api, alpha);
    await click('Outline');
    act(() => (document.activeElement as HTMLElement).blur());
    await comeBack();
    expect([container.querySelector('[aria-label="Markdown outline"]') !== null, vi.mocked(api.getMap).mock.calls.length]).toEqual([true, 0]);
  });

  it('says nothing when it cannot be fetched', async () => {
    const api = fakeApi({ getMap: vi.fn(async () => { throw new ApiError(0, 'offline'); }) });
    mount(api, alpha);
    await comeBack();
    expect([shown(), notice(), container.textContent!.includes('offline')]).toEqual([['root000001', 'child00001'], false, false]);
  });
});
