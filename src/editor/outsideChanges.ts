import type { Saved } from '../api/client';

export interface OutsideChangesDeps {
  /** The stored map. */
  fetch(): Promise<Saved>;
  /** The ETag of the version this editor shows or last saved. */
  shownEtag(): string;
  /** Whether the shown map can be swapped now: nothing unsaved, no topic open for typing, no dialog. */
  free(): boolean;
  takeOver(saved: Saved): void;
}

/** ETags name the same version whether or not a proxy marked one as weak (Cloudflare does when it compresses). */
const version = (etag: string) => etag.replace(/^W\//, '');
const inTextField = () => ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName ?? '');

/**
 * Looks for a newer stored map whenever the user comes back to the page, and hands it over: an AI app (or
 * another tab) may have changed the map meanwhile. Never while it would disturb something: with a change
 * unsaved the save finds out and asks; with a pointer down it looks again when that is up, and with the
 * cursor in a text field when it leaves the field. Returns a stop function.
 */
export function watchOutsideChanges(deps: OutsideChangesDeps): () => void {
  let busy = false;
  let pressed = false;
  let later = false;
  let skipped = false;
  let stopped = false;
  const free = () => !stopped && !inTextField() && deps.free();

  const look = async () => {
    if (busy || document.visibilityState === 'hidden') return;
    skipped = !free();
    if (skipped) return;
    if (pressed) {
      later = true;
      return;
    }
    busy = true;
    const etag = deps.shownEtag();
    try {
      const saved = await deps.fetch();
      if (version(saved.etag) === version(etag) || deps.shownEtag() !== etag) return;
      skipped = !free();
      if (skipped) return;
      if (pressed) later = true;
      else deps.takeOver(saved);
    } catch {
      // Offline, or the map is gone: the next save says so.
    } finally {
      busy = false;
    }
  };
  const onLook = () => void look();
  const onDown = () => void (pressed = true);
  const onUp = () => {
    pressed = false;
    if (!later) return;
    later = false;
    window.setTimeout(onLook, 0); // after the click this press was
  };

  const onLeave = () => {
    if (skipped) window.setTimeout(onLook, 0); // once the field's own change, if any, is known
  };

  const onBlur = () => void (pressed = false); // a press whose end the browser never told

  window.addEventListener('focus', onLook);
  window.addEventListener('blur', onBlur);
  document.addEventListener('focusout', onLeave);
  document.addEventListener('visibilitychange', onLook);
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onUp, true);
  return () => {
    stopped = true;
    window.removeEventListener('focus', onLook);
    window.removeEventListener('blur', onBlur);
    document.removeEventListener('focusout', onLeave);
    document.removeEventListener('visibilitychange', onLook);
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onUp, true);
  };
}
