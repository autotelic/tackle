import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDoorInvocation, runDoor } from "./door.ts"

const here = fileURLToPath(new URL(".", import.meta.url))

/** Whether this invocation is `jig factory ...`. */
export const isFactoryInvocation = isDoorInvocation("factory")

const dist = join(here, "..", "..", "board", "dist", "factory", "cli.js")
const source = join(here, "..", "..", "board", "src", "factory", "cli.ts")

/** Run the factory CLI with the remaining arguments, through the shared door. */
export const runFactory = (argv: ReadonlyArray<string>): number =>
  runDoor({ argv, name: "factory", dist, source })
