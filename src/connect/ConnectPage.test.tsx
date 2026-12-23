// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clientId } from '../shared/connect';
import { ConnectPage } from './ConnectPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const LOCAL = 'http://127.0.0.1:1455/callback';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const TO = `${LOCAL}?code=the-code&state=s1`;
let container: HTMLDivElement;
let search: string;

const query = (change: Record<string, string> = {}, name = 'Codex', redirect = LOCAL) => `?${new URLSearchParams({
  response_type: 'code', client_id: clientId(name, [redirect]), redirect_uri: redirect, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 's1', ...change,
})}`;
async function render(at = query()) {
  search = at;
  history.replaceState(null, '', `/connect${at}`);
  const go = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => createRoot(container).render(<StrictMode><ConnectPage go={go} /></StrictMode>));
  await act(async () => {});
  return go;
}
const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text);
const click = async (text: string) => { await act(async () => { button(text)!.click(); }); await act(async () => {}); };

type Call = { url: string; method: string; auth: string | null; body: unknown };
function stubApi({ session = { signedIn: false, email: null, google: false } as object, allow = () => Response.json({ to: TO }) } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', auth: new Headers(init.headers).get('Authorization'), body: init.body ? JSON.parse(String(init.body)) : null });
    return url === '/api/session' ? Response.json(session) : allow();
  }));
  return calls;
}

beforeEach(() => localStorage.setItem('sketchmap:owner-key', 'k'));
afterEach(() => { container.remove(); localStorage.clear(); vi.unstubAllGlobals(); });

describe('ConnectPage', () => {
  it('says which app asks, what it may do and where the answer goes; asks nothing of the server yet', async () => {
    const calls = stubApi();
    const go = await render();
    expect(container.querySelector('h1')!.textContent).toBe('Let this app use your maps?');
    expect(container.querySelector('.app-name')!.textContent).toBe('Codex'); // on a line of its own: the app chose it
    expect(container.textContent).toContain('It can read all your maps');
    expect(container.textContent).toContain('It cannot delete a map');
    expect(container.textContent).toContain('an app on this computer (127.0.0.1)');
    expect(container.textContent).toContain('Only allow this if you have just started connecting an app yourself.');
    expect(document.title).toBe('Connect an app · Sketchmap');
    expect(calls).toEqual([]);
    expect(go).not.toHaveBeenCalled();
  });

  it('on Allow, sends what the page showed, with the owner key, and takes the answer to the app', async () => {
    const calls = stubApi();
    const go = await render();
    await click('Allow');
    expect(calls).toEqual([{ url: '/api/connect', method: 'POST', auth: 'Bearer k', body: { query: search } }]);
    expect(go.mock.calls).toEqual([[TO]]);
    expect(button('Allow')).toBeUndefined(); // one press, one connection
    expect(container.textContent).toContain('Going back to the app');
  });

  it('for an app on another computer, shows the address to paste there instead of going to it', async () => {
    stubApi();
    const go = await render();
    await act(async () => { container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    await click('Allow');
    expect(go).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input[readonly]')!.value).toBe(TO);
    expect(container.textContent).toContain('paste it into the terminal where you started connecting');
    expect(container.textContent).toContain('Send it to nobody');
    expect(container.textContent).not.toContain('Codex'); // the app's own words don't belong in this instruction
  });

  it('for an app on another computer, says no without going to an address that isn’t there', async () => {
    const calls = stubApi();
    const go = await render();
    await act(async () => { container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    await click('Don’t allow');
    expect([go.mock.calls, calls]).toEqual([[], []]);
    expect(container.textContent).toContain('Not allowed');
  });

  it('for Claude’s own service, names it and offers no such choice', async () => {
    stubApi();
    await render(query({}, 'Claude', CLAUDE));
    expect(container.textContent).toContain('The answer goes to claude.ai');
    expect(container.textContent).toContain('in your own Claude account');
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('on Don’t allow, tells the app so without asking the server', async () => {
    const calls = stubApi();
    const go = await render();
    await click('Don’t allow');
    expect(calls).toEqual([]);
    expect(go.mock.calls).toEqual([[`${LOCAL}?error=access_denied&state=s1&iss=${encodeURIComponent(location.origin)}`]]);
  });

  it('asks a browser that is not signed in for the owner key first, or for Google with the way back', async () => {
    localStorage.clear();
    stubApi({ session: { signedIn: false, email: null, google: true } });
    await render();
    expect(button('Allow')).toBeUndefined();
    expect(container.querySelector('a.google-button')!.getAttribute('href')).toBe(`/auth/google?next=${encodeURIComponent(`/connect${search}`)}`);
    const input = container.querySelector<HTMLInputElement>('#owner-key')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'typed');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Continue');
    expect(button('Allow')).toBeDefined();
  });

  it('with a Google session, says who allows it', async () => {
    localStorage.clear();
    stubApi({ session: { signedIn: true, email: 'me@example.com', google: true } });
    await render();
    expect(container.textContent).toContain('me@example.com');
    expect(button('Allow')).toBeDefined();
  });

  it('asks for the key again when the server refuses it', async () => {
    stubApi({ allow: () => Response.json({ error: 'Unauthorized' }, { status: 401 }) });
    const go = await render();
    await click('Allow');
    await act(async () => {});
    expect(container.textContent).toContain('That owner key was rejected');
    expect(go).not.toHaveBeenCalled();
  });

  it('says what went wrong, and can be tried again', async () => {
    let up = false;
    stubApi({ allow: () => (up ? Response.json({ to: TO }) : Response.json({ error: 'Internal error' }, { status: 500 })) });
    const go = await render();
    await click('Allow');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Internal error');
    up = true;
    await click('Allow');
    expect(go).toHaveBeenCalledWith(TO);
  });

  it('offers nothing to allow for a link that is not in order', async () => {
    stubApi();
    for (const at of ['', '?client_id=x', query({ redirect_uri: 'https://evil.test/' })]) {
      const go = await render(at);
      expect(container.querySelector('[role="alert"]')!.textContent).toMatch(/Go back to the app and connect again\.$/);
      expect(container.querySelectorAll('button')).toHaveLength(0);
      expect(go).not.toHaveBeenCalled();
      container.remove();
    }
  });
});
