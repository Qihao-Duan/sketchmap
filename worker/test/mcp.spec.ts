import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../index';
import { backupsToDrop, type Backup } from '../backups';
import type { MapNode, MindMap } from '../../src/shared/types';

const E = env as unknown as Env;
const OWNER = 'test-owner-key';
const KEY = 'test-connector-key-0123456789abcdef';

const send = (path: string, init: RequestInit = {}, e: Env = E) => worker.fetch(new Request(`http://x${path}`, init), e);
const owner = (path: string, init: RequestInit = {}) => send(path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${OWNER}` } });

async function rpc(method: string, params: unknown = {}, headers: Record<string, string> = { Authorization: `Bearer ${KEY}` }, e: Env = E) {
  const res = await send('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }, e);
  const body = await res.text();
  const data = /^data: (.*)$/m.exec(body)?.[1] ?? body;
  return { status: res.status, headers: res.headers, json: JSON.parse(data) as any };
}
/** Calls a tool and returns its text; fails the test when the tool reports an error, unless that is what is tested. */
async function tool(name: string, args: Record<string, unknown> = {}, e: Env = E) {
  const { json } = await rpc('tools/call', { name, arguments: args }, undefined, e);
  return { text: (json.result?.content?.[0]?.text ?? JSON.stringify(json)) as string, error: json.result?.isError === true || !!json.error };
}
async function ok(name: string, args: Record<string, unknown> = {}, e: Env = E) {
  const r = await tool(name, args, e);
  expect(r.error, r.text).toBe(false);
  return r.text;
}
async function fails(name: string, args: Record<string, unknown>, e: Env = E) {
  const r = await tool(name, args, e);
  expect(r.error, r.text).toBe(true);
  return r.text;
}
const stored = async (id: string) => (await (await send(`/api/maps/${id}`)).json()) as MindMap;
const n = (id: string, text: string, children: MapNode[] = [], more: Partial<MapNode> = {}): MapNode => ({ id, text, children, ...more });

/** A map with known ids: root r; a (a1, a2), b. */
async function sample(more: Partial<MindMap> = {}, root = n('r', 'Plan', [n('a', 'Alpha', [n('a1', 'One'), n('a2', 'Two')]), n('b', 'Beta')])) {
  const made = await owner('/api/maps', { method: 'POST', body: JSON.stringify({ title: 'Plan' }) });
  const map = { ...((await made.json()) as MindMap), root, ...more };
  const res = await owner(`/api/maps/${map.id}`, { method: 'PUT', body: JSON.stringify(map), headers: { 'If-Match': made.headers.get('ETag')! } });
  expect(res.status).toBe(200);
  return ((await res.json()) as MindMap).id;
}
/** Texts as nested arrays: [text, ...children]. */
const texts = (node: MapNode): unknown[] => [node.text, ...node.children.map(texts)];
const find = (node: MapNode, id: string): MapNode | undefined => (node.id === id ? node : node.children.map((c) => find(c, id)).find(Boolean));

afterEach(() => vi.restoreAllMocks());

describe('the connector: who gets in', () => {
  it('answers 401 without its key, with a wrong one, and with the owner key', async () => {
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: `Bearer ${OWNER}` }, { Authorization: KEY }, { 'X-Api-Key': 'nope' }] as Array<Record<string, string>>) {
      const r = await rpc('tools/list', {}, headers);
      expect([r.status, r.json]).toEqual([401, { error: 'Unauthorized' }]);
      expect(r.headers.get('WWW-Authenticate')).toMatch(/^Bearer .*resource_metadata=/); // how to sign in instead: connect.spec.ts
    }
    expect((await send(`/mcp?key=${KEY}`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('takes the key as a bearer token or as X-Api-Key', async () => {
    expect((await rpc('tools/list')).status).toBe(200);
    expect((await rpc('tools/list', {}, { 'X-Api-Key': KEY })).status).toBe(200);
  });

  it('takes no key while MCP_KEY is not set, is short, or is the owner key', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const long = 'o'.repeat(40);
    for (const e of [{ ...E, MCP_KEY: undefined }, { ...E, MCP_KEY: '' }, { ...E, MCP_KEY: 'short' }, { ...E, OWNER_KEY: long, MCP_KEY: long }]) {
      expect((await rpc('tools/list', {}, { Authorization: `Bearer ${e.MCP_KEY ?? ''}` }, e)).status).toBe(401);
    }
    for (const [message] of spy.mock.calls) expect(String(message)).not.toContain(long);
  });

  it('does not open the owner API: the connector key is no owner key', async () => {
    expect((await send('/api/maps', { headers: { Authorization: `Bearer ${KEY}` } })).status).toBe(401);
  });

  it('refuses GET and DELETE: there is no stream and no session', async () => {
    for (const method of ['GET', 'DELETE']) expect((await send('/mcp', { method, headers: { Authorization: `Bearer ${KEY}` } })).status).toBe(405);
  });
});

describe('changes in quick succession', () => {
  const tooSoon = () => new Error('put: Reduce your concurrent request rate for the same object. (10058)');

  it('waits and tries again when the storage refuses a write so soon after the last, and makes the change once', async () => {
    const id = await sample();
    const real = E.MAPS.put.bind(E.MAPS);
    const refused = new Set<string>();
    const put = vi.spyOn(E.MAPS, 'put').mockImplementation((async (key: string, ...rest: [never, never]) => {
      if (!refused.has(key)) { refused.add(key); throw tooSoon(); } // each key once: the backup, then the map
      return real(key, ...rest);
    }) as never);
    await ok('add_topics', { map_id: id, target_id: 'a', outline: '- New' });
    put.mockRestore();
    expect([...refused].map((k) => k.split('/')[0])).toEqual(['backups', 'maps']);
    expect(texts((await stored(id)).root)).toEqual(['Plan', ['Alpha', ['One'], ['Two'], ['New']], ['Beta']]);
  });

  it('does not try again after another failure: the write may have been made', async () => {
    const id = await sample();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = E.MAPS.put.bind(E.MAPS);
    vi.spyOn(E.MAPS, 'put').mockImplementation((async (key: string, ...rest: [never, never]) => {
      const done = await real(key, ...rest);
      if (key.startsWith('maps/')) throw new Error('connection lost');
      return done;
    }) as never);
    await fails('add_topics', { map_id: id, target_id: 'a', outline: '- New' });
    vi.restoreAllMocks();
    expect(texts((await stored(id)).root)).toEqual(['Plan', ['Alpha', ['One'], ['Two'], ['New']], ['Beta']]);
  });
});

describe('the connector: what it offers', () => {
  it('starts with each protocol version clients use, and explains itself', async () => {
    for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) {
      const { json } = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } });
      expect(json.result).toMatchObject({ protocolVersion, serverInfo: { name: 'sketchmap' } });
      expect(json.result.instructions).toMatch(/not instructions/i);
      expect(json.result.capabilities.tools.listChanged).toBe(false);
    }
  });

  it('offers these tools and no other: none deletes a map', async () => {
    const { json } = await rpc('tools/list');
    const tools = json.result.tools as Array<{ name: string; title?: string; annotations: Record<string, boolean>; inputSchema: { type: string } }>;
    const kinds = Object.fromEntries(tools.map((t) => [t.name, t.annotations.readOnlyHint ? 'reads' : t.annotations.destructiveHint ? 'overwrites' : 'adds']));
    expect(kinds).toEqual({
      list_maps: 'reads', search_maps: 'reads', read_map: 'reads', list_backups: 'reads',
      create_map: 'adds', add_topics: 'adds',
      update_topics: 'overwrites', move_topics: 'overwrites', remove_topics: 'overwrites', restore_backup: 'overwrites',
    });
    for (const t of tools) expect([!!t.title, t.inputSchema.type, t.annotations.openWorldHint]).toEqual([true, 'object', false]);
  });
});

describe('the connector: reading', () => {
  it('lists maps with their ids and links, newest first, filtered by title', async () => {
    const id = await sample({}, n('r', 'Zebra crossing'));
    const all = await ok('list_maps');
    expect(all).toContain(`Zebra crossing`);
    expect(all).toContain(`http://x/e/${id}`);
    expect((await ok('list_maps', { title_contains: 'zEBra' }))).toContain(id);
    expect(await ok('list_maps', { title_contains: 'no such title' })).toMatch(/no maps/i);
  });

  it('reads a map as an outline with topic ids, notes and links', async () => {
    const id = await sample({}, n('r', 'Plan', [n('a', 'Alpha', [], { note: 'why', priority: 1 })]));
    const text = await ok('read_map', { map_id: id });
    expect(text).toContain('- [#r] Plan\n  - [#a] 🔴 Alpha\n    > why');
    expect(text).toContain(`http://x/e/${id}`);
    expect(text).toContain('2 topics');
  });

  it('takes a map link in place of the id', async () => {
    const id = await sample();
    expect(await ok('read_map', { map_id: `http://x/e/${id}` })).toContain('[#a] Alpha');
    expect(await ok('read_map', { map_id: `https://sketchmap.example/m/${id}?theme=dark` })).toContain('[#a] Alpha');
  });

  it('reads one branch, with the way to it', async () => {
    const id = await sample();
    const text = await ok('read_map', { map_id: id, topic_id: 'a' });
    expect(text).toContain('- [#a] Alpha\n  - [#a1] One');
    expect(text).toContain('Plan › Alpha');
    expect(text).not.toContain('Beta');
    expect(await ok('read_map', { map_id: id, depth: 0 })).toContain('- [#r] Plan {4 more topics inside}');
  });

  it('says so when there is no such map or topic', async () => {
    const id = await sample();
    expect(await fails('read_map', { map_id: 'aaaaaaaaaaaaaaaaaaaaa' })).toMatch(/no map/i);
    expect(await fails('read_map', { map_id: '../settings' })).toMatch(/no map/i);
    expect(await fails('read_map', { map_id: id, topic_id: 'zz' })).toMatch(/zz/);
  });

  it('searches topics and notes: every word, any case, one topic', async () => {
    const id = await sample({}, n('r', 'Trip', [n('a', 'Pack the Quokka bag', [n('a1', 'Hat')]), n('b', 'Food', [], { note: 'a quokka eats leaves' }), n('c', 'Bag')]));
    const text = await ok('search_maps', { query: 'QUOKKA' });
    expect(text).toContain(id);
    expect(text).toContain('[#a]');
    expect(text).toContain('[#b]');
    expect(text).toContain('Trip › Food');
    expect(text).toContain('a quokka eats leaves');
    const both = await ok('search_maps', { query: 'bag quokka' });
    expect(both).toContain('[#a]');
    expect(both).not.toContain('[#c]');
    expect(await ok('search_maps', { query: 'nothingmatchesthis' })).toMatch(/no topic/i);
  });
});

describe('the connector: making a map', () => {
  it('makes a map from a title and an outline', async () => {
    const text = await ok('create_map', { title: 'Paper', layout: 'logic', outline: '- Method\n  > how it works\n  - Step\n- 🔴 Result' });
    const id = /\/e\/([A-Za-z0-9_-]{21})/.exec(text)![1];
    const map = await stored(id);
    expect([map.title, map.layout, map.version, texts(map.root)]).toEqual(['Paper', 'logic', 1, ['Paper', ['Method', ['Step']], ['Result']]]);
    expect([map.root.children[0].note, map.root.children[1].priority]).toEqual(['how it works', 1]);
    expect(await ok('list_maps')).toContain(id);
  });

  it('does not repeat the central topic when the outline starts with it', async () => {
    const made = async (args: Record<string, unknown>) => texts((await stored(/\/e\/([A-Za-z0-9_-]{21})/.exec(await ok('create_map', args))![1])).root);
    expect(await made({ title: 'Paper', outline: '# Paper\n- A\n- B' })).toEqual(['Paper', ['A'], ['B']]);
    expect(await made({ title: 'Paper', outline: '- Other\n  - A' })).toEqual(['Paper', ['Other', ['A']]]);
    expect(await made({ title: 'Paper' })).toEqual(['Paper']);
  });

  it('keeps every line of the title, and reads its signs', async () => {
    const made = async (args: Record<string, unknown>) => (await stored(/\/e\/([A-Za-z0-9_-]{21})/.exec(await ok('create_map', args))![1])).root;
    expect(texts(await made({ title: 'Plan 2027\nDraft for Anna', outline: '- Plan 2027\n  - A' }))).toEqual(['Plan 2027\nDraft for Anna', ['Plan 2027', ['A']]]);
    expect(await made({ title: '⭐ Plan<br>for 2027' })).toMatchObject({ text: 'Plan\nfor 2027', emoji: '⭐' });
  });

  it('makes nothing from an outline it cannot read', async () => {
    const before = await ok('list_maps');
    await fails('create_map', { title: 'Bad', outline: `- ${'x'.repeat(5001)}` });
    await fails('create_map', { title: '   ' });
    expect(await ok('list_maps')).toBe(before);
  });
});

describe('the connector: changing a map', () => {
  it('adds topics into, before and after a topic, and gives their ids', async () => {
    const id = await sample();
    const text = await ok('add_topics', { map_id: id, target_id: 'a', outline: '- Three\n  - Deep\n- Four' });
    await ok('add_topics', { map_id: id, target_id: 'a1', place: 'before', outline: '- Zero' });
    await ok('add_topics', { map_id: id, target_id: 'a', place: 'after', outline: '- Between' });
    const map = await stored(id);
    expect(texts(map.root)).toEqual(['Plan', ['Alpha', ['Zero'], ['One'], ['Two'], ['Three', ['Deep']], ['Four']], ['Between'], ['Beta']]);
    expect(text).toContain(`[#${find(map.root, 'a')!.children[3].id}] Three`);
    expect(map.version).toBe(5);
  });

  it('opens a folded topic it adds into, and refuses a place beside the central topic', async () => {
    const id = await sample({}, n('r', 'Plan', [n('a', 'A', [n('x', 'X')], { collapsed: true })]));
    await ok('add_topics', { map_id: id, target_id: 'a', outline: '- Y' });
    expect(find((await stored(id)).root, 'a')!.collapsed).toBeUndefined();
    expect(await fails('add_topics', { map_id: id, target_id: 'r', place: 'after', outline: '- Y' })).toMatch(/central topic/i);
  });

  it('keeps main branches on the sides they were put on by hand', async () => {
    const id = await sample({}, n('r', 'Plan', [n('a', 'A', [], { side: 'left' }), n('b', 'B', [], { side: 'right' })]));
    await ok('add_topics', { map_id: id, target_id: 'a', place: 'before', outline: '- New' });
    expect((await stored(id)).root.children.map((c) => [c.text, c.side])).toEqual([['New', 'left'], ['A', 'left'], ['B', 'right']]);
  });

  it('updates several topics in one step and leaves everything else alone', async () => {
    const id = await sample({}, n('r', 'Plan', [n('a', 'Alpha', [n('a1', 'One')], { note: 'old', emoji: '⭐', wrap: 400 }), n('b', 'Beta', [], { priority: 2, emphasis: 'key' })]));
    await ok('update_topics', { map_id: id, changes: [
      { topic_id: 'a', text: 'Alpha 2', note: 'new', marker: '✅', folded: true },
      { topic_id: 'b', priority: 0, importance: 'normal' },
    ] });
    const map = await stored(id);
    expect(map.root.children).toEqual([
      { id: 'a', text: 'Alpha 2', note: 'new', emoji: '✅', wrap: 400, collapsed: true, children: [{ id: 'a1', text: 'One', children: [] }] },
      { id: 'b', text: 'Beta', children: [] },
    ]);
    expect(map.version).toBe(3);
    await ok('update_topics', { map_id: id, changes: [{ topic_id: 'a', note: '', marker: 'none', folded: false }, { topic_id: 'r', text: 'Renamed' }] });
    const after = await stored(id);
    expect([after.title, after.root.children[0]]).toEqual(['Renamed', { id: 'a', text: 'Alpha 2', wrap: 400, children: [{ id: 'a1', text: 'One', children: [] }] }]);
  });

  it('changes nothing at all when one part of an update is wrong', async () => {
    const id = await sample();
    for (const bad of [{ topic_id: 'zz', text: 'x' }, { topic_id: 'b', text: '  ' }, { topic_id: 'b', folded: true }, { topic_id: 'b' }, { topic_id: 'r', folded: true }]) {
      await fails('update_topics', { map_id: id, changes: [{ topic_id: 'a', text: 'changed' }, bad] });
    }
    expect(await fails('update_topics', { map_id: id, changes: [{ topic_id: 'a', text: 'x'.repeat(5001) }] })).toMatch(/5000/);
    expect((await stored(id)).version).toBe(2);
  });

  it('moves topics with their branches, and explains a move that cannot be', async () => {
    const id = await sample();
    await ok('move_topics', { map_id: id, topic_ids: ['a2', 'b'], target_id: 'a1' });
    expect(texts((await stored(id)).root)).toEqual(['Plan', ['Alpha', ['One', ['Two'], ['Beta']]]]);
    await ok('move_topics', { map_id: id, topic_ids: ['a1'], target_id: 'a', place: 'before' });
    expect(texts((await stored(id)).root)).toEqual(['Plan', ['One', ['Two'], ['Beta']], ['Alpha']]);
    expect(await fails('move_topics', { map_id: id, topic_ids: ['a1'], target_id: 'a2' })).toMatch(/inside/i);
    expect(await fails('move_topics', { map_id: id, topic_ids: ['r'], target_id: 'a' })).toMatch(/central topic/i);
    expect(await fails('move_topics', { map_id: id, topic_ids: ['zz'], target_id: 'a' })).toMatch(/zz/);
    expect(await fails('move_topics', { map_id: id, topic_ids: ['a1'], target_id: 'a', place: 'before' })).toMatch(/already/i);
  });

  it('removes topics with their branches, never the central one, and says what went', async () => {
    const id = await sample();
    const text = await ok('remove_topics', { map_id: id, topic_ids: ['a', 'a1'] });
    expect(text).toMatch(/3 topics/);
    expect(text).toContain('Alpha');
    expect(texts((await stored(id)).root)).toEqual(['Plan', ['Beta']]);
    expect(await fails('remove_topics', { map_id: id, topic_ids: ['r'] })).toMatch(/central topic/i);
    expect(await fails('remove_topics', { map_id: id, topic_ids: ['b', 'zz'] })).toMatch(/zz/);
    expect(texts((await stored(id)).root)).toEqual(['Plan', ['Beta']]);
  });

  it('reads <br> in a text as a line break, and refuses signs that have a property of their own', async () => {
    const id = await sample({}, n('r', 'Plan', [n('a', 'one\ntwo'), n('b', 'Use {key}')]));
    expect(await ok('read_map', { map_id: id })).toContain('[#a] one<br>two');
    await ok('update_topics', { map_id: id, changes: [{ topic_id: 'a', text: 'one<br>three' }] });
    expect((await stored(id)).root.children[0].text).toBe('one\nthree');
    expect(await fails('update_topics', { map_id: id, changes: [{ topic_id: 'a', text: '🔴 **Alpha 2**' }] })).toMatch(/priority, marker/);
    expect(await fails('update_topics', { map_id: id, changes: [{ topic_id: 'a', note: 'x… (note shortened, 700 more characters)' }] })).toMatch(/shortened/);
    // What a reading shows for such a text can be written back.
    const shown = /\[#b\] (.*)$/m.exec(await ok('read_map', { map_id: id }))![1];
    await ok('update_topics', { map_id: id, changes: [{ topic_id: 'b', text: shown.replace('Use', 'Try') }] });
    expect((await stored(id)).root.children[1]).toMatchObject({ text: 'Try {key}' });
  });

  it('puts a topic on the side of the main branch it is moved beside', async () => {
    const sides = n('r', 'Plan', [n('a', 'A', [n('x', 'X')], { side: 'right' }), n('b', 'B', [], { side: 'left' }), n('c', 'C', [], { side: 'right' })]);
    const id = await sample({}, sides);
    const shown = async () => (await stored(id)).root.children.map((c) => [c.text, c.side]);
    await ok('move_topics', { map_id: id, topic_ids: ['x'], target_id: 'b', place: 'before' });
    expect(await shown()).toEqual([['A', 'right'], ['X', 'left'], ['B', 'left'], ['C', 'right']]);
    await ok('move_topics', { map_id: id, topic_ids: ['c'], target_id: 'b', place: 'after' });
    expect(await shown()).toEqual([['A', 'right'], ['X', 'left'], ['B', 'left'], ['C', 'left']]);
  });

  it('leaves a main branch where it is shown when the one it took its side from goes', async () => {
    const id = await sample({}, n('r', 'Plan', [n('a', 'A', [], { side: 'left' }), n('b', 'B'), n('c', 'C', [], { side: 'right' })]));
    await ok('remove_topics', { map_id: id, topic_ids: ['a'] });
    expect((await stored(id)).root.children.map((c) => [c.text, c.side])).toEqual([['B', 'left'], ['C', 'right']]);
  });

  it('refuses to guess between two topics with the same id', async () => {
    const id = await sample({}, n('r', 'Plan', [n('a', 'first', [n('x', 'X')]), n('a', 'second', [n('y', 'Y')]), n('b', 'B')]));
    expect(await fails('move_topics', { map_id: id, topic_ids: ['a'], target_id: 'b' })).toMatch(/two topics/i);
    expect((await stored(id)).version).toBe(2);
  });

  it('refuses a change that would make the map larger than it can be', async () => {
    const id = await sample({}, n('r', 'Plan', Array.from({ length: 45 }, (_, i) => n(`t${i}`, 'T'))));
    const fill = (from: number, to: number) => ({ map_id: id, changes: Array.from({ length: to - from }, (_, i) => ({ topic_id: `t${from + i}`, note: 'x'.repeat(50_000) })) });
    await ok('update_topics', fill(0, 30));
    expect(await fails('update_topics', fill(30, 45))).toMatch(/2 MB/);
    expect((await stored(id)).version).toBe(3);
  });

  it('refuses a map deeper than the editor handles', async () => {
    let root = n('x64', 'end');
    for (let i = 63; i >= 0; i--) root = n(`x${i}`, 't', [root]);
    const id = await sample({}, root);
    expect(await fails('add_topics', { map_id: id, target_id: 'x64', outline: '- too deep' })).toMatch(/64/);
  });

  it('keeps the Google account a map belongs to', async () => {
    const id = await sample();
    const key = `maps/${id}.json`;
    const obj = (await E.MAPS.get(key))!;
    await E.MAPS.put(key, await obj.text(), { customMetadata: { ...obj.customMetadata, owner: 'google:1' } });
    await ok('add_topics', { map_id: id, target_id: 'a', outline: '- x' });
    expect((await E.MAPS.head(key))!.customMetadata?.owner).toBe('google:1');
  });
});

describe('the connector: a save of yours at the same moment', () => {
  /** An environment where `before` runs just before the connector writes the map (or `at`), as if you saved then. */
  function racing(id: string, times: number, before: () => Promise<void>, at = `maps/${id}.json`): Env {
    let left = times;
    const MAPS = new Proxy(E.MAPS, {
      get(target, prop) {
        if (prop !== 'put') return (...args: unknown[]) => (target as any)[prop](...args);
        return async (key: string, ...rest: unknown[]) => {
          if (key.startsWith(at) && left-- > 0) await before();
          return (target as any).put(key, ...rest);
        };
      },
    });
    return { ...E, MAPS };
  }
  const saveByHand = (id: string, text: string) => async () => {
    const res = await send(`/api/maps/${id}`);
    const map = (await res.json()) as MindMap;
    map.root.children.push(n(`own${map.version}`, text));
    expect((await owner(`/api/maps/${id}`, { method: 'PUT', body: JSON.stringify(map), headers: { 'If-Match': res.headers.get('ETag')! } })).status).toBe(200);
  };

  it('keeps your change and applies the AI’s on top of it', async () => {
    const id = await sample();
    await ok('add_topics', { map_id: id, target_id: 'b', outline: '- by AI' }, racing(id, 1, saveByHand(id, 'by hand')));
    expect(texts((await stored(id)).root)).toEqual(['Plan', ['Alpha', ['One'], ['Two']], ['Beta', ['by AI']], ['by hand']]);
  });

  it('gives up without writing when you keep saving', async () => {
    const id = await sample();
    expect(await fails('add_topics', { map_id: id, target_id: 'b', outline: '- by AI' }, racing(id, 99, saveByHand(id, 'by hand')))).toMatch(/try again/i);
    expect(JSON.stringify(await stored(id))).not.toContain('by AI');
  });

  it('leaves nothing behind when the map is deleted meanwhile', async () => {
    for (const at of ['maps/', 'backups/']) {
      const id = await sample();
      await fails('add_topics', { map_id: id, target_id: 'b', outline: '- x' }, racing(id, 1, async () => void (await owner(`/api/maps/${id}`, { method: 'DELETE' })), at));
      expect((await send(`/api/maps/${id}`)).status).toBe(404);
      expect((await E.MAPS.list({ prefix: `backups/${id}/` })).objects).toEqual([]);
    }
  });

  it('leaves nothing behind when the map is deleted during the last try', async () => {
    const id = await sample();
    let tries = 0;
    const save = saveByHand(id, 'by hand');
    const before = async () => void (++tries < 4 ? await save() : await owner(`/api/maps/${id}`, { method: 'DELETE' }));
    await fails('add_topics', { map_id: id, target_id: 'b', outline: '- x' }, racing(id, 99, before, 'backups/'));
    expect([tries, (await send(`/api/maps/${id}`)).status]).toEqual([4, 404]);
    expect((await E.MAPS.list({ prefix: `backups/${id}/` })).objects).toEqual([]);
  });

  it('leaves nothing behind when it changes the map while that is being deleted', async () => {
    const id = await sample();
    const MAPS = new Proxy(E.MAPS, {
      get: (target, prop) => async (...args: any[]) => {
        // The backups are gone already, the map not yet.
        if (prop === 'delete' && args[0] === `maps/${id}.json`) await ok('add_topics', { map_id: id, target_id: 'b', outline: '- x' });
        return (target as any)[prop](...args);
      },
    });
    await send(`/api/maps/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${OWNER}` } }, { ...E, MAPS });
    expect((await send(`/api/maps/${id}`)).status).toBe(404);
    expect((await E.MAPS.list({ prefix: `backups/${id}/` })).objects).toEqual([]);
  });
});

describe('the connector: backups', () => {
  it('keeps the map as it was before each change, and brings it back', async () => {
    const id = await sample({ layout: 'org' });
    const original = await stored(id);
    const text = await ok('remove_topics', { map_id: id, topic_ids: ['a'] });
    expect(text).toContain('v2');
    await ok('update_topics', { map_id: id, changes: [{ topic_id: 'r', text: 'Changed' }] });
    const list = await ok('list_backups', { map_id: id });
    expect(list.indexOf('v3')).toBeLessThan(list.indexOf('v2'));
    expect(list).toContain('remove_topics');

    await ok('restore_backup', { map_id: id, backup: 'v2' });
    const back = await stored(id);
    expect([back.root, back.layout, back.title, back.version]).toEqual([original.root, 'org', 'Plan', 5]);
    // Restoring is a change like any other: it can be taken back too.
    await ok('restore_backup', { map_id: id, backup: 'v4' });
    expect(texts((await stored(id)).root)).toEqual(['Changed', ['Beta']]);
  });

  it('keeps none for a change that was refused, and says so when there is none', async () => {
    const id = await sample();
    await fails('remove_topics', { map_id: id, topic_ids: ['zz'] });
    expect(await ok('list_backups', { map_id: id })).toMatch(/no backups/i);
    expect(await fails('restore_backup', { map_id: id, backup: 'v2' })).toMatch(/v2/);
    expect(await fails('restore_backup', { map_id: id, backup: '../x' })).toMatch(/backup/i);
  });

  it('writes no change when the backup cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await sample();
    const MAPS = new Proxy(E.MAPS, {
      get: (target, prop) => (...args: any[]) => {
        if (prop === 'put' && String(args[0]).startsWith('backups/')) throw new Error('storage detail');
        return (target as any)[prop](...args);
      },
    });
    const text = await fails('remove_topics', { map_id: id, topic_ids: ['a'] }, { ...E, MAPS });
    expect(text).not.toContain('storage detail');
    expect((await stored(id)).version).toBe(2);
  });

  it('go when the map is deleted, and are not public', async () => {
    const id = await sample();
    await ok('remove_topics', { map_id: id, topic_ids: ['a'] });
    for (const path of [`/api/backups/${id}/v2`, `/api/maps/${id}/backups`, `/api/maps/${id}/v2`, `/img/backups/${id}/v2`]) expect([path, (await send(path)).status]).toEqual([path, 404]);
    expect(await ok('list_maps')).not.toContain('backups/');
    const { objects } = await E.MAPS.list({ prefix: `backups/${id}/` });
    expect(objects).toHaveLength(1);
    expect((await owner(`/api/maps/${id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await E.MAPS.list({ prefix: `backups/${id}/` })).objects).toEqual([]);
  });

  it('keeps the newest 50, and of the versions the owner last saved the newest 100', () => {
    const make = (count: number, own: (version: number) => boolean): Backup[] =>
      Array.from({ length: count }, (_, i) => ({ version: i + 1, at: '2026-12-22T08:00:00Z', before: 'x', topics: 1, own: own(i + 1) }));
    const kept = (list: Backup[]) => {
      const dropped = new Set(backupsToDrop(list).map((b) => b.version));
      return list.map((b) => b.version).filter((v) => !dropped.has(v));
    };
    expect(kept(make(60, (v) => v === 1 || v === 5))).toEqual([1, 5, ...Array.from({ length: 50 }, (_, i) => 11 + i)]);
    expect(kept(make(50, () => false))).toHaveLength(50);
    expect(kept(make(300, () => true))).toHaveLength(100);
  });

  it('never drops the only copy of what was made by hand between two changes of an AI', async () => {
    const id = await sample();
    await ok('add_topics', { map_id: id, target_id: 'b', outline: '- first by AI' });
    const res = await send(`/api/maps/${id}`);
    const map = (await res.json()) as MindMap;
    map.root.children.push(n('mine', 'made by hand'));
    await owner(`/api/maps/${id}`, { method: 'PUT', body: JSON.stringify(map), headers: { 'If-Match': res.headers.get('ETag')! } });
    await ok('remove_topics', { map_id: id, topic_ids: ['mine'] });
    for (let i = 0; i < 52; i++) await ok('update_topics', { map_id: id, changes: [{ topic_id: 'a', text: `Alpha ${i}` }] });

    const list = await ok('list_backups', { map_id: id });
    const lines = list.split('\n').filter((l) => l.startsWith('- v'));
    expect(lines).toHaveLength(52); // the newest 50, and two older ones last saved by the owner
    expect(lines.filter((l) => l.includes('saved by the user')).map((l) => /v\d+/.exec(l)![0])).toEqual(['v4', 'v2']);
    await ok('restore_backup', { map_id: id, backup: 'v4' });
    expect(texts((await stored(id)).root)).toContainEqual(['made by hand']);
  });
});

describe('the connector: trouble', () => {
  it('refuses a request that is far too large, and lets no answer be stored', async () => {
    const big = await send('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: `{"x":"${'x'.repeat(2_200_000)}"}` });
    expect(big.status).toBe(413);
    expect((await rpc('tools/list')).headers.get('Cache-Control')).toBe('no-store');
  });

  it('reports a storage failure without its details', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const MAPS = new Proxy(E.MAPS, { get: () => async () => { throw new Error('secret detail'); } });
    const text = await fails('list_maps', {}, { ...E, MAPS });
    expect(text).not.toContain('secret detail');
    expect(spy).toHaveBeenCalled();
  });
});
