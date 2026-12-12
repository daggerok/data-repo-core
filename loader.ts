/// <reference lib="esnext" />
/**
 * loader - the reader side of pattern data-repo (shared core data-repo-core: an app pins the core and imports this file,
 * `import { loadItem } from 'data-repo-core/loader'`, it keeps no copy). No DOM, no fs, no dependency: the caller gives the bases
 * to try in order and a fetch function.
 *
 * A data repo holds one heavy item, named as the repo, at api/index.json with its part files beside it.
 *
 *   const data = await loadItem('stocks-scores', { parts: ['levels', 'values'], keys: ['AAAA', 'BBBB'] });
 *   // the same, spelled out: loadDataset(dataBases('stocks-scores'), 'stocks-scores', want)
 *   // dataBases('stocks-scores') is ['../stocks-scores/api/', 'https://daggerok.github.io/stocks-scores/api/']
 *
 * The first base that gives a whole answer wins: next to the page first (GitHub Pages itself, or a local server that maps the
 * cloned data repo), then the published site. A forward (`moved` in index.json) is followed: a safety net for an address that
 * ever has to move, not a way to grow.
 */
export const DATASET_SCHEMA_VERSION = 1;
export const PAGES_ORIGIN = 'https://daggerok.github.io/';
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export type PartEntry = { name: string; fields: string[]; rows: number; shards: number; files: string[]; bytes: number };
/** The folder of the detail files of an item: one `<key>.json` a key, beside the parts */
export type DetailsEntry = { dir: string; files: number; bytes: number };
export type DatasetIndex = {
  schemaVersion: number; dataset: string; generatedAt: string; asOf: Record<string, string | null>; key: string;
  counts: { rows: number }; bytes: number; budget: number; parts: PartEntry[]; meta: Record<string, unknown>; details?: DetailsEntry;
};
export type Table = { fields: string[]; rows: unknown[][] };
/** `generatedAt`: the oldest of the files read (a part published a moment after its index can be one run ahead of another part) */
export type LoadedPart = Table & { generatedAt: string };
export type Loaded = { index: DatasetIndex; from: string; parts: Record<string, LoadedPart> };
/**
 * What to read: the named `parts`, or the parts that hold any of the `fields` (so a column may move to another part without a change
 * in the reader), or every part when neither is given. `keys` narrows the files to the shards of those row keys and the rows to those keys
 */
export type Want = { parts?: string[]; fields?: string[]; keys?: string[] };
export type ApiMode = 'auto' | 'local' | 'remote';

/** `?api=local|remote` of the page address, else auto: the same switch the Stocks app has for its own feed */
export function apiMode(search: string): ApiMode {
  const m = /[?&]api=(local|remote)(&|$)/.exec(search);
  return m ? (m[1] as ApiMode) : 'auto';
}

/** The bases of a data repo in the order to try: the folder next to the app, then the published site */
export function dataBases(repo: string, mode: ApiMode = 'auto'): string[] {
  const local = `../${repo}/api/`, remote = `${PAGES_ORIGIN}${repo}/api/`;
  return mode === 'local' ? [local] : mode === 'remote' ? [remote] : [local, remote];
}

export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
export const shardOf = (key: string, shards: number): number => (shards <= 1 ? 0 : fnv1a32(key) % shards);

async function getJson(url: string, fetcher: Fetcher, timeoutMs: number): Promise<unknown> {
  try {
    const res = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : undefined;
  } catch { return undefined; }
}

/** `path` seen from the address `from`; a relative `from` is seen from the page (`here`), as fetch itself does */
export function resolveUrl(path: string, from: string, here?: string): string {
  try { return new URL(path, here ? new URL(from, here) : from).href; } catch { return /^([a-z]+:)?\/\//i.test(path) || path.startsWith('/') ? path : from.replace(/[^/]*$/, '') + path; }
}

function asIndex(json: unknown, dataset: string): DatasetIndex | { moved: string } | null {
  const d = json as DatasetIndex & { moved?: unknown };
  if (!d || typeof d !== 'object' || d.schemaVersion !== DATASET_SCHEMA_VERSION || d.dataset !== dataset) return null;
  if (typeof d.moved === 'string' && d.moved) return { moved: d.moved };
  if (typeof d.generatedAt !== 'string' || typeof d.key !== 'string' || !Array.isArray(d.parts)) return null;
  const ok = d.parts.every((p) => !!p && typeof p.name === 'string' && Array.isArray(p.fields) && typeof p.shards === 'number' && Array.isArray(p.files) && p.files.length === p.shards);
  return ok ? d : null;
}

/** The index of one base, a forward followed at most twice, with the address it was read from; null when missing or foreign */
async function indexFrom(base: string, dataset: string, fetcher: Fetcher, timeoutMs: number, here?: string): Promise<{ index: DatasetIndex; from: string } | null> {
  let url = resolveUrl('index.json', base, here);
  for (let hop = 0; hop < 3; hop += 1) {
    const got = asIndex(await getJson(url, fetcher, timeoutMs), dataset);
    if (!got) return null;
    if ('moved' in got) url = resolveUrl(got.moved, url, here); else return { index: got, from: url };
  }
  return null;
}

/** One base: the index (a forward followed at most twice), then the files of the wanted parts; null when anything is missing or foreign */
async function loadFrom(base: string, dataset: string, want: Want, fetcher: Fetcher, timeoutMs: number, here?: string): Promise<Loaded | null> {
  const head = await indexFrom(base, dataset, fetcher, timeoutMs, here);
  if (!head) return null;
  const index = head.index;
  const url = head.from;
  const parts: Record<string, LoadedPart> = {};
  const found = index;
  const names = want.parts ?? found.parts.filter((p) => !want.fields || want.fields.some((f) => f !== found.key && p.fields.indexOf(f) >= 0)).map((p) => p.name);
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!;
    const entry = index.parts.filter((p) => p.name === name)[0];
    if (!entry) return null;
    const shards = want.keys ? Array.from(new Set(want.keys.map((k) => shardOf(k, entry.shards)))).sort((a, b) => a - b) : entry.files.map((_f, n) => n);
    const answers = await Promise.all(shards.map((n) => getJson(resolveUrl(entry.files[n]!, url, here), fetcher, timeoutMs)));
    const fields = entry.fields;
    if (fields[0] !== index.key) return null;
    let rows: unknown[][] = [];
    let oldest = '';
    for (let a = 0; a < answers.length; a += 1) {
      const f = answers[a] as { dataset?: unknown; part?: unknown; of?: unknown; shard?: unknown; generatedAt?: unknown; fields?: unknown; rows?: unknown } | undefined;
      if (!f || typeof f !== 'object' || f.dataset !== dataset || f.part !== name || f.of !== entry.shards || f.shard !== shards[a] || typeof f.generatedAt !== 'string' || !Array.isArray(f.fields) || !Array.isArray(f.rows)) return null;
      // the fields of a file are those of the index that named it: an index and a file of two layouts never meet in one table
      if ((f.fields as string[]).join('\n') !== fields.join('\n')) return null;
      const width = fields.length;
      if ((f.rows as unknown[]).some((r) => !Array.isArray(r) || r.length !== width)) return null;
      if (!oldest || f.generatedAt < oldest) oldest = f.generatedAt;
      rows = rows.concat(f.rows as unknown[][]);
    }
    if (want.keys) { const wanted = new Set(want.keys); rows = rows.filter((r) => wanted.has(String(r[0]))); }
    parts[name] = { fields: fields.slice(), rows, generatedAt: oldest || index.generatedAt };
  }
  return { index, from: url, parts };
}

/** The dataset named `dataset` from the first base (an api/ folder) that answers in full, or null: the caller then keeps what it had and asks again later */
export async function loadDataset(bases: string[], dataset: string, want: Want = {}, fetcher: Fetcher = (u, init) => fetch(u, init), timeoutMs: number = 15000, here?: string): Promise<Loaded | null> {
  for (let i = 0; i < bases.length; i += 1) {
    const got = await loadFrom(bases[i]!, dataset, want, fetcher, timeoutMs, here);
    if (got) return got;
  }
  return null;
}

/** The address of the detail file of a key, seen from the address of the index; null when the item has no details */
export function detailUrl(loaded: { index: DatasetIndex; from: string }, key: string, here?: string): string | null {
  const det = loaded.index.details;
  if (!det || typeof det !== 'object' || typeof det.dir !== 'string' || !det.dir) return null;
  return resolveUrl(`${det.dir}/${encodeURIComponent(key)}.json`, loaded.from, here);
}

/**
 * The detail document of one key: the index first (the bases and the forward rule of loadDataset, no part is loaded), then
 * <dir>/<key>.json; null when the item has no details, the file does not answer or its head names another dataset, detail or key.
 * A base that gives no whole answer is passed over for the next one, as in loadDataset
 */
export async function loadDetail(bases: string[], dataset: string, key: string, fetcher: Fetcher = (u, init) => fetch(u, init), timeoutMs: number = 15000, here?: string): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < bases.length; i += 1) {
    const head = await indexFrom(bases[i]!, dataset, fetcher, timeoutMs, here);
    if (!head) continue;
    const url = detailUrl(head, key, here);
    if (!url) continue;
    const doc = await getJson(url, fetcher, timeoutMs) as Record<string, unknown> | undefined;
    if (doc && typeof doc === 'object' && !Array.isArray(doc) && doc.schemaVersion === DATASET_SCHEMA_VERSION && doc.dataset === dataset && doc.detail === head.index.details!.dir && doc.key === key) return doc;
  }
  return null;
}

/** The item of the data repo `item` (one repo holds one item, named as the repo): the clone next to the page first, then the published site */
export function loadItem(item: string, want: Want = {}, mode: ApiMode = 'auto', fetcher?: Fetcher): Promise<Loaded | null> {
  return loadDataset(dataBases(item, mode), item, want, fetcher);
}

/** The loaded parts joined into one table by the row key: the key field, then every other field of the parts in the order asked; a key missing from a part gets nulls */
export function joinParts(loaded: Loaded, order: string[] = loaded.index.parts.map((p) => p.name)): Table {
  const key = loaded.index.key;
  const fields: string[] = [key];
  const byKey: Record<string, unknown[]> = {};
  const keys: string[] = [];
  let width = 1;
  order.forEach((name) => {
    const part = loaded.parts[name];
    if (!part) return;
    const add = part.fields.length - 1;
    part.fields.slice(1).forEach((f) => fields.push(f));
    part.rows.forEach((r) => {
      const k = String(r[0]);
      if (!byKey[k]) { byKey[k] = [k]; keys.push(k); }
      const row = byKey[k]!;
      while (row.length < width) row.push(null);
      for (let c = 1; c <= add; c += 1) row.push(r[c]);
    });
    width += add;
    keys.forEach((k) => { const row = byKey[k]!; while (row.length < width) row.push(null); });
  });
  return { fields, rows: keys.sort().map((k) => byKey[k]!) };
}
