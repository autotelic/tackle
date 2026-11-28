#!/usr/bin/env node
// The promotion gate. A gate that only prints is not a gate, so this file's
// contract is the exit code: 0 means a head beat the prior it was measured
// against by the signed margin, anything else means it is not promoted.
//
// It reads two artifacts, and never writes one:
//
//   --verification <file>   `standin evaluate --out ...`, carrying the per-item
//                           decisions (label, predicted-or-null, group) the
//                           paired bootstrap resamples
//   --head <manifest>       the head's manifest, whose `corpusHash` names the
//                           corpus the head was trained on
//
// Plain ESM on purpose: the gate has no build step. It imports the source metric
// module (Node strips the types) so the gate and `standin evaluate` cannot drift
// into two definitions of macro recall or of the bootstrap.
import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import {
  PROMOTION_MARGIN,
  insufficientData,
  macroRecall,
  pairedBootstrap,
} from "../src/evaluate.ts"

const RESAMPLES = 10000
const SEED = 1
const COVERAGE_FLOOR = 0.7

const REASONS = {
  noHead: "no-head-manifest",
  hash: "corpus-hash-mismatch",
  unreadable: "verification-unreadable",
  coverage: "coverage-below-floor",
  margin: "below-margin",
  interval: "interval-includes-zero",
}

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

/** One line, on stdout, in every case. Only `promote` exits zero. */
const report = (verdict, detail) => {
  process.stdout.write(`promote: ${verdict} -- ${detail}\n`)
  process.exitCode = verdict === "promote" ? 0 : 1
}

const refuse = (reason, detail) => {
  report("refused", `${detail} (reason: ${reason})`)
}

const main = () => {
  let values
  try {
    const parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: false,
      options: {
        verification: { type: "string" },
        head: { type: "string" },
      },
    })
    values = parsed.values
  } catch (error) {
    refuse(
      REASONS.noHead,
      `could not read the arguments -- ${error instanceof Error ? error.message : String(error)}`,
    )
    return
  }

  // No head first: a verification report cannot be promoted on its own, and the
  // hash check below has nothing to compare it to. The reason names that fact.
  const headPath = string(values.head)
  if (headPath === undefined) {
    refuse(REASONS.noHead, "no head manifest (--head was not given)")
    return
  }
  const head = readJson(headPath)
  const headHash = head === undefined ? undefined : string(head.corpusHash)
  if (head === undefined || headHash === undefined) {
    refuse(REASONS.noHead, `no head manifest at ${headPath} (unreadable or missing corpusHash)`)
    return
  }

  const verificationPath = string(values.verification)
  const verification = readJson(verificationPath)
  if (verification === undefined) {
    refuse(REASONS.unreadable, `no verification report at ${verificationPath ?? "(not given)"}`)
    return
  }

  const verificationHash = string(verification.corpusHash)
  if (verificationHash === undefined || verificationHash !== headHash) {
    refuse(REASONS.hash, `corpus hash ${verificationHash ?? "(none)"} != manifest ${headHash}`)
    return
  }

  const decisions = verification.decisions
  if (!Array.isArray(decisions) || decisions.length === 0) {
    refuse(REASONS.unreadable, "the verification report has no per-item decisions")
    return
  }

  const labels = []
  const headPredictions = []
  const groups = []
  for (let index = 0; index < decisions.length; index += 1) {
    const decision = decisions[index]
    const label = isRecord(decision) ? string(decision.label) : undefined
    if (label === undefined) {
      refuse(REASONS.unreadable, `decision ${String(index)} has no label`)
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
    refuse(REASONS.unreadable, "the verification report has no prior.majorityLabel")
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
  const numbers =
    `macro recall ${fixed(primary.recall)} vs prior ${fixed(prior.recall)}, ` +
    `CI [${fixed(bootstrap.lower)}, ${fixed(bootstrap.upper)}]`

  // Coverage is a refusal reason and never a pass: abstaining cannot manufacture a
  // margin, and reaching a margin by not answering is the failure this floor names.
  if (primary.coverage < COVERAGE_FLOOR) {
    refuse(
      REASONS.coverage,
      `${numbers}; coverage ${fixed(primary.coverage)} < ${fixed(COVERAGE_FLOOR)}`,
    )
    return
  }

  const sufficiency = insufficientData({ table: headTable, groups, interval: bootstrap })
  if (sufficiency.insufficient) {
    report(
      "insufficient_data",
      `${numbers}; ${sufficiency.reasons.join("; ")} (reason: insufficient-data)`,
    )
    return
  }

  const difference = bootstrap.difference
  if (difference < PROMOTION_MARGIN) {
    refuse(
      REASONS.margin,
      `${numbers}; difference ${fixed(difference)} < ${fixed(PROMOTION_MARGIN)}`,
    )
    return
  }
  if (bootstrap.lower <= 0) {
    refuse(REASONS.interval, `${numbers}; the interval does not exclude zero`)
    return
  }
  if (bootstrap.lower < PROMOTION_MARGIN) {
    report(
      "provisional",
      `${numbers}; lower bound ${fixed(bootstrap.lower)} < ${fixed(PROMOTION_MARGIN)}`,
    )
    return
  }

  report(
    "promote",
    `${numbers}; coverage ${fixed(primary.coverage)}; difference ${fixed(difference)}`,
  )
}

main()
