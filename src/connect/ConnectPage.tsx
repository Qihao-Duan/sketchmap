import { useEffect, useMemo, useState } from 'react';
import { ApiError, createApi } from '../api/client';
import { getOwnerKey } from '../auth/ownerKey';
import { SignIn } from '../auth/SignIn';
import { useAccess } from '../auth/useAccess';
import { answerUrl, readConnectRequest, type ConnectRequest } from '../shared/connect';

/** `/connect?…`: an AI app sends the browser here to be let in to the maps (worker/connect.ts has the whole way). */
export function ConnectPage({ go = (url: string) => location.assign(url) }: { go?: (url: string) => void }) {
  const [{ query, asked }] = useState(() => ({ query: location.search, asked: readConnectRequest(new URLSearchParams(location.search), location.origin) }));
  useEffect(() => {
    document.title = 'Connect an app · Sketchmap';
  }, []);
  return (
    <div className="center">
      {'problem' in asked
        ? <div className="key-prompt"><h1>This app can’t be connected</h1><p role="alert" className="error">{asked.problem}</p></div>
        : <Question query={query} asked={asked} go={go} />}
    </div>
  );
}

function Question({ query, asked, go }: { query: string; asked: ConnectRequest; go: (url: string) => void }) {
  const api = useMemo(() => createApi(() => getOwnerKey()), []);
  const { access, enterKey, rejected, recheck } = useAccess();
  const [elsewhere, setElsewhere] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** The address that takes the answer to the app, once there is one. */
  const [answer, setAnswer] = useState<string>();
  const { name, redirect } = asked;

  if (access.state === 'checking') return <p className="muted">Loading…</p>;
  if (access.state === 'out') {
    return <SignIn google={access.google} next={`/connect${query}`} message={access.message} onRetry={access.unreachable ? recheck : undefined} onKey={enterKey} />;
  }
  if (answer !== undefined) return <Answered name={name} answer={answer} paste={elsewhere} />;

  const allow = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const to = await api.allowApp(query);
      setAnswer(to);
      if (!elsewhere) go(to);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) rejected();
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="key-prompt connect">
      <h1>Let “{name}” use your maps?</h1>
      <ul>
        <li>It can read all your maps, make new ones, and add, change and remove topics. A map is copied before each change, so it can be taken back.</li>
        <li>It cannot delete a map.</li>
        <li>The answer goes to {redirect.local ? <>an app on this computer ({redirect.host})</> : <strong>{redirect.host}</strong>}.</li>
      </ul>
      <p><strong>Only allow this if you have just started connecting an app yourself.</strong> The name is what the app calls itself.</p>
      {redirect.local && (
        <label className="check">
          <input type="checkbox" checked={elsewhere} onChange={(e) => setElsewhere(e.target.checked)} />
          The app runs on another computer, for example over SSH
        </label>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      <button type="button" disabled={busy} onClick={() => void allow()}>Allow</button>
      <button type="button" className="retry" disabled={busy} onClick={() => go(answerUrl(asked, location.origin, { error: 'access_denied' }))}>Don’t allow</button>
      {access.email && <p className="muted">Signed in as {access.email}</p>}
    </div>
  );
}

/** After Allow. An app on another computer can't be reached from this browser, so its answer is carried over by hand. */
function Answered({ name, answer, paste }: { name: string; answer: string; paste: boolean }) {
  const [copied, setCopied] = useState(false);
  if (!paste) return <p className="muted" role="status">Going back to {name}…</p>;
  return (
    <div className="key-prompt connect">
      <h1>Allowed</h1>
      <p>Copy this address and paste it where {name} is waiting. It works once, for ten minutes.</p>
      <input readOnly aria-label="Address to paste" value={answer} onFocus={(e) => e.target.select()} />
      <button type="button" onClick={() => void navigator.clipboard?.writeText(answer).then(() => setCopied(true), () => {})}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}
