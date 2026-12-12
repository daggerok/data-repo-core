/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * dataset - the writer side of pattern data-repo (shared core data-repo-core: a data repo pins the core, it keeps no copy of
 * this file). A data repo holds ONE heavy item, named as the repo (stocks-scores); its dataset is the folder api/:
 * index.json (the permanent entry file) plus part files beside it. A part is a group of columns of the same rows; a part larger
 * than FILE_MAX_BYTES is cut into shards by the hash of the row key, the count doubling until every file fits. An item may also
 * keep one detail file a key in one folder (`tickers/DEMO.json`), named by `details` of the index. Nothing here knows what the
 * item is: the caller gives its name, fields, rows and documents.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DATASET_SCHEMA_VERSION = 1;
/** No published file is larger: a part that would be is cut into more shards */
export const FILE_MAX_BYTES = 1048576;
/** The entry file stays small: every reader loads it first */
export const INDEX_MAX_BYTES = 262144;
/** Default budget of the item (all its files); an item declares its own in DatasetInput.maxBytes */
export const DATASET_MAX_BYTES = 16777216;
export const MAX_SHARDS = 4096;

export type Row = unknown[];
export type PartInput = { name: string; fields: string[]; rows: Row[] };
export type PartEntry = { name: string; fields: string[]; rows: number; shards: number; files: string[]; bytes: number };
/** One detail document a key, in the folder `dir` beside the parts; not every key needs one */
export type DetailsInput = { dir: string; docs: Record<string, Record<string, unknown>> };
export type DetailsEntry = { dir: string; files: number; bytes: number };
export type DatasetIndex = {
  schemaVersion: number; dataset: string; generatedAt: string; asOf: Record<string, string | null>; key: string;
  counts: { rows: number }; bytes: number; budget: number; parts: PartEntry[]; meta: Record<string, unknown>; details?: DetailsEntry;
};
export type DatasetInput = {
  dataset: string; generatedAt: string; asOf: Record<string, string | null>; key: string; parts: PartInput[]; meta: Record<string, unknown>; maxBytes?: number;
  details?: DetailsInput;
  /** true = the input holds only some keys, the published rest stays (mergePublished); never written into the index */
  partial?: boolean;
};
/** A dataset as published: the index, the rows of every part, the detail documents without their head */
export type Published = { index: DatasetIndex; parts: Record<string, { fields: string[]; rows: Row[] }>; docs: Record<string, Record<string, unknown>> };
export type Layout = { index: DatasetIndex; files: Record<string, string>; warnings: string[] };

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** A key that names a detail file: no slash, no leading dot */
export const DETAIL_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The four properties of the head of a detail file: a document may not hold them */
const DETAIL_HEAD = ['schemaVersion', 'dataset', 'detail', 'key'];
const J = (v: unknown): string => JSON.stringify(v === undefined ? null : v);
const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** `tickers/DEMO.json`: the path of the detail file of a key, from the dataset folder */
export const detailFile = (dir: string, key: string): string => `${dir}/${key}.json`;

/** The text of one detail file: a head line, then every property of the document on its own line, in the order of the document. No run time in it: a document that did not change gives the same bytes */
export function detailText(dataset: string, dir: string, key: string, doc: Record<string, unknown>): string {
  const names = Object.keys(doc);
  names.forEach((n) => { if (DETAIL_HEAD.indexOf(n) >= 0) throw new Error(`${dataset}: detail ${detailFile(dir, key)}: the property "${n}" is a reserved name`); });
  const head = `{"schemaVersion": ${DATASET_SCHEMA_VERSION}, "dataset": ${J(dataset)}, "detail": ${J(dir)}, "key": ${J(key)}`;
  return names.length ? `${head},\n${names.map((n) => `${J(n)}: ${J(doc[n])}`).join(',\n')}\n}\n` : `${head}\n}\n`;
}

/** FNV-1a, 32 bit, over the UTF-16 code units of the text */
export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

/** The shard of a row key; 0 when the part has one file */
export const shardOf = (key: string, shards: number): number => (shards <= 1 ? 0 : fnv1a32(key) % shards);

/** `values.json` for one file, `values.3of8.json` for a shard: the count is in the name, so a reader holding an older index never reads a file of another layout */
export const partFile = (part: string, shard: number, shards: number): string => (shards <= 1 ? `${part}.json` : `${part}.${shard}of${shards}.json`);

/** The text of one part file: a head line, the fields, then one row a line sorted by key */
export function partText(dataset: string, part: string, shard: number, shards: number, generatedAt: string, fields: string[], rows: Row[]): string {
  const sorted = rows.slice().sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0));
  const body = sorted.length ? `[\n${sorted.map((r) => J(r)).join(',\n')}\n]` : '[]';
  return `{"schemaVersion": ${DATASET_SCHEMA_VERSION}, "dataset": ${J(dataset)}, "part": ${J(part)}, "shard": ${shard}, "of": ${shards}, "generatedAt": ${J(generatedAt)},\n"fields": ${J(fields)},\n"rows": ${body}\n}\n`;
}

/** The rows of every shard for a count */
function cut(rows: Row[], shards: number): Row[][] {
  const out: Row[][] = [];
  for (let i = 0; i < shards; i += 1) out.push([]);
  rows.forEach((r) => { out[shardOf(String(r[0]), shards)]!.push(r); });
  return out;
}

/** The file texts of a part: the smallest power of two of shards, not below `minShards`, with every file within `fileMaxBytes` */
export function partFiles(dataset: string, part: PartInput, generatedAt: string, minShards: number, fileMaxBytes: number): { shards: number; texts: string[] } {
  let shards = 1;
  while (shards < minShards) shards *= 2;
  for (; shards <= MAX_SHARDS; shards *= 2) {
    const texts = cut(part.rows, shards).map((rows, i) => partText(dataset, part.name, i, shards, generatedAt, part.fields, rows));
    if (texts.every((t) => bytesOf(t) <= fileMaxBytes)) return { shards, texts };
  }
  throw new Error(`${dataset}: part ${part.name} does not fit ${fileMaxBytes} bytes a file even in ${MAX_SHARDS} shards (one row is too large)`);
}

/** The entry file: a few lines, the parts one a line */
export function indexText(index: DatasetIndex): string {
  return `{"schemaVersion": ${index.schemaVersion}, "dataset": ${J(index.dataset)}, "generatedAt": ${J(index.generatedAt)}, "asOf": ${J(index.asOf)}, "key": ${J(index.key)}, "counts": ${J(index.counts)}, "bytes": ${index.bytes}, "budget": ${index.budget},\n`
    + `"parts": [\n${index.parts.map((p) => J(p)).join(',\n')}\n],\n`
    + (index.details ? `"details": ${J({ dir: index.details.dir, files: index.details.files, bytes: index.details.bytes })},\n` : '')
    + `"meta": ${J(index.meta)}\n}\n`;
}

/**
 * Pure: every file of the dataset as path -> text ("index.json" included). `previous` is the published index (null the first time):
 * a part never gets fewer shards than it had, so the files do not flap around the limit. Throws, before anything is written, when the
 * input breaks the contract or the dataset is above its budget; `warnings` names a dataset at 80% of it or more
 */
export function layoutDataset(input: DatasetInput, previous: DatasetIndex | null, fileMaxBytes: number = FILE_MAX_BYTES): Layout {
  if (!NAME.test(input.dataset)) throw new Error(`dataset "${input.dataset}" is not an item name: a-z0-9 words joined by single dashes, the name of its repo`);
  if (!input.parts.length) throw new Error(`${input.dataset}: no parts`);
  const seen: Record<string, boolean> = {};
  const keysOf = (p: PartInput): string => p.rows.map((r) => String(r[0])).sort().join('\n');
  const firstKeys = keysOf(input.parts[0]!);
  input.parts.forEach((p) => {
    if (!NAME.test(p.name) || p.name === 'index' || seen[p.name]) throw new Error(`${input.dataset}: part name "${p.name}" is not a unique a-z0-9 name`);
    seen[p.name] = true;
    if (p.fields[0] !== input.key) throw new Error(`${input.dataset}: part ${p.name} must start with the key field "${input.key}"`);
    if (new Set(p.fields).size !== p.fields.length) throw new Error(`${input.dataset}: part ${p.name} lists a field twice`);
    if (p.rows.some((r) => !Array.isArray(r) || r.length !== p.fields.length || typeof r[0] !== 'string' || !r[0])) throw new Error(`${input.dataset}: part ${p.name} has a row of another width or without a key`);
    if (new Set(p.rows.map((r) => r[0])).size !== p.rows.length) throw new Error(`${input.dataset}: part ${p.name} has a key twice`);
    if (keysOf(p) !== firstKeys) throw new Error(`${input.dataset}: part ${p.name} does not hold the same keys as part ${input.parts[0]!.name}`);
  });
  const files: Record<string, string> = {};
  let total = 0;
  const parts: PartEntry[] = input.parts.map((p) => {
    const before = previous ? previous.parts.filter((q) => q.name === p.name)[0] : undefined;
    const made = partFiles(input.dataset, p, input.generatedAt, before ? before.shards : 1, fileMaxBytes);
    const list = made.texts.map((_t, i) => partFile(p.name, i, made.shards));
    let bytes = 0;
    made.texts.forEach((t, i) => { files[list[i]!] = t; bytes += bytesOf(t); });
    total += bytes;
    return { name: p.name, fields: p.fields.slice(), rows: p.rows.length, shards: made.shards, files: list, bytes };
  });
  let details: DetailsEntry | undefined;
  if (input.details) {
    const dir = input.details.dir;
    const first = input.parts[0]!;
    if (!NAME.test(dir) || dir === 'index' || seen[dir]) throw new Error(`${input.dataset}: details dir "${dir}" is not an a-z0-9 name apart from index and the part names`);
    const keys = new Set(first.rows.map((r) => String(r[0])));
    const lower: Record<string, string> = {};
    let bytes = 0;
    const docKeys = Object.keys(input.details.docs).sort();
    docKeys.forEach((key) => {
      if (!DETAIL_KEY.test(key) || !keys.has(key)) throw new Error(`${input.dataset}: detail ${key} is not a key of part ${first.name}${DETAIL_KEY.test(key) ? '' : ` that can name a file (${DETAIL_KEY.source})`}`);
      const low = key.toLowerCase();
      if (lower[low] !== undefined) throw new Error(`${input.dataset}: details ${lower[low]} and ${key} differ only by case: their files would be one file on a case-blind disk`);
      lower[low] = key;
      const text = detailText(input.dataset, dir, key, input.details!.docs[key]!);
      const size = bytesOf(text);
      if (size > fileMaxBytes) throw new Error(`${input.dataset}: detail ${detailFile(dir, key)} is ${size} bytes, above ${fileMaxBytes}`);
      files[detailFile(dir, key)] = text;
      bytes += size;
    });
    total += bytes;
    details = { dir, files: docKeys.length, bytes };
  }
  const budget = input.maxBytes ?? DATASET_MAX_BYTES;
  const index: DatasetIndex = {
    schemaVersion: DATASET_SCHEMA_VERSION, dataset: input.dataset, generatedAt: input.generatedAt, asOf: input.asOf, key: input.key,
    counts: { rows: input.parts[0]!.rows.length }, bytes: total, budget, parts, meta: input.meta,
  };
  if (details) index.details = details;
  const text = indexText(index);
  if (bytesOf(text) > INDEX_MAX_BYTES) throw new Error(`${input.dataset}: index.json is ${bytesOf(text)} bytes, above ${INDEX_MAX_BYTES}: move the large meta into a part`);
  files['index.json'] = text;
  if (total > budget) throw new Error(`${input.dataset} is ${total} bytes, above its budget of ${budget}: nothing was written, the published files stay. Shrink it by the growth rule of pattern data-repo, never raise the budget to pass a run`);
  const warnings = total >= budget * 0.8 ? [`${input.dataset} is ${total} bytes, ${Math.round(total / budget * 100)}% of its budget of ${budget}`] : [];
  return { index, files, warnings };
}

/** An index of this schema, a forward to another index, or null */
export function parseIndex(json: unknown): DatasetIndex | { moved: string } | null {
  const d = json as DatasetIndex & { moved?: unknown };
  if (!d || typeof d !== 'object' || d.schemaVersion !== DATASET_SCHEMA_VERSION || typeof d.dataset !== 'string') return null;
  if (typeof d.moved === 'string' && d.moved) return { moved: d.moved };
  if (typeof d.generatedAt !== 'string' || typeof d.key !== 'string' || !Array.isArray(d.parts)) return null;
  const ok = d.parts.every((p) => !!p && typeof p.name === 'string' && Array.isArray(p.fields) && typeof p.shards === 'number' && Array.isArray(p.files) && p.files.length === p.shards);
  const det = d.details;
  const detailsOk = det === undefined || (!!det && typeof det === 'object' && typeof det.dir === 'string' && typeof det.files === 'number' && typeof det.bytes === 'number');
  return ok && detailsOk ? d : null;
}

/** The published index of a dataset folder, or null */
export function readIndex(dir: string): DatasetIndex | null {
  try {
    const parsed = parseIndex(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')));
    return parsed && !('moved' in parsed) ? parsed : null;
  } catch { return null; }
}

/** The dataset as published in `dir`: the index, the rows of every part, the detail documents without their four head properties; null when there is no index or a file it names is missing or broken */
export function readPublished(dir: string): Published | null {
  const index = readIndex(dir);
  if (!index) return null;
  const broken = (what: string): Error => new Error(`${index.dataset}: ${what} is missing or broken`);
  try {
    const parts: Published['parts'] = {};
    index.parts.forEach((p) => {
      const rows: Row[] = [];
      p.files.forEach((name) => {
        const file = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { schemaVersion?: unknown; dataset?: unknown; part?: unknown; fields?: unknown; rows?: unknown };
        if (file.schemaVersion !== DATASET_SCHEMA_VERSION || file.dataset !== index.dataset || file.part !== p.name || J(file.fields) !== J(p.fields) || !Array.isArray(file.rows)) throw broken(name);
        (file.rows as Row[]).forEach((r) => { rows.push(r); });
      });
      if (rows.length !== p.rows) throw broken(p.name);
      parts[p.name] = { fields: p.fields.slice(), rows };
    });
    const docs: Published['docs'] = {};
    const details = index.details;
    if (details) {
      const names = readdirSync(join(dir, details.dir)).filter((n) => n.endsWith('.json')).sort();
      if (names.length !== details.files) throw broken(details.dir);
      names.forEach((name) => {
        const key = name.slice(0, -'.json'.length);
        const doc = JSON.parse(readFileSync(join(dir, details.dir, name), 'utf8')) as Record<string, unknown>;
        if (!doc || typeof doc !== 'object' || doc.schemaVersion !== DATASET_SCHEMA_VERSION || doc.dataset !== index.dataset || doc.detail !== details.dir || doc.key !== key) throw broken(detailFile(details.dir, key));
        const rest: Record<string, unknown> = {};
        Object.keys(doc).forEach((n) => { if (DETAIL_HEAD.indexOf(n) < 0) rest[n] = doc[n]; });
        docs[key] = rest;
      });
    }
    return { index, parts, docs };
  } catch { return null; }
}

/**
 * Pure. `input.partial` not true or nothing published -> the input without `partial`. Else, for every part, the published rows of
 * the keys the input does not hold, then the rows of the input; the same for the detail documents (a key the input holds keeps
 * only the document of the input, none when the input gives none); generatedAt, asOf, meta and maxBytes are those of the input.
 * Throws when the input names other parts, other fields of a part or another details folder than the published dataset
 */
export function mergePublished(input: DatasetInput, published: Published | null): DatasetInput {
  const out: DatasetInput = { ...input };
  delete out.partial;
  if (input.partial !== true || !published) return out;
  const refuse = (what: string): Error => new Error(`${input.dataset}: a run for some keys cannot change the parts or fields (${what}): run it for every key`);
  const before = published.index.parts;
  for (let i = 0; i < Math.max(before.length, input.parts.length); i += 1) {
    const now = input.parts[i];
    const was = before[i];
    if (!now || !was || now.name !== was.name) throw refuse(now ? now.name : was!.name);
    if (J(now.fields) !== J(was.fields)) throw refuse(now.name);
  }
  const dirNow = input.details ? input.details.dir : null;
  const dirWas = published.index.details ? published.index.details.dir : null;
  if (dirNow !== dirWas) throw refuse('details');
  const held = new Set(input.parts[0]!.rows.map((r) => String(r[0])));
  out.parts = input.parts.map((p) => {
    const kept = (published.parts[p.name] || { rows: [] }).rows.filter((r) => !held.has(String(r[0])));
    return { name: p.name, fields: p.fields.slice(), rows: kept.concat(p.rows) };
  });
  if (input.details) {
    const docs: Record<string, Record<string, unknown>> = {};
    Object.keys(published.docs).forEach((key) => { if (!held.has(key)) docs[key] = published.docs[key]!; });
    Object.keys(input.details.docs).forEach((key) => { docs[key] = input.details!.docs[key]!; });
    out.details = { dir: input.details.dir, docs };
  }
  return out;
}

/**
 * Writes a layout into `dir`: only files whose text changed (tmp file + rename), the parts and the detail files first, index.json last,
 * then the json files of the folder and of the details folder that the new layout does not name are removed (names in `written` and
 * `removed` are seen from `dir`: `values.json`, `tickers/DEMO.json`). Returns what it did; nothing written means the data did not change
 */
export function writeDataset(dir: string, layout: Layout): { written: string[]; removed: string[] } {
  mkdirSync(dir, { recursive: true });
  const details = layout.index.details;
  if (details) mkdirSync(join(dir, details.dir), { recursive: true });
  const written: string[] = [];
  const put = (name: string): void => {
    const path = join(dir, name);
    const text = layout.files[name]!;
    if (existsSync(path) && readFileSync(path, 'utf8') === text) return;
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
    written.push(name);
  };
  Object.keys(layout.files).filter((n) => n !== 'index.json').sort().forEach(put);
  put('index.json');
  let removed = readdirSync(dir).sort().filter((n) => n.endsWith('.json') && !(n in layout.files));
  if (details) removed = removed.concat(readdirSync(join(dir, details.dir)).sort().map((n) => `${details.dir}/${n}`).filter((n) => n.endsWith('.json') && !(n in layout.files)));
  removed.forEach((n) => rmSync(join(dir, n)));
  return { written, removed };
}
