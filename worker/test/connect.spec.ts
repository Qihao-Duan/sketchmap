import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../index';
import { seal, SESSION_COOKIE } from '../session';

const E = { ...(env as unknown as Env), MCP_KEY: undefined } as Env; // signing in needs no connector key
const OWNER = 'test-owner-key';
const SITE = 'https://maps.test';
const LOCAL = 'http://127.0.0.1:1455/callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'; // RFC 7636, appendix B
const DAY = 86_400_000;

const send = (path: string, init: RequestInit = {}, e: Env = E) => worker.fetch(new Request(`${SITE}${path}`, init), e);
const asOwner = (path: string, init: RequestInit = {}, e: Env = E) => send(path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${e.OWNER_KEY}` } }, e);
const register = (body: unknown, e?: Env) => send('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }, e);
async function newClient(name = 'Codex', redirects = [LOCAL]) {
  const res = await register({ client_name: name, redirect_uris: redirects });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}
const question = (client: string, change: Record<string, string> = {}) =>
  `?${new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: LOCAL, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's1', resource: `${SITE}/mcp`, ...change })}`;
const press = (query: string, e?: Env, init: RequestInit = {}) => asOwner('/api/connect', { method: 'POST', body: JSON.stringify({ query }), ...init }, e);
/** The owner allows the app; returns the one-time code. */
async function allow(client: string, change: Record<string, string> = {}, e?: Env) {
  const res = await press(question(client, change), e);
  expect(res.status).toBe(200);
  return new URL(((await res.json()) as { to: string }).to).searchParams.get('code')!;
}
const trade = (client: string, code: string, change: Record<string, string | null> = {}, e?: Env) => {
  const all: Record<string, string | null> = { grant_type: 'authorization_code', code, client_id: client, redirect_uri: LOCAL, code_verifier: VERIFIER, resource: `${SITE}/mcp`, ...change };
  return send('/oauth/token', { method: 'POST', body: new URLSearchParams(Object.entries(all).filter((x): x is [string, string] => x[1] !== null)) }, e);
};
const failure = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error];
/** The whole way in; returns the app's pass. */
async function connect(name = 'Codex', e?: Env) {
  const client = await newClient(name);
  const res = await trade(client, await allow(client, {}, e), {}, e);
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}
const mcp = (token: string | null, e?: Env, headers: Record<string, string> = {}) => send('/mcp', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
}, e);
const status = async (token: string | null, e?: Env) => { const res = await mcp(token, e); await res.text(); return res.status; };
interface Listed { id: string; name: string; where: string; madeAt: string; usedAt: string }
const apps = async (e?: Env) => (await (await asOwner('/api/connections', {}, e)).json()) as Listed[];
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const { key } of (await E.MAPS.list({ prefix: 'connections/' })).objects) await E.MAPS.delete(key);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('how an app finds the sign-in', () => {
  it('is told where to look when it is refused', async () => {
    const res = await mcp(null);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${SITE}/.well-known/oauth-protected-resource/mcp", scope="maps"`);
    expect((await mcp('nope')).headers.get('WWW-Authenticate')).toBe(`Bearer error="invalid_token", resource_metadata="${SITE}/.well-known/oauth-protected-resource/mcp", scope="maps"`);
  });

  it('finds the connector and its sign-in service described', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await send(path);
      expect([res.status, res.headers.get('Content-Type')]).toEqual([200, 'application/json; charset=utf-8']);
      expect(await res.json()).toEqual({ resource: `${SITE}/mcp`, authorization_servers: [SITE], scopes_supported: ['maps'], bearer_methods_supported: ['header'], resource_name: 'Sketchmap' });
    }
    expect(await (await send('/.well-known/oauth-authorization-server')).json()).toEqual({
      issuer: SITE,
      authorization_endpoint: `${SITE}/connect`,
      token_endpoint: `${SITE}/oauth/token`,
      registration_endpoint: `${SITE}/oauth/register`,
      scopes_supported: ['maps'],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it('gets 404, not the app’s page, at other such addresses', async () => {
    for (const path of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server/x', '/.well-known/x', '/oauth', '/oauth/authorize', '/oauth/token/x']) {
      const res = await send(path);
      expect([path, res.status, res.headers.get('Content-Type')]).toEqual([path, 404, 'application/json; charset=utf-8']);
    }
    for (const path of ['/oauth/token', '/oauth/register']) expect((await send(path)).status).toBe(405);
    expect((await send('/.well-known/oauth-protected-resource', { method: 'POST' })).status).toBe(405);
  });

  it('does not find it on a site without an owner key', async () => {
    const e = { ...E, OWNER_KEY: '' };
    for (const path of ['/mcp', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) expect([path, (await send(path, {}, e)).status]).toEqual([path, 404]);
    for (const path of ['/oauth/token', '/oauth/register']) expect([path, (await send(path, { method: 'POST' }, e)).status]).toEqual([path, 404]);
  });
});

describe('registering an app', () => {
  it('stores nothing, and gives the app an id without a secret', async () => {
    const res = await register({ client_name: 'Codex', redirect_uris: [LOCAL], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
    expect([res.status, res.headers.get('Cache-Control')]).toEqual([201, 'no-store']);
    expect(await res.json()).toEqual({
      client_id: expect.stringMatching(/^[\w-]+$/), client_id_issued_at: Math.floor(Date.now() / 1000), client_name: 'Codex', redirect_uris: [LOCAL],
      grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'maps',
    });
    expect((await E.MAPS.list({ prefix: 'connections/' })).objects).toEqual([]);
  });

  it('keeps the allowed ones of its addresses, and needs one', async () => {
    const mixed = await register({ redirect_uris: ['https://evil.test/cb', LOCAL] });
    expect(await mixed.json()).toMatchObject({ client_name: 'An app without a name', redirect_uris: [LOCAL] });
    for (const redirect_uris of [undefined, [], ['https://evil.test/cb'], 'x', [5]]) expect(await failure(await register({ redirect_uris }))).toEqual([400, 'invalid_redirect_uri']);
    expect(await failure(await register({ redirect_uris: Array.from({ length: 10 }, (_, i) => `http://127.0.0.1/${i}${'x'.repeat(200)}`) }))).toEqual([400, 'invalid_redirect_uri']);
    for (const body of ['', 'nope', 'null', '5', '[]']) expect(await failure(await register(body))).toEqual([400, 'invalid_client_metadata']);
    expect((await register({ redirect_uris: [LOCAL], software_statement: 'x'.repeat(30_000) })).status).toBe(413);
  });

  it('stops reading a body that is too long, also when its length is not given', async () => {
    for (const path of ['/oauth/register', '/oauth/token']) {
      let read = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (++read > 1000) c.close();
          else c.enqueue(new Uint8Array(10_000).fill(120));
        },
      });
      expect((await send(path, { method: 'POST', body })).status).toBe(413);
      expect(read).toBeLessThan(20);
    }
  });
});

describe('allowing an app', () => {
  it('lets it in with the pass it gets for its code, and shows it in the list', async () => {
    const client = await newClient();
    const res = await press(question(client));
    const to = new URL(((await res.json()) as { to: string }).to);
    expect(to.origin + to.pathname).toBe(LOCAL);
    expect(Object.fromEntries(to.searchParams)).toEqual({ code: expect.any(String), state: 's1', iss: SITE });
    expect(await apps()).toEqual([]); // the app has not come for its pass yet
    const traded = await trade(client, to.searchParams.get('code')!);
    expect([traded.status, traded.headers.get('Cache-Control')]).toEqual([200, 'no-store']);
    const pass = (await traded.json()) as { access_token: string };
    expect(pass).toEqual({ access_token: expect.stringMatching(/^sm_[\w-]{21}\.[\w-]{43}$/), token_type: 'Bearer', scope: 'maps' });
    expect(await status(pass.access_token)).toBe(200);
    expect(await apps()).toEqual([{ id: expect.stringMatching(/^[\w-]{21}$/), name: 'Codex', where: '127.0.0.1', madeAt: new Date().toISOString(), usedAt: new Date().toISOString() }]);
  });

  it('is the owner’s to do, and nobody else’s', async () => {
    const query = question(await newClient());
    const body = JSON.stringify({ query });
    const pass = await connect();
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: `Bearer ${pass}` }] as Array<Record<string, string>>) {
      expect((await send('/api/connect', { method: 'POST', body, headers })).status).toBe(401);
      expect((await send('/api/connections', { headers })).status).toBe(401);
      expect((await send(`/api/connections/${pass.slice(3, 24)}`, { method: 'DELETE', headers })).status).toBe(401);
      expect((await send('/api/maps', { headers })).status).toBe(401);
    }
    expect((await asOwner('/api/connect')).status).toBe(405);
    expect((await asOwner('/api/connections', { method: 'POST' })).status).toBe(405);
    expect((await asOwner('/api/connections/x/y')).status).toBe(404);
    expect(await status(pass)).toBe(200);
  });

  it('works with a Google session from this site’s own page only, and ends when the account leaves the list', async () => {
    const G: Env = { ...E, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', OWNER_EMAILS: 'me@example.com' };
    const cookie = await seal({ sub: '1', email: 'me@example.com', exp: Date.now() / 1000 + 999 }, OWNER, 'session');
    const client = await newClient();
    const body = JSON.stringify({ query: question(client) });
    const from = (origin: string) => send('/api/connect', { method: 'POST', body, headers: { Cookie: `${SESSION_COOKIE}=${cookie}`, Origin: origin } }, G);
    expect((await from('https://evil.test')).status).toBe(401);
    const res = await from(SITE);
    const code = new URL(((await res.json()) as { to: string }).to).searchParams.get('code')!;
    const { access_token } = (await (await trade(client, code, {}, G)).json()) as { access_token: string };
    expect(await status(access_token, G)).toBe(200);
    expect(await status(access_token, { ...G, OWNER_EMAILS: 'other@example.com' })).toBe(401);
    expect(await status(access_token, { ...G, GOOGLE_CLIENT_SECRET: undefined })).toBe(401);
  });

  it('is refused for a request that is not in order, and nothing is kept', async () => {
    const client = await newClient();
    for (const change of [{ redirect_uri: 'https://evil.test/' }, { code_challenge_method: 'plain' }, { resource: 'https://other.test/mcp' }, { client_id: 'x' }] as Array<Record<string, string>>) {
      expect((await press(question(client, change))).status).toBe(400);
    }
    for (const body of ['', 'null', '{}', '{"query":5}']) expect((await press('', undefined, { body })).status).toBe(400);
    expect((await E.MAPS.list({ prefix: 'connections/' })).objects).toEqual([]);
  });
});

describe('trading the code for a pass', () => {
  it('works once', async () => {
    const client = await newClient();
    const code = await allow(client);
    expect((await trade(client, code)).status).toBe(200);
    expect(await failure(await trade(client, code))).toEqual([400, 'invalid_grant']);
  });

  it('works once, also when two ask at the same moment', async () => {
    const client = await newClient();
    const code = await allow(client);
    const results = await Promise.all([1, 2, 3, 4].map(() => trade(client, code)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400, 400]);
    const pass = ((await results.find((r) => r.status === 200)!.json()) as { access_token: string }).access_token;
    expect(await status(pass)).toBe(200);
  });

  it('waits and tries again when the storage refuses a second write so soon after the first', async () => {
    const client = await newClient();
    const code = await allow(client);
    const real = E.MAPS.put.bind(E.MAPS);
    const put = vi.spyOn(E.MAPS, 'put').mockRejectedValueOnce(new Error('put: Reduce your concurrent request rate for the same object. (10058)')).mockImplementation(real as never);
    const res = await trade(client, code);
    expect([res.status, put.mock.calls.length]).toEqual([200, 2]);
    expect(await status(((await res.json()) as { access_token: string }).access_token)).toBe(200);
    put.mockRestore();
    expect(await failure(await trade(client, code))).toEqual([400, 'invalid_grant']);
  });

  it('still hands over the pass when the storage kept it but said it failed', async () => {
    const client = await newClient();
    const code = await allow(client);
    const real = E.MAPS.put.bind(E.MAPS);
    vi.spyOn(E.MAPS, 'put').mockImplementationOnce((async (key: string, ...rest: [never, never]) => { await real(key, ...rest); throw new Error('connection lost'); }) as never);
    const res = await trade(client, code);
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    expect(await status(((await res.json()) as { access_token: string }).access_token)).toBe(200);
  });

  it('needs the app that asked, its secret, and the same address', async () => {
    const client = await newClient();
    const other = await newClient('Other');
    const code = await allow(client);
    const [id, secret] = code.split('.');
    const bad: Array<[Record<string, string | null>, string]> = [
      [{ code_verifier: 'x'.repeat(43) }, 'invalid_grant'], [{ code_verifier: CHALLENGE }, 'invalid_grant'], [{ code_verifier: null }, 'invalid_request'], [{ code_verifier: 'short' }, 'invalid_request'],
      [{ client_id: other }, 'invalid_grant'], [{ client_id: null }, 'invalid_grant'], [{ redirect_uri: 'http://127.0.0.1:9/callback' }, 'invalid_grant'],
      [{ code: null }, 'invalid_request'], [{ code: 'x' }, 'invalid_grant'], [{ code: `${id}.${'A'.repeat(43)}` }, 'invalid_grant'], [{ code: `${'A'.repeat(21)}.${secret}` }, 'invalid_grant'], [{ code: `../maps/${id}.${secret}` }, 'invalid_grant'],
      [{ resource: 'https://other.test/mcp' }, 'invalid_target'], [{ grant_type: 'refresh_token' }, 'unsupported_grant_type'], [{ grant_type: null }, 'unsupported_grant_type'],
    ];
    for (const [change, error] of bad) expect([change, ...(await failure(await trade(client, code, change)))]).toEqual([change, 400, error]);
    expect((await trade(client, code, { redirect_uri: null, resource: null })).status).toBe(200); // newer apps leave the address out
  });

  it('must be done within ten minutes', async () => {
    const client = await newClient();
    const [soon, late] = [await allow(client), await allow(client)];
    later(9 * 60_000);
    expect((await trade(client, soon)).status).toBe(200);
    later(2 * 60_000);
    expect(await failure(await trade(client, late))).toEqual([400, 'invalid_grant']);
    expect(await apps()).toHaveLength(1);
    // What was never finished is cleared away the next time an app is allowed.
    await allow(client);
    expect((await E.MAPS.list({ prefix: 'connections/' })).objects).toHaveLength(2);
  });

  it('a code is no pass, and a pass is no code', async () => {
    const client = await newClient();
    const code = await allow(client);
    for (const token of [code, `sm_${code}`]) expect(await status(token)).toBe(401);
    const pass = ((await (await trade(client, code)).json()) as { access_token: string }).access_token;
    expect(await failure(await trade(client, pass.slice(3)))).toEqual([400, 'invalid_grant']);
  });
});

describe('storage that is not as it should be', () => {
  it('one unreadable connection blocks neither the list nor allowing an app, and opens nothing', async () => {
    const pass = await connect('Good');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = 'B'.repeat(21);
    for (const text of ['not json', 'null', '5', '{}', '{"usedAt":"x","pass":"y","name":"Bad"}']) {
      await E.MAPS.put(`connections/${bad}.json`, text);
      expect((await apps()).map((a) => a.name), text).toEqual(['Good']);
      await connect('Again');
      expect(await status(`sm_${bad}.${'A'.repeat(43)}`), text).toBe(401);
      for (const a of await apps()) if (a.name === 'Again') await asOwner(`/api/connections/${a.id}`, { method: 'DELETE' });
    }
    expect(errors).toHaveBeenCalled();
    expect(await status(pass)).toBe(200);
  });

  it('a pass whose last use can’t be read has run out', async () => {
    const pass = await connect();
    const [{ key }] = (await E.MAPS.list({ prefix: 'connections/' })).objects;
    const c = (await (await E.MAPS.get(key))!.json()) as object;
    await E.MAPS.put(key, JSON.stringify({ ...c, usedAt: 'x' }));
    expect(await status(pass)).toBe(401);
  });

  it('the list is shown when what ran out can’t be deleted', async () => {
    await connect('Old');
    later(91 * DAY);
    await connect('New');
    const old = await newClient();
    await allow(old);
    later(20 * 60_000);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(E.MAPS, 'delete').mockRejectedValue(new Error('storage is busy'));
    expect((await apps()).map((a) => a.name)).toEqual(['New']);
  });

  it('an app is still allowed when the clean-up fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(E.MAPS, 'list').mockRejectedValueOnce(new Error('storage is busy'));
    expect((await press(question(await newClient()))).status).toBe(200);
  });
});

describe('a pass', () => {
  it('is not in the storage: only a fingerprint that takes the owner key to make', async () => {
    const pass = await connect();
    const [{ key }] = (await E.MAPS.list({ prefix: 'connections/' })).objects;
    const text = await (await E.MAPS.get(key))!.text();
    const secret = pass.split('.')[1];
    expect(text).not.toContain(secret);
    const plain = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
    expect(text).not.toContain(btoa(String.fromCharCode(...new Uint8Array(plain))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
    const id = key.slice('connections/'.length, -'.json'.length);
    expect([(await send(`/img/${key}`)).status, (await send(`/api/maps/${id}`)).status, (await asOwner(`/api/connections/${id}`)).status]).toEqual([404, 404, 405]);
  });

  it('must be whole and right', async () => {
    const pass = await connect();
    const [head, secret] = pass.split('.');
    for (const token of [head, `${head}.`, `${head}.${'A'.repeat(43)}`, `sm_${'A'.repeat(21)}.${secret}`, pass.slice(3), `${pass}x`, `${pass} `.repeat(2)]) expect([token, await status(token)]).toEqual([token, 401]);
    expect((await mcp(null, undefined, { 'X-Api-Key': pass })).status).toBe(401);
  });

  it('ends at once when the owner disconnects the app; other apps stay', async () => {
    const [one, two] = [await connect('One'), await connect('Two')];
    const id = (await apps()).find((a) => a.name === 'One')!.id;
    expect((await asOwner(`/api/connections/${id}`, { method: 'DELETE' })).status).toBe(204);
    expect([await status(one), await status(two)]).toEqual([401, 200]);
    expect((await apps()).map((a) => a.name)).toEqual(['Two']);
    expect((await asOwner(`/api/connections/${id}`, { method: 'DELETE' })).status).toBe(204); // again: still gone
    expect((await asOwner('/api/connections/..%2Fmaps', { method: 'DELETE' })).status).toBe(404);
  });

  it('ends when the owner key is changed', async () => {
    const pass = await connect();
    expect(await status(pass, { ...E, OWNER_KEY: 'another-owner-key' })).toBe(401);
  });

  it('lasts while it is used, and ends after 90 days without', async () => {
    const pass = await connect();
    for (let i = 0; i < 3; i++) {
      later(80 * DAY);
      expect(await status(pass)).toBe(200);
    }
    expect((await apps())[0].usedAt).toBe(new Date().toISOString());
    later(91 * DAY);
    expect(await status(pass)).toBe(401);
    expect(await apps()).toEqual([]);
  });

  it('writes down its use at most once a day', async () => {
    const pass = await connect();
    const put = vi.spyOn(E.MAPS, 'put');
    later(DAY / 2);
    expect(await status(pass)).toBe(200);
    expect(put).not.toHaveBeenCalled();
    later(DAY);
    expect([await status(pass), await status(pass)]).toEqual([200, 200]);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('is not brought back by a use at the moment it is disconnected', async () => {
    const pass = await connect();
    later(2 * DAY);
    const real = E.MAPS.put.bind(E.MAPS);
    vi.spyOn(E.MAPS, 'put').mockImplementation((async (key: string, value: string, options: R2PutOptions) => {
      await E.MAPS.delete(key); // Disconnect lands between the reading and the writing
      return real(key, value, options);
    }) as never);
    await status(pass);
    vi.restoreAllMocks();
    expect(await status(pass)).toBe(401);
    expect((await E.MAPS.list({ prefix: 'connections/' })).objects).toEqual([]);
  });

  it('still opens the connector when its use can’t be written down', async () => {
    const pass = await connect();
    later(2 * DAY);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(E.MAPS, 'put').mockRejectedValue(new Error('storage is busy'));
    expect(await status(pass)).toBe(200);
    expect(spy).toHaveBeenCalled();
  });

  it('works beside the connector key, when one is set', async () => {
    const pass = await connect();
    const K = { ...E, MCP_KEY: 'test-connector-key-0123456789abcdef' };
    expect([await status(pass, K), await status(K.MCP_KEY, K), await status(K.MCP_KEY), await status(OWNER, K)]).toEqual([200, 200, 401, 401]);
  });
});
