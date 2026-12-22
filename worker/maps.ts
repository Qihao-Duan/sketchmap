import { ownerId, type Who } from './auth';
import type { Env } from './index';
import { API_HEADERS, errorResponse, json } from './http';
import { MapValidationError, parseMindMap } from '../src/shared/schema';
import { plainTitle } from '../src/shared/title';
import { LIMITS, type LayoutKind, type MapNode, type MapSummary, type MindMap } from '../src/shared/types';
import { newMapId, newNodeId } from '../src/model/ids';
import { deleteBackups } from './backups';
import { deleteImages } from './images';

export const ID_RE = /^[A-Za-z0-9_-]{21}$/;
export const objectKey = (id: string) => `maps/${id}.json`;
// R2 `put` replaces custom metadata, so every write sends every field. `owner` is the Google account a map
// belongs to (`google:<account id>`). It is kept here, beside the map and out of its JSON, so no client can set
// it; nothing reads it yet. It is recorded from the start so that giving each account its own maps later needs
// no guessing about who made what.
// `by: 'ai'` marks a version written through the connector; any other was saved by the user (worker/backups.ts).
const metadata = (m: MindMap, owner: string | undefined, writer: Writer) => ({
  title: m.title, updatedAt: m.updatedAt, version: String(m.version), ...(owner ? { owner } : {}), ...(writer === 'ai' ? { by: 'ai' } : {}),
});
/** Who writes a map: the user, signed in one way or the other, or an AI app. */
export type Writer = Who | 'ai';
const accountOf = (writer: Writer) => (writer === 'ai' ? undefined : ownerId(writer));
export const savedByUser = (stored: Pick<R2Object, 'customMetadata'>): boolean => stored.customMetadata?.by !== 'ai';
const CONFLICT = 'The map changed since you loaded it';

/** Every map, the one changed last first. */
export async function mapSummaries(env: Env): Promise<MapSummary[]> {
  const out: MapSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.MAPS.list({ prefix: 'maps/', include: ['customMetadata'], cursor });
    for (const o of page.objects) {
      out.push({
        id: o.key.slice('maps/'.length, -'.json'.length),
        title: o.customMetadata?.title ?? 'Untitled map',
        updatedAt: o.customMetadata?.updatedAt ?? o.uploaded.toISOString(),
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export const listMaps = async (env: Env): Promise<Response> => json(await mapSummaries(env));

/** Stores a new map under a new id. */
export async function storeNewMap(root: MapNode, layout: LayoutKind, env: Env, writer: Writer): Promise<{ map: MindMap; etag: string }> {
  const map: MindMap = { id: newMapId(), title: plainTitle(root), layout, version: 1, updatedAt: new Date().toISOString(), root };
  const obj = await env.MAPS.put(objectKey(map.id), JSON.stringify(map), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: metadata(map, accountOf(writer), writer),
  });
  return { map, etag: obj!.httpEtag };
}

/** Writes a changed map over the stored version `current`. Null, with nothing written, when that is no longer the stored one. */
export async function storeOver(
  current: Pick<R2Object, 'etag' | 'customMetadata'>, changed: MindMap, env: Env, writer: Writer,
): Promise<{ map: MindMap; etag: string } | null> {
  const map: MindMap = {
    ...changed,
    version: Number(current.customMetadata?.version ?? '0') + 1,
    updatedAt: new Date().toISOString(),
    title: plainTitle(changed.root),
  };
  const obj = await env.MAPS.put(objectKey(map.id), JSON.stringify(map), {
    onlyIf: { etagMatches: current.etag },
    httpMetadata: { contentType: 'application/json' },
    // A map keeps its owner; one without an owner (made with the owner key) gets the account that first saves it.
    customMetadata: metadata(map, current.customMetadata?.owner ?? accountOf(writer), writer),
  });
  return obj && { map, etag: obj.httpEtag };
}

export async function createMap(request: Request, env: Env, who: Who): Promise<Response> {
  let text = 'Central topic';
  try {
    const body = (await request.json()) as { title?: unknown };
    if (typeof body?.title === 'string' && body.title.trim()) text = body.title.trim().slice(0, 200);
  } catch {
    // an empty or non-JSON body just means "default title"
  }
  const { map, etag } = await storeNewMap({ id: newNodeId(), text, children: [] }, 'map', env, who);
  return json(map, { status: 201, headers: { ETag: etag } });
}

export async function getMap(id: string, env: Env): Promise<Response> {
  if (!ID_RE.test(id)) return errorResponse(404, 'Not found');
  const obj = await env.MAPS.get(objectKey(id));
  if (!obj) return errorResponse(404, 'Not found');
  return new Response(obj.body, {
    headers: { ...API_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ETag: obj.httpEtag },
  });
}

export async function saveMap(id: string, request: Request, env: Env, who: Who): Promise<Response> {
  if (!ID_RE.test(id)) return errorResponse(404, 'Not found');
  const ifMatch = request.headers.get('If-Match');
  if (!ifMatch) return errorResponse(428, 'If-Match header required');
  const etag = ifMatch.replace(/^W\//, '').replace(/"/g, '');

  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > LIMITS.mapJsonBytes) return errorResponse(413, 'Map is larger than 2 MB');
  let incoming: MindMap;
  try {
    incoming = parseMindMap(JSON.parse(body));
  } catch (e) {
    return errorResponse(400, e instanceof MapValidationError ? e.message : 'Body must be JSON');
  }
  if (incoming.id !== id) return errorResponse(400, 'Map id does not match the URL');

  const current = await env.MAPS.head(objectKey(id));
  if (!current) return errorResponse(404, 'Not found');
  if (current.etag !== etag) return errorResponse(409, CONFLICT, { ETag: current.httpEtag });

  const saved = await storeOver(current, incoming, env, who);
  if (!saved) return errorResponse(409, CONFLICT); // someone saved between head() and put()
  return json(saved.map, { headers: { ETag: saved.etag } });
}

export async function deleteMap(id: string, env: Env): Promise<Response> {
  if (ID_RE.test(id)) {
    // Images and backups first: if that fails, the map is still there and the delete can be retried (nothing orphaned).
    await deleteImages(id, env);
    await deleteBackups(id, env);
    await env.MAPS.delete(objectKey(id));
    // Once more: an AI may have changed the map, and so made a backup, just before it went.
    await deleteBackups(id, env);
  }
  return new Response(null, { status: 204, headers: API_HEADERS });
}
