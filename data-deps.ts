#!/usr/bin/env bun
/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * data-deps - the `dataDeps` map of package.json (pattern data-repo): which data repos a repo reads, in which order they are
 * built, who is missing. Plain TS, no dependency, works from any folder:
 *
 *   bun data-deps.ts needs <repoDir>                what the repo reads, deep, what is read first goes first
 *   bun data-deps.ts consumers <name> <repoDir>...  the given repos that read <name>, deep, in dependency order
 *   bun data-deps.ts order <repoDir>...             the folder names of the given repos in dependency order
 *   bun data-deps.ts reads <repoDir>                dataDeps.reads of <repoDir>/package.json (nothing for a repo with an item)
 *   bun data-deps.ts missing <repoDir>              one `git clone` line per read name without a folder (exit 1 when any)
 *   bun data-deps.ts clones <repoDir>...            <repoDir>/<name> for each read name that has a .git folder
 *   bun data-deps.ts pins <repoDir>                 `<name> <Repo> <sha>` for each github:daggerok/<Repo>#<sha> dependency
 *
 * The folder of a name N read by the repo in <repoDir> is <repoDir>/N when it exists, else <repoDir>/../N, else there is none
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export type Deps = { item?: string; reads: string[] };

const NAME = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;

function checkName(name: unknown, where: string): string {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error(`dataDeps: bad name in ${where}: ${JSON.stringify(name)}`);
  return name;
}

/** The `dataDeps` of a parsed package.json; no key -> { reads: [] }; a name that is not a-z, A-Z, 0-9 or dash words -> throws */
export function depsOf(packageJson: unknown): Deps {
  const dd = packageJson && typeof packageJson === 'object' ? (packageJson as Record<string, unknown>).dataDeps : undefined;
  if (dd === undefined || dd === null) return { reads: [] };
  if (typeof dd !== 'object' || Array.isArray(dd)) throw new Error('dataDeps: must be an object');
  const o = dd as Record<string, unknown>;
  const rawReads = o.reads === undefined ? [] : o.reads;
  if (!Array.isArray(rawReads)) throw new Error('dataDeps: reads must be an array');
  const reads = rawReads.map((n) => checkName(n, 'dataDeps.reads'));
  const deps: Deps = { reads };
  if (o.item !== undefined) deps.item = checkName(o.item, 'dataDeps.item');
  return deps;
}

/** Everything `name` reads, deep, what is read first */
export function needs(name: string, repos: Record<string, Deps>): string[] {
  const out: string[] = [];
  const walk = (n: string, stack: string[]): void => {
    if (stack.indexOf(n) >= 0) throw new Error(`cycle: ${stack.slice(stack.indexOf(n)).concat(n).join(' -> ')}`);
    const reads = repos[n] ? repos[n].reads : [];
    reads.forEach((r) => {
      walk(r, stack.concat(n));
      if (out.indexOf(r) < 0) out.push(r);
    });
  };
  walk(name, []);
  return out;
}

/** The given names in dependency order: depth first in the given order, a repo after its `reads` (in their listed order); a read name that is not given is skipped; a cycle throws */
export function order(repos: Record<string, Deps>): string[] {
  const out: string[] = [];
  const done: Record<string, boolean> = {};
  const visit = (n: string, stack: string[]): void => {
    if (done[n]) return;
    if (stack.indexOf(n) >= 0) throw new Error(`cycle: ${stack.slice(stack.indexOf(n)).concat(n).join(' -> ')}`);
    repos[n].reads.forEach((r) => {
      if (Object.prototype.hasOwnProperty.call(repos, r)) visit(r, stack.concat(n));
    });
    done[n] = true;
    out.push(n);
  };
  Object.keys(repos).forEach((n) => visit(n, []));
  return out;
}

/** Everything that reads `name`, deep, in dependency order */
export function consumers(name: string, repos: Record<string, Deps>): string[] {
  return order(repos).filter((n) => n !== name && needs(n, repos).indexOf(name) >= 0);
}

// ---- CLI ----

function readJson(dir: string): unknown {
  const f = join(dir, 'package.json');
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
}

/** The folder of a name read by the repo in `repoDir`: inside it, else next to it, else none */
function folderOf(repoDir: string, name: string): string | undefined {
  const inside = join(repoDir, name);
  if (existsSync(inside)) return inside;
  const next = join(repoDir, '..', name);
  return existsSync(next) ? resolve(next) : undefined;
}

/** `repoDir` and everything it reads, deep, as a map name -> Deps */
function mapFrom(repoDirs: string[]): Record<string, Deps> {
  const repos: Record<string, Deps> = {};
  const add = (name: string, dir: string): void => {
    if (Object.prototype.hasOwnProperty.call(repos, name)) return;
    const deps = depsOf(readJson(dir));
    repos[name] = deps;
    deps.reads.forEach((r) => {
      const d = folderOf(dir, r);
      if (d) add(r, d);
    });
  };
  repoDirs.forEach((d) => add(basename(resolve(d)), d));
  return repos;
}

function readsOf(repoDir: string): string[] {
  const deps = depsOf(readJson(repoDir));
  return deps.item ? [] : deps.reads;
}

function pinsOf(repoDir: string): string[] {
  const pkg = readJson(repoDir) as Record<string, Record<string, string> | undefined>;
  const lines: string[] = [];
  ['dependencies', 'devDependencies'].forEach((section) => {
    const block = pkg[section] || {};
    Object.keys(block).forEach((name) => {
      const m = /^github:daggerok\/([^#\s]+)#(\S+)$/.exec(String(block[name]));
      if (m) lines.push(`${name} ${m[1]} ${m[2]}`);
    });
  });
  return lines;
}

/** The CLI: returns the lines to print and the exit code */
export function cli(argv: string[]): { lines: string[]; code: number } {
  const [form, ...rest] = argv;
  try {
    switch (form) {
      case 'needs': {
        const repos = mapFrom([rest[0]]);
        return { lines: needs(basename(resolve(rest[0])), repos), code: 0 };
      }
      case 'consumers': {
        const [name, ...dirs] = rest;
        return { lines: consumers(name, mapFrom(dirs)), code: 0 };
      }
      case 'order':
        return { lines: order(mapFrom(rest)), code: 0 };
      case 'reads':
        return { lines: readsOf(rest[0]), code: 0 };
      case 'missing': {
        const lines = readsOf(rest[0])
          .filter((n) => !folderOf(rest[0], n))
          .map((n) => `git clone git@github.com:daggerok/${n}.git ${join(rest[0], n)}`);
        return { lines, code: lines.length ? 1 : 0 };
      }
      case 'clones': {
        const lines: string[] = [];
        rest.forEach((d) => readsOf(d).forEach((n) => { if (existsSync(join(d, n, '.git'))) lines.push(join(d, n)); }));
        return { lines, code: 0 };
      }
      case 'pins':
        return { lines: pinsOf(rest[0]), code: 0 };
      default:
        return { lines: ['usage: data-deps.ts needs|consumers|order|reads|missing|clones|pins <args>'], code: 2 };
    }
  } catch (e) {
    return { lines: [String(e instanceof Error ? e.message : e)], code: 2 };
  }
}

if (require.main === module) {
  const r = cli(process.argv.slice(2));
  r.lines.forEach((l) => console.log(l));
  process.exitCode = r.code;
}
