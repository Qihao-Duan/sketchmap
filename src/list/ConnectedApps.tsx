import { useCallback, useEffect, useState } from 'react';
import type { ApiClient, ConnectedApp } from '../api/client';

interface Props {
  api: Pick<ApiClient, 'listApps' | 'disconnectApp'>;
  onError(e: unknown): void;
}

const when = (iso: string) => new Date(iso).toLocaleString();

/** Under the map list: the AI apps that may use the maps, and how to connect one. */
export function ConnectedApps({ api, onError }: Props) {
  const [apps, setApps] = useState<ConnectedApp[]>([]);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(() => api.listApps().then(setApps, onError), [api, onError]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const disconnect = async (id: string) => {
    setBusy(true);
    try {
      await api.disconnectApp(id);
      setConfirmId(null);
      await refresh();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="apps">
      <h2>AI apps</h2>
      <p className="muted">To connect Claude, Codex or Gemini CLI, give it this address: <code>{location.origin}/mcp</code></p>
      {apps.length > 0 && (
        <ul className="maps">
          {apps.map((a) => (
            <li key={a.id}>
              <span className="title">{a.name}</span>
              <span className="muted">
                {a.where === 'claude.ai' || a.where === 'claude.com' ? `${a.where}, ` : ''}connected {when(a.madeAt)}, last used {new Date(a.usedAt).toLocaleDateString()}
              </span>
              {confirmId === a.id ? (
                <>
                  <span>End its access?</span>
                  <button type="button" className="danger" disabled={busy} onClick={() => void disconnect(a.id)}>Disconnect</button>
                  <button type="button" onClick={() => setConfirmId(null)}>Keep</button>
                </>
              ) : (
                <button type="button" onClick={() => setConfirmId(a.id)}>Disconnect…</button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
