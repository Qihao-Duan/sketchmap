/**
 * Puts `text` on the system clipboard, from inside a key or click handler, and tells `done` whether it
 * is there.
 *
 * First the way that needs no permission and answers at once: the browser's own copy command, with a
 * one-time handler of its copy event that sets the text. The text is selected on the page (off screen)
 * while that runs, because a browser may refuse the command with nothing selected (Safari), and so that
 * a browser whose copy event cannot be given a text copies the selection itself. Nothing gets the focus,
 * so no field of the page sees a blur.
 *
 * Where that is refused, the browser is asked to write the clipboard, which may need the user's
 * permission and answers later.
 */
export function putOnClipboard(text: string, done: (ok: boolean) => void): void {
  if (copyCommand(text)) return done(true);
  if (!navigator.clipboard) return done(false);
  navigator.clipboard.writeText(text).then(
    () => done(true),
    () => done(false),
  );
}

let writing = false;
/** True while this page's own copy command runs: the copy event the page sees then is its own. */
export const isWritingClipboard = (): boolean => writing;

function copyCommand(text: string): boolean {
  if (typeof document.execCommand !== 'function') return false;
  const selection = window.getSelection();
  if (!selection) return false;
  const holder = document.createElement('span');
  holder.textContent = text;
  holder.setAttribute('aria-hidden', 'true');
  // Set through the style object, which a strict content security policy allows.
  Object.assign(holder.style, { position: 'fixed', left: '-9999px', top: '0', whiteSpace: 'pre', userSelect: 'text', webkitUserSelect: 'text' });
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return;
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  };
  document.body.appendChild(holder);
  document.addEventListener('copy', onCopy, true);
  try {
    const range = document.createRange();
    range.selectNodeContents(holder);
    selection.removeAllRanges();
    selection.addRange(range);
    writing = true;
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    writing = false;
    document.removeEventListener('copy', onCopy, true);
    selection.removeAllRanges();
    holder.remove();
  }
}
