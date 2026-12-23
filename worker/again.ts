/** R2's answer to a second write to a key within a second (error 10058, HTTP 429): nothing was written. */
const tooSoon = (e: unknown) => /\(10058\)|\b429\b|TooManyRequests|request rate/i.test(String(e));

/**
 * Makes a write to R2 that may come moments after another to the same key, and makes it again, a little later, when
 * R2 refuses it for that. Any other failure is passed on: that write may have been made after all. `always` is for
 * a write that does no harm twice.
 */
export async function writeSoon<T>(write: () => Promise<T>, always = false): Promise<T> {
  for (let left = 3; ; left--) {
    try {
      return await write();
    } catch (e) {
      if (left === 0 || !(always || tooSoon(e))) throw e;
      // Not all at the same moment: several changes of one map may be waiting.
      await new Promise((resolve) => setTimeout(resolve, 1050 + Math.random() * 400));
    }
  }
}
