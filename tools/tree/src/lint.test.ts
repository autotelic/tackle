import assert from "node:assert/strict"
import { test } from "node:test"

import { lintTicket, type Finding, type Ticket } from "./lint.ts"

/**
 * A ticket that passes every rule; each test mutates exactly one thing in it.
 *
 * The shape is the one filed tickets actually take: three metadata lines, the doctrine block,
 * then the seven blocks, and a check written as a transcript — command fence, recorded output,
 * anchor command, recorded output, then the claim in a sentence.
 */
const GOOD_BODY = [
  "**In one line:** A revoked file share keeps an audit row that names who revoked it.",
  "",
  "**Blocked by:** 0.3 (AUT-432) · 1.6 (AUT-439)",
  "**Blocks:** 2.3 (AUT-442)",
  "",
  "## Why",
  "",
  "Without the row a revoked share has no owner and no trail, so the recipient's token is the only record.",
  "",
  "## From the SOW",
  "",
  "> Every share is revocable, and every revocation is recorded against the person who asked for it.",
  "",
  "## What must be true",
  "",
  "- The share row carries the sharer, the tenant, and the expiry.",
  "- Revocation writes one audit row and leaves no readable object behind.",
  "",
  "## Done when",
  "",
  "A revoked share returns 404 for the recipient and the audit table holds exactly one new row.",
  "",
  "## The shape of the change",
  "",
  "No row today → one row per share, guarded by the tenant's foreign key.",
  "",
  "## Where to start",
  "",
  "`src/files/share.ts:41` — `createShare` writes the object and returns before any row exists.",
  "",
  "## The check",
  "",
  "```sh",
  'git grep -n "createShare" -- src | wc -l',
  "```",
  "",
  "```",
  "0",
  "```",
  "",
  "```sh",
  "# anchor: non-zero proves the search ran, so the 0 above is absence, not a typo",
  'git grep -n "createFile" -- src | wc -l',
  "```",
  "",
  "```",
  "12",
  "```",
  "",
  "**What is true today.** `createShare` has no row; `createFile` has twelve call sites.",
  "Re-run both counts before starting.",
].join("\n")

const DOCTRINE = [
  "## Doctrine (the same in every ticket in this SOW)",
  "",
  "* **Compose, never invent.** Read the catalog before writing a component.",
  "* **Hoist on the third use.** Promote and delete the copies in the same commit.",
].join("\n")

const ticket = (
  mutate: (body: string) => string = (body) => body,
  overrides: Partial<Ticket> = {},
): Ticket => ({
  identifier: "AUT-442",
  title: "1.3 · A revoked share has an audit row",
  body: mutate(GOOD_BODY),
  ...overrides,
})

const rules = (findings: ReadonlyArray<Finding>): ReadonlyArray<string> =>
  findings.map((finding) => finding.rule)

const replacing = (needle: string, replacement: string) => (body: string) =>
  body.replace(needle, replacement)

const checkFrom = (body: string): string => body.slice(0, body.indexOf("## The check"))

/** Doctrine sits between the metadata and `## Why`, where a reader meets it. */
const withDoctrine = ticket((body) => body.replace("## Why", `${DOCTRINE}\n\n## Why`))

test("the canonical ticket has no findings", () => {
  assert.deepEqual(lintTicket(ticket()), [])
  assert.deepEqual(lintTicket(withDoctrine, { doctrine: DOCTRINE }), [])
})

test("a ticket with no one-liner is two tickets pretending to be one", () => {
  const findings = lintTicket(
    ticket(
      replacing(
        "**In one line:** A revoked file share keeps an audit row that names who revoked it.\n",
        "",
      ),
    ),
  )
  assert.ok(rules(findings).includes("one-liner-missing"))
})

test("a title without the node prefix is unfindable in the tree", () => {
  const findings = lintTicket(ticket(undefined, { title: "A revoked share has an audit row" }))
  assert.deepEqual(rules(findings), ["title-shape"])
})

test("a title with a second separator breaks the map", () => {
  const findings = lintTicket(ticket(undefined, { title: "1.3 · A revoked share · audit row" }))
  assert.ok(rules(findings).includes("title-separator"))
})

test("Blocked by without an identifier is a dependency nobody can follow", () => {
  const findings = lintTicket(
    ticket(replacing("**Blocked by:** 0.3 (AUT-432) · 1.6 (AUT-439)", "**Blocked by:** 0.3 · 1.6")),
  )
  assert.deepEqual(rules(findings), ["blocked-by-shape", "blocked-by-shape"])
})

test("a missing Blocked by line reads as a leaf that had none", () => {
  const findings = lintTicket(
    ticket(replacing("**Blocked by:** 0.3 (AUT-432) · 1.6 (AUT-439)\n", "")),
  )
  assert.deepEqual(rules(findings), ["blocked-by-missing"])
})

test("none is a value, so a leaf that blocks nothing is clean", () => {
  assert.deepEqual(
    lintTicket(ticket(replacing("**Blocks:** 2.3 (AUT-442)", "**Blocks:** none"))),
    [],
  )
})

test("a duplicated heading is what a rewrite leaves behind", () => {
  const findings = lintTicket(ticket(replacing("## Done when", "## What must be true")))
  assert.ok(rules(findings).includes("heading-duplicate"))
  assert.ok(rules(findings).includes("heading-missing"))
})

test("the seven blocks are read in one order or not at all", () => {
  const swapped = GOOD_BODY.replace("## Why", "## TEMP")
    .replace("## Done when", "## Why")
    .replace("## TEMP", "## Done when")
  const findings = lintTicket(ticket(() => swapped))
  assert.ok(rules(findings).includes("heading-order"))
})

test("an odd fence swallows the rest of the body", () => {
  const findings = lintTicket(ticket((body) => body + "\n" + "```"))
  assert.ok(rules(findings).includes("fence-unbalanced"))
})

test("nothing may follow the check, not even a doctrine tail", () => {
  const findings = lintTicket(ticket((body) => `${body}\n\n## Notes\n\nwritten after the check.`))
  assert.ok(rules(findings).includes("check-not-last"))
  assert.deepEqual(lintTicket(withDoctrine), [])
})

test("a doctrine block after Why is the first thing a reader skips", () => {
  const late = ticket(
    (body) => `${body.replace("## The check", "## TEMP")}\n\n${DOCTRINE}\n\n## The check`,
  )
  const findings = lintTicket(late)
  assert.ok(rules(findings).includes("doctrine-misplaced"))
})

test("the doctrine block is there once or the ticket is not live", () => {
  const twice = ticket((body) => body.replace("## Why", `${DOCTRINE}\n\n## Why\n\n${DOCTRINE}`))
  assert.ok(rules(lintTicket(twice)).includes("doctrine-duplicate"))
})

test("a paraphrase where the SOW was quoted is the ticket inventing intent", () => {
  const findings = lintTicket(
    ticket(
      replacing(
        "> Every share is revocable, and every revocation is recorded against the person who asked for it.",
        "Shares can be revoked.",
      ),
    ),
  )
  assert.deepEqual(rules(findings), ["sow-quote-missing"])
})

test("the claim list is two or three or it is a wish", () => {
  const findings = lintTicket(
    ticket((body) =>
      body.replace("- Revocation writes one audit row and leaves no readable object behind.\n", ""),
    ),
  )
  assert.deepEqual(rules(findings), ["must-be-true-count"])
})

test("a zero printed alone is a zero with no witness", () => {
  const solo = [
    "## The check",
    "",
    "```sh",
    'git grep -n "createShare" -- src | wc -l',
    "```",
    "",
    "```",
    "0",
    "```",
    "",
    "**What is true today.** no row exists.",
    "Re-run before starting.",
  ].join("\n")
  const findings = lintTicket(ticket((body) => checkFrom(body) + solo))
  assert.deepEqual(rules(findings), ["check-vacuous-zero"])
})

test("a zero comment on one line is the same zero", () => {
  const inline = [
    "## The check",
    "",
    "```sh",
    'git grep -n "createShare" -- src | wc -l   # 0',
    "```",
    "",
    "**What is true today.** no row exists.",
    "Re-run before starting.",
  ].join("\n")
  const findings = lintTicket(ticket((body) => checkFrom(body) + inline))
  assert.deepEqual(rules(findings), ["check-vacuous-zero"])
})

test("a sentence naming the anchor is an anchor", () => {
  const anchored = [
    "## The check",
    "",
    "```sh",
    'git grep -n "createShare" -- src | wc -l',
    "```",
    "",
    "```",
    "0",
    "```",
    "",
    "**What is true today.** the anchor is `createFile`, which must be non-zero.",
    "Re-run before starting.",
  ].join("\n")
  assert.deepEqual(lintTicket(ticket((body) => checkFrom(body) + anchored)), [])
})

test("a fence of prose is not a command", () => {
  const prose = ["## The check", "", "```", "The share has no row yet.", "```"].join("\n")
  const findings = lintTicket(ticket((body) => checkFrom(body) + prose))
  assert.deepEqual(rules(findings), ["check-command-missing"])
})

test("a check with no fences cannot be run by the next session", () => {
  const findings = lintTicket(ticket((body) => checkFrom(body) + "## The check\n\nNothing."))
  assert.deepEqual(rules(findings), ["check-command-missing"])
})

test("What is true today with nothing after it is a claim the ticket forgot", () => {
  const findings = lintTicket(
    ticket(
      replacing(
        "**What is true today.** `createShare` has no row; `createFile` has twelve call sites.",
        "**What is true today.**",
      ),
    ),
  )
  assert.deepEqual(rules(findings), ["check-claim-empty"])
})

test("Where to start without a path:line sends the next session hunting", () => {
  const findings = lintTicket(ticket(replacing("`src/files/share.ts:41` — ", "")))
  assert.deepEqual(rules(findings), ["where-to-start-location"])
})

test("an empty Done when has nothing to witness", () => {
  const findings = lintTicket(
    ticket(
      replacing(
        "A revoked share returns 404 for the recipient and the audit table holds exactly one new row.",
        "",
      ),
    ),
  )
  assert.deepEqual(rules(findings), ["done-when-empty"])
})

test("doctrine is required verbatim only when a generated block is given", () => {
  assert.deepEqual(lintTicket(ticket()), [])
  assert.deepEqual(rules(lintTicket(ticket(), { doctrine: DOCTRINE })), ["doctrine-missing"])
  assert.deepEqual(lintTicket(withDoctrine, { doctrine: DOCTRINE }), [])
})

test("a reformat of the doctrine block is still the same block", () => {
  const reflowed = DOCTRINE.replace("* **Compose", "*   **Compose")
  assert.deepEqual(lintTicket(withDoctrine, { doctrine: reflowed }), [])
})

test("the filed shape survives separators and asterisk bullets", () => {
  const filed = ticket((body) =>
    body
      .replace("**Blocks:** 2.3 (AUT-442)", "**Blocks:** 2.3 (AUT-442)\n\n---")
      .replace("## Why", `${DOCTRINE}\n\n---\n\n## Why`)
      .replace(/- The share row/, "* The share row")
      .replace("- Revocation writes", "* Revocation writes")
      .replace("## The check", "---\n\n## The check"),
  )
  assert.deepEqual(lintTicket(filed, { doctrine: DOCTRINE }), [])
})

/** The closing record is appended after the check, which stays frozen at what filing measured. */
const closing = (measured: string) => ticket((body) => `${body}\n\n## Measured\n\n${measured}`)

test("Measured is empty at filing, because the after does not exist yet", () => {
  assert.deepEqual(lintTicket(closing("")), [])
})

test("a filled Measured carries the sha, a pair, and the check's own before", () => {
  assert.deepEqual(lintTicket(closing("at: 4992f61b\nbefore: 0 · after: 0")), [])
})

test("a before and after with no sha is folklore", () => {
  assert.deepEqual(rules(lintTicket(closing("before: 0 · after: 0"))), ["measured-sha"])
})

test("two facts in one sentence have no output to compare", () => {
  assert.deepEqual(rules(lintTicket(closing("at: 4992f61b\nthe count went down."))), [
    "measured-pair",
  ])
})

test("a before that disagrees with the check is the drifted number", () => {
  assert.deepEqual(rules(lintTicket(closing("at: 4992f61b\nbefore: 1 · after: 0"))), [
    "measured-before-drift",
  ])
})

/**
 * Two facts, each with its own command and output, and one anchor between them: the strangler's
 * shape. The second fact's before is the number the first implementation left unchecked.
 */
const TWO_FACT_CHECK = [
  "## The check",
  "",
  "```sh",
  `git grep -rln 'getSignedUrl' -- services/rest/src | wc -l`,
  "```",
  "",
  "```",
  "3",
  "```",
  "",
  "```sh",
  "# anchor: the rest module exists, so the 3 above is not a typo",
  `git grep -rln 'signed' -- services/rest/src | wc -l`,
  "```",
  "",
  "```",
  "12",
  "```",
  "",
  "```sh",
  "ls -d services/ui/app/routes/*/components | wc -l",
  "```",
  "",
  "```",
  "331",
  "```",
  "",
  "**What is true today.** three signers and 331 route-local component directories.",
  "Re-run both commands before starting.",
].join("\n")

const TWO_FACT_MEASURED = "at: 4992f61b\nbefore: 3 · after: 1\nbefore: 331 · after: 317"

const closingTwo = (measured: string) =>
  ticket((body) => `${checkFrom(body)}${TWO_FACT_CHECK}\n\n## Measured\n\n${measured}`)

/**
 * The marker is explicit: an ordinary explanatory comment on a fact is normal and must not turn
 * that fact into an anchor, which would drop the fact count and leave a pair unchecked.
 */
const COMMENTED_FACT_CHECK = TWO_FACT_CHECK.replace(
  "```sh\ngit grep -rln 'getSignedUrl' -- services/rest/src | wc -l\n```",
  "```sh\n# count the three signers, must become 1\ngit grep -rln 'getSignedUrl' -- services/rest/src | wc -l\n```",
)

test("a fact with an explanatory comment is still a fact", () => {
  const body = ticket(
    (b) => `${checkFrom(b)}${COMMENTED_FACT_CHECK}\n\n## Measured\n\n${TWO_FACT_MEASURED}`,
  )
  assert.deepEqual(lintTicket(body), [])
})

test("a block only becomes an anchor by the marker, not by having a comment", () => {
  const unmarked = TWO_FACT_CHECK.replace(
    "# anchor: the rest module exists",
    "# the rest module exists",
  )
  const body = ticket((b) => `${checkFrom(b)}${unmarked}\n\n## Measured\n\n${TWO_FACT_MEASURED}`)
  // Three facts and two pairs: the count fires, and pair 2 is compared to the wrong output.
  assert.ok(rules(lintTicket(body)).includes("measured-pair-count"))
})

test("a two-fact closing record checks both facts", () => {
  assert.deepEqual(lintTicket(closingTwo(TWO_FACT_MEASURED)), [])
})

test("the second pair is checked too, not decorative", () => {
  assert.deepEqual(
    rules(lintTicket(closingTwo(TWO_FACT_MEASURED.replace("before: 331", "before: 400")))),
    ["measured-before-drift"],
  )
})

test("every fact is measured once and checked once", () => {
  assert.deepEqual(rules(lintTicket(closingTwo("at: 4992f61b\nbefore: 3 · after: 1"))), [
    "measured-pair-count",
  ])
})

test("a fact with no recorded output cannot be checked", () => {
  const withoutOutput = TWO_FACT_CHECK.replace("\n```\n331\n```", "")
  const body = ticket(
    (b) => `${checkFrom(b)}${withoutOutput}\n\n## Measured\n\n${TWO_FACT_MEASURED}`,
  ).body
  assert.deepEqual(rules(lintTicket(ticket(() => body))), ["measured-output-missing"])
})

test("a fence whose first line is a comment is still a command", () => {
  const findings = lintTicket(ticket())
  assert.equal(rules(findings).includes("check-command-missing"), false)
})

test("a fence of commented-out commands runs nothing", () => {
  const commented = [
    "## The check",
    "",
    "```sh",
    '# git grep -n "createShare" -- src | wc -l',
    "```",
    "",
    "**What is true today.** no row exists.",
    "Re-run before starting.",
  ].join("\n")
  const findings = lintTicket(ticket((body) => checkFrom(body) + commented))
  assert.deepEqual(rules(findings), ["check-command-missing"])
})
