import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDoorInvocation, runDoor } from "./door.ts"

const here = fileURLToPath(new URL(".", import.meta.url))

/** Whether this invocation is `jig room ...`. */
export const isRoomInvocation = isDoorInvocation("room")

const dist = join(here, "..", "..", "room", "dist", "cli.js")
const source = join(here, "..", "..", "room", "src", "cli.ts")

/** Run the room CLI with the remaining arguments, through the shared door. */
export const runRoom = (argv: ReadonlyArray<string>): number =>
  runDoor({ argv, name: "room", dist, source })
