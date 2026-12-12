import { randomUUID } from "node:crypto"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

/**
 * Write a file so a reader never sees a half-written one.
 *
 * A fixed `.tmp` name is a race: two writers reading the same store would rename each other's
 * file and one would fail with ENOENT. A unique temp name per writer, then a rename onto the
 * target, makes each write atomic — the last writer wins, and the loser only loses its own
 * stale copy. The parent directory is created if it does not exist yet, so callers do not have
 * to mkdir first.
 */
export const writeJsonAtomic = async (path: string, value: unknown): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + "." + process.pid + "." + randomUUID() + ".tmp"
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n")
  await rename(temporary, path)
}
