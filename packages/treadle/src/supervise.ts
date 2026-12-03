#!/usr/bin/env node
/**
 * `treadle supervise` — one machine, one supervisor, one clock.
 *
 *   node src/supervise.ts [--config <supervisor.json>] [--once] [--dry-run]
 *
 * The config is the durable "what should be running" (`~/.treadle/supervisor.json`):
 *
 *   {
 *     "tickSeconds": 60,
 *     "loops": [
 *       { "name": "collab", "repo": "/…/fb-collab-loop", "desired": false },
 *       { "name": "calendar", "repo": "/…/fb-calendar-loop", "desired": false,
 *         "channel": "telepi" }
 *     ]
 *   }
 *
 * `desired: false` (the default) means the loop is stopped on purpose. Nothing
 * starts it; the loop's own child process is the only thing that can hold the
 * lock. See docs/supervisor.md for the plist and the migration from the five
 * per-loop jobs.
 */
import { resolve } from 'node:path'
import { defaultSupervisorConfigPath, loadSupervisorConfig, Supervisor } from './supervisor/run.ts'

function parseArgs(argv: string[]): { config: string; once: boolean; dryRun: boolean } {
  const args: Record<string, string> = {}
  let once = false
  let dryRun = false
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--once') {
      once = true
      continue
    }
    if (key === '--dry-run') {
      dryRun = true
      continue
    }
    const value = argv[i + 1]
    if (key === undefined || !key.startsWith('--') || value === undefined) {
      console.error('usage: node src/supervise.ts [--config <file>] [--once] [--dry-run]')
      process.exit(64)
    }
    args[key.slice(2)] = value
    i += 1
  }
  return {
    config: resolve(args.config ?? defaultSupervisorConfigPath()),
    once,
    dryRun,
  }
}

const args = parseArgs(process.argv.slice(2))
const config = loadSupervisorConfig(args.config)
if (config.loops.length === 0) {
  console.log(`supervise: no loops in ${args.config} (nothing will start)`)
}

const supervisor = new Supervisor({ config, dryRun: args.dryRun })

if (args.once || args.dryRun) {
  const decisions = await supervisor.tick()
  for (const { spec, decision } of decisions) {
    const idle = decision.idleMinutes === null ? 'never' : `${Math.round(decision.idleMinutes)} min`
    console.log(
      `${spec.name.padEnd(12)} ${decision.verdict.padEnd(12)} ${decision.action.padEnd(9)} ` +
        `idle ${idle.padEnd(9)} ${decision.reason}`,
    )
  }
  process.exit(0)
}

console.log(`supervise: watching ${config.loops.map((loop) => loop.name).join(', ')}`)
process.on('SIGTERM', () => supervisor.shutdown())
process.on('SIGINT', () => supervisor.shutdown())
await supervisor.run()
