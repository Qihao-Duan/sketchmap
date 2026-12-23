import { describe, expect, it } from 'vitest';
import { answerUrl, clientId, readClientId, readConnectRequest, readRedirect, type ConnectRequest } from './connect';

const SITE = 'https://maps.test';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const LOCAL = 'http://127.0.0.1:1455/callback';

/** The address an app sends the browser to, with changes: null leaves a part out. */
function query(change: Record<string, string | null> = {}, name = 'Codex', redirects = [LOCAL]) {
  const all: Record<string, string | null> = {
    response_type: 'code', client_id: clientId(name, redirects), redirect_uri: redirects[0], code_challenge: CHALLENGE,
    code_challenge_method: 'S256', state: 'st&ate=1', resource: `${SITE}/mcp`, scope: 'maps', ...change,
  };
  return new URLSearchParams(Object.entries(all).filter((e): e is [string, string] => e[1] !== null));
}
const read = (change?: Record<string, string | null>, name?: string, redirects?: string[]) => readConnectRequest(query(change, name, redirects), SITE);

describe('where an app may be answered', () => {
  it('on this computer, over http, at any port and path', () => {
    for (const uri of [LOCAL, 'http://localhost:3118/callback', 'http://127.0.0.1/callback/x1?a=b', 'http://[::1]:9/']) expect(readRedirect(uri), uri).toEqual({ uri, host: new URL(uri).hostname, local: true });
  });

  it('or at Claude’s own callback, exactly', () => {
    for (const host of ['claude.ai', 'claude.com']) {
      const uri = `https://${host}/api/mcp/auth_callback`;
      expect(readRedirect(uri)).toEqual({ uri, host, local: false });
    }
  });

  it('and nowhere else', () => {
    const bad = [
      'https://evil.test/callback', 'https://claude.ai/', 'https://claude.ai/api/mcp/auth_callback?next=//evil.test', 'https://claude.ai/api/mcp/auth_callback/',
      'http://claude.ai/api/mcp/auth_callback', 'https://claude.ai.evil.test/api/mcp/auth_callback', 'https://claude.ai@evil.test/api/mcp/auth_callback', 'https://claude.ai:8443/api/mcp/auth_callback',
      'http://127.0.0.1@evil.test/', 'http://user:pw@127.0.0.1/', 'http://127.0.0.1.evil.test/', 'http://localhost.evil.test/', 'https://127.0.0.1/', 'http://127.0.0.1/#x', 'http://127.0.0.1/#', 'http://10.0.0.1/',
      'javascript:alert(1)', 'data:text/html,x', 'cursor://x/callback', '//evil.test', '/callback', '', ' http://127.0.0.1/', 'http://127.0.0.1/\n', `http://127.0.0.1/${'x'.repeat(400)}`,
    ];
    for (const uri of bad) expect(readRedirect(uri), uri).toBeNull();
    for (const uri of [undefined, null, 5, {}, ['http://127.0.0.1/']]) expect(readRedirect(uri)).toBeNull();
  });
});

describe('an app’s id', () => {
  it('holds its name and its addresses, so nothing about it needs storing', () => {
    expect(readClientId(clientId('Codex é 思维', [LOCAL, 'https://claude.ai/api/mcp/auth_callback']))).toEqual({ name: 'Codex é 思维', redirects: [LOCAL, 'https://claude.ai/api/mcp/auth_callback'] });
  });

  it('gives the name as one short plain line, whoever made the id', () => {
    expect(readClientId(clientId('  Cod\u202Eex\n\t\u200B CLI ', [LOCAL]))!.name).toBe('Cod ex CLI');
    expect(readClientId(clientId('x'.repeat(500), [LOCAL]))!.name).toHaveLength(60);
    expect(readClientId(clientId(`${'x'.repeat(59)}😀`, [LOCAL]))!.name).toBe('x'.repeat(59));
    expect(readClientId(clientId('\u3164\u2800\u115F\u1160\uFFA0', [LOCAL]))!.name).toBe('An app without a name'); // letters that show as nothing
    for (const blank of ['\uFE0F', '\u034F', '\u17B4', '\u{E0100}', '\u0301\u0301']) expect(readClientId(clientId(blank, [LOCAL]))!.name).toBe('An app without a name');
    for (const name of ['❤️', '名', 'ไทย', '5']) expect(readClientId(clientId(name, [LOCAL]))!.name).toBe(name);
    expect(readClientId(clientId(`Co${'\u0301'.repeat(40)}dex`, [LOCAL]))!.name).toBe('Co\u0301\u0301dex'); // marks piled up over the lines around
    expect(readClientId(clientId('\u0000', [LOCAL]))!.name).toBe('An app without a name');
  });

  it('is refused when it is damaged, or holds an address that is not allowed', () => {
    const raw = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(readClientId(raw(['Codex', LOCAL]))).toEqual({ name: 'Codex', redirects: [LOCAL] });
    for (const id of [null, '', 'x', '%%%', raw(null), raw({}), raw([]), raw(['Codex']), raw([5, LOCAL]), raw(['Codex', 5]), raw(['Codex', 'https://evil.test/']), raw(['Codex', LOCAL, 'https://evil.test/']), 'A'.repeat(3000)]) {
      expect(readClientId(id), String(id).slice(0, 40)).toBeNull();
    }
  });
});

describe('the request an app makes', () => {
  it('is read in full', () => {
    expect(read()).toEqual({ client: clientId('Codex', [LOCAL]), name: 'Codex', redirect: { uri: LOCAL, host: '127.0.0.1', local: true }, challenge: CHALLENGE, state: 'st&ate=1' });
    expect(read({ state: null, resource: null, scope: null })).toMatchObject({ name: 'Codex', state: null });
  });

  it('may name another port than the app registered with, on this computer only', () => {
    expect(read({ redirect_uri: 'http://127.0.0.1:9999/callback' })).toMatchObject({ redirect: { uri: 'http://127.0.0.1:9999/callback' } });
    expect(read({ redirect_uri: 'http://127.0.0.1:9999/callback' }, 'Claude Code', ['http://127.0.0.1/callback'])).toMatchObject({ name: 'Claude Code' });
    for (const uri of ['http://127.0.0.1:1455/other', 'http://localhost:1455/callback', 'http://127.0.0.1:1455/callback?x=1', 'https://claude.ai/api/mcp/auth_callback']) expect(read({ redirect_uri: uri }), uri).toHaveProperty('problem');
  });

  it('is refused, with a reason, when a part is missing or wrong', () => {
    const bad: Array<Record<string, string | null>> = [
      { client_id: null }, { client_id: 'nope' }, { redirect_uri: null }, { redirect_uri: 'https://evil.test/' }, { response_type: null }, { response_type: 'token' },
      { code_challenge: null }, { code_challenge: 'short' }, { code_challenge_method: null }, { code_challenge_method: 'plain' }, { state: 'x'.repeat(1001) },
      { resource: 'https://other.test/mcp' }, { resource: `${SITE}/api/maps` }, { resource: 'nonsense' },
    ];
    for (const change of bad) expect(read(change), JSON.stringify(change).slice(0, 60)).toEqual({ problem: expect.stringMatching(/\.$/) });
  });

  it('may name the site itself, or the connector with a closing slash', () => {
    for (const resource of [SITE, `${SITE}/`, `${SITE}/mcp/`]) expect(read({ resource })).toHaveProperty('name');
  });
});

describe('the answer', () => {
  const request = read({ redirect_uri: 'http://127.0.0.1:1455/callback/x?kept=1' }, 'Codex', ['http://127.0.0.1/callback/x?kept=1']) as ConnectRequest;

  it('goes to the app’s address with the code, its state and who answered', () => {
    const url = new URL(answerUrl(request, SITE, { code: 'a.b' }));
    expect(url.origin + url.pathname).toBe('http://127.0.0.1:1455/callback/x');
    expect(Object.fromEntries(url.searchParams)).toEqual({ kept: '1', code: 'a.b', state: 'st&ate=1', iss: SITE });
  });

  it('or says it was refused', () => {
    const url = new URL(answerUrl({ ...request, state: null }, SITE, { error: 'access_denied' }));
    expect(Object.fromEntries(url.searchParams)).toEqual({ kept: '1', error: 'access_denied', iss: SITE });
  });
});
