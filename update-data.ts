/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * update-data - the runner of a data repo (pattern data-repo, shared core scores-core): builds the one heavy item of the repo
 * into its api/ folder, api/index.json and its part files. A data repo calls it from its own scripts/update-data.ts:
 *
 *   import { updateMain } from 'scores-core/update-data';
 *   updateMain({ dataset: ITEM, build }, join(__dirname, '..'));
 *
 *   bun scripts/update-data.ts [KEY ...]       build the item; the arguments and the environment reach the item as io.argv, io.env
 *   DATA_INPUTS=auto|local|remote              where the item reads its inputs: the clones next to the repo, the published
 *                                              sites, or (auto, default) the clone when it is there, else the site
 *
 * Nothing here knows where it is installed: the data repo gives its own root, so its script works from any folder. The item is
 * laid out in memory first and written only when it is whole and within its budget, so a failed run keeps the published files.
 * Exit 1 when the run failed. Commit and push are not done here: `bun scripts/data-commit.ts api` (./commit.ts: the check, then
 * the data commit). What the item is lives in scripts/item.ts of the data repo only.
 */
import { join } from 'node:path';
import { layoutDataset, mergePublished, readIndex, readPublished, writeDataset, type DatasetInput } from './lib/dataset';

export type InputsMode = 'auto' | 'local' | 'remote';
/**
 * `siblings`: the folder that holds the clone of the data repo and, in the nested layout, the clones of the repos it reads.
 * `argv` and `env`: the arguments and the environment of the run (`bun scripts/update-data.ts DEMO`), for the item to read
 */
export type Io = {
  siblings: string; inputs: InputsMode; fetch: (url: string, init?: RequestInit) => Promise<Response>; log: (line: string) => void;
  argv: readonly string[]; env: Record<string, string | undefined>;
};
/** null = the inputs could not be read: the published item stays as it is */
export type Processor = { dataset: string; build: (io: Io) => Promise<DatasetInput | null> };

export function inputsMode(value: string | undefined): InputsMode {
  if (value === undefined || value === '' || value === 'auto') return 'auto';
  if (value === 'local' || value === 'remote') return value;
  throw new Error(`DATA_INPUTS must be auto, local or remote, got "${value}"`);
}

/** built = files written or removed; unchanged = the same bytes as published; kept = no inputs, nothing touched; failed = nothing touched */
export type Outcome = 'built' | 'unchanged' | 'kept' | 'failed';

/**
 * Builds the item into `apiRoot`: index.json and the part files beside it. An input marked `partial` (a run for some keys)
 * is merged with the published dataset first, so the published rows and detail files of the other keys stay
 */
export async function run(processor: Processor, apiRoot: string, io: Io): Promise<Outcome> {
  const name = processor.dataset;
  try {
    const input = await processor.build(io);
    if (!input) { io.log(`[ ${name} ] kept as published: its inputs could not be read`); return 'kept'; }
    if (input.dataset !== name) throw new Error(`the processor of ${name} returned ${input.dataset}`);
    const merged = mergePublished(input, input.partial ? readPublished(apiRoot) : null);
    const layout = layoutDataset(merged, readIndex(apiRoot));
    layout.warnings.forEach((w) => io.log(`[ budget ] ${w}`));
    const done = writeDataset(apiRoot, layout);
    const files = Object.keys(layout.files).length;
    if (!done.written.length && !done.removed.length) { io.log(`[ ${name} ] unchanged: ${layout.index.counts.rows} rows, ${files} files, ${layout.index.bytes} bytes`); return 'unchanged'; }
    io.log(`[ ${name} ] ${layout.index.counts.rows} rows, ${files} files, ${layout.index.bytes} of ${layout.index.budget} bytes; written ${done.written.length}, removed ${done.removed.length}`);
    return 'built';
  } catch (err) {
    io.log(`[ ${name} ] FAILED, the published files stay: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}

/** The text of `-h`, `--help` and `help` of scripts/update-data.ts of a data repo */
export const UPDATE_HELP = [
  'Usage: bun scripts/update-data.ts [KEY ...]',
  '  KEY ...               build only these keys, keep the published rest',
  '  -h, --help            this help',
  '  DATA_INPUTS=auto|local|remote   where the item reads its inputs (env DATA_INPUTS; auto: local clones next to the repo, else the published feeds)',
  'no -l or -p: the item reads the local feeds, it makes no requests',
].join('\n');

/**
 * The entry of scripts/update-data.ts of a data repo. `repoRoot` is the folder of the data repo: its api/ lies in it and the
 * clones it reads lie next to it. Prints `done: <outcome>`; exit code 1 when the run failed. null = only the help was printed
 */
export async function updateMain(processor: Processor, repoRoot: string, argv: readonly string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<Outcome | null> {
  if (argv.indexOf('--help') >= 0 || argv.indexOf('-h') >= 0 || argv.indexOf('help') >= 0) { console.log(UPDATE_HELP); return null; }
  const io: Io = { siblings: join(repoRoot, '..'), inputs: inputsMode(env.DATA_INPUTS), fetch: (url, init) => fetch(url, init), log: (line) => console.log(line), argv, env };
  const outcome = await run(processor, join(repoRoot, 'api'), io);
  console.log(`done: ${outcome}`);
  if (outcome === 'failed') process.exitCode = 1;
  return outcome;
}
