import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MindMap } from '../shared/types';
import { ApiError, type Saved } from '../api/client';
import { Autosaver, draftKey, readDraft, type AutosaveDeps, type SaveStatus } from './autosave';

const mapWith = (text: string): MindMap => ({ id: 'abcdefghijklmnopqrstu', title: text, layout: 'map', version: 1, updatedAt: 't', root: { id: 'r', text, children: [] } });

function setup(save: (map: MindMap, etag: string) => Promise<Saved>) {
  const store = new Map<string, string>();
  const statuses: SaveStatus[] = [];
  const messages: (string | undefined)[] = [];
  const saved: Saved[] = [];
  const deps: AutosaveDeps = {
    save: vi.fn(save),
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  };
  const saver = new Autosaver(
    deps,
    '"e0"',
    (s, m) => {
      statuses.push(s);
      messages.push(m);
    },
    (s) => saved.push(s),
  );
  return { saver, deps, store, statuses, messages, saved };
}
const ok = (n: number) => async (map: MindMap): Promise<Saved> => ({ map: { ...map, version: n }, etag: `"e${n}"` });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('Autosaver', () => {
  it('writes a draft at once and saves the latest map 1 s after the last change', async () => {
    const t = setup(ok(1));
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(600);
    t.saver.schedule(mapWith('ab'));
    expect(readDraft(t.deps.storage, 'abcdefghijklmnopqrstu')!.map.root.text).toBe('ab');
    await vi.advanceTimersByTimeAsync(999);
    expect(t.deps.save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.deps.save).toHaveBeenCalledTimes(1);
    expect(vi.mocked(t.deps.save).mock.calls[0]).toEqual([mapWith('ab'), '"e0"']);
    expect(t.store.has(draftKey('abcdefghijklmnopqrstu'))).toBe(false);
    expect(t.statuses).toEqual(['pending', 'saving', 'saved']);
    expect(t.saver.currentEtag).toBe('"e1"');
  });

  it('uses the ETag from the previous save for the next one', async () => {
    let n = 0;
    const t = setup(async (map) => ({ map, etag: `"e${++n}"` }));
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000);
    t.saver.schedule(mapWith('b'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.mocked(t.deps.save).mock.calls.map((c) => c[1])).toEqual(['"e0"', '"e1"']);
  });

  it('retries network failures after 2 s, 4 s, 8 s … and keeps the draft meanwhile', async () => {
    let calls = 0;
    const t = setup(async (map) => {
      calls++;
      if (calls <= 3) throw new ApiError(0, 'offline');
      return { map, etag: '"ok"' };
    });
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000); // 1st attempt fails
    expect(t.statuses.at(-1)).toBe('retrying');
    await vi.advanceTimersByTimeAsync(2000); // 2nd fails
    await vi.advanceTimersByTimeAsync(4000); // 3rd fails
    expect(t.store.size).toBe(1);
    await vi.advanceTimersByTimeAsync(7999);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(1); // 4th succeeds after 8 s
    expect([calls, t.statuses.at(-1), t.store.size]).toEqual([4, 'saved', 0]);
  });

  it('stops on a conflict and continues after resume() with the server ETag', async () => {
    let first = true;
    const t = setup(async (map, etag) => {
      if (first) { first = false; throw new ApiError(409, 'changed', '"server"'); }
      return { map, etag: `${etag}+1` };
    });
    t.saver.schedule(mapWith('mine'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.statuses.at(-1)).toBe('conflict');
    t.saver.schedule(mapWith('mine2'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.deps.save).toHaveBeenCalledTimes(1);
    t.saver.resume('"server"');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(t.deps.save).mock.calls[1]).toEqual([mapWith('mine2'), '"server"']);
    expect(t.statuses.at(-1)).toBe('saved');
  });

  it('discard() drops pending changes and the draft, e.g. after loading a newer version', async () => {
    const t = setup(ok(1));
    t.saver.schedule(mapWith('a'));
    t.saver.discard('"fresh"', 'abcdefghijklmnopqrstu');
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.deps.save).not.toHaveBeenCalled();
    expect([t.store.size, t.saver.currentEtag, t.statuses.at(-1)]).toEqual([0, '"fresh"', 'saved']);
  });

  it('reports a rejected owner key as unauthorized', async () => {
    const t = setup(async () => { throw new ApiError(401, 'Unauthorized'); });
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.statuses.at(-1)).toBe('unauthorized');
  });

  it('saves again when edits arrive during a save', async () => {
    let release!: () => void;
    let n = 0;
    const t = setup((map) => new Promise<Saved>((res) => { n++; release = () => res({ map, etag: `"e${n}"` }); }));
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000);
    t.saver.schedule(mapWith('ab'));
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.mocked(t.deps.save).mock.calls.map((c) => c[0].root.text)).toEqual(['a', 'ab']);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.statuses.at(-1)).toBe('saved');
  });

  it('discard() while a save is in flight: stale save is ignored', async () => {
    let release!: () => void;
    const t = setup(() => new Promise<Saved>((res) => { release = () => res({ map: mapWith('old'), etag: '"e1"' }); }));
    t.saver.schedule(mapWith('old'));
    await vi.advanceTimersByTimeAsync(1000); // save starts, awaiting
    t.saver.discard('"fresh"', 'abcdefghijklmnopqrstu');
    expect(t.saver.currentEtag).toBe('"fresh"');
    release(); // stale save resolves
    await vi.advanceTimersByTimeAsync(0);
    expect(t.saver.currentEtag).toBe('"fresh"'); // not overwritten by stale etag
    expect(t.statuses.at(-1)).toBe('saved'); // status stays at saved, not pending
    expect(t.saved).toHaveLength(0); // onSaved not called with stale data
  });

  it('resume(etag, newMap) while a save is in flight: stale save is ignored, newMap is saved with resumed etag', async () => {
    const releases: (() => void)[] = [];
    const t = setup(() => new Promise<Saved>((res) => { releases.push(() => res({ map: mapWith('old'), etag: '"e1"' })); }));
    t.saver.schedule(mapWith('old'));
    await vi.advanceTimersByTimeAsync(1000); // save starts, awaiting
    t.saver.resume('"server"', mapWith('new'));
    releases[0](); // stale save resolves, should be ignored
    await vi.advanceTimersByTimeAsync(0); // process the stale save and arm the new save
    expect(vi.mocked(t.deps.save).mock.calls[1]).toEqual([mapWith('new'), '"server"']);
    releases[1](); // release the new save
    await vi.advanceTimersByTimeAsync(0);
    expect(t.statuses.at(-1)).toBe('saved');
  });

  it('a save the server rejects permanently (e.g. 400) is not retried automatically, but a later schedule() tries again once', async () => {
    const t = setup(async () => { throw new ApiError(400, 'Topic text is too long'); });
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.statuses.at(-1)).toBe('rejected');
    expect(t.deps.save).toHaveBeenCalledTimes(1);
    expect(t.messages.at(-1)).toBe('Topic text is too long');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.deps.save).toHaveBeenCalledTimes(1); // no automatic retry
    t.saver.schedule(mapWith('b'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.deps.save).toHaveBeenCalledTimes(2); // exactly one new save
  });

  it('editing during backoff wait keeps the backoff timer, not 1 s debounce', async () => {
    let calls = 0;
    const t = setup(async () => {
      calls++;
      if (calls === 1) throw new ApiError(0, 'offline');
      return { map: mapWith('new'), etag: '"ok"' };
    });
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000); // 1st attempt fails at t=1000
    expect(t.statuses.at(-1)).toBe('retrying');
    expect(calls).toBe(1);
    t.saver.schedule(mapWith('ab')); // edit at t=1000, during 2s backoff
    await vi.advanceTimersByTimeAsync(500); // t=1500, not enough for 1s debounce
    expect(calls).toBe(1); // no save yet
    await vi.advanceTimersByTimeAsync(500); // t=2000, still not enough for 2s backoff
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1000); // t=3000, 2s backoff from t=1000 complete
    expect(calls).toBe(2); // now it saves
    expect(vi.mocked(t.deps.save).mock.calls[1]).toEqual([mapWith('ab'), '"e0"']);
  });

  it('retryNow saves at once when a retry is waiting out its backoff', async () => {
    let fail = true;
    const t = setup(async (map) => {
      if (fail) throw new ApiError(0, 'offline');
      return { map: { ...map, version: 2 }, etag: '"e2"' };
    });
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000); // first try fails; the next is 2 s away
    expect(t.statuses.at(-1)).toBe('retrying');
    expect(t.deps.save).toHaveBeenCalledTimes(1);
    fail = false;
    t.saver.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.deps.save).toHaveBeenCalledTimes(2);
    expect(t.statuses.at(-1)).toBe('saved');
  });

  it('retryNow does nothing unless a retry is waiting', async () => {
    const t = setup(ok(1));
    t.saver.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.deps.save).not.toHaveBeenCalled();
    t.saver.schedule(mapWith('a')); // pending: its own 1 s delay stays
    t.saver.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.deps.save).not.toHaveBeenCalled();
  });

  it('retryNow leaves a conflict alone', async () => {
    const t = setup(async () => {
      throw new ApiError(409, 'conflict');
    });
    t.saver.schedule(mapWith('a'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.statuses.at(-1)).toBe('conflict');
    t.saver.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.deps.save).toHaveBeenCalledTimes(1);
  });
});

describe('rebase(): the stored map was changed elsewhere', () => {
  it('saves the next change on the new version, and is refused while anything is unsaved', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const t = setup((map) => new Promise<Saved>((res) => (release = () => res({ map, etag: '"mine"' }))));
    expect([t.saver.rebase('"theirs"'), t.saver.currentEtag]).toEqual([true, '"theirs"']);
    t.saver.schedule(mapWith('a'));
    expect(t.saver.rebase('"later"')).toBe(false); // waiting
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.mocked(t.deps.save).mock.calls[0][1]).toBe('"theirs"');
    expect(t.saver.rebase('"later"')).toBe(false); // on its way
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.saver.currentEtag).toBe('"mine"');
    expect(t.saver.rebase('"later"')).toBe(true);
    vi.useRealTimers();
  });
});
