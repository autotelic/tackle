import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDoorInvocation, runDoor } from "./door.ts"

const here = fileURLToPath(new URL(".", import.meta.url))

/** Whether this invocation is `jig board ...`. */
export const isBoardInvocation = isDoorInvocation("board")

const dist = join(here, "..", "..", "board", "dist", "cli.js")
const source = join(here, "..", "..", "board", "src", "cli.ts")

/** Run the board CLI with the remaining arguments, through the shared door. */
export const runBoard = (argv: ReadonlyArray<string>): number =>
  runDoor({ argv, name: "board", dist, source })
