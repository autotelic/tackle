import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Where a loop keeps its own state: questions, answers, locks, nightly budget.
 *
 * Two loops on one machine shared ~/.treadle, and the consequence is not cosmetic:
 * each loop's answer watcher consumes ANY answer file it finds and deletes it, so
 * one loop could swallow the other's answer and the asker would time out and park
 * work that had in fact been answered. `TREADLE_STATE_DIR` scopes a loop; the
 * default keeps the historical location for the first loop on a machine.
 */
export const stateDir = (): string => process.env.TREADLE_STATE_DIR ?? join(homedir(), '.treadle')
