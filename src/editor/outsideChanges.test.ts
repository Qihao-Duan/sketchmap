// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Saved } from '../api/client';
import { watchOutsideChanges } from './outsideChanges';

const saved = { map: {}, etag: '"new"' } as Saved;
let stop = () => {};
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  stop();
  vi.useRealTimers();
});
const setup = (fetch = async () => saved) => {
  const deps = { fetch: vi.fn(fetch), shownEtag: () => '"old"', free: () => true, takeOver: vi.fn() };
  stop = watchOutsideChanges(deps);
  return deps;
};
const fire = (type: string) => window.dispatchEvent(new Event(type));
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('watchOutsideChanges', () => {
  it('waits for a press to end: a drag is never cut short by a new map', async () => {
    const deps = setup();
    fire('pointerdown');
    fire('focus');
    await settle();
    expect(deps.fetch).not.toHaveBeenCalled();
    fire('pointerup');
    await settle();
    expect(deps.takeOver).toHaveBeenCalledExactlyOnceWith(saved);
  });

  it('is not kept waiting by a press whose end never came', async () => {
    const deps = setup();
    fire('pointerdown');
    fire('blur');
    fire('focus');
    await settle();
    expect(deps.takeOver).toHaveBeenCalledOnce();
  });

  it('looks again after a press that began while the map was on its way', async () => {
    let arrive!: () => void;
    const deps = setup(() => new Promise((res) => (arrive = () => res(saved))));
    fire('focus');
    fire('pointerdown');
    arrive();
    await settle();
    expect(deps.takeOver).not.toHaveBeenCalled();
    fire('pointerup');
    await settle();
    arrive();
    await settle();
    expect(deps.takeOver).toHaveBeenCalledOnce();
  });

  it('asks once when a page is shown and focused together, and not at all once stopped', async () => {
    const deps = setup();
    fire('focus');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(deps.fetch).toHaveBeenCalledOnce();
    stop();
    fire('focus');
    await settle();
    expect(deps.fetch).toHaveBeenCalledOnce();
  });

  it('drops the map when, meanwhile, something here changed or was saved', async () => {
    let free = true;
    let etag = '"old"';
    const run = async (meanwhile: () => void) => {
      let arrive!: () => void;
      const deps = { fetch: () => new Promise<Saved>((res) => (arrive = () => res(saved))), shownEtag: () => etag, free: () => free, takeOver: vi.fn() };
      stop = watchOutsideChanges(deps);
      fire('focus');
      meanwhile();
      arrive();
      await settle();
      stop();
      return deps.takeOver.mock.calls.length;
    };
    expect(await run(() => {})).toBe(1);
    expect(await run(() => (free = false))).toBe(0);
    free = true;
    expect(await run(() => (etag = '"saved here"'))).toBe(0);
  });

  it('does not look while the page is hidden', async () => {
    const deps = setup();
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(deps.fetch).not.toHaveBeenCalled();
    hidden.mockRestore();
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(deps.fetch).toHaveBeenCalledOnce();
  });

  it('makes up for a look it had to skip, once the cursor leaves the text field', async () => {
    const field = document.body.appendChild(document.createElement('textarea'));
    const deps = setup();
    field.focus();
    fire('focus');
    await settle();
    expect(deps.fetch).not.toHaveBeenCalled();
    field.blur();
    await settle();
    expect(deps.takeOver).toHaveBeenCalledOnce();
    // Nothing was skipped this time: leaving a field is no reason to look.
    field.focus();
    field.blur();
    await settle();
    expect(deps.fetch).toHaveBeenCalledOnce();
    field.remove();
  });
});
