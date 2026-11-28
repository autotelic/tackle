#!/usr/bin/env node
// The promotion gate. A gate that only prints is not a gate, so this file's
// contract is the exit code: 0 means the named gate cleared, anything else means
// it did not.
//
// It reads artifacts, and never writes one except the receipt it is asked for:
//
//   --verification <file>   `standin evaluate --out ...`, carrying the per-item
//                           decisions the gate reads. Gate A additionally reads a
//                           `teacher` label (or `teacherProbability`) on each one.
//   --head <manifest>       the head's manifest, whose `corpusHash` names the
//                           corpus the head was trained on
//   --gate A|B              which claim is being checked (default A)
//   --receipt <file>        where to write the promotion receipt
//
// The two gates are different claims, and the receipt says which one cleared:
//
//   A-fidelity     the head reproduces the teacher on natural, grouped questions
//   B-correctness  the head is better than the teacher; the only gate that may promote
//   none           nothing cleared -- a margin over the prior is not either gate
//
// Gate B is not buildable yet: it needs human review or sandbox execution, and this
// file has neither. It refuses with that sentence rather than falling back to Gate A.
//
// Plain ESM on purpose: the gate has no build step. It imports the source metric
// modules (Node strips the types) so the gate and `standin evaluate` cannot drift
// into two definitions of macro recall, of the bootstrap, or of a gate's bar.
import { readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import {
  PROMOTION_MARGIN,
  insufficientData,
  macroRecall,
  pairedBootstrap,
} from "../src/evaluate.ts"
import { FIDELITY_COVERAGE_FLOOR, classifyFidelity, noulFidelity } from "../src/fidelity.ts"

const RESAMPLES = 10000
const SEED = 1
const COVERAGE_FLOOR = FIDELITY_COVERAGE_FLOOR

const REASONS = {
  noHead: "no-head-manifest",
  hash: "corpus-hash-mismatch",
  unreadable: "verification-unreadable",
  coverage: "coverage-below-floor",
  margin: "below-margin",
  interval: "interval-includes-zero",
}

const CLEARED = {
  a: "A-fidelity",
  b: "B-correctness",
  none: "none",
}

/** Gate B's refusal, word for word: the reason is the missing label source. */
const NO_CORRECTNESS_LABELS = "no human or execution labels present"

const fixed = (value) => value.toFixed(2)

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value)

const readJson = (path) => {
  if (typeof path !== "string" || path === "") return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const string = (value) => (typeof value === "string" && value !== "" ? value : undefined)

const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)

/**
 * One line, on stdout, in every case. Only a cleared gate exits zero.
 *
 * `promote` and `pass` are the two zero-verdicts because the margin block predates
 * the gates and its word is part of a shipped contract; the gate lines say `pass`.
 */
const report = (prefix, verdict, detail) => {
  const line = `${prefix}: ${verdict} -- ${detail}`
  process.stdout.write(line + "\n")
  process.exitCode = verdict === "promote" || verdict === "pass" ? 0 : 1
  return line
}

const say = (prefix, verdict, detail, reason) =>
  report(prefix, verdict, reason === undefined ? detail : `${detail} (reason: ${reason})`)

/**
 * Write the receipt beside the artifact, when asked.
 *
 * A receipt is the only thing this gate writes, and it always carries `clearedGate`
 * and the numbers the verdict was read from. `promoted` on its own is an incomplete
 * claim: without the gate name a reader cannot tell fidelity from correctness.
 */
const writeReceipt = (path, body) => {
  if (typeof path !== "string" || path === "") return
  try {
    writeFileSync(path, JSON.stringify(body, null, 2) + "\n")
  } catch (error) {
    process.stderr.write(
      "promote: could not write the receipt at " +
        path +
        ": " +
        (error instanceof Error ? error.message : String(error)) +
        "\n",
    )
  }
}

const receiptOf = (gate, mode, clearedGate, verdict, reason, numbers) => ({
  kind: "standin/promotion-receipt",
  gate,
  mode,
  clearedGate,
  verdict,
  reason: reason ?? null,
  numbers,
})

/** Which fidelity question the verification can answer, if any. */
const fidelityMode = (decisions) => {
  for (const decision of decisions) {
    if (!isRecord(decision)) continue
    if (string(decision.teacher) !== undefined) return "classify"
    if (number(decision.teacherProbability) !== undefined) return "noul"
  }
  return undefined
}

/**
 * Build the two sides of the pairing from the verification's decisions.
 *
 * The head side is `predicted` (or a Noul's `probability`); a missing answer is a
 * missing key, which the fidelity module scores as an abstention. The teacher side is
 * explicit -- `label` is the corpus's own label and is never read as a teacher here,
 * because Gate A is a claim about agreement with a named teacher, not with a file.
 */
const sidesOf = (decisions, mode) => {
  const head = {}
  const teacher = {}
  const groups = {}
  for (let index = 0; index < decisions.length; index += 1) {
    const decision = isRecord(decisions[index]) ? decisions[index] : {}
    const id = string(decision.hash) ?? "item/" + String(index)
    groups[id] = string(decision.group) ?? "item/" + String(index)
    if (mode === "classify") {
      const truth = string(decision.teacher)
      if (truth === undefined) {
        return { refused: `decision ${String(index)} has no teacher label` }
      }
      teacher[id] = truth
      head[id] = string(decision.predicted) ?? null
    } else {
      const truth = number(decision.teacherProbability)
      if (truth === undefined) {
        return { refused: `decision ${String(index)} has no teacherProbability` }
      }
      teacher[id] = truth
      head[id] = number(decision.probability) ?? null
    }
  }
  return { head, teacher, groups }
}

const numbersOf = (mode, measured, threshold) =>
  mode === "classify"
    ? {
        macroRecallVsTeacher: measured.macroRecallVsTeacher,
        minorityRecall: measured.minorityRecall,
        agreement: measured.agreement,
        coverage: measured.coverage,
        majorityLabel: measured.majorityLabel,
        support: measured.support,
        groups: measured.groups,
        priorRow: measured.priorRow,
        perLabel: measured.perLabel,
      }
    : {
        signAgreement: measured.signAgreement,
        meanAbsoluteDifference: measured.meanAbsoluteDifference,
        coverage: measured.coverage,
        baseRate: measured.baseRate,
        threshold,
        support: measured.support,
        groups: measured.groups,
      }

/** What the terminal line says when a gate clears: the numbers, not a sentence. */
const fidelityDetail = (mode, measured) =>
  measured.verdict === "pass"
    ? mode === "classify"
      ? `macro ${fixed(measured.macroRecallVsTeacher)}, minority ${fixed(
          measured.minorityRecall,
        )}, coverage ${fixed(measured.coverage)}`
      : `sign ${fixed(measured.signAgreement)}, mad ${fixed(
          measured.meanAbsoluteDifference,
        )}, coverage ${fixed(measured.coverage)}`
    : (measured.reason ?? measured.failures.join("; "))

const gateVerdict = (verdict) =>
  verdict === "pass" ? "pass" : verdict === "insufficient_data" ? "insufficient_data" : "refused"

/**
 * Gate A. Fidelity when the verification names a teacher; the margin block otherwise.
 *
 * The margin block answers "did the head beat the prior", which is neither gate's
 * claim -- it is the general metric block that existed before the gates did. It is
 * kept as the fallback so an older verification still has a verdict, and its receipt
 * says `clearedGate: none` so a margin over the prior is never read as fidelity.
 */
const main = () => {
  let values
  try {
    const parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: false,
      options: {
        verification: { type: "string" },
        head: { type: "string" },
        gate: { type: "string" },
        receipt: { type: "string" },
      },
    })
    values = parsed.values
  } catch (error) {
    say(
      "promote",
      "refused",
      `could not read the arguments -- ${error instanceof Error ? error.message : String(error)}`,
      REASONS.noHead,
    )
    return
  }

  const gate = string(values.gate) ?? "A"
  const receiptPath = string(values.receipt)
  if (gate !== "A" && gate !== "B") {
    say("promote", "refused", `expected --gate A or --gate B, not ${gate}`, REASONS.noHead)
    return
  }

  if (gate === "B") {
    // Not a fallback and not a soft failure: the label source does not exist yet.
    writeReceipt(
      receiptPath,
      receiptOf("B", "correctness", CLEARED.none, "refused", NO_CORRECTNESS_LABELS, {}),
    )
    report("promote(B-correctness)", "refused", NO_CORRECTNESS_LABELS)
    return
  }

  const verificationPath = string(values.verification)
  const verification = readJson(verificationPath)
  const headPath = string(values.head)
  const head = readJson(headPath)

  const decisions =
    verification !== undefined && Array.isArray(verification.decisions)
      ? verification.decisions
      : undefined
  const mode = decisions === undefined ? undefined : fidelityMode(decisions)
  const sides = mode === undefined || decisions === undefined ? undefined : sidesOf(decisions, mode)

  if (mode !== undefined && sides !== undefined) {
    const verificationHash = string(verification.corpusHash)
    const headHash = head === undefined ? undefined : string(head.corpusHash)
    if (headPath !== undefined && headHash === undefined) {
      const detail = `no head manifest at ${headPath} (unreadable or missing corpusHash)`
      say("promote(A-fidelity)", "refused", detail, REASONS.noHead)
      writeReceipt(receiptPath, receiptOf("A", "fidelity", CLEARED.none, "refused", detail, {}))
      return
    }
    if (headHash !== undefined && verificationHash !== headHash) {
      const detail = `corpus hash ${verificationHash ?? "(none)"} != manifest ${headHash}`
      say("promote(A-fidelity)", "refused", detail, REASONS.hash)
      writeReceipt(receiptPath, receiptOf("A", "fidelity", CLEARED.none, "refused", detail, {}))
      return
    }
    if (sides.refused !== undefined) {
      say("promote(A-fidelity)", "refused", sides.refused, REASONS.unreadable)
      writeReceipt(
        receiptPath,
        receiptOf("A", "fidelity", CLEARED.none, "refused", sides.refused, {}),
      )
      return
    }

    const threshold = number(verification.threshold) ?? 0.5
    let measured
    try {
      measured =
        mode === "classify"
          ? classifyFidelity({ head: sides.head, teacher: sides.teacher, groups: sides.groups })
          : noulFidelity({
              head: sides.head,
              teacher: sides.teacher,
              groups: sides.groups,
              threshold,
            })
    } catch (error) {
      // A pairing whose repositories differ is a split bug, not a score: refuse it as
      // one line rather than as a stack trace.
      const detail = error instanceof Error ? error.message : String(error)
      say("promote(A-fidelity)", "refused", detail, REASONS.unreadable)
      writeReceipt(receiptPath, receiptOf("A", "fidelity", CLEARED.none, "refused", detail, {}))
      return
    }
    const verdict = gateVerdict(measured.verdict)
    writeReceipt(
      receiptPath,
      receiptOf(
        "A",
        "fidelity",
        measured.verdict === "pass" ? CLEARED.a : CLEARED.none,
        verdict,
        measured.reason,
        numbersOf(mode, measured, threshold),
      ),
    )
    report("promote(A-fidelity)", verdict, fidelityDetail(mode, measured))
    return
  }

  // ---- the margin block: what the gate did before the gates had names ------------
  let numbers = {}

  if (headPath === undefined) {
    say("promote", "refused", "no head manifest (--head was not given)", REASONS.noHead)
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.noHead, numbers),
    )
    return
  }
  if (head === undefined || string(head.corpusHash) === undefined) {
    say(
      "promote",
      "refused",
      `no head manifest at ${headPath} (unreadable or missing corpusHash)`,
      REASONS.noHead,
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.noHead, numbers),
    )
    return
  }

  if (verification === undefined) {
    say(
      "promote",
      "refused",
      `no verification report at ${verificationPath ?? "(not given)"}`,
      REASONS.unreadable,
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.unreadable, numbers),
    )
    return
  }

  const verificationHash = string(verification.corpusHash)
  const headHash = string(head.corpusHash)
  if (verificationHash === undefined || verificationHash !== headHash) {
    say(
      "promote",
      "refused",
      `corpus hash ${verificationHash ?? "(none)"} != manifest ${headHash}`,
      REASONS.hash,
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.hash, numbers),
    )
    return
  }

  const reported = verification.decisions
  if (!Array.isArray(reported) || reported.length === 0) {
    say(
      "promote",
      "refused",
      "the verification report has no per-item decisions",
      REASONS.unreadable,
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.unreadable, numbers),
    )
    return
  }

  const labels = []
  const headPredictions = []
  const groups = []
  for (let index = 0; index < reported.length; index += 1) {
    const decision = reported[index]
    const label = isRecord(decision) ? string(decision.label) : undefined
    if (label === undefined) {
      const detail = `decision ${String(index)} has no label`
      say("promote", "refused", detail, REASONS.unreadable)
      writeReceipt(receiptPath, receiptOf("A", "margin", CLEARED.none, "refused", detail, numbers))
      return
    }
    const predicted = isRecord(decision) ? string(decision.predicted) : undefined
    const group = isRecord(decision) ? string(decision.group) : undefined
    labels.push(label)
    // An absent or null prediction is an abstention, never a zero-probability label.
    headPredictions.push(predicted ?? null)
    groups.push(group ?? "item/" + String(index))
  }

  const majorityLabel =
    (isRecord(verification.prior) ? string(verification.prior.majorityLabel) : undefined) ??
    (isRecord(verification.baseline) && isRecord(verification.baseline.prior)
      ? string(verification.baseline.prior.majorityLabel)
      : undefined)
  if (majorityLabel === undefined) {
    say(
      "promote",
      "refused",
      "the verification report has no prior.majorityLabel",
      REASONS.unreadable,
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.unreadable, numbers),
    )
    return
  }

  const headTable = { labels, predictions: headPredictions }
  const baselineTable = { labels, predictions: labels.map(() => majorityLabel) }
  const primary = macroRecall(headTable)
  const prior = macroRecall(baselineTable)
  const bootstrap = pairedBootstrap({
    head: headTable,
    baseline: baselineTable,
    groups,
    resamples: RESAMPLES,
    seed: SEED,
  })
  const summary =
    `macro recall ${fixed(primary.recall)} vs prior ${fixed(prior.recall)}, ` +
    `CI [${fixed(bootstrap.lower)}, ${fixed(bootstrap.upper)}]`
  numbers = {
    macroRecall: primary.recall,
    priorMacroRecall: prior.recall,
    difference: bootstrap.difference,
    lower: bootstrap.lower,
    upper: bootstrap.upper,
    coverage: primary.coverage,
  }

  // Coverage is a refusal reason and never a pass: abstaining cannot manufacture a
  // margin, and reaching a margin by not answering is the failure this floor names.
  if (primary.coverage < COVERAGE_FLOOR) {
    const detail = `${summary}; coverage ${fixed(primary.coverage)} < ${fixed(COVERAGE_FLOOR)}`
    say("promote", "refused", detail, REASONS.coverage)
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.coverage, numbers),
    )
    return
  }

  const sufficiency = insufficientData({ table: headTable, groups, interval: bootstrap })
  if (sufficiency.insufficient) {
    say(
      "promote",
      "insufficient_data",
      `${summary}; ${sufficiency.reasons.join("; ")}`,
      "insufficient-data",
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "insufficient_data", "insufficient-data", {
        ...numbers,
        reasons: sufficiency.reasons,
      }),
    )
    return
  }

  const difference = bootstrap.difference
  if (difference < PROMOTION_MARGIN) {
    say(
      "promote",
      "refused",
      `${summary}; difference ${fixed(difference)} < ${fixed(PROMOTION_MARGIN)}`,
      REASONS.margin,
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.margin, numbers),
    )
    return
  }
  if (bootstrap.lower <= 0) {
    say("promote", "refused", `${summary}; the interval does not exclude zero`, REASONS.interval)
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "refused", REASONS.interval, numbers),
    )
    return
  }
  if (bootstrap.lower < PROMOTION_MARGIN) {
    say(
      "promote",
      "provisional",
      `${summary}; lower bound ${fixed(bootstrap.lower)} < ${fixed(PROMOTION_MARGIN)}`,
    )
    writeReceipt(
      receiptPath,
      receiptOf("A", "margin", CLEARED.none, "provisional", undefined, numbers),
    )
    return
  }

  say(
    "promote",
    "promote",
    `${summary}; coverage ${fixed(primary.coverage)}; difference ${fixed(difference)}`,
  )
  writeReceipt(receiptPath, receiptOf("A", "margin", CLEARED.none, "promote", undefined, numbers))
}

main()
