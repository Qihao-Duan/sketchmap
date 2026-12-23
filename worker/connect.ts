// Signing an AI app in to the connector through the browser: a small OAuth 2.1 service for this one site.
//
// 1. The app, refused at /mcp, reads the two /.well-known/ descriptions and registers (nothing is stored).
// 2. It sends the browser to /connect, where the owner, signed in as for editing, presses Allow.
// 3. The browser takes a one-time code back to the app, which trades it at /oauth/token for its pass.
//
// The pass lasts until the owner disconnects the app or it is not used for 90 days. There is no second,
// "refresh" token: every request looks the connection up, so ending one works at once either way, and several
// windows of one app share a login without spoiling each other's by renewing it.
//
// A connection is one object in R2, `connections/<id>.json`. R2 is strongly consistent and writes over it are
// conditional, which is what makes a code work once and keeps a deleted connection deleted.

import { newMapId } from '../src/model/ids';
import { answerUrl, clientId, isOurs, readClientId, readConnectRequest, readRedirect, SCOPE } from '../src/shared/connect';
import { sameKey, type Who } from './auth';
import { allowedEmails, googleEnabled } from './google';
import { API_HEADERS, errorResponse, json, readCapped } from './http';
import type { Env } from './index';
import { base64url, parseJson, signingKey } from './session';

const CODE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const UNUSED_MS = 90 * DAY_MS;
const MAX_BODY = 20_000;
const FOLDER = 'connections/';
const ID_RE = /^[\w-]{21}$/;

interface Connection {
  /** What the app calls itself, and where it was answered. */
  name: string;
  where: string;
  /** The Google account that allowed it; none for the owner key. */
  email?: string;
  madeAt: string;
  usedAt: string;
  /** Until the app has come for its pass: the fingerprint of its code, and what the code is tied to. */
  code?: { print: string; client: string; redirect: string; challenge: string };
  /** The fingerprint of the pass. */
  pass?: string;
}

const encoder = new TextEncoder();
const objectKey = (id: string) => `${FOLDER}${id}.json`;
const secret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** Codes and passes are kept as fingerprints that take the owner key to make: changing that key ends every connection. */
async function print(value: string, kind: 'code' | 'pass', env: Env): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(env.OWNER_KEY, `connection ${kind}`), encoder.encode(value))));
}

/** `<id>.<secret>` taken apart, or null. */
function split(value: string | null): { id: string; secret: string } | null {
  const m = /^([\w-]{21})\.([\w-]{43})$/.exec(value ?? '');
  return m && { id: m[1], secret: m[2] };
}

/** Also when the date can't be read. */
const expired = (c: Connection, now = Date.now()) => !(now - Date.parse(c.usedAt) <= (c.pass ? UNUSED_MS : CODE_MS));

async function load(id: string, env: Env): Promise<{ connection: Connection; etag: string } | null> {
  const stored = await env.MAPS.get(objectKey(id));
  if (!stored) return null;
  const connection = parseJson(await stored.text()) as Connection | null;
  if (typeof connection?.usedAt === 'string') return { connection, etag: stored.etag };
  console.error(`${objectKey(id)} can't be read; it is passed over.`);
  return null;
}

/** Stores a connection; over an earlier version only if that is still the stored one. */
const store = (id: string, connection: Connection, env: Env, etag?: string) =>
  env.MAPS.put(objectKey(id), JSON.stringify(connection), {
    ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
    httpMetadata: { contentType: 'application/json' },
  });

/**
 * The same, for a write that may come moments after another to the same connection: the app collects its pass
 * as soon as the owner has pressed Allow, and R2 takes one write a second per key and refuses the next (429).
 */
async function storeSoon(...args: Parameters<typeof store>): ReturnType<typeof store> {
  for (let left = 2; ; left--) {
    try {
      return await store(...args);
    } catch (e) {
      if (left === 0) throw e;
      await new Promise((resolve) => setTimeout(resolve, 1100));
    }
  }
}

/** Every connection in use. Those that ran out are deleted on the way. */
async function connections(env: Env): Promise<Array<Connection & { id: string }>> {
  const out: Array<Connection & { id: string }> = [];
  let cursor: string | undefined;
  do {
    const page = await env.MAPS.list({ prefix: FOLDER, cursor });
    for (const { key } of page.objects) {
      const id = key.slice(FOLDER.length, -'.json'.length);
      const found = await load(id, env);
      if (!found) continue;
      if (expired(found.connection)) await env.MAPS.delete(key);
      else if (found.connection.pass) out.push({ id, ...found.connection });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

// ---- What the owner does (the caller has checked that it is the owner)

/** POST /api/connect with `{ query }`, the address the app sent the browser to: the owner pressed Allow. */
export async function allowApp(request: Request, env: Env, who: Who): Promise<Response> {
  const body = parseJson(await request.text()) as { query?: unknown } | null;
  if (typeof body?.query !== 'string') return errorResponse(400, 'Expected { "query": … }');
  const { origin } = new URL(request.url);
  const asked = readConnectRequest(new URLSearchParams(body.query), origin);
  if ('problem' in asked) return errorResponse(400, asked.problem);
  await connections(env).catch((e) => console.error(e)); // clears away what ran out; if that fails, next time
  const [id, code, now] = [newMapId(), secret(), new Date().toISOString()];
  await store(id, {
    name: asked.name,
    where: asked.redirect.host,
    ...(who.via === 'google' ? { email: who.email } : {}),
    madeAt: now,
    usedAt: now,
    code: { print: await print(code, 'code', env), client: asked.client, redirect: asked.redirect.uri, challenge: asked.challenge },
  }, env);
  return json({ to: answerUrl(asked, origin, { code: `${id}.${code}` }) });
}

/** GET /api/connections: the connected apps, the one used last first. */
export async function listApps(env: Env): Promise<Response> {
  const apps = (await connections(env)).map(({ id, name, where, madeAt, usedAt }) => ({ id, name, where, madeAt, usedAt }));
  return json(apps.sort((a, b) => b.usedAt.localeCompare(a.usedAt)));
}

/** DELETE /api/connections/<id>: the app's next request is refused. */
export async function disconnectApp(id: string, env: Env): Promise<Response> {
  if (!ID_RE.test(id)) return errorResponse(404, 'Not found');
  await env.MAPS.delete(objectKey(id));
  return new Response(null, { status: 204, headers: API_HEADERS });
}

// ---- What the app does

/** For the `WWW-Authenticate` header of a refusal: where an app finds out how to sign in. */
export const signInHint = (origin: string, sentKey: boolean): string =>
  `Bearer ${sentKey ? 'error="invalid_token", ' : ''}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`;

/** Whether `sent` is the pass of a connected app. */
export async function hasPass(sent: string | null, env: Env): Promise<boolean> {
  const pass = sent?.startsWith('sm_') ? split(sent.slice(3)) : null;
  const found = pass && (await load(pass.id, env));
  if (!found) return false;
  const { connection, etag } = found;
  if (!sameKey(await print(pass.secret, 'pass', env), connection.pass) || expired(connection)) return false;
  // Allowed by a Google account: only while that account may edit.
  if (connection.email && !(googleEnabled(env) && allowedEmails(env).has(connection.email))) return false;
  if (Date.now() - Date.parse(connection.usedAt) > DAY_MS) {
    // Null when the connection was disconnected or marked by another request in the meantime: both are fine.
    await store(pass.id, { ...connection, usedAt: new Date().toISOString() }, env, etag).catch((e) => console.error(e));
  }
  return true;
}

const refuse = (error: string, description: string, status = 400) => json({ error, error_description: description }, { status });

/** The body, or null when it is larger than anything an app has to say here. */
async function smallBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_BODY) return null;
  const bytes = await readCapped(request, MAX_BODY);
  return bytes && new TextDecoder().decode(bytes);
}

async function register(request: Request): Promise<Response> {
  const text = await smallBody(request);
  if (text === null) return refuse('invalid_client_metadata', 'The request is too large', 413);
  const body = parseJson(text) as { client_name?: unknown; redirect_uris?: unknown } | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse('invalid_client_metadata', 'Expected a JSON object');
  const redirects = (Array.isArray(body.redirect_uris) ? body.redirect_uris : []).filter((uri): uri is string => readRedirect(uri) !== null);
  const id = clientId(typeof body.client_name === 'string' ? body.client_name : '', redirects);
  const client = readClientId(id); // null without an address, or with too many
  if (!client) return refuse('invalid_redirect_uri', 'redirect_uris needs an address on this computer (http://127.0.0.1/… or http://localhost/…) or Claude’s own');
  return json({
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: client.name,
    redirect_uris: client.redirects,
    grant_types: ['authorization_code'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPE,
  }, { status: 201 });
}

async function token(request: Request, env: Env): Promise<Response> {
  const text = await smallBody(request);
  if (text === null) return refuse('invalid_request', 'The request is too large', 413);
  const form = new URLSearchParams(text);
  if (form.get('grant_type') !== 'authorization_code') return refuse('unsupported_grant_type', 'Only authorization_code is supported');
  if (!isOurs(form.get('resource'), new URL(request.url).origin)) return refuse('invalid_target', 'There is no such resource here');
  const verifier = form.get('code_verifier') ?? '';
  if (!form.get('code') || !/^[\w.~-]{43,128}$/.test(verifier)) return refuse('invalid_request', 'code and code_verifier are needed');

  const used = () => refuse('invalid_grant', 'The code is not valid: it works once, for ten minutes, for the app that asked');
  const code = split(form.get('code'));
  const found = code && (await load(code.id, env));
  const tied = found?.connection.code;
  if (!code || !found || !tied || expired(found.connection)) return used();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
  // The address may be left out (OAuth 2.1 dropped it here); the challenge ties the code to the app either way.
  const same = form.get('client_id') === tied.client && (form.get('redirect_uri') ?? tied.redirect) === tied.redirect && challenge === tied.challenge;
  if (!sameKey(await print(code.secret, 'code', env), tied.print) || !same) return used();

  const pass = secret();
  const { code: _spent, ...rest } = found.connection;
  const kept = await storeSoon(code.id, { ...rest, usedAt: new Date().toISOString(), pass: await print(pass, 'pass', env) }, env, found.etag);
  if (!kept) return used(); // another request was first, or the app was disconnected
  return json({ access_token: `sm_${code.id}.${pass}`, token_type: 'Bearer', scope: SCOPE });
}

/** `/.well-known/…` and `/oauth/…`. */
export async function handleOAuth(request: Request, env: Env): Promise<Response> {
  const { origin, pathname } = new URL(request.url);
  const answers: Record<string, ['GET' | 'POST', () => Response | Promise<Response>]> = {
    '/.well-known/oauth-protected-resource': ['GET', () => describeConnector(origin)],
    '/.well-known/oauth-protected-resource/mcp': ['GET', () => describeConnector(origin)],
    '/.well-known/oauth-authorization-server': ['GET', () => describeSignIn(origin)],
    '/oauth/register': ['POST', () => register(request)],
    '/oauth/token': ['POST', () => token(request, env)],
  };
  const answer = env.OWNER_KEY && Object.hasOwn(answers, pathname) ? answers[pathname] : null;
  if (!answer) return errorResponse(404, 'Not found');
  return request.method === answer[0] ? answer[1]() : errorResponse(405, 'Method not allowed');
}

const describeConnector = (origin: string) => json({
  resource: `${origin}/mcp`,
  authorization_servers: [origin],
  scopes_supported: [SCOPE],
  bearer_methods_supported: ['header'],
  resource_name: 'Sketchmap',
});

const describeSignIn = (origin: string) => json({
  issuer: origin,
  authorization_endpoint: `${origin}/connect`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
  scopes_supported: [SCOPE],
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code'],
  token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  authorization_response_iss_parameter_supported: true,
});
