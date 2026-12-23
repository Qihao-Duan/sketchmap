// Letting an AI app in by signing in (OAuth 2.1: an authorization code with PKCE). The rules for what an app
// may ask are here because two places apply them to the same address: the page that shows the owner what is
// asked (src/connect/ConnectPage.tsx) and the Worker that acts on the answer (worker/connect.ts).

import { base64url, fromBase64url } from './base64url';

/** The one thing an app can be allowed: to use the connector (read, make and change maps). */
export const SCOPE = 'maps';

/** An address an app is answered at. */
export interface Redirect {
  uri: string;
  host: string;
  /** It is an app on the computer the browser runs on. */
  local: boolean;
}

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** The apps that run on a server of their own: Claude's web, desktop and mobile apps. */
const HOSTED = new Set(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback']);

/**
 * An address an app may be answered at, or null. Whoever holds the answer gets into the maps, and anyone can
 * send the owner a link that asks. So it goes only to this computer, or to a service that is known here.
 */
export function readRedirect(uri: unknown): Redirect | null {
  if (typeof uri !== 'string' || uri.length > 300 || !/^[\x21-\x7e]+$/.test(uri) || /[#\\]/.test(uri)) return null;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (HOSTED.has(uri)) return { uri, host: url.hostname, local: false };
  const local = url.protocol === 'http:' && LOCAL.has(url.hostname) && !url.username && !url.password;
  return local ? { uri, host: url.hostname, local } : null;
}

/** An app on this computer listens at whatever port is free (RFC 8252, section 7.3); everything else must be the same. */
function sameRedirect(asked: Redirect, registered: string): boolean {
  if (asked.uri === registered) return true;
  const other = readRedirect(registered);
  if (!asked.local || !other?.local) return false;
  const [a, b] = [new URL(asked.uri), new URL(registered)];
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

const MAX_NAME = 60;
const MAX_ID = 1500;

/** Something to see: more than spaces, accents and signs that show as nothing. */
const VISIBLE = /[^\p{DI}\p{M}\p{Z}\p{C}\u2800]/u;

/**
 * The name an app gives itself, as one short line: no line breaks, no signs that turn the text around or show as
 * nothing (the last five are letters that do), and no pile of accents. It can still say anything: the page shows
 * it by itself, never inside a sentence of ours.
 */
function cleanName(name: string): string {
  const line = name.slice(0, 1000).replace(/[\p{C}\p{Z}\u115F\u1160\u2800\u3164\uFFA0]+/gu, ' ').replace(/(\p{M}{2})\p{M}+/gu, '$1').trim().slice(0, MAX_NAME).replace(/[\uD800-\uDBFF]$/, '').trim();
  return VISIBLE.test(line) ? line : 'An app without a name';
}

export interface Client {
  name: string;
  redirects: string[];
}

/**
 * An app's id is what it registered: its name and addresses, readable by anyone. So registering, which is open
 * to everyone, stores nothing. Nothing is signed either: anyone may register anything anyway, and a signature
 * would hand out something made with the owner key (see worker/google.ts). What counts is checked on reading.
 */
export const clientId = (name: string, redirects: readonly string[]): string =>
  base64url(new TextEncoder().encode(JSON.stringify([cleanName(name), ...redirects])));

export function readClientId(id: string | null): Client | null {
  const bytes = id && id.length <= MAX_ID ? fromBase64url(id) : null;
  if (!bytes) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length < 2 || typeof value[0] !== 'string') return null;
  const [name, ...redirects] = value as [string, ...unknown[]];
  return redirects.every((uri) => readRedirect(uri)) ? { name: cleanName(name), redirects: redirects as string[] } : null;
}

export interface ConnectRequest {
  /** The app's id. */
  client: string;
  /** What the app calls itself. */
  name: string;
  redirect: Redirect;
  /** The app's PKCE challenge: only the app that asked can use the code. */
  challenge: string;
  state: string | null;
}

/** Whether `resource`, the service an app wants to use, is this site's connector. Not named: there is only one. */
export const isOurs = (resource: string | null, origin: string): boolean =>
  resource === null || ['', '/', '/mcp', '/mcp/'].some((path) => resource === origin + path);

const AGAIN = 'Go back to the app and connect again.';

/** Reads the address an app sent the browser to. `problem` says why it can't be answered. */
export function readConnectRequest(params: URLSearchParams, origin: string): ConnectRequest | { problem: string } {
  const id = params.get('client_id');
  const client = readClientId(id);
  if (!id || !client) return { problem: `This link does not say which app is asking. ${AGAIN}` };
  const redirect = readRedirect(params.get('redirect_uri'));
  if (!redirect || !client.redirects.some((uri) => sameRedirect(redirect, uri))) return { problem: `This link would send the answer to an address that is not allowed. ${AGAIN}` };
  if (!isOurs(params.get('resource'), origin)) return { problem: `This link asks for another site’s service. ${AGAIN}` };
  const challenge = params.get('code_challenge');
  const state = params.get('state');
  const whole = params.get('response_type') === 'code' && params.get('code_challenge_method') === 'S256' && /^[\w-]{43}$/.test(challenge ?? '');
  if (!whole || (state?.length ?? 0) > 1000) return { problem: `This link is not complete. ${AGAIN}` };
  return { client: id, name: client.name, redirect, challenge: challenge!, state };
}

/** Where the browser goes with the owner's answer. */
export function answerUrl(request: Pick<ConnectRequest, 'redirect' | 'state'>, origin: string, answer: { code: string } | { error: string }): string {
  const url = new URL(request.redirect.uri);
  for (const [name, value] of Object.entries(answer)) url.searchParams.set(name, value);
  if (request.state !== null) url.searchParams.set('state', request.state);
  url.searchParams.set('iss', origin);
  return url.toString();
}
