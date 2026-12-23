// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectedApp } from '../api/client';
import { ConnectedApps } from './ConnectedApps';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
const codex: ConnectedApp = { id: 'a'.repeat(21), name: 'Codex', where: '127.0.0.1', madeAt: '2026-12-23T10:00:00.000Z', usedAt: '2026-12-24T10:00:00.000Z' };
const claude: ConnectedApp = { ...codex, id: 'b'.repeat(21), name: 'Claude', where: 'claude.ai' };

async function render(apps: ConnectedApp[], disconnect = async (_id: string) => {}) {
  let left = apps;
  const api = {
    listApps: vi.fn(async () => left),
    disconnectApp: vi.fn(async (id: string) => { await disconnect(id); left = left.filter((a) => a.id !== id); }),
  };
  const onError = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => createRoot(container).render(<ConnectedApps api={api} onError={onError} />));
  return { api, onError };
}
const rows = () => [...container.querySelectorAll('li')];
const click = (row: Element, text: string) => act(async () => { [...row.querySelectorAll('button')].find((b) => b.textContent === text)!.click(); });
afterEach(() => container.remove());

describe('ConnectedApps', () => {
  it('gives the address to connect an app with, also before there are any', async () => {
    await render([]);
    expect(container.querySelector('code')!.textContent).toBe(`${location.origin}/mcp`);
    expect(rows()).toHaveLength(0);
  });

  it('lists the apps, and disconnects one after asking', async () => {
    const { api } = await render([codex, claude]);
    expect(rows().map((r) => r.querySelector('.title')!.textContent)).toEqual(['Codex', 'Claude']);
    expect(rows()[1].textContent).toContain('claude.ai');
    expect(rows()[0].textContent).toContain(new Date(codex.madeAt).toLocaleString()); // with the time: two logins of one app are told apart
    await click(rows()[0], 'Disconnect…');
    expect(api.disconnectApp).not.toHaveBeenCalled();
    await click(rows()[0], 'Keep');
    await click(rows()[0], 'Disconnect…');
    await click(rows()[0], 'Disconnect');
    expect(api.disconnectApp.mock.calls).toEqual([[codex.id]]);
    expect(rows().map((r) => r.querySelector('.title')!.textContent)).toEqual(['Claude']);
  });

  it('takes one press: the button rests while the server is asked', async () => {
    let answer = () => {};
    const { api } = await render([codex], () => new Promise<void>((done) => { answer = done; }));
    await click(rows()[0], 'Disconnect…');
    await click(rows()[0], 'Disconnect');
    await click(rows()[0], 'Disconnect');
    expect(api.disconnectApp).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    expect(rows()).toHaveLength(0);
  });

  it('keeps the app in the list and reports it when disconnecting fails', async () => {
    const error = new Error('offline');
    const { onError } = await render([codex], async () => { throw error; });
    await click(rows()[0], 'Disconnect…');
    await click(rows()[0], 'Disconnect');
    expect(onError).toHaveBeenCalledWith(error);
    expect(rows()).toHaveLength(1);
  });
});
