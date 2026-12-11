import { homedir } from "node:os"
import { join } from "node:path"
import type { MachineSpec } from "./spec.ts"

/** The factory's home: records, leases, conversations. Never inside a governed tree. */
export const factoryHome = (): string => process.env["FACTORY_HOME"] ?? join(homedir(), ".factory")

export const ledgerFile = (home = factoryHome()): string => join(home, "ledger.sqlite")

export const conversationsDir = (home = factoryHome()): string => join(home, "conversations")

/** The machine the stack runs on. Values are resolved here, not in a project module. */
export const machine = (input: {
  readonly host: string
  readonly domain: string
  readonly proxyPort: number
  readonly home?: string | undefined
}): MachineSpec => ({
  host: input.host,
  domain: input.domain,
  proxyPort: input.proxyPort,
  home: input.home ?? factoryHome(),
})
