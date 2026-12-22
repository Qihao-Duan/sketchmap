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
});
