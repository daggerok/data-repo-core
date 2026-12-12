/// <reference types="bun" />
/// <reference types="node" />
// The tests of the reader of pattern data-repo. Made-up rows, a fake fetch, no network. The site of a test is built here from plain
// rows with the reader's own shardOf, so the test needs no code of a data repo. A data repo holds one item at api/index.json
import { describe, expect, test } from 'bun:test';
import { layoutDataset, type DatasetInput } from './lib/dataset';
import { apiMode, dataBases, detailUrl, fnv1a32, joinParts, loadDataset, loadDetail, loadItem, shardOf, type DatasetIndex, type Fetcher } from './loader';

const ITEM = 'stocks-scores';
const REMOTE = 'https://daggerok.github.io/stocks-scores/api/';
const LOCAL = '../stocks-scores/api/';
type Part = { name: string; fields: string[]; rows: unknown[][]; shards: number };
const fileOf = (p: Part, n: number): string => (p.shards <= 1 ? `${p.name}.json` : `${p.name}.${n}of${p.shards}.json`);
/** url -> text of a published item: index.json and every part file beside it */
function site(base: string, dataset: string, parts: Part[]): Record<string, string> {
  const pages: Record<string, string> = {};
  const entries = parts.map((p) => {
    const files = Array.from({ length: p.shards }, (_v, n) => fileOf(p, n));
    files.forEach((f, n) => { pages[`${base}${f}`] = JSON.stringify({ schemaVersion: 1, dataset, part: p.name, shard: n, of: p.shards, generatedAt: '2026-12-11T08:55:51Z', fields: p.fields, rows: p.rows.filter((r) => shardOf(String(r[0]), p.shards) === n) }); });
    return { name: p.name, fields: p.fields, rows: p.rows.length, shards: p.shards, files, bytes: 0 };
  });
  pages[`${base}index.json`] = JSON.stringify({ schemaVersion: 1, dataset, generatedAt: '2026-12-11T08:55:51Z', asOf: { feed: '2026-12-11T08:55:51Z' }, key: 'ticker', counts: { rows: parts[0]!.rows.length }, bytes: 0, budget: 16777216, parts: entries, meta: { criteriaVersion: 2 } });
  return pages;
}
const fake = (pages: Record<string, string>, asked: string[]): Fetcher => async (url) => { asked.push(url); const body = pages[url]; return body === undefined ? new Response('<html>not found</html>', { status: 404 }) : new Response(body, { status: 200 }); };
const levels = (shards: number): Part => ({ name: 'levels', fields: ['ticker', 'cDemoA', 'tags'], shards, rows: [['1111', null, []], ['AAAA', 3, ['demoTag']], ['DEMO', 2, []]] });
const values = (shards: number): Part => ({ name: 'values', fields: ['ticker', 'name', 'price'], shards, rows: [['1111', 'Demo Bank', 11.11], ['AAAA', 'Demo One', 101.25], ['DEMO', 'Demo Two', 24.1]] });

describe('loader', () => {
  test('bases, the api switch and the hash', () => {
    expect(dataBases(ITEM)).toEqual([LOCAL, REMOTE]);
    expect(dataBases(ITEM, 'remote')).toEqual([REMOTE]);
    expect(dataBases(ITEM, 'local')).toEqual([LOCAL]);
    expect([apiMode('?api=remote'), apiMode('?x=1&api=local'), apiMode(''), apiMode('?api=other')]).toEqual(['remote', 'local', 'auto', 'auto']);
    expect([fnv1a32(''), fnv1a32('a')]).toEqual([2166136261, 3826002220]);
    expect([shardOf('AAAA', 1), shardOf('AAAA', 0)]).toEqual([0, 0]);
  });

  test('nothing next to the page: the published site answers, parts join by key', async () => {
    const asked: string[] = [];
    const got = await loadDataset([LOCAL, REMOTE], ITEM, { parts: ['levels', 'values'] }, fake(site(REMOTE, ITEM, [levels(1), values(1)]), asked));
    expect(asked).toEqual([`${LOCAL}index.json`, `${REMOTE}index.json`, `${REMOTE}levels.json`, `${REMOTE}values.json`]);
    expect(got!.from).toBe(`${REMOTE}index.json`);
    const table = joinParts(got!, ['levels', 'values']);
    expect(table.fields).toEqual(['ticker', 'cDemoA', 'tags', 'name', 'price']);
    expect(table.rows).toEqual([['1111', null, [], 'Demo Bank', 11.11], ['AAAA', 3, ['demoTag'], 'Demo One', 101.25], ['DEMO', 2, [], 'Demo Two', 24.1]]);
  });

  test('the folder next to the page answers first', async () => {
    const asked: string[] = [];
    const got = await loadDataset([LOCAL, REMOTE], ITEM, { parts: ['levels'] }, fake(site(LOCAL, ITEM, [levels(1)]), asked));
    expect(asked).toEqual([`${LOCAL}index.json`, `${LOCAL}levels.json`]);
    expect(got!.parts.levels!.rows.length).toBe(3);
  });

  test('loadItem needs only the name of the repo: its bases by the api switch, its dataset by the same name', async () => {
    const asked: string[] = [];
    const got = await loadItem(ITEM, { parts: ['levels'] }, 'auto', fake(site(REMOTE, ITEM, [levels(1)]), asked));
    expect(asked).toEqual([`${LOCAL}index.json`, `${REMOTE}index.json`, `${REMOTE}levels.json`]);
    expect(got!.index.dataset).toBe(ITEM);
    const remote: string[] = [];
    await loadItem(ITEM, { parts: ['levels'] }, 'remote', fake(site(REMOTE, ITEM, [levels(1)]), remote));
    expect(remote).toEqual([`${REMOTE}index.json`, `${REMOTE}levels.json`]);
    expect(await loadItem('etfs-scores', {}, 'remote', fake({}, []))).toBeNull();
  });

  test('keys read only their shards and return only their rows', async () => {
    const asked: string[] = [];
    const got = await loadDataset([REMOTE], ITEM, { parts: ['values'], keys: ['DEMO', 'NOPE'] }, fake(site(REMOTE, ITEM, [values(4)]), asked));
    expect(got!.parts.values!.rows).toEqual([['DEMO', 'Demo Two', 24.1]]);
    const wanted = Array.from(new Set([shardOf('DEMO', 4), shardOf('NOPE', 4)])).sort((a, b) => a - b).map((n) => `${REMOTE}values.${n}of4.json`);
    expect(asked).toEqual([`${REMOTE}index.json`].concat(wanted));
  });

  test('parts are found by the fields asked for; nothing asked reads every part; a file of another layout is a miss', async () => {
    const pages = site(REMOTE, ITEM, [levels(1), values(1)]);
    const asked: string[] = [];
    const got = await loadDataset([REMOTE], ITEM, { fields: ['ticker', 'price'] }, fake(pages, asked));
    expect(Object.keys(got!.parts)).toEqual(['values']);
    expect(asked).toEqual([`${REMOTE}index.json`, `${REMOTE}values.json`]);
    expect(got!.parts.values!.generatedAt).toBe('2026-12-11T08:55:51Z');
    const all = await loadDataset([REMOTE], ITEM, {}, fake(pages, []));
    expect(joinParts(all!).fields).toEqual(['ticker', 'cDemoA', 'tags', 'name', 'price']);
    const file = `${REMOTE}values.json`;
    expect(await loadDataset([REMOTE], ITEM, { parts: ['values'] }, fake({ ...pages, [file]: pages[file]!.replace('"price"', '"price","added"') }, []))).toBeNull();
  });

  test('a moved item is followed from its old address, at most twice', async () => {
    const pages = site('https://daggerok.github.io/demo2/api/', ITEM, [levels(1)]);
    pages[`${REMOTE}index.json`] = '{"schemaVersion": 1, "dataset": "stocks-scores", "moved": "/demo2/api/index.json"}';
    const got = await loadDataset([REMOTE], ITEM, { parts: ['levels'] }, fake(pages, []));
    expect(got!.from).toBe('https://daggerok.github.io/demo2/api/index.json');
    expect(got!.parts.levels!.rows.length).toBe(3);
    const loop: Record<string, string> = {};
    ['a', 'b', 'c'].forEach((n, i, all) => { loop[`https://daggerok.github.io/${n}/api/index.json`] = JSON.stringify({ schemaVersion: 1, dataset: ITEM, moved: `/${all[(i + 1) % 3]}/api/index.json` }); });
    const asked: string[] = [];
    expect(await loadDataset(['https://daggerok.github.io/a/api/'], ITEM, { parts: ['levels'] }, fake(loop, asked))).toBeNull();
    expect(asked.length).toBe(3);
  });

  test('anything foreign or half there is a miss: null, never half a table', async () => {
    const pages = site(REMOTE, ITEM, [values(4)]);
    const one = `${REMOTE}values.1of4.json`;
    expect(await loadDataset([REMOTE], ITEM, { parts: ['values'] }, fake({ ...pages, [one]: pages[one]!.replace('"of":4', '"of":8') }, []))).toBeNull();
    const less: Record<string, string> = { ...pages };
    delete less[one];
    expect(await loadDataset([REMOTE], ITEM, { parts: ['values'] }, fake(less, []))).toBeNull();
    expect(await loadDataset([REMOTE], ITEM, { parts: ['nope'] }, fake(pages, []))).toBeNull();
    expect(await loadDataset([REMOTE], 'etfs-scores', { parts: ['values'] }, fake(pages, []))).toBeNull();
    expect(await loadDataset([REMOTE], ITEM, { parts: ['values'] }, fake({ ...pages, [`${REMOTE}index.json`]: pages[`${REMOTE}index.json`]!.replace('"schemaVersion":1', '"schemaVersion":2') }, []))).toBeNull();
  });

  test('a 200 answer that is a web page (the fallback page of a dev server) is a miss, the next base is tried', async () => {
    const pages = site(REMOTE, ITEM, [levels(1)]);
    const html: Fetcher = async (url) => new Response(pages[url] === undefined ? '<!doctype html><html></html>' : pages[url]!, { status: 200 });
    const got = await loadDataset([LOCAL, REMOTE], ITEM, { parts: ['levels'] }, html);
    expect(got!.from).toBe(`${REMOTE}index.json`);
  });
});

describe('loader: detail files', () => {
  // The input D of step K2 (plan heavy-data-repos), published by the writer itself
  const D: DatasetInput = {
    dataset: 'demo-item', generatedAt: '2026-01-01T00:00:00Z', asOf: { feed: '2026-01-01T00:00:00Z' }, key: 'ticker',
    parts: [{ name: 'values', fields: ['ticker', 'price'], rows: [['AAAA', 101.25], ['DEMO', 24.1]] }], meta: {},
    details: { dir: 'tickers', docs: { DEMO: { source: { price: 24.1 }, annual: [] } } },
  };
  const BASE = 'https://x.test/api/';

  test('loadDetail reads the index, then the file of the key; no file or no details is null', async () => {
    const l = layoutDataset(D, null);
    const pages: Record<string, string> = { [`${BASE}index.json`]: l.files['index.json']!, [`${BASE}tickers/DEMO.json`]: l.files['tickers/DEMO.json']! };
    const doc = await loadDetail([BASE], 'demo-item', 'DEMO', fake(pages, []));
    expect(doc!.key).toBe('DEMO');
    expect(doc!.annual).toEqual([]);
    expect(await loadDetail([BASE], 'demo-item', 'AAAA', fake(pages, []))).toBeNull();
    const plain: DatasetInput = { ...D };
    delete plain.details;
    const asked: string[] = [];
    expect(await loadDetail([BASE], 'demo-item', 'DEMO', fake({ [`${BASE}index.json`]: layoutDataset(plain, null).files['index.json']! }, asked))).toBeNull();
    expect(asked.length).toBe(1);
    const index = JSON.parse(l.files['index.json']!) as DatasetIndex;
    expect(detailUrl({ index, from: `${BASE}index.json` }, 'DEMO')).toBe(`${BASE}tickers/DEMO.json`);
  });
});
