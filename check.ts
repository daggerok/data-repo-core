/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * check - reads a data repo and fails (exit 1) when the published item breaks the contract or a budget of pattern data-repo, or
 * when its documentation is not the one complete README.md (shared core data-repo-core). Offline, writes nothing. A data repo
 * calls it from its own scripts/check.ts and gives its own root, so the script works from any folder:
 *
 *   import { checkMain } from 'data-repo-core/check';
 *   checkMain(join(__dirname, '..'), ITEM);
 *
 *   bun scripts/check.ts            the item: rows, files, bytes, share of its budget; then the errors
 *
 * It runs in the pull request workflow and before every data commit (./commit.ts calls checkRepo first).
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DETAIL_KEY, FILE_MAX_BYTES, INDEX_MAX_BYTES, parseIndex, shardOf, type DatasetIndex } from './lib/dataset';

/** All the data of one repo: far below the 1 GB of a GitHub Pages site. No budget of an item goes above it */
export const REPO_API_MAX_BYTES = 268435456;
/** README.md is the only markdown file of a data repo and has all of these sections, each with text */
export const README_SECTIONS = ['## What the data is', '## Shape and fields', '## Sources', '## How and when it updates', '## Size limits', '## Who reads it'];

export type CheckResult = { lines: string[]; errors: string[]; bytes: number };

/** The dataset folder against its own index */
export function checkDataset(dir: string, name: string): { errors: string[]; index: DatasetIndex | null; bytes: number; files: number } {
  const errors: string[] = [];
  const fail = (text: string): void => { errors.push(`${name}: ${text}`); };
  const indexPath = join(dir, 'index.json');
  if (!existsSync(indexPath)) return { errors: [`${name}: no index.json`], index: null, bytes: 0, files: 0 };
  const indexBytes = statSync(indexPath).size;
  if (indexBytes > INDEX_MAX_BYTES) fail(`index.json is ${indexBytes} bytes, above ${INDEX_MAX_BYTES}`);
  let parsed: ReturnType<typeof parseIndex> = null;
  try { parsed = parseIndex(JSON.parse(readFileSync(indexPath, 'utf8'))); } catch { /* reported below */ }
  if (!parsed) return { errors: [`${name}: index.json is not an index of schema 1`], index: null, bytes: 0, files: 0 };
  if ('moved' in parsed) {
    const extra = readdirSync(dir).filter((n) => n !== 'index.json');
    if (extra.length) fail(`a moved dataset keeps only index.json, found ${extra.join(' ')}`);
    return { errors, index: null, bytes: indexBytes, files: 1 };
  }
  const index = parsed;
  if (index.dataset !== name) fail(`index.json says dataset "${index.dataset}"`);
  const named: Record<string, boolean> = { 'index.json': true };
  let total = 0;
  let firstKeys: string | null = null;
  let firstSet: Set<string> = new Set();
  index.parts.forEach((part) => {
    const keys: string[] = [];
    let partBytes = 0;
    part.files.forEach((file, shard) => {
      named[file] = true;
      const path = join(dir, file);
      if (!existsSync(path)) { fail(`${file} is missing`); return; }
      const size = statSync(path).size;
      partBytes += size;
      if (size > FILE_MAX_BYTES) fail(`${file} is ${size} bytes, above ${FILE_MAX_BYTES}`);
      let doc: { dataset?: unknown; part?: unknown; shard?: unknown; of?: unknown; fields?: unknown; rows?: unknown } = {};
      try { doc = JSON.parse(readFileSync(path, 'utf8')); } catch { fail(`${file} is not JSON`); return; }
      if (doc.dataset !== index.dataset || doc.part !== part.name || doc.shard !== shard || doc.of !== part.shards) fail(`${file} has another head than its index entry`);
      if (!Array.isArray(doc.fields) || doc.fields.join('\n') !== part.fields.join('\n')) fail(`${file} lists other fields than the index`);
      if (!Array.isArray(doc.rows)) { fail(`${file} has no rows`); return; }
      (doc.rows as unknown[]).forEach((r) => {
        if (!Array.isArray(r) || r.length !== part.fields.length || typeof r[0] !== 'string') { fail(`${file} has a row of another width or without a key`); return; }
        if (shardOf(r[0], part.shards) !== shard) fail(`${file} holds the key ${r[0]} of another shard`);
        keys.push(r[0]);
      });
    });
    if (keys.length !== part.rows) fail(`part ${part.name} has ${keys.length} rows, the index says ${part.rows}`);
    if (new Set(keys).size !== keys.length) fail(`part ${part.name} has a key twice`);
    if (partBytes !== part.bytes) fail(`part ${part.name} is ${partBytes} bytes, the index says ${part.bytes}`);
    const joined = keys.sort().join('\n');
    if (firstKeys === null) { firstKeys = joined; firstSet = new Set(keys); } else if (firstKeys !== joined) fail(`part ${part.name} holds other keys than part ${index.parts[0]!.name}`);
    total += partBytes;
  });
  let files = Object.keys(named).length;
  if (index.details) {
    const det = index.details;
    const folder = join(dir, det.dir);
    named[det.dir] = true;
    if (!existsSync(folder) || !statSync(folder).isDirectory()) fail(`the details folder ${det.dir}/ is missing`);
    else {
      let count = 0;
      let detailBytes = 0;
      readdirSync(folder).sort().forEach((n) => {
        const file = `${det.dir}/${n}`;
        const path = join(folder, n);
        const key = n.replace(/\.json$/, '');
        if (!statSync(path).isFile() || !n.endsWith('.json') || !DETAIL_KEY.test(key)) { fail(`${file} is not a <key>.json file`); return; }
        const size = statSync(path).size;
        count += 1;
        detailBytes += size;
        if (size > FILE_MAX_BYTES) fail(`${file} is ${size} bytes, above ${FILE_MAX_BYTES}`);
        let doc: { dataset?: unknown; detail?: unknown; key?: unknown } = {};
        try { doc = JSON.parse(readFileSync(path, 'utf8')); } catch { fail(`${file} is not JSON`); return; }
        if (!doc || typeof doc !== 'object' || doc.dataset !== index.dataset || doc.detail !== det.dir || doc.key !== key) fail(`${file} has another head than its index, folder and name`);
        if (!firstSet.has(key)) fail(`${file}: ${key} is not a key of part ${index.parts[0] ? index.parts[0].name : '(none)'}`);
      });
      if (count !== det.files) fail(`the details folder ${det.dir}/ has ${count} files, the index says ${det.files}`);
      if (detailBytes !== det.bytes) fail(`the details folder ${det.dir}/ is ${detailBytes} bytes, the index says ${det.bytes}`);
      total += detailBytes;
      files += count;
    }
  }
  if (total !== index.bytes) fail(`the files are ${total} bytes, the index says ${index.bytes}`);
  if (typeof index.budget !== 'number' || total > index.budget) fail(`${total} bytes, above its budget of ${index.budget}`);
  readdirSync(dir).sort().forEach((n) => { if (!named[n]) fail(`${n} is not named by the index`); });
  return { errors, index, bytes: total + indexBytes, files };
}

/** The one item of the repo: `apiRoot` holds index.json of the dataset `item` and its part files, nothing else */
export function checkApi(apiRoot: string, item: string): CheckResult {
  const r = checkDataset(apiRoot, item);
  const errors = r.errors.slice();
  const lines = [r.index ? `${item}: ${r.index.counts.rows} rows, ${r.files} files, ${r.index.bytes} bytes, ${Math.round(r.index.bytes / r.index.budget * 100)}% of ${r.index.budget}` : `${item}: ${r.files} file(s), ${r.bytes} bytes${r.errors.length ? '' : ' (moved)'}`];
  if (r.bytes > REPO_API_MAX_BYTES) errors.push(`api/ is ${r.bytes} bytes, above ${REPO_API_MAX_BYTES}: the item is too heavy for one repo (pattern data-repo, "Growth rule")`);
  lines.push(`api/: ${r.bytes} bytes, ${Math.round(r.bytes / REPO_API_MAX_BYTES * 100)}% of ${REPO_API_MAX_BYTES}`);
  return { lines, errors, bytes: r.bytes };
}

/** Every markdown file under `dir` as a path from it; node_modules, .git and the folders of running tests are not looked into */
function markdownFiles(dir: string, rel: string = ''): string[] {
  let out: string[] = [];
  readdirSync(dir).sort().forEach((n) => {
    if (n === 'node_modules' || n === '.git' || n.indexOf('.tmp-test-') === 0) return;
    const here = rel ? `${rel}/${n}` : n;
    if (lstatSync(join(dir, n)).isDirectory()) out = out.concat(markdownFiles(join(dir, n), here));
    else if (/\.(md|markdown)$/i.test(n)) out.push(here);
  });
  return out;
}

/**
 * The documentation of a data repo: README.md is its only markdown file, starts with `# <item>`, names the published address and
 * has every section of README_SECTIONS with text in it
 */
export function checkDocs(repoRoot: string, item: string): string[] {
  const errors: string[] = [];
  markdownFiles(repoRoot).forEach((f) => { if (f !== 'README.md') errors.push(`${f}: README.md is the only markdown file of a data repo, move its text there`); });
  const path = join(repoRoot, 'README.md');
  if (!existsSync(path)) return errors.concat(['README.md is missing']);
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n');
  if (lines[0] !== `# ${item}`) errors.push(`README.md must start with the line "# ${item}"`);
  const address = `https://daggerok.github.io/${item}/api/index.json`;
  if (text.indexOf(address) < 0) errors.push(`README.md does not name the address ${address}`);
  README_SECTIONS.forEach((heading) => {
    const at = lines.indexOf(heading);
    if (at < 0) { errors.push(`README.md lacks the section "${heading}"`); return; }
    let filled = 0;
    for (let i = at + 1; i < lines.length && lines[i]!.indexOf('## ') !== 0; i += 1) if (lines[i]!.trim()) filled += 1;
    if (!filled) errors.push(`README.md: the section "${heading}" is empty`);
  });
  return errors;
}

/** The whole repo: the data under api/ and the documentation */
export function checkRepo(repoRoot: string, item: string): CheckResult {
  const api = checkApi(join(repoRoot, 'api'), item);
  return { lines: api.lines, errors: api.errors.concat(checkDocs(repoRoot, item)), bytes: api.bytes };
}

/** The entry of scripts/check.ts of a data repo: prints the lines, the errors and `check ok` or `check failed`; exit code 1 on any error */
export function checkMain(repoRoot: string, item: string): CheckResult {
  const result = checkRepo(repoRoot, item);
  result.lines.forEach((l) => console.log(l));
  result.errors.forEach((e) => console.error(`ERROR ${e}`));
  console.log(result.errors.length ? `check failed: ${result.errors.length} error(s)` : 'check ok');
  if (result.errors.length) process.exitCode = 1;
  return result;
}
