#!/usr/bin/env node

/*
 * The tree linter's front door: a manifest in, findings out, an exit code a check can use.
 *
 * The manifest is the session's export from the tracker after filing — never a document in the
 * judged repository. Phase 7 rewrites the bodies by hand; this only says what the rewrite broke.
 */

import { readFileSync } from "node:fs"

import { lintTicket, summarise, type Finding, type Ticket } from "./lint.ts"

type Format = "text" | "json"

type Args = {
  readonly manifest: string | undefined
  readonly doctrine: string | undefined
  readonly format: Format
  readonly strict: boolean
}

const parseArgs = (argv: ReadonlyArray<string>): Args => {
  let manifest: string | undefined
  let doctrine: string | undefined
  let format: Format = "text"
  let strict = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (arg === "--doctrine") {
      doctrine = argv[index + 1]
      index += 1
    } else if (arg === "--format") {
      const value = argv[index + 1]
      if (value === "text" || value === "json") format = value
      index += 1
    } else if (arg === "--strict") {
      strict = true
    } else if (!arg.startsWith("--")) {
      manifest = arg
    }
  }
  return { manifest, doctrine, format, strict }
}

const decodeTicket = (entry: unknown, index: number, path: string): Ticket => {
  if (typeof entry !== "object" || entry === null) {
    throw new Error(`${path}: ticket ${index} is not an object`)
  }
  const record = entry as Record<string, unknown>
  const { identifier, title, body } = record
  if (typeof identifier !== "string" || typeof title !== "string" || typeof body !== "string") {
    throw new Error(`${path}: ticket ${index} needs string identifier, title and body`)
  }
  return { identifier, title, body }
}

const readTickets = (path: string): ReadonlyArray<Ticket> => {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && "tickets" in parsed
      ? (parsed as { tickets: unknown }).tickets
      : undefined
  if (!Array.isArray(list))
    throw new Error(`${path}: expected an array of tickets, or { "tickets": [...] }`)
  return list.map((entry, index) => decodeTicket(entry, index, path))
}

/**
 * The standing block, heading included, taken verbatim.
 *
 * A conventions file with no doctrine section is refused rather than used whole: requiring
 * all of AGENTS.md verbatim in every ticket would pass a check that means nothing, which is
 * the failure the doctrine rule exists to prevent.
 */
const readDoctrine = (path: string): string => {
  const lines = readFileSync(path, "utf8").split("\n")
  const start = lines.findIndex((line) => /^##\s+Doctrine\b/.test(line))
  if (start === -1) throw new Error(`${path}: no "## Doctrine" section to require verbatim`)
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line))
  return (end === -1 ? lines.slice(start) : lines.slice(start, end)).join("\n").trim()
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`

const renderText = (tickets: number, findings: ReadonlyArray<Finding>): string => {
  const rows = findings.map(
    (finding) =>
      `${finding.identifier}  ${finding.severity.padEnd(5)}  ${finding.rule.padEnd(24)}  ${finding.message}`,
  )
  const { errors, warnings } = summarise(findings)
  const summary = [plural(tickets, "ticket"), plural(errors, "error"), plural(warnings, "warning")]
  return [...rows, "", summary.join(", ")].join("\n")
}

const run = (args: Args): number => {
  if (args.manifest === undefined) {
    process.stderr.write(
      "usage: tree <manifest.json> [--doctrine <conventions.md>] [--format json] [--strict]\n",
    )
    return 2
  }
  const tickets = readTickets(args.manifest)
  const doctrine = args.doctrine === undefined ? undefined : readDoctrine(args.doctrine)
  const findings = tickets.flatMap((ticket) => lintTicket(ticket, { doctrine }))
  const { errors, warnings } = summarise(findings)
  process.stdout.write(
    args.format === "json"
      ? `${JSON.stringify({ tickets: tickets.length, summary: { errors, warnings }, findings }, null, 2)}\n`
      : `${renderText(tickets.length, findings)}\n`,
  )
  if (errors > 0) return 1
  return args.strict && warnings > 0 ? 1 : 0
}

const main = (): number => {
  try {
    return run(parseArgs(process.argv.slice(2)))
  } catch (error) {
    process.stderr.write(`tree: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

process.exit(main())
