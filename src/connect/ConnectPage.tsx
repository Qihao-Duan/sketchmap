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
  /** Once there is an answer: the address that takes it to the app, or null for no. */
  const [answer, setAnswer] = useState<string | null>();
  const { name, redirect } = asked;

  if (access.state === 'checking') return <p className="muted">Loading…</p>;
  if (access.state === 'out') {
    return <SignIn google={access.google} next={`/connect${query}`} message={access.message} onRetry={access.unreachable ? recheck : undefined} onKey={enterKey} />;
  }
  if (answer !== undefined) return <Answered answer={answer} paste={elsewhere} />;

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

  const refuse = () => {
    // This browser can't reach an app on another computer: that app is told nothing and gives up by itself.
    if (elsewhere) setAnswer(null);
    else go(answerUrl(asked, location.origin, { error: 'access_denied' }));
  };

  return (
    <div className="key-prompt connect">
      <h1>Let this app use your maps?</h1>
      <p>It calls itself <span className="app-name">{name}</span></p>
      <ul>
        <li>It can read all your maps, make new ones, and add, change and remove topics. The map is copied before each change, and you can ask the app to take one back.</li>
        <li>It cannot delete a map.</li>
        <li>The answer goes to {redirect.local ? <>an app on this computer ({redirect.host})</> : <strong>{redirect.host}</strong>}.</li>
      </ul>
      <p><strong>Only allow this if you have just started connecting an app yourself.</strong>{!redirect.local && ' If you did not start this in your own Claude account just now, someone else’s account could get in.'}</p>
      {redirect.local && (
        <label className="check">
          <input type="checkbox" checked={elsewhere} onChange={(e) => setElsewhere(e.target.checked)} />
          The app runs on another computer, for example over SSH
        </label>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      <button type="button" disabled={busy} onClick={() => void allow()}>Allow</button>
      <button type="button" className="retry" disabled={busy} onClick={refuse}>Don’t allow</button>
      {access.email && <p className="muted">Signed in as {access.email}</p>}
    </div>
  );
}

/** After Allow. An app on another computer can't be reached from this browser, so its answer is carried over by hand. */
function Answered({ answer, paste }: { answer: string | null; paste: boolean }) {
  const [copied, setCopied] = useState(false);
  if (answer === null) return <p role="status">Not allowed. You can close this page, and stop the app if it is still waiting.</p>;
  if (!paste) return <p className="muted" role="status">Going back to the app…</p>;
  return (
    <div className="key-prompt connect">
      <h1>Allowed</h1>
      <p>Copy this address and paste it into the terminal where you started connecting. It works once, for ten minutes.</p>
      <p><strong>Send it to nobody</strong> and paste it nowhere else: whoever has it can read and change your maps.</p>
      <input readOnly aria-label="Address to paste" value={answer} onFocus={(e) => e.target.select()} />
      <button type="button" onClick={() => void navigator.clipboard?.writeText(answer).then(() => setCopied(true), () => {})}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}
