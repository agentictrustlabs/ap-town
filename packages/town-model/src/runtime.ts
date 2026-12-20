// THE TOWN AT RUNTIME — a town, its estates and its descriptor read from the town's own store (`TOWN_DATA`, one KV
// namespace per town) when the Worker runs, so that a new estate, a stopped estate or a new town is a WRITE, never a
// commit to this repository and never a redeploy of a town Worker.
//
// The compiled manifest (`towns.generated.ts`) stays as the base a town was stood up with: a Worker with no
// TOWN_DATA binding reads exactly what it read before. With one, the store's `manifest` replaces the town-level
// rows and every `estate:<id>` record is laid over the estates by id. The composed town passes the SAME validation a
// town.yaml does — a record that would make the town invalid is refused when it is written and ignored when read.
import { TOWNS } from './towns.generated';
import { validateTown } from './validate';
import type { TownEstate, TownManifest } from './types';

/** The part of a Workers KV namespace this reads and writes. */
export interface TownDataKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  list(opts: { prefix: string; cursor?: string }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }>;
}

export interface RuntimeTownEnv { TOWN: string; TOWN_DATA?: TownDataKv }

/** Every key the town's store holds. Secrets (heartbeat tokens) are written, never served. */
export const TOWN_KEYS = {
  /** The town-level manifest (chain, services, operators…) when it is not the compiled one. */
  manifest: 'manifest',
  /** The signed town descriptor, served at /.well-known/ap-town.json. */
  descriptor: 'descriptor',
  estatePrefix: 'estate:',
  estate: (id: string) => `estate:${id}`,
  /** The token the town presents to an estate's /ops/heartbeat. */
  heartbeat: (id: string) => `hb:${id}`,
  /** A writer of this registry, by the sha256 (hex) of its token. */
  writer: (sha256Hex: string) => `writer:${sha256Hex}`,
} as const;

/** The town as the base plus the store: the store's manifest replaces the town-level rows; estates merge by id. */
export function composeTown(base: TownManifest | undefined, manifest: TownManifest | null, estates: TownEstate[]): TownManifest {
  const top = manifest ?? base;
  if (!top) throw new Error('no town: neither a compiled manifest nor one in the town store');
  const byId = new Map<string, TownEstate>((top.estates ?? []).map((e) => [e.id, e]));
  for (const e of estates) byId.set(e.id, e);
  return { ...top, estates: [...byId.values()] };
}

interface Cached { at: number; town: TownManifest; errors: string[] }
const cache = new Map<string, Cached>();

async function readJson<T>(kv: TownDataKv, key: string): Promise<T | null> {
  const s = await kv.get(key);
  if (s == null) return null;
  try { return JSON.parse(s) as T; } catch { return null; }
}

/** Every estate record in the store. */
export async function storedEstates(kv: TownDataKv): Promise<TownEstate[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: TOWN_KEYS.estatePrefix, ...(cursor ? { cursor } : {}) });
    names.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  const rows = await Promise.all(names.map((n) => readJson<TownEstate>(kv, n)));
  return rows.filter((r): r is TownEstate => !!r && typeof r === 'object');
}

/**
 * Read the town from its store into this isolate's cache, at most once a minute. Call it at the top of every
 * fetch and scheduled handler; `currentTown` then answers synchronously. Without a store it is the compiled town.
 *
 * An invalid composition is not served: the last good town (or the compiled one) stays, and the errors are kept
 * for `townErrors` to report — a bad write must never take a town's Workers down.
 */
export async function hydrateTown(env: RuntimeTownEnv, opts: { now?: number; ttlMs?: number; compiled?: Record<string, TownManifest> } = {}): Promise<TownManifest> {
  const now = opts.now ?? Date.now();
  const ttl = opts.ttlMs ?? 60_000;
  const compiled = (opts.compiled ?? TOWNS)[env.TOWN];
  const hit = cache.get(env.TOWN);
  if (hit && now - hit.at < ttl) return hit.town;
  if (!env.TOWN_DATA) {
    if (!compiled) throw new Error(`TOWN "${env.TOWN}" is not a town this build knows, and this Worker has no town store (TOWN_DATA)`);
    cache.set(env.TOWN, { at: now, town: compiled, errors: [] });
    return compiled;
  }
  const [manifest, estates] = await Promise.all([readJson<TownManifest>(env.TOWN_DATA, TOWN_KEYS.manifest), storedEstates(env.TOWN_DATA)]);
  const composed = composeTown(compiled, manifest, estates);
  const v = validateTown(composed);
  if (v.errors.length === 0 && composed.town === env.TOWN) {
    cache.set(env.TOWN, { at: now, town: composed, errors: [] });
    return composed;
  }
  const errors = composed.town === env.TOWN ? v.errors : [`the stored manifest is town "${composed.town}", not "${env.TOWN}"`, ...v.errors];
  const fallback = hit?.town ?? compiled;
  if (!fallback) throw new Error(`the town store for "${env.TOWN}" does not compose into a valid town: ${errors.join('; ')}`);
  console.warn(`town store for ${env.TOWN} ignored: ${errors.join('; ')}`);
  cache.set(env.TOWN, { at: now, town: fallback, errors });
  return fallback;
}

/** The town this Worker serves, from the cache `hydrateTown` filled (or the compiled one before it ran). */
export function currentTown(env: RuntimeTownEnv, compiled: Record<string, TownManifest> = TOWNS): TownManifest {
  const t = cache.get(env.TOWN)?.town ?? compiled[env.TOWN];
  if (!t) throw new Error(`TOWN "${env.TOWN}" is not known: no compiled manifest, and the town store has not been read (call hydrateTown first)`);
  return t;
}

/** Why the store's contents are not being served, when they are not. */
export function townErrors(town: string): string[] { return cache.get(town)?.errors ?? []; }

/** Drop the cached town, so the next hydrate reads the store (after a write in this isolate). */
export function forgetTown(town: string): void { cache.delete(town); }

/**
 * Would the town still be valid with this estate record written? The SAME rules a town.yaml meets (unique ids,
 * lanes and gates owned once, https hosts, name roots…), applied to the town as it would then be.
 */
export async function checkEstateWrite(env: RuntimeTownEnv & { TOWN_DATA: TownDataKv }, estate: TownEstate, compiled: Record<string, TownManifest> = TOWNS): Promise<string[]> {
  const [manifest, estates] = await Promise.all([readJson<TownManifest>(env.TOWN_DATA, TOWN_KEYS.manifest), storedEstates(env.TOWN_DATA)]);
  const candidate = composeTown(compiled[env.TOWN], manifest, [...estates.filter((e) => e.id !== estate.id), estate]);
  return validateTown(candidate).errors;
}

/** The estate as the town currently has it (stored record, else compiled row), or null. */
export async function estateNow(env: RuntimeTownEnv & { TOWN_DATA: TownDataKv }, id: string, compiled: Record<string, TownManifest> = TOWNS): Promise<TownEstate | null> {
  const stored = await readJson<TownEstate>(env.TOWN_DATA, TOWN_KEYS.estate(id));
  if (stored) return stored;
  const manifest = await readJson<TownManifest>(env.TOWN_DATA, TOWN_KEYS.manifest);
  return (manifest ?? compiled[env.TOWN])?.estates.find((e) => e.id === id) ?? null;
}
