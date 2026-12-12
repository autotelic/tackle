import { defineConfig } from "vitest/config"

/**
 * The board's own tests live in `test/`.
 *
 * `view/` is its own workspace package (`@autotelic/board-view`) with its own
 * `vitest run`, and without `dir` the board's run discovers `view/test/**` too
 * and fails every one of those suites with "Vitest failed to find the current
 * suite" -- the files run without the view package's root, so the gate was red on
 * trunk for a directory that is not this package's to run.
 *
 * The integration suites spawn detached board processes and git worktrees; their startup
 * can take longer than vitest's 5s default on a loaded machine. Per-test overrides
 * remain where a case needs more (or less) than this floor.
 *
 * Files run one at a time. Sixty files each spawning git and board subprocesses can
 * exhaust the process table on a loaded machine; one transient `git status` failure
 * reads as "the pass changed nothing" and surfaces as an unrelated no-work flake.
 * Serial files also match the integration tier's `--workspace-concurrency=1`.
 */
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "src/provider/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
})
