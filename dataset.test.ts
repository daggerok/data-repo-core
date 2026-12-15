/// <reference types="bun" />
/// <reference types="node" />
// The tests of the shared core of the data repos: the writer (lib/dataset.ts), the runner (update-data.ts), the check (check.ts)
// and the inputs (lib/inputs.ts). Nothing here knows the item of a data repo (that is item.test.ts in each data repo).
// Inline made-up rows, no network, every file under a per-test folder that is removed in `finally`
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkApi, checkDataset, checkDocs, README_SECTIONS } from './check';
import { detailText, fnv1a32, layoutDataset, mergePublished, partFile, readPublished, shardOf, writeDataset, type DatasetInput } from './lib/dataset';
import { readInput } from './lib/inputs';
import { inputsMode, run, updateMain, UPDATE_HELP, type Io, type Processor } from './update-data';

const input: DatasetInput = {
  dataset: 'stocks-scores', generatedAt: '2026-12-11T08:55:51Z', asOf: { feed: '2026-12-11T08:55:51Z', price: '2026-12-10' }, key: 'ticker',
  parts: [
    { name: 'levels', fields: ['ticker', 'businessType', 'cDemoA', 'cDemoB', 'tags', 'stops'], rows: [['DEMO', 'regular', 2, -1, [], []], ['AAAA', 'regular', 3, null, ['demoTag'], []], ['1111', 'bank', null, -3, [], ['stopDemo']]] },
    { name: 'values', fields: ['ticker', 'name', 'price', 'demoRaw'], rows: [['1111', 'Demo Bank', 11.11, null], ['AAAA', 'Demo One', 101.25, 0.4321], ['DEMO', 'Demo Two', 24.1, 12]] },
  ],
  meta: { criteriaVersion: 2 },
};
const good: Processor = { dataset: 'stocks-scores', build: async () => input };
const tmp = (name: string): string => join(__dirname, `.tmp-test-${process.pid}-${name}`);
const io = (lines: string[], siblings = '/nowhere'): Io => ({ siblings, inputs: 'auto', fetch: async () => new Response('', { status: 404 }), log: (l) => { lines.push(l); }, argv: [], env: {} });

describe('dataset', () => {
  test('hash and file names', () => {
    expect(fnv1a32('')).toBe(2166136261);
    expect(fnv1a32('a')).toBe(3826002220);
    expect(shardOf('AAAA', 1)).toBe(0);
    expect(['AAAA', 'BBBB', 'DEMO', '1111', 'BRK-B'].map((t) => shardOf(t, 4))).toEqual(['AAAA', 'BBBB', 'DEMO', '1111', 'BRK-B'].map((t) => fnv1a32(t) % 4));
    expect([partFile('values', 0, 1), partFile('values', 3, 8)]).toEqual(['values.json', 'values.3of8.json']);
  });

  test('one file a part, rows sorted by key, the same text for the same input', () => {
    const l = layoutDataset(input, null);
    expect(Object.keys(l.files).sort()).toEqual(['index.json', 'levels.json', 'values.json']);
    expect(l.index.parts.map((p) => [p.name, p.shards, p.rows])).toEqual([['levels', 1, 3], ['values', 1, 3]]);
    expect(l.files['levels.json']).toBe('{"schemaVersion": 1, "dataset": "stocks-scores", "part": "levels", "shard": 0, "of": 1, "generatedAt": "2026-12-11T08:55:51Z",\n"fields": ["ticker","businessType","cDemoA","cDemoB","tags","stops"],\n"rows": [\n["1111","bank",null,-3,[],["stopDemo"]],\n["AAAA","regular",3,null,["demoTag"],[]],\n["DEMO","regular",2,-1,[],[]]\n]\n}\n');
    expect(l.index.bytes).toBe(Buffer.byteLength(l.files['levels.json']!) + Buffer.byteLength(l.files['values.json']!));
    expect(l.index.budget).toBe(16777216);
    expect(layoutDataset(input, null).files['index.json']).toBe(l.files['index.json']);
  });

  test('a part above the file limit is cut into shards and never gets fewer', () => {
    const many: DatasetInput = { ...input, parts: [{ name: 'levels', fields: ['ticker', 'n'], rows: Array.from({ length: 40 }, (_v, i) => [`T${String(i).padStart(2, '0')}`, i]) }] };
    const cut = layoutDataset(many, null, 400);
    const part = cut.index.parts[0]!;
    expect(part.shards).toBeGreaterThan(1);
    expect(part.files.every((f) => Buffer.byteLength(cut.files[f]!) <= 400)).toBe(true);
    expect(part.files[0]).toBe(`levels.0of${part.shards}.json`);
    const first = layoutDataset(input, null);
    const kept = layoutDataset(input, { ...first.index, parts: first.index.parts.map((p) => (p.name === 'values' ? { ...p, shards: 4 } : p)) });
    expect(kept.index.parts.map((p) => p.shards)).toEqual([1, 4]);
    expect(() => layoutDataset({ ...many, parts: [{ name: 'levels', fields: ['ticker', 'n'], rows: [['AAAA', 'x'.repeat(500)]] }] }, null, 400)).toThrow(/one row is too large/);
  });

  test('budget and contract errors are thrown before anything is written', () => {
    expect(() => layoutDataset({ ...input, maxBytes: 100 }, null)).toThrow(/above its budget of 100/);
    expect(layoutDataset({ ...input, maxBytes: Math.ceil(layoutDataset(input, null).index.bytes / 0.9) }, null).warnings.length).toBe(1);
    expect(() => layoutDataset({ ...input, dataset: 'Stocks-scores' }, null)).toThrow(/is not an item name/);
    expect(() => layoutDataset({ ...input, dataset: 'scores/stocks' }, null)).toThrow(/is not an item name/);
    expect(() => layoutDataset({ ...input, parts: [{ ...input.parts[0]!, fields: ['ticker', 'a', 'a', 'b', 'c', 'd'] }] }, null)).toThrow(/lists a field twice/);
    expect(() => layoutDataset({ ...input, parts: [input.parts[0]!, { ...input.parts[1]!, rows: input.parts[1]!.rows.slice(1) }] }, null)).toThrow(/does not hold the same keys/);
  });
});

describe('update-data and check', () => {
  test('a run writes the item into api/, a second run writes nothing, the check passes', async () => {
    const api = join(tmp('run'), 'api');
    try {
      const lines: string[] = [];
      expect(await run(good, api, io(lines))).toBe('built');
      expect(readdirSync(api).sort()).toEqual(['index.json', 'levels.json', 'values.json']);
      expect(await run(good, api, io(lines))).toBe('unchanged');
      const ok = checkApi(api, 'stocks-scores');
      expect(ok.errors).toEqual([]);
      expect(ok.lines[0]).toMatch(/^stocks-scores: 3 rows, 3 files, \d+ bytes, 0% of 16777216$/);
      expect(checkApi(api, 'etfs-scores').errors.some((e) => /index\.json says dataset "stocks-scores"/.test(e))).toBe(true);
      const file = join(api, 'values.json');
      writeFileSync(file, readFileSync(file, 'utf8').replace('"Demo One"', '"Demo One changed by hand"'));
      expect(checkApi(api, 'stocks-scores').errors.some((e) => /the index says/.test(e))).toBe(true);
    } finally { rmSync(tmp('run'), { recursive: true, force: true }); }
  });

  test('a failed run keeps the published files', async () => {
    const api = join(tmp('fail'), 'api');
    try {
      const lines: string[] = [];
      expect(await run(good, api, io(lines))).toBe('built');
      const before = readFileSync(join(api, 'index.json'), 'utf8');
      const over: Processor = { dataset: 'stocks-scores', build: async () => ({ ...input, generatedAt: '2026-12-12T00:00:00Z', maxBytes: 100 }) };
      expect(await run(over, api, io(lines))).toBe('failed');
      expect(lines.some((l) => /stocks-scores \] FAILED, the published files stay: stocks-scores is \d+ bytes, above its budget of 100/.test(l))).toBe(true);
      const none: Processor = { dataset: 'stocks-scores', build: async () => null };
      expect(await run(none, api, io(lines))).toBe('kept');
      const other: Processor = { dataset: 'etfs-scores', build: async () => input };
      expect(await run(other, api, io(lines))).toBe('failed');
      expect(lines.some((l) => /the processor of etfs-scores returned stocks-scores/.test(l))).toBe(true);
      expect(readFileSync(join(api, 'index.json'), 'utf8')).toBe(before);
      expect(readdirSync(api).sort()).toEqual(['index.json', 'levels.json', 'values.json']);
    } finally { rmSync(tmp('fail'), { recursive: true, force: true }); }
  });

  test('README.md is the only markdown file, names the item and its address and has every section with text', () => {
    const root = tmp('docs');
    try {
      mkdirSync(join(root, 'docs'), { recursive: true });
      const readme = ['# stocks-scores', '', 'https://daggerok.github.io/stocks-scores/api/index.json', ''].concat(README_SECTIONS.map((h) => `${h}\n\nmade-up text\n`)).join('\n');
      writeFileSync(join(root, 'README.md'), readme);
      expect(checkDocs(root, 'stocks-scores')).toEqual([]);
      expect(checkDocs(root, 'etfs-scores')).toEqual(['README.md must start with the line "# etfs-scores"', 'README.md does not name the address https://daggerok.github.io/etfs-scores/api/index.json']);
      writeFileSync(join(root, 'docs', 'NOTES.md'), 'made-up notes');
      expect(checkDocs(root, 'stocks-scores')).toEqual(['docs/NOTES.md: README.md is the only markdown file of a data repo, move its text there']);
      rmSync(join(root, 'docs', 'NOTES.md'));
      writeFileSync(join(root, 'README.md'), readme.replace('## Sources\n\nmade-up text\n', '## Sources\n'));
      expect(checkDocs(root, 'stocks-scores')).toEqual(['README.md: the section "## Sources" is empty']);
      writeFileSync(join(root, 'README.md'), readme.replace('## Who reads it', '## Readers'));
      expect(checkDocs(root, 'stocks-scores')).toEqual(['README.md lacks the section "## Who reads it"']);
      rmSync(join(root, 'README.md'));
      expect(checkDocs(root, 'stocks-scores')).toEqual(['README.md is missing']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('controls and inputs: the clone next to the repo first, then the published site', async () => {
    expect([inputsMode(undefined), inputsMode('local'), inputsMode('remote')]).toEqual(['auto', 'local', 'remote']);
    expect(() => inputsMode('fast')).toThrow(/DATA_INPUTS must be auto, local or remote/);
    const siblings = tmp('inputs');
    try {
      mkdirSync(join(siblings, 'Demo', 'api', 'demo'), { recursive: true });
      writeFileSync(join(siblings, 'Demo', 'api', 'demo', 'index.json'), '{"from": "clone"}');
      const asked: string[] = [];
      const remote: Io = { siblings, inputs: 'auto', fetch: async (url) => { asked.push(url); return new Response('{"from": "site"}', { status: 200 }); }, log: () => undefined, argv: [], env: {} };
      expect(await readInput(remote, 'Demo', 'api/demo/index.json')).toEqual({ from: 'clone' });
      expect(await readInput(remote, 'Other', 'api/other/index.json')).toEqual({ from: 'site' });
      expect(asked).toEqual(['https://daggerok.github.io/Other/api/other/index.json']);
      expect(await readInput({ ...remote, inputs: 'remote' }, 'Demo', 'api/demo/index.json')).toEqual({ from: 'site' });
      expect(await readInput({ ...remote, inputs: 'local' }, 'Other', 'api/other/index.json')).toBeUndefined();
    } finally { rmSync(siblings, { recursive: true, force: true }); }
  });
});

// The input D of step K2 (plan heavy-data-repos): two keys, a detail document for one of them
const D: DatasetInput = {
  dataset: 'demo-item', generatedAt: '2026-01-01T00:00:00Z', asOf: { feed: '2026-01-01T00:00:00Z' }, key: 'ticker',
  parts: [{ name: 'values', fields: ['ticker', 'price'], rows: [['AAAA', 101.25], ['DEMO', 24.1]] }], meta: {},
  details: { dir: 'tickers', docs: { DEMO: { source: { price: 24.1 }, annual: [] } } },
};
const DEMO_TEXT = '{"schemaVersion": 1, "dataset": "demo-item", "detail": "tickers", "key": "DEMO",\n"source": {"price":24.1},\n"annual": []\n}\n';

describe('detail files', () => {
  test('the text of a detail file: the head, then one property a line; reserved names throw', () => {
    expect(detailText('demo-item', 'tickers', 'DEMO', { source: { price: 24.1 }, annual: [] })).toBe(DEMO_TEXT);
    expect(detailText('demo-item', 'tickers', 'DEMO', {})).toBe('{"schemaVersion": 1, "dataset": "demo-item", "detail": "tickers", "key": "DEMO"\n}\n');
    expect(() => detailText('demo-item', 'tickers', 'DEMO', { key: 1 })).toThrow(/is a reserved name/);
  });

  test('the layout holds one file a document under its folder, named by the index and counted in its bytes', () => {
    const l = layoutDataset(D, null);
    expect(Object.keys(l.files).sort()).toEqual(['index.json', 'tickers/DEMO.json', 'values.json']);
    expect(l.files['tickers/DEMO.json']).toBe(DEMO_TEXT);
    expect(l.index.details).toEqual({ dir: 'tickers', files: 1, bytes: Buffer.byteLength(DEMO_TEXT) });
    expect(l.index.bytes).toBe(Buffer.byteLength(l.files['values.json']!) + Buffer.byteLength(DEMO_TEXT));
    expect(l.files['index.json']).toContain('"details": {"dir":"tickers","files":1,"bytes":');
    const plain: DatasetInput = { ...D };
    delete plain.details;
    expect(layoutDataset(plain, null).files['index.json']).not.toContain('"details"');
  });

  test('a document of another key, a dir of a part, keys apart only by case and a file above the limit throw', () => {
    expect(() => layoutDataset({ ...D, details: { dir: 'tickers', docs: { NOPE: {} } } }, null)).toThrow(/is not a key of part values/);
    expect(() => layoutDataset({ ...D, details: { dir: 'values', docs: {} } }, null)).toThrow(/details dir/);
    const both: DatasetInput = { ...D, parts: [{ name: 'values', fields: ['ticker', 'price'], rows: [['Demo', 1], ['DEMO', 2]] }], details: { dir: 'tickers', docs: { Demo: {}, DEMO: {} } } };
    expect(() => layoutDataset(both, null)).toThrow(/differ only by case/);
    expect(() => layoutDataset({ ...D, details: { dir: 'tickers', docs: { DEMO: { note: 'x'.repeat(2000) } } } }, null, 1024)).toThrow(/detail tickers\/DEMO\.json is \d+ bytes, above 1024/);
  });

  test('writeDataset writes and removes detail files in their folder; the check reads them against the index', () => {
    const api = join(tmp('details'), 'api');
    try {
      expect(writeDataset(api, layoutDataset(D, null)).written).toContain('tickers/DEMO.json');
      expect(writeDataset(api, layoutDataset(D, null))).toEqual({ written: [], removed: [] });
      expect(checkDataset(api, 'demo-item').errors).toEqual([]);
      writeFileSync(join(api, 'tickers', 'ZZZZ.json'), '{"schemaVersion": 1, "dataset": "demo-item", "detail": "tickers", "key": "ZZZZ"\n}\n');
      expect(checkDataset(api, 'demo-item').errors.some((e) => e.indexOf('ZZZZ') >= 0)).toBe(true);
      rmSync(join(api, 'tickers', 'ZZZZ.json'));
      rmSync(join(api, 'tickers', 'DEMO.json'));
      expect(checkDataset(api, 'demo-item').errors.some((e) => e.indexOf('tickers') >= 0)).toBe(true);
      writeDataset(api, layoutDataset(D, null));
      expect(writeDataset(api, layoutDataset({ ...D, details: { dir: 'tickers', docs: {} } }, null)).removed).toEqual(['tickers/DEMO.json']);
    } finally { rmSync(tmp('details'), { recursive: true, force: true }); }
  });

  test('updateMain prints the help for -h, --help and help and builds nothing', async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try {
      const none: Processor = { dataset: 'demo-item', build: async () => { throw new Error('must not build'); } };
      for (const flag of ['-h', '--help', 'help']) expect(await updateMain(none, tmp('help'), [flag], {})).toBeNull();
    } finally { console.log = orig; }
    expect(lines).toEqual([UPDATE_HELP, UPDATE_HELP, UPDATE_HELP]);
    ['-h, --help', 'DATA_INPUTS', 'no -l or -p'].forEach((part) => expect(UPDATE_HELP).toContain(part));
  });

  test('updateMain hands its arguments and environment to the item', async () => {
    let seen: Io | null = null;
    const none: Processor = { dataset: 'demo-item', build: async (got) => { seen = got; return null; } };
    expect(await updateMain(none, tmp('argv'), ['DEMO'], { TICKERS: 'AAAA' })).toBe('kept');
    const got = seen as Io | null;
    expect(got!.argv).toEqual(['DEMO']);
    expect(got!.env.TICKERS).toBe('AAAA');
  });
});

// Step K3 (plan heavy-data-repos): P is D with a document for both keys; a run for DEMO only keeps AAAA as published
const P: DatasetInput = { ...D, details: { dir: 'tickers', docs: { AAAA: { a: 1 }, DEMO: { a: 2 } } } };
const SOME: DatasetInput = { ...D, partial: true, parts: [{ name: 'values', fields: ['ticker', 'price'], rows: [['DEMO', 30]] }], details: { dir: 'tickers', docs: { DEMO: { a: 3 } } } };
const item = (made: DatasetInput): Processor => ({ dataset: 'demo-item', build: async () => made });
const filesOf = (api: string): Record<string, string> => {
  const out: Record<string, string> = {};
  readdirSync(api).forEach((n) => { if (n.endsWith('.json')) out[n] = readFileSync(join(api, n), 'utf8'); });
  readdirSync(join(api, 'tickers')).forEach((n) => { out[`tickers/${n}`] = readFileSync(join(api, 'tickers', n), 'utf8'); });
  return out;
};

describe('a run for some keys', () => {
  test('readPublished reads the rows of every part and the documents without their head', () => {
    const root = tmp('published');
    try {
      const api = join(root, 'api');
      writeDataset(api, layoutDataset(P, null));
      const got = readPublished(api);
      expect(got!.parts.values!.rows).toEqual([['AAAA', 101.25], ['DEMO', 24.1]]);
      expect(got!.docs).toEqual({ AAAA: { a: 1 }, DEMO: { a: 2 } });
      mkdirSync(join(root, 'empty'), { recursive: true });
      expect(readPublished(join(root, 'empty'))).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('mergePublished keeps the published rows and documents of the keys the input does not hold', () => {
    const api = join(tmp('merge'), 'api');
    try {
      writeDataset(api, layoutDataset(P, null));
      const merged = mergePublished(SOME, readPublished(api));
      expect(merged.parts[0]!.rows).toEqual([['AAAA', 101.25], ['DEMO', 30]]);
      expect(merged.details!.docs).toEqual({ AAAA: { a: 1 }, DEMO: { a: 3 } });
      expect('partial' in merged).toBe(false);
      const bare = mergePublished({ ...SOME, details: { dir: 'tickers', docs: {} } }, readPublished(api));
      expect(bare.details!.docs).toEqual({ AAAA: { a: 1 } });
    } finally { rmSync(tmp('merge'), { recursive: true, force: true }); }
  });

  test('run with a partial input writes only the changed key, a repeat writes nothing', async () => {
    const api = join(tmp('partial-run'), 'api');
    try {
      writeDataset(api, layoutDataset(P, null));
      const aaaa = readFileSync(join(api, 'tickers', 'AAAA.json'), 'utf8');
      const lines: string[] = [];
      expect(await run(item(SOME), api, io(lines))).toBe('built');
      expect(readFileSync(join(api, 'tickers', 'AAAA.json'), 'utf8')).toBe(aaaa);
      expect(readFileSync(join(api, 'tickers', 'DEMO.json'), 'utf8')).toContain('"a": 3');
      const index = JSON.parse(readFileSync(join(api, 'index.json'), 'utf8')) as { counts: { rows: number } };
      expect(index.counts.rows).toBe(2);
      expect(readFileSync(join(api, 'index.json'), 'utf8')).not.toContain('partial');
      expect(await run(item(SOME), api, io(lines))).toBe('unchanged');
      expect(checkDataset(api, 'demo-item').errors).toEqual([]);
    } finally { rmSync(tmp('partial-run'), { recursive: true, force: true }); }
  });

  test('a partial input with other fields throws and the run keeps the published files', async () => {
    const api = join(tmp('partial-fields'), 'api');
    try {
      writeDataset(api, layoutDataset(P, null));
      const before = filesOf(api);
      const wider: DatasetInput = { ...SOME, parts: [{ name: 'values', fields: ['ticker', 'price', 'name'], rows: [['DEMO', 30, 'Demo Two']] }] };
      expect(() => mergePublished(wider, readPublished(api))).toThrow(/cannot change the parts or fields \(values\)/);
      const lines: string[] = [];
      expect(await run(item(wider), api, io(lines))).toBe('failed');
      expect(lines.some((l) => /cannot change the parts or fields \(values\): run it for every key/.test(l))).toBe(true);
      expect(filesOf(api)).toEqual(before);
      expect(() => mergePublished({ ...SOME, parts: [{ ...SOME.parts[0]!, name: 'prices' }] }, readPublished(api))).toThrow(/\(prices\)/);
      expect(() => mergePublished({ ...SOME, details: { dir: 'docs', docs: {} } }, readPublished(api))).toThrow(/\(details\)/);
    } finally { rmSync(tmp('partial-fields'), { recursive: true, force: true }); }
  });

  test('a partial input with nothing published keeps only its rows; the same input without partial drops the rest', async () => {
    const root = tmp('partial-empty');
    try {
      const empty = join(root, 'empty');
      mkdirSync(empty, { recursive: true });
      expect(mergePublished(SOME, readPublished(empty)).parts[0]!.rows).toEqual([['DEMO', 30]]);
      const api = join(root, 'api');
      writeDataset(api, layoutDataset(P, null));
      const whole: DatasetInput = { ...SOME };
      delete whole.partial;
      expect(await run(item(whole), api, io([]))).toBe('built');
      const index = JSON.parse(readFileSync(join(api, 'index.json'), 'utf8')) as { counts: { rows: number } };
      expect(index.counts.rows).toBe(1);
      expect(readdirSync(join(api, 'tickers'))).toEqual(['DEMO.json']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
