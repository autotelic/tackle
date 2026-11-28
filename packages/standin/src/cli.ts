import { readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import {
  OBSERVED_PRIOR,
  OBSERVED_PRIOR_SOURCE,
  VIOLATION_LABEL,
  baseline,
  evaluate,
  headFromAnswers,
  loadCorpus,
  type AnswerMap,
  type CorpusHead,
} from "./evaluate.ts"
import { DIVERSITY_FLOOR, SEPARABILITY_LIMIT } from "./leak.ts"
import { MissLedger } from "./misses.ts"
import { matrixOf, separabilityOf } from "./matrix.ts"
import { loadNatural, naturalAudit } from "./natural.ts"
import { pilotOf, renderPilot } from "./pilot.ts"

const usage =
  "usage: standin misses --ledger <path> [--format text|json]\n" +
  "       text: one line per miss, sorted by count then hash\n" +
  '       json: { "misses": [...] } with the ledger rows\n' +
  "       standin baseline --corpus <jsonl> --prior <share> --out <json>\n" +
  "       standin evaluate --corpus <jsonl> --head <manifest|none> --threshold <n> --out <json>\n" +
  "       standin matrix --corpus <jsonl> --out <json> [--prior <share>]\n" +
  "       standin separability --corpus <jsonl>\n" +
  "       standin pilot --labelled <jsonl> --out <json> [--rule <id>] [--class <name>]\n" +
  "       baseline: the constant-majority predictor, prior-weighted and balanced\n" +
  "       evaluate: precision/recall at a threshold, with unlooked counted as neither\n" +
  "       matrix: structural features over state only, with a purity and stump leak audit\n" +
  "       separability: grouped out-of-fold stump scores; the matrix artifact holds them\n" +
  "       pilot: leave-one-repo-out prior/stump/linear on a teacher-labelled JSONL, never a promotion"

const fail = (message: string): number => {
  process.stderr.write(message + "\n" + usage + "\n")
  return 1
}

const write = (text: string): void => {
  process.stdout.write(text.endsWith("\n") ? text : text + "\n")
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const readFile = (path: string, what: string): string | number => {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    return fail(
      "could not read the " +
        what +
        " at " +
        path +
        ": " +
        (error instanceof Error ? error.message : String(error)),
    )
  }
}

const writeJson = (path: string, value: unknown): number => {
  try {
    writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
    return 0
  } catch (error) {
    return fail(
      "could not write " + path + ": " + (error instanceof Error ? error.message : String(error)),
    )
  }
}

const parseShare = (text: string | undefined): number | undefined => {
  if (text === undefined || text === "") return undefined
  const share = Number(text)
  if (!Number.isFinite(share) || share < 0 || share > 1) return undefined
  return share
}

const stringOption = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

const numberOption = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

/**
 * `standin separability` -- fit a grouped stump for every feature, and gate it.
 *
 * This is the pass that keeps the corpus honest before a head is trained: if one
 * structural feature can beat chance on groups the fit did not see, the generator
 * left the label in the shape. The report lands in the corpus's manifest beside
 * the hash it was measured on, and the exit code is the gate.
 */
const separabilityCommand = (argv: ReadonlyArray<string>): number => {
  let values: Record<string, unknown>
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        corpus: { type: "string" },
      },
    })
    values = parsed.values
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  const corpusPath = stringOption(values["corpus"])
  if (corpusPath === undefined) return fail("expected --corpus <jsonl>")

  const text = readFile(corpusPath, "corpus")
  if (typeof text === "number") return text
  const corpus = loadCorpus(text)
  const report = separabilityOf(corpus.items)

  const offending = report.features.filter((row) => row.balanced > SEPARABILITY_LIMIT)
  const summary = report.top.map((row) => row.feature + " " + row.balanced.toFixed(3)).join("  ")
  write(
    "standin: separability folds " +
      String(report.folds) +
      " groups " +
      String(report.groups) +
      "  " +
      summary +
      "  gate " +
      report.gate +
      " (limit " +
      SEPARABILITY_LIMIT.toFixed(2) +
      ")",
  )
  if (offending.length > 0) {
    process.stderr.write(
      "standin: separability gate failed: " +
        offending.map((row) => row.feature + " " + row.balanced.toFixed(3)).join(", ") +
        " > " +
        SEPARABILITY_LIMIT.toFixed(2) +
        "\n",
    )
    return 1
  }
  return 0
}

/**
 * `standin misses` — read a ledger and print it.
 *
 * This is the thin boundary: parse the arguments, load the artifact, hand the ledger to
 * the renderer. No judging lives here, and no ledger is written, because a report is not
 * allowed to edit the thing it reports on.
 */
const misses = (argv: ReadonlyArray<string>): number => {
  let values: { readonly ledger?: string | undefined; readonly format?: string | undefined }
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        ledger: { type: "string" },
        format: { type: "string", default: "text" },
      },
    })
    values = parsed.values
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  const ledgerPath = values.ledger
  if (ledgerPath === undefined || ledgerPath === "") {
    return fail("expected --ledger <path>")
  }
  const format = values.format ?? "text"
  if (format !== "text" && format !== "json") {
    return fail("expected --format text or --format json")
  }

  const text = readFile(ledgerPath, "ledger")
  if (typeof text === "number") return text

  const ledger = MissLedger.decode(text)
  if (format === "json") {
    write(JSON.stringify({ misses: ledger.snapshot() }, null, 2))
    return 0
  }
  const rendered = ledger.render()
  if (rendered !== "") write(rendered)
  return 0
}

/**
 * `standin baseline` — the constant-majority predictor, both numbers named.
 *
 * The prior is not optional here. A balanced corpus cannot say what the majority
 * share is in the ledger, and a baseline computed from the corpus would be the
 * flattering 50% this command exists to keep out of the gate.
 */
const baselineCommand = (argv: ReadonlyArray<string>): number => {
  let values: Record<string, unknown>
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        corpus: { type: "string" },
        prior: { type: "string" },
        majority: { type: "string" },
        source: { type: "string" },
        out: { type: "string" },
      },
    })
    values = parsed.values
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  const corpusPath = stringOption(values["corpus"])
  if (corpusPath === undefined) return fail("expected --corpus <jsonl>")
  const prior = parseShare(stringOption(values["prior"]))
  if (prior === undefined) return fail("expected --prior <share between 0 and 1>")
  const out = stringOption(values["out"])
  if (out === undefined) return fail("expected --out <json>")

  const text = readFile(corpusPath, "corpus")
  if (typeof text === "number") return text
  const corpus = loadCorpus(text)
  const report = baseline({
    corpus,
    corpusPath,
    prior,
    majorityLabel: stringOption(values["majority"]),
    source: stringOption(values["source"]) ?? OBSERVED_PRIOR_SOURCE,
  })
  return writeJson(out, report)
}

/**
 * `standin evaluate` — score a head, or say that there was none.
 *
 * `--head none` is a real input, not a missing argument: every item is unlooked
 * and the report says so. A manifest's answer map is the head; the protocol is a
 * map from item hash to label, so no model is imported and none is implied.
 */
const evaluateCommand = (argv: ReadonlyArray<string>): number => {
  let values: Record<string, unknown>
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        corpus: { type: "string" },
        head: { type: "string" },
        threshold: { type: "string", default: "0.5" },
        prior: { type: "string" },
        majority: { type: "string" },
        violation: { type: "string" },
        source: { type: "string" },
        name: { type: "string" },
        out: { type: "string" },
      },
    })
    values = parsed.values
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  const corpusPath = stringOption(values["corpus"])
  if (corpusPath === undefined) return fail("expected --corpus <jsonl>")
  const headPath = stringOption(values["head"])
  if (headPath === undefined) return fail("expected --head <manifest|none>")
  const threshold = parseShare(stringOption(values["threshold"]) ?? "0.5")
  if (threshold === undefined) return fail("expected --threshold between 0 and 1")
  const out = stringOption(values["out"])
  if (out === undefined) return fail("expected --out <json>")

  const text = readFile(corpusPath, "corpus")
  if (typeof text === "number") return text
  const corpus = loadCorpus(text)

  let head: CorpusHead | undefined
  let headName: string | undefined
  let prior = parseShare(stringOption(values["prior"])) ?? OBSERVED_PRIOR
  let majorityLabel = stringOption(values["majority"])
  if (headPath !== "none") {
    const headText = readFile(headPath, "head manifest")
    if (typeof headText === "number") return headText
    let manifest: unknown
    try {
      manifest = JSON.parse(headText)
    } catch (error) {
      return fail(
        "could not parse the head manifest at " +
          headPath +
          ": " +
          (error instanceof Error ? error.message : String(error)),
      )
    }
    if (!isRecord(manifest)) return fail("the head manifest at " + headPath + " is not an object")
    const answers = manifest["answers"]
    head = headFromAnswers(isRecord(answers) ? (answers as AnswerMap) : {})
    headName = stringOption(values["name"]) ?? stringOption(manifest["name"]) ?? headPath
    const manifestPrior = numberOption(manifest["prior"])
    if (manifestPrior !== undefined) prior = manifestPrior
    majorityLabel = majorityLabel ?? stringOption(manifest["majorityLabel"])
  }

  const report = evaluate({
    items: corpus.items,
    corpusHash: corpus.corpusHash,
    corpusPath,
    head,
    headName,
    threshold,
    prior,
    majorityLabel,
    source: stringOption(values["source"]) ?? OBSERVED_PRIOR_SOURCE,
    violationLabel: stringOption(values["violation"]) ?? VIOLATION_LABEL,
  })
  return writeJson(out, report)
}

/**
 * `standin matrix` -- featurise the corpus and audit the features for leakage.
 *
 * The artifact is the deliverable; the line is what a terminal shows. Both numbers are
 * named so neither can be mistaken for the other: `prior` is the constant-majority
 * baseline the ledger's shape implies, and `stump` is the best in-sample single-threshold
 * read of the label. Nothing is trained, so a stump well above the prior would be a leak
 * or a coincidence, not a result.
 */
const matrixCommand = (argv: ReadonlyArray<string>): number => {
  let values: Record<string, unknown>
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        corpus: { type: "string" },
        prior: { type: "string" },
        majority: { type: "string" },
        out: { type: "string" },
      },
    })
    values = parsed.values
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  const corpusPath = stringOption(values["corpus"])
  if (corpusPath === undefined) return fail("expected --corpus <jsonl>")
  const out = stringOption(values["out"])
  if (out === undefined) return fail("expected --out <json>")
  const prior = parseShare(stringOption(values["prior"])) ?? OBSERVED_PRIOR

  const text = readFile(corpusPath, "corpus")
  if (typeof text === "number") return text
  const corpus = loadCorpus(text)
  const report = matrixOf({
    items: corpus.items,
    corpusHash: corpus.corpusHash,
    corpusPath,
    prior,
    majorityLabel: stringOption(values["majority"]),
  })
  const written = writeJson(out, report)
  if (written !== 0) return written
  const [rows, columns] = report.shape
  write(
    [
      "rows " + String(rows),
      "cols " + String(columns),
      "stump " + report.stump.accuracy.toFixed(2),
      "prior " + report.baseline.priorWeightedAccuracy.toFixed(2),
      "leaks: " + String(report.leaks),
      "diversity " +
        report.diversity.share.toFixed(2) +
        " (" +
        String(report.diversity.varying) +
        "/" +
        String(columns) +
        ") gate " +
        report.diversity.gate,
      "separability " + report.separability.gate,
    ].join("  "),
  )
  // A matrix whose columns collapsed is not a reading of the corpus. The artifact is
  // still written (it is the receipt for the refusal), but the command fails.
  if (report.diversity.gate === "fail") {
    process.stderr.write(
      "standin: diversity gate failed: only " +
        String(report.diversity.varying) +
        " of " +
        String(columns) +
        " feature columns vary (< " +
        (DIVERSITY_FLOOR * 100).toFixed(0) +
        "%)\n",
    )
    return 1
  }
  return 0
}

/**
 * `standin pilot` -- the first head's leave-one-repository-out measurement.
 *
 * Reads the teacher-labelled JSONL, audits the table with the matrix's own leak checks,
 * fits the three arms per fold, and writes the receipt. The command never promotes: the
 * verdict is a pilot's, and the support test is printed beside it so a passing signal
 * cannot be read as a scoring set.
 */
const pilotCommand = (argv: ReadonlyArray<string>): number => {
  let values: Record<string, unknown>
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        labelled: { type: "string" },
        out: { type: "string" },
        rule: { type: "string" },
        class: { type: "string" },
      },
    })
    values = parsed.values
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  const labelledPath = stringOption(values["labelled"])
  if (labelledPath === undefined) return fail("expected --labelled <jsonl>")
  const out = stringOption(values["out"])
  if (out === undefined) return fail("expected --out <json>")

  const text = readFile(labelledPath, "labelled set")
  if (typeof text === "number") return text
  const set = loadNatural(text)
  const audit = naturalAudit(set)
  const report = pilotOf({
    table: set.table,
    groups: set.items.map((item) => item.repo),
    corpus: {
      path: labelledPath,
      corpusHash: set.corpusHash,
      rows: set.rows,
      labelable: set.items.length,
      excluded: set.excluded,
    },
    leak: audit,
    rule: stringOption(values["rule"]) ?? "joggle/reversal",
    klass: stringOption(values["class"]) ?? "groups",
  })

  const written = writeJson(out, report)
  if (written !== 0) return written
  write(renderPilot(report))
  // A collapsed matrix is a broken instrument, not a result. The report is written so
  // the refusal has a receipt, and the command's exit code says nobody may read it as
  // a measurement of the rule.
  if (report.verdict.columns.gate === "fail") {
    process.stderr.write(
      "standin: pilot refused: only " +
        String(report.verdict.columns.varying) +
        " of " +
        String(report.verdict.columns.total) +
        " feature columns vary (< " +
        (DIVERSITY_FLOOR * 100).toFixed(0) +
        "%), so the featuriser cannot see this state shape\n",
    )
    return 1
  }
  return 0
}

/** Dispatch one command. The `misses` contract does not move. */
export const main = (argv: ReadonlyArray<string>): number => {
  const command = argv[0]
  if (command === "misses") return misses(argv)
  if (command === "baseline") return baselineCommand(argv.slice(1))
  if (command === "evaluate") return evaluateCommand(argv.slice(1))
  if (command === "matrix") return matrixCommand(argv.slice(1))
  if (command === "separability") return separabilityCommand(argv.slice(1))
  if (command === "pilot") return pilotCommand(argv.slice(1))
  return fail(
    "expected one of `misses`, `baseline`, `evaluate`, `matrix`, `separability`, or `pilot`",
  )
}

process.exitCode = main(process.argv.slice(2))
