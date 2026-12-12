/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * inputs - how the item of a data repo reads the published data of another repo (pattern data-repo): the clone next to this
 * repo first, then the published site. Nothing here needs a token.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Io } from '../update-data';

export const PAGES_ORIGIN = 'https://daggerok.github.io/';

/**
 * A JSON input of another repo: `<siblings>/<repo>/<path>` when the clone has it (modes auto and local), else
 * `https://daggerok.github.io/<repo>/<path>` (modes auto and remote); undefined when neither answers
 */
export async function readInput(io: Io, repo: string, path: string): Promise<unknown> {
  const local = join(io.siblings, repo, ...path.split('/'));
  if (io.inputs !== 'remote' && existsSync(local)) return JSON.parse(readFileSync(local, 'utf8'));
  if (io.inputs === 'local') return undefined;
  try {
    const res = await io.fetch(`${PAGES_ORIGIN}${repo}/${path}`, { signal: AbortSignal.timeout(60000) });
    return res.ok ? await res.json() : undefined;
  } catch { return undefined; }
}
