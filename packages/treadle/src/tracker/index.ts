import type { LoopConfig } from '../config.ts'
import { githubAdapter } from './github.ts'
import { linearAdapter } from './linear.ts'
import { markdownAdapter } from './markdown.ts'
import type { TrackerAdapter } from './types.ts'

/**
 * One adapter per config. `issues.tracker` is explicit and never autodetected:
 * a loop silently changing queue mid-life is a stall generator
 * (provider-contract.md §8).
 */
export function adapterFor(
  repoDir: string,
  config: LoopConfig,
  deps?: { ghJsonFn?: typeof import('../loop/git-exec.ts').ghJson },
): TrackerAdapter {
  const tracker = config.issues.tracker ?? 'github'
  if (tracker === 'markdown') return markdownAdapter({ repoDir, config })
  if (tracker === 'linear') return linearAdapter({ config })
  return githubAdapter({
    repoDir,
    config,
    ...(deps?.ghJsonFn === undefined ? {} : { ghJsonFn: deps.ghJsonFn }),
  })
}

export * from './types.ts'
