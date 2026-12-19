// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { putOnClipboard } from './clipboardWrite';

/** What a browser does on `execCommand('copy')`: a copy event, whose handler may set the clipboard's content. */
function browserCopy(result = true) {
  const written: Record<string, string> = {};
  const seen = { ranges: 0, selected: '', inPage: false, prevented: false, calls: 0 };
  const execCommand = vi.fn((command: string) => {
    if (command !== 'copy') return false;
    seen.calls++;
    const selection = window.getSelection()!;
    seen.ranges = selection.rangeCount;
    if (selection.rangeCount) {
      const holder = selection.getRangeAt(0).commonAncestorContainer;
      seen.selected = holder.textContent ?? '';
      seen.inPage = document.body.contains(holder);
    }
    const ev = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { setData: (type: string, value: string) => void (written[type] = value) } });
    document.dispatchEvent(ev);
    seen.prevented = ev.defaultPrevented;
    return result;
  });
  Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
  return { written, seen, execCommand };
}

beforeEach(() => {
  Reflect.deleteProperty(document, 'execCommand');
  Reflect.deleteProperty(navigator, 'clipboard');
});
afterEach(() => {
  Reflect.deleteProperty(document, 'execCommand');
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('putOnClipboard', () => {
  it('copies at once, the way that needs no permission: a copy command whose event gets the text', () => {
    const { written, seen } = browserCopy();
    const done = vi.fn();
    putOnClipboard('- Alpha\n  - One', done);
    // At once: a cut can remove its topics in the same key press.
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(true);
    expect(written).toEqual({ 'text/plain': '- Alpha\n  - One' });
    expect(seen.prevented).toBe(true);
  });

  it('has the text selected on the page while it copies (a browser may refuse to copy with nothing selected), and leaves nothing behind', () => {
    const before = document.body.childElementCount;
    const { seen } = browserCopy();
    putOnClipboard('Alpha', vi.fn());
    expect([seen.ranges, seen.selected, seen.inPage]).toEqual([1, 'Alpha', true]);
    expect(window.getSelection()!.rangeCount).toBe(0);
    expect(document.body.childElementCount).toBe(before);
  });

  it('takes the keyboard from nothing: what has the focus keeps it', () => {
    browserCopy();
    const button = document.body.appendChild(document.createElement('button'));
    button.focus();
    putOnClipboard('Alpha', vi.fn());
    expect(document.activeElement).toBe(button);
    button.remove();
  });

  it('only that one copy gets the text: a later copy on the page is the browser’s again', () => {
    const { written } = browserCopy();
    putOnClipboard('Alpha', vi.fn());
    delete written['text/plain'];
    const later = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(later, 'clipboardData', { value: { setData: (type: string, value: string) => void (written[type] = value) } });
    document.dispatchEvent(later);
    expect(written).toEqual({});
    expect(later.defaultPrevented).toBe(false);
  });

  it('where the copy command is refused, asks the browser to write the clipboard, and says how that went', async () => {
    browserCopy(false);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const done = vi.fn();
    putOnClipboard('Alpha', done);
    expect(writeText).toHaveBeenCalledWith('Alpha');
    expect(done).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(done.mock.calls).toEqual([[true]]);

    writeText.mockRejectedValueOnce(new Error('NotAllowedError'));
    const refused = vi.fn();
    putOnClipboard('Alpha', refused);
    await Promise.resolve();
    await Promise.resolve();
    expect(refused.mock.calls).toEqual([[false]]);
  });

  it('does the same where there is no copy command, or it throws', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const done = vi.fn();
    putOnClipboard('Alpha', done);
    await Promise.resolve();
    expect(done.mock.calls).toEqual([[true]]);
    Object.defineProperty(document, 'execCommand', { value: () => { throw new Error('nope'); }, configurable: true });
    const before = document.body.childElementCount;
    putOnClipboard('Beta', done);
    await Promise.resolve();
    expect(writeText).toHaveBeenLastCalledWith('Beta');
    expect(document.body.childElementCount).toBe(before);
  });

  it('with neither, says that the text is not on the clipboard', () => {
    const done = vi.fn();
    putOnClipboard('Alpha', done);
    expect(done.mock.calls).toEqual([[false]]);
  });

  it('a browser whose copy event has no clipboard to set copies the selected text itself', () => {
    const seen = { prevented: true };
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => {
      const ev = new Event('copy', { bubbles: true, cancelable: true });
      document.dispatchEvent(ev);
      seen.prevented = ev.defaultPrevented;
      return true;
    } });
    const done = vi.fn();
    putOnClipboard('Alpha', done);
    expect(seen.prevented).toBe(false);
    expect(done.mock.calls).toEqual([[true]]);
  });
});
