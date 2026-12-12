/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * commit - the data commit of a data repo (pattern data-repo, shared core data-repo-core): the check first, then the one way a
 * data run commits (./data-commit.ts: no change -> no commit, `chore(data): update data`, the squash of a row of data commits,
 * push with rebase and retry). A data repo calls it from its own scripts/data-commit.ts and gives its own root, so the script
 * works from any folder:
 *
 *   import { commitMain } from 'data-repo-core/commit';
 *   commitMain(join(__dirname, '..'), ITEM);
 *
 *   bun scripts/data-commit.ts api [--no-push] [--skip-ci] [--final]      options and env as in ./data-commit.ts
 *
 * A repo that fails the check commits nothing: the errors are printed and the exit code is 1.
 * ./data-commit.ts is the shared block of the 29 ETF brand repos, byte for byte: it is never edited here.
 */
import { checkRepo } from './check';
import { dataCommit, parseArgs, type DataCommitOptions } from './data-commit';

export type Commit = (options: DataCommitOptions) => unknown;

/** true = the repo passed the check and the data commit ran; false = the check failed or the commit threw (exit code 1) */
export function commitMain(repoRoot: string, item: string, argv: readonly string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env, commit: Commit = dataCommit): boolean {
  const checked = checkRepo(repoRoot, item);
  if (checked.errors.length) {
    checked.errors.forEach((e) => console.error(`ERROR ${e}`));
    console.error(`data-commit: the check failed with ${checked.errors.length} error(s), nothing is committed`);
    process.exitCode = 1;
    return false;
  }
  try {
    commit({ ...parseArgs(argv, env), cwd: repoRoot, log: (line) => console.log(line) });
    return true;
  } catch (err) {
    console.error(`data-commit: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return false;
  }
}
