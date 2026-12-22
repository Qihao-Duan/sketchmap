// Copies of a map from just before each change an AI made through the connector (worker/mcp.ts), so that a
// bad one can be taken back. The editor's own saves make none: it has undo. They are kept beside the maps in
// R2 as `backups/<map id>/v<version>`, reached by no public address, and go when the map is deleted.

import type { Env } from './index';

export interface Backup {
  /** The map's version that was kept. */
  version: number;
  /** When it was kept (ISO). */
  at: string;
  /** The tool whose change came after it. */
  before: string;
  topics: number;
}

const folder = (mapId: string) => `backups/${mapId}/`;
const backupKey = (mapId: string, version: number) => `${folder(mapId)}v${version}`;

const NEWEST = 50;
const DAYS = 30;

/**
 * The backups no longer worth keeping: all but the newest 50 and, for 30 days, the first of each day. A long
 * session makes many; the first of its day is the map from before the AI started.
 */
export function backupsToDrop(list: readonly Backup[], now = Date.now()): Backup[] {
  const newest = [...list].sort((a, b) => b.version - a.version);
  const firstOfDay = new Map<string, number>();
  for (const b of newest) if (now - Date.parse(b.at) < DAYS * 86_400_000) firstOfDay.set(b.at.slice(0, 10), b.version);
  const first = new Set(firstOfDay.values());
  return newest.slice(NEWEST).filter((b) => !first.has(b.version));
}

/** Newest first. */
export async function listBackups(mapId: string, env: Env): Promise<Backup[]> {
  const out: Backup[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.MAPS.list({ prefix: folder(mapId), include: ['customMetadata'], cursor });
    for (const o of page.objects) {
      const version = Number(o.key.slice(folder(mapId).length + 1));
      if (!Number.isInteger(version)) continue;
      const m = o.customMetadata ?? {};
      out.push({ version, at: m.at ?? o.uploaded.toISOString(), before: m.before ?? '', topics: Number(m.topics ?? 0) });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.version - a.version);
}

/** Keeps `json`, the map exactly as stored. */
export async function keepBackup(mapId: string, json: string, backup: Backup, env: Env): Promise<void> {
  await env.MAPS.put(backupKey(mapId, backup.version), json, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { at: backup.at, before: backup.before, topics: String(backup.topics) },
  });
}

export async function readBackup(mapId: string, version: number, env: Env): Promise<string | null> {
  const obj = await env.MAPS.get(backupKey(mapId, version));
  return obj ? obj.text() : null;
}

export async function dropOldBackups(mapId: string, env: Env): Promise<void> {
  const drop = backupsToDrop(await listBackups(mapId, env));
  if (drop.length) await env.MAPS.delete(drop.map((b) => backupKey(mapId, b.version)));
}

export async function deleteBackups(mapId: string, env: Env): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.MAPS.list({ prefix: folder(mapId), cursor });
    if (page.objects.length) await env.MAPS.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
