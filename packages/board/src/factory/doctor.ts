import { spawnSync } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fleetLimit } from "./limit.ts"
import { availableAccounts, readModels } from "./models.ts"
import { BENCH_LOCK_PROBE, compareLockfiles, parseLockProbe } from "./bench-deps.ts"
import { factoryHome, landingLock, readWorkstream, type Workstream } from "./store.ts"

/**
 * A preflight an operator can run before a pass.
 *
 * Every line is a check this project has actually failed on: a stale global binary, a model
 * declaration with no key, leaked fleet slots from a killed pass, a second daemon holding the
 * lock, a bench with no disk, a bound bench whose checkout is dirty. The point is to answer
 * "why will this pass fail" before spending one.
 */
export interface DoctorCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export interface DoctorReport {
  readonly ok: boolean
  readonly checks: ReadonlyArray<DoctorCheck>
}

const commandOf = (pid: number): string | undefined => {
  const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" })
  const text = (result.stdout ?? "").trim()
  return result.status === 0 && text !== "" ? text : undefined
}

const alive = (pid: number): boolean => {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Every fleet slot, its pid, and whether that process still exists. */
export const fleetSlots = async (
  home: string,
): Promise<
  ReadonlyArray<{ readonly index: number; readonly pid: number; readonly alive: boolean }>
> => {
  const names = await readdir(join(home, "fleet")).catch(() => [])
  const slots: Array<{ index: number; pid: number; alive: boolean }> = []
  for (const name of names) {
    const match = /^slot-(\d+)\.pid$/u.exec(name)
    if (match?.[1] === undefined) continue
    const text = await readFile(join(home, "fleet", name), "utf8").catch(() => "")
    const pid = Number(text.trim())
    slots.push({ index: Number(match[1]), pid, alive: alive(pid) })
  }
  return slots.sort((left, right) => left.index - right.index)
}

/** Any `factory daemon run` on this host, with the path it runs from. */
export const daemons = (): ReadonlyArray<{ readonly pid: number; readonly command: string }> => {
  const result = spawnSync("ps", ["-eo", "pid=,command="], { encoding: "utf8" })
  if (result.status !== 0) return []
  const found: Array<{ pid: number; command: string }> = []
  for (const line of (result.stdout ?? "").split("\n")) {
    if (!line.includes("bin/factory.js daemon run") && !line.includes("bin/factory daemon run"))
      continue
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line)
    if (match?.[1] === undefined || match[2] === undefined) continue
    found.push({ pid: Number(match[1]), command: match[2].trim() })
  }
  return found
}

const passLock = (id: string, home: string): string => join(home, "workstreams", id + ".pass.lock")

const benchCheck = (record: Workstream): ReadonlyArray<DoctorCheck> => {
  const bench = record.bench
  if (bench === undefined)
    return [{ name: "bench", ok: true, detail: "no bench bound (a Pi/host pass works here)" }]
  const inspect = spawnSync("msb", ["inspect", bench.id, "--format", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (inspect.status !== 0)
    return [{ name: "bench", ok: false, detail: "bench " + bench.id + " is not present" }]
  const checks: Array<DoctorCheck> = [{ name: "bench", ok: true, detail: bench.id + " present" }]
  const disk = spawnSync("msb", ["exec", bench.id, "--", "sh", "-lc", "df -h / | tail -1"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
  const line = (disk.stdout ?? "").trim()
  const free = /(\d+(?:\.\d+)?[KMG])\s+\d+%/u.exec(line)?.[1]
  checks.push({
    name: "disk",
    ok: disk.status === 0 && free !== undefined && !/^(0|[0-9]M)$/u.test(free),
    detail: line === "" ? "df failed" : line,
  })
  const dirty = spawnSync(
    "msb",
    ["exec", bench.id, "--", "sh", "-lc", "cd /repo && git status --porcelain"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    },
  )
  checks.push({
    name: "bench-tree",
    ok: (dirty.stdout ?? "").trim() === "",
    detail: (dirty.stdout ?? "").trim() === "" ? "clean" : "uncommitted changes in /repo",
  })
  const locks = spawnSync("msb", ["exec", bench.id, "--", "sh", "-lc", BENCH_LOCK_PROBE], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
  const drift = compareLockfiles(parseLockProbe(locks.stdout ?? ""))
  checks.push({
    name: "deps",
    ok: drift.match,
    detail: drift.match
      ? "pnpm-lock.yaml matches node_modules"
      : "drift: " + drift.repoHash + " -> " + drift.installedHash,
  })
  return checks
}

export const doctor = async (input: {
  readonly id?: string | undefined
  readonly home?: string | undefined
  readonly launcher?: string | undefined
}): Promise<DoctorReport> => {
  const home = input.home ?? factoryHome()
  const checks: Array<DoctorCheck> = []

  const launcher = input.launcher ?? process.argv[1] ?? "unknown"
  const global = launcher.includes("/.local/bin/")
  checks.push({
    name: "launcher",
    ok: !global,
    detail: global ? launcher + " is a global path; run the checkout's own bin" : launcher,
  })

  const models = await readModels({ home })
  if (models === undefined) {
    checks.push({
      name: "models",
      ok: false,
      detail: "no models artifact; deploy the control repo or set FACTORY_MODELS_ID",
    })
  } else {
    const present = availableAccounts(models).map((account) => account.id)
    checks.push({
      name: "models",
      // `ready` is the deploy-time snapshot; a key exported after the deploy is still usable.
      ok: present.length > 0,
      detail:
        models.id +
        " " +
        models.inference.apiUrl +
        " · accounts " +
        models.accounts.map((account) => account.id).join(",") +
        " · keys present " +
        (present.length === 0 ? "none" : present.join(",")) +
        " · declared ready " +
        String(models.ready),
    })
  }

  const slots = await fleetSlots(home)
  const held = slots.filter((slot) => slot.alive)
  checks.push({
    name: "fleet",
    ok: held.length < fleetLimit(),
    detail:
      String(held.length) +
      "/" +
      String(fleetLimit()) +
      " slots held" +
      (held.length === 0
        ? ""
        : " (" + held.map((slot) => "slot-" + slot.index + " pid " + slot.pid).join(", ") + ")"),
  })

  const running = daemons()
  const current = launcher.replace(/bin\/[^/]*\.js$/u, "")
  const foreign = running.filter((daemon) => !daemon.command.includes(current))
  checks.push({
    name: "daemons",
    ok: foreign.length === 0,
    detail:
      running.length === 0
        ? "none"
        : running
            .map((daemon) => "pid " + daemon.pid + (foreign.includes(daemon) ? " (foreign)" : ""))
            .join(", "),
  })

  const lock = await readFile(landingLock(home), "utf8").catch(() => undefined)
  checks.push({
    name: "landing",
    ok: lock === undefined,
    detail: lock === undefined ? "free" : "held: " + lock.slice(0, 120),
  })

  if (input.id !== undefined) {
    const record = await readWorkstream({ id: input.id, home })
    if (record === undefined) {
      checks.push({ name: "workstream", ok: false, detail: input.id + " not found" })
    } else {
      // A done workstream is a valid state, not a fault: this line is orientation.
      checks.push({
        name: "workstream",
        ok: true,
        detail: record.id + " " + record.phase + " · " + record.branch,
      })
      const lockText = await readFile(passLock(input.id, home), "utf8").catch(() => undefined)
      const lockPid = lockText === undefined ? NaN : Number(lockText.trim())
      checks.push({
        name: "pass-lock",
        ok: !(Number.isFinite(lockPid) && alive(lockPid)),
        detail:
          lockText === undefined
            ? "free"
            : "held by " + lockText.trim() + (alive(lockPid) ? " (alive)" : " (stale)"),
      })
      checks.push(...benchCheck(record))
    }
  }

  return { ok: checks.every((check) => check.ok), checks }
}

export const renderDoctor = (report: DoctorReport): string =>
  report.checks
    .map((check) => (check.ok ? "ok   " : "FAIL ") + check.name + ": " + check.detail)
    .join("\n") +
  "\n" +
  (report.ok ? "factory: doctor is happy" : "factory: doctor found a problem")

export const doctorJson = (report: DoctorReport): string => JSON.stringify(report, null, 2)

/** The home is exported for the test that builds a scratch fleet. */
export const doctorHome = (): string => process.env["FACTORY_HOME"] ?? join(homedir(), ".factory")
