/// <reference types="bun" />
/// <reference types="node" />
// The tests of data-deps.ts: the pure functions on made-up repos, the CLI forms on made-up folders under a temporary folder
// that is removed in `finally`
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, consumers, depsOf, needs, order, type Deps } from './data-deps';

const repos: Record<string, Deps> = {
  accounts: { reads: ['stocks-scores', 'etfs-scores'] },
  gex: { reads: [] },
  'etfs-scores': { item: 'etfs-scores', reads: ['ETFs'] },
  'stocks-scores': { item: 'stocks-scores', reads: ['Stocks'] },
  ETFs: { reads: [] },
  Stocks: { reads: [] },
};

describe('pure functions', () => {
  test('order', () => {
    expect(order(repos)).toEqual(['Stocks', 'stocks-scores', 'ETFs', 'etfs-scores', 'accounts', 'gex']);
  });
  test('needs', () => {
    expect(needs('accounts', repos)).toEqual(['Stocks', 'stocks-scores', 'ETFs', 'etfs-scores']);
    expect(needs('gex', repos)).toEqual([]);
  });
  test('consumers', () => {
    expect(consumers('Stocks', repos)).toEqual(['stocks-scores', 'accounts']);
    expect(consumers('stocks-scores', repos)).toEqual(['accounts']);
  });
  test('a cycle throws', () => {
    expect(() => order({ a: { reads: ['b'] }, b: { reads: ['a'] } })).toThrow(/cycle: a -> b -> a/);
  });
  test('depsOf', () => {
    expect(depsOf({})).toEqual({ reads: [] });
    expect(() => depsOf({ dataDeps: { reads: ['x y'] } })).toThrow(/dataDeps/);
  });
});

describe('cli', () => {
  const withTemp = (fn: (t: string) => void): void => {
    const t = mkdtempSync(join(tmpdir(), 'data-deps-'));
    try { fn(t); } finally { rmSync(t, { recursive: true, force: true }); }
  };
  const pkg = (dir: string, json: unknown): void => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
  };

  test('missing, reads and clones', () => withTemp((t) => {
    pkg(join(t, 'accounts'), { dataDeps: { reads: ['stocks-scores'] } });
    expect(cli(['missing', join(t, 'accounts')])).toEqual({
      lines: [`git clone git@github.com:daggerok/stocks-scores.git ${join(t, 'accounts', 'stocks-scores')}`], code: 1,
    });
    mkdirSync(join(t, 'accounts', 'stocks-scores'));
    expect(cli(['missing', join(t, 'accounts')])).toEqual({ lines: [], code: 0 });
    mkdirSync(join(t, 'accounts', 'stocks-scores', '.git'));
    expect(cli(['reads', join(t, 'accounts')]).lines).toEqual(['stocks-scores']);
    expect(cli(['clones', join(t, 'accounts'), join(t, 'gex')]).lines).toEqual([join(t, 'accounts', 'stocks-scores')]);
  }));

  test('a repo with an item reads nothing from clones inside it', () => withTemp((t) => {
    pkg(join(t, 'stocks-scores'), { dataDeps: { item: 'stocks-scores', reads: ['Stocks'] } });
    expect(cli(['reads', join(t, 'stocks-scores')])).toEqual({ lines: [], code: 0 });
    expect(cli(['missing', join(t, 'stocks-scores')])).toEqual({ lines: [], code: 0 });
  }));

  test('order and needs through folders next to each other', () => withTemp((t) => {
    pkg(join(t, 'accounts'), { dataDeps: { reads: ['stocks-scores'] } });
    pkg(join(t, 'stocks-scores'), { dataDeps: { item: 'stocks-scores', reads: ['Stocks'] } });
    pkg(join(t, 'Stocks'), {});
    expect(cli(['order', join(t, 'accounts'), join(t, 'Stocks')]).lines).toEqual(['Stocks', 'stocks-scores', 'accounts']);
    expect(cli(['needs', join(t, 'accounts')]).lines).toEqual(['Stocks', 'stocks-scores']);
    expect(cli(['consumers', 'Stocks', join(t, 'accounts'), join(t, 'stocks-scores')]).lines).toEqual(['stocks-scores', 'accounts']);
  }));

  test('pins', () => withTemp((t) => {
    pkg(join(t, 'app'), {
      dependencies: { stocks: 'github:daggerok/Stocks#aaaaaaa', 'demo-lib': '1.0.0' },
      devDependencies: { 'data-repo-core': 'github:daggerok/data-repo-core#bbbbbbb' },
    });
    expect(cli(['pins', join(t, 'app')]).lines).toEqual(['stocks Stocks aaaaaaa', 'data-repo-core data-repo-core bbbbbbb']);
  }));
});
