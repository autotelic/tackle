/**
 * The ticket linter: the frame a filed ticket must keep.
 *
 * The prose cannot be judged by a machine — whether `## Why` names the right consequence is a
 * reading, not a regex. What a machine can hold is the frame around the prose: the blocks in
 * order, the one-liner before them, the check last, a quote that is quoted, a `Blocked by:` that
 * kept its identifier, a check that runs something, and a zero with a positive anchor beside it.
 *
 * The rules are the defects a hand rewrite actually produces, and every one of them was found in
 * a filed tree before this file existed. The check's shape — a command fence, its recorded output,
 * then the anchor command — and the doctrine block's position (before `## Why`, never after the
 * check) come from the filed tickets of the Shakti-v2 SOW, which had to satisfy an audit before
 * they could be started.
 */

export type Ticket = {
  readonly identifier: string
  readonly title: string
  readonly body: string
}

export type Severity = "error" | "warn"

export type Finding = {
  readonly identifier: string
  readonly rule: string
  readonly severity: Severity
  readonly message: string
}

export type LintOptions = {
  /** The doctrine block the filing session generated; when supplied, every live ticket must carry it verbatim. */
  readonly doctrine?: string | undefined
}

type Section = { readonly heading: string; readonly body: string }

type Fence = { readonly language: string; readonly lines: ReadonlyArray<string> }

export type ParsedTicket = {
  readonly preamble: string
  readonly sections: ReadonlyArray<Section>
}

/** The seven body blocks, in the one order the template allows. */
export const TEMPLATE_HEADINGS = [
  "Why",
  "From the SOW",
  "What must be true",
  "Done when",
  "The shape of the change",
  "Where to start",
  "The check",
] as const

const ONE_LINE = "**In one line:**"
const BLOCKED_BY = "**Blocked by:**"
const BLOCKS = "**Blocks:**"

const HEADING = /^##[ \t]+(.+?)[ \t]*$/
const FENCE_OPEN = /^[ \t]*```([\w+-]*)[ \t]*$/
const FENCE = /^[ \t]*```/
const BULLET = /^[ \t]*[-*][ \t]+\S/
/** `<gate>.<n>` or a gate, or one of the four specials, followed by its tracker identifier. */
const REFERENCE = /^(?:\d+\.\d+|G\d+|[AMPN]\d*) \([A-Z][A-Z0-9]*-\d+\)$/
const TITLE = /^(?:\d+\.\d+|G\d+|[AMPN]\d*) · \S.*$/
const LOCATION = /[\w./@-]+\.(?:ts|tsx|js|jsx|mjs|mts|json|md|sql|yml|yaml|toml|css):\d+/
/** A command's line starts with an executable; a fence with no such line is prose or recorded output. */
const COMMAND =
  /^\s*(?:\$\s*)?(?:git|grep|rg|find|ls|sed|awk|jq|node|bun|pnpm|npm|npx|bunx|tsc|gh|jig|cutlist|joggle|psql|sqlite3|curl|cat|wc|head|tail|sort|uniq|xargs|docker|bash|sh)\b/
/** The closing record: an 'at: <sha>' line and one 'before: <n> · after: <n>' line per measured fact. */
const MEASURED_AT = /^at:\s*[0-9a-f]{7,40}\s*$/
const MEASURED_PAIR = /^before:\s*(\S+)\s*·\s*after:\s*(\S+)\s*$/
/** The anchor is a human sentence as often as a second count, so the marker is what is checked. */
const ANCHOR = /anchor|neighbourhood|neighborhood/i
/**
 * An anchor is marked, never inferred: its first comment line opens with this token.
 *
 * Inferring it from a comment's presence would make an ordinary explanatory comment on a fact
 * look like an anchor, which drops the fact count and lets a second pair go unchecked.
 */
const ANCHOR_MARKER = /^#\s*anchor:/i
const CLAIM_EMPTY = /^\*\*What is true today\.?\*\*[.:]?[ \t]*$/

/**
 * The headings may carry a suffix ("## Why — two sentences"); the name is the prefix that
 * matters, and a body that renames the block is still readable against the template.
 */
const isHeading = (heading: string, name: string): boolean =>
  heading === name || heading.startsWith(name + " ")

export const parse = (body: string): ParsedTicket => {
  const sections: { heading: string; lines: string[] }[] = []
  const preamble: string[] = []
  let current: { heading: string; lines: string[] } | undefined
  for (const line of body.split("\n")) {
    const match = HEADING.exec(line)
    if (match !== null) {
      current = { heading: match[1] ?? "", lines: [] }
      sections.push(current)
      continue
    }
    if (current === undefined) preamble.push(line)
    else current.lines.push(line)
  }
  return {
    preamble: preamble.join("\n"),
    sections: sections.map((section) => ({
      heading: section.heading,
      body: section.lines.join("\n").trim(),
    })),
  }
}

const metadata = (preamble: string, marker: string): string | undefined => {
  for (const line of preamble.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.startsWith(marker)) return trimmed.slice(marker.length).trim()
  }
  return undefined
}

const sectionOf = (parsed: ParsedTicket, name: string): Section | undefined =>
  parsed.sections.find((section) => isHeading(section.heading, name))

/** Fenced blocks in order: each command, and the recorded output under it. */
const fences = (body: string): ReadonlyArray<Fence> => {
  const blocks: { language: string; lines: string[] }[] = []
  let current: { language: string; lines: string[] } | undefined
  for (const line of body.split("\n")) {
    const open = FENCE_OPEN.exec(line)
    if (open !== null) {
      if (current === undefined) {
        current = { language: open[1] ?? "", lines: [] }
      } else {
        blocks.push(current)
        current = undefined
      }
      continue
    }
    if (current !== undefined) current.lines.push(line)
  }
  return blocks
}

/**
 * A fence is a command when one of its *uncommented* lines starts with an executable.
 *
 * Comments are skipped rather than required to be absent: the anchor's comment is why the block
 * is readable, and a commented-out command runs nothing even though it looks like a command.
 */
const isAnchor = (fence: Fence): boolean => {
  const comment = fence.lines.map((line) => line.trim()).find((line) => line.startsWith("#"))
  return comment !== undefined && ANCHOR_MARKER.test(comment)
}

const isCommand = (fence: Fence): boolean =>
  fence.lines.some((line) => {
    const trimmed = line.trim()
    return trimmed.length > 0 && !trimmed.startsWith("#") && COMMAND.test(trimmed)
  })

const printed = (fence: Fence): ReadonlyArray<string> =>
  fence.lines.map((line) => line.trim()).filter((line) => line.length > 0)

/** Doctrine is compared with whitespace collapsed, so a reformat is not a missing block. */
const collapse = (text: string): string => text.replace(/\s+/g, " ").trim()

export const lintTicket = (ticket: Ticket, options: LintOptions = {}): ReadonlyArray<Finding> => {
  const findings: Finding[] = []
  const add = (rule: string, severity: Severity, message: string): void => {
    findings.push({ identifier: ticket.identifier, rule, severity, message })
  }
  const parsed = parse(ticket.body)

  // The title is the only place the tree's shape is visible before the body is opened.
  if (!TITLE.test(ticket.title)) {
    add(
      "title-shape",
      "error",
      `title must read "<gate>.<n> · <mechanism>", not ${JSON.stringify(ticket.title)}`,
    )
  } else if (ticket.title.split(" · ").length !== 2) {
    add(
      "title-separator",
      "error",
      "title carries more than one ' · ': the separator belongs between the node and the mechanism",
    )
  }

  const oneLine = metadata(parsed.preamble, ONE_LINE)
  if (oneLine === undefined || oneLine.length === 0) {
    add(
      "one-liner-missing",
      "error",
      `${ONE_LINE} must open the body: the ticket in a sentence, no jargon`,
    )
  } else if (oneLine.length > 200) {
    add(
      "one-liner-long",
      "warn",
      `the one-liner is ${oneLine.length} characters; a sentence that long is usually two tickets`,
    )
  }

  const reference = (marker: string, rule: string): void => {
    const value = metadata(parsed.preamble, marker)
    if (value === undefined || value.length === 0) {
      add(`${rule}-missing`, "error", `${marker} is missing; "none" is a value, absence is not`)
      return
    }
    if (/^(?:none|—|-)$/i.test(value)) return
    for (const part of value.split(" · ")) {
      if (!REFERENCE.test(part.trim())) {
        add(
          `${rule}-shape`,
          "error",
          `${JSON.stringify(part.trim())} is not "<gate>.<n> (<IDENTIFIER>)"`,
        )
      }
    }
  }
  reference(BLOCKED_BY, "blocked-by")
  reference(BLOCKS, "blocks")

  const positions = TEMPLATE_HEADINGS.map((name) => ({
    name,
    at: parsed.sections.flatMap((section, index) =>
      isHeading(section.heading, name) ? [index] : [],
    ),
  }))
  for (const entry of positions) {
    if (entry.at.length === 0) add("heading-missing", "error", `## ${entry.name} is missing`)
    else if (entry.at.length > 1)
      add("heading-duplicate", "error", `## ${entry.name} appears ${entry.at.length} times`)
  }
  const firsts = positions.flatMap((entry) => (entry.at[0] === undefined ? [] : [entry.at[0]]))
  if (firsts.join(",") !== [...firsts].sort((a, b) => a - b).join(",")) {
    add(
      "heading-order",
      "error",
      `the seven blocks must appear in template order: ${TEMPLATE_HEADINGS.join(" → ")}`,
    )
  }

  const fenceLines = ticket.body.split("\n").filter((line) => FENCE.test(line)).length
  if (fenceLines % 2 !== 0) {
    add(
      "fence-unbalanced",
      "error",
      `${fenceLines} fence lines: a code block is opened and never closed`,
    )
  }

  // The standing block is read before the ticket or it is not read at all: filed tickets put it
  // between the metadata and `## Why`, and the check stays the last heading.
  const doctrineAt = parsed.sections.flatMap((section, index) =>
    section.heading.startsWith("Doctrine") ? [index] : [],
  )
  if (doctrineAt.length > 1) {
    add("doctrine-duplicate", "error", `the doctrine block appears ${doctrineAt.length} times`)
  }
  const whyAt = parsed.sections.findIndex((section) => isHeading(section.heading, "Why"))
  const doctrineFirst = doctrineAt[0]
  if (whyAt !== -1 && doctrineFirst !== undefined && doctrineFirst > whyAt) {
    add(
      "doctrine-misplaced",
      "error",
      "the doctrine block belongs before ## Why; after it the standing block is the first thing skipped",
    )
  }

  const check = sectionOf(parsed, "The check")
  if (check !== undefined) {
    const index = parsed.sections.indexOf(check)
    // The check is frozen at filing; the closing record is appended after it, and nothing else.
    const stray = parsed.sections
      .slice(index + 1)
      .filter((section) => !section.heading.startsWith("Measured"))
    if (stray.length > 0) {
      add(
        "check-not-last",
        "error",
        `## The check is the last block; found after it: ${stray.map((section) => section.heading).join(", ")}`,
      )
    }

    const blocks = fences(check.body)
    const commands = blocks.filter(isCommand)
    if (commands.length === 0) {
      add(
        "check-command-missing",
        "error",
        "## The check carries no command; a claim the next session cannot run is not a check",
      )
    }

    // A zero proves nothing on its own: a typo'd symbol returns the same 0 as an absent one,
    // so the check needs a neighbour that must be non-zero, or a sentence naming the anchor.
    const zeroes = blocks.filter((block, blockIndex) => {
      if (!isCommand(block)) return false
      if (block.lines.some((line) => /#\s*0\s*$/.test(line.trim()))) return true
      const next = blocks[blockIndex + 1]
      if (next === undefined || isCommand(next)) return false
      const output = printed(next)
      return output.length > 0 && output.every((line) => line === "0")
    }).length
    if (zeroes > 0 && commands.length < 2 && !ANCHOR.test(check.body)) {
      add(
        "check-vacuous-zero",
        "warn",
        "this check prints 0 with nothing beside it; add the neighbouring symbol that must be non-zero",
      )
    }

    if (check.body.split("\n").some((line) => CLAIM_EMPTY.test(line.trim()))) {
      add(
        "check-claim-empty",
        "error",
        "**What is true today.** is present and says nothing; the claim is the sentence the check is evidence for",
      )
    }
  }

  // Two modes. Empty at filing is honest — the after does not exist yet, and a placeholder in a
  // numeric slot is a number a later reader takes for a measurement. Filled at closing, it is
  // checked against the check's own transcript, which is the one copy of the before number.
  const measured = sectionOf(parsed, "Measured")
  if (measured !== undefined && measured.body.trim().length > 0 && check !== undefined) {
    const lines = measured.body.split("\n").map((line) => line.trim())
    if (!lines.some((line) => MEASURED_AT.test(line))) {
      add(
        "measured-sha",
        "error",
        "## Measured needs an at: <short sha> line; a before and after with no tree behind them is folklore",
      )
    }
    const pairs = lines.flatMap((line) => {
      const match = MEASURED_PAIR.exec(line)
      return match === null ? [] : [{ before: match[1] ?? "", after: match[2] ?? "" }]
    })
    if (pairs.length === 0) {
      add(
        "measured-pair",
        "error",
        "## Measured needs before: <n> · after: <n> per fact; two facts in one sentence have no output to compare",
      )
    }
    // Pair i is checked against fact i, not against the first output in the section: a second pair
    // nobody compares is the decorative number this rule exists to stop. A fact's block is a
    // command without the anchor's comment, and its output is the fence directly under it; a
    // multi-line output is compared by its first line, because that is the number the pair names.
    const blocks = fences(check.body)
    const facts = blocks.flatMap((block, index) => {
      if (!isCommand(block) || isAnchor(block)) return []
      const next = blocks[index + 1]
      const output = next === undefined || isCommand(next) ? "" : (printed(next)[0] ?? "")
      return [{ output }]
    })
    // No pairs at all is measured-pair's finding; reporting the count as well says it twice.
    if (pairs.length > 0 && pairs.length !== facts.length) {
      add(
        "measured-pair-count",
        "error",
        `${pairs.length} pairs and ${facts.length} fact commands in ## The check; every fact is measured once and checked once`,
      )
    }
    for (const [index, pair] of pairs.entries()) {
      const fact = facts[index]
      if (fact === undefined) continue
      if (fact.output.length === 0) {
        add(
          "measured-output-missing",
          "error",
          `fact ${index + 1} has no recorded output in ## The check, so its before cannot be checked`,
        )
        continue
      }
      if (pair.before !== fact.output) {
        add(
          "measured-before-drift",
          "error",
          `pair ${index + 1} says before ${JSON.stringify(pair.before)} and the check printed ${JSON.stringify(fact.output)}; the number that drifted is the measurement`,
        )
      }
    }
  }

  const sow = sectionOf(parsed, "From the SOW")
  if (sow !== undefined) {
    const quoted = sow.body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(">") && line.replace(/^>\s*/, "").trim().length > 0)
    if (quoted.length === 0) {
      add(
        "sow-quote-missing",
        "error",
        "## From the SOW must blockquote the SOW's own sentence; a paraphrase is not the intent",
      )
    }
  }

  const claims = sectionOf(parsed, "What must be true")
  if (claims !== undefined) {
    const bullets = claims.body.split("\n").filter((line) => BULLET.test(line)).length
    if (bullets < 2 || bullets > 3) {
      add(
        "must-be-true-count",
        "error",
        `${bullets} claims: the template holds two or three, each checkable by a stranger`,
      )
    }
  }

  const done = sectionOf(parsed, "Done when")
  if (done !== undefined) {
    const lines = done.body.split("\n").filter((line) => line.trim().length > 0)
    if (lines.length === 0) add("done-when-empty", "error", "## Done when is empty")
    else if (lines.length > 1)
      add(
        "done-when-long",
        "warn",
        "## Done when is one line; more than one is a checklist, not a done",
      )
  }

  const start = sectionOf(parsed, "Where to start")
  if (start !== undefined && !LOCATION.test(start.body)) {
    add(
      "where-to-start-location",
      "warn",
      "## Where to start carries no path:line; the next session should not have to search for the seam",
    )
  }

  if (
    options.doctrine !== undefined &&
    collapse(options.doctrine).length > 0 &&
    !collapse(ticket.body).includes(collapse(options.doctrine))
  ) {
    add(
      "doctrine-missing",
      "error",
      "the conventions file's doctrine block is not in this ticket verbatim",
    )
  }

  return findings
}

export const summarise = (
  findings: ReadonlyArray<Finding>,
): { readonly errors: number; readonly warnings: number } => ({
  errors: findings.filter((finding) => finding.severity === "error").length,
  warnings: findings.filter((finding) => finding.severity === "warn").length,
})
