#!/usr/bin/env node
/**
 * The factory worker on Pi Durable.
 *
 * The factory used to spawn `pi -ne --print` and keep the result in a JSONL session under
 * ~/.factory/sessions. That is a transcript, not a durable task: a crash loses the turn, and
 * the factory has no journal to resume from.
 *
 * This worker opens the room-owned idea in the factory's own durable storage, one journal per
 * pass:
 *
 *   ~/.factory/durable/<workstream>.pass-<n>.sqlite
 *
 * A journal is a conversation, and Pi Durable replays all of it into each model request. One
 * journal per workstream therefore grew without bound; a room-bound pass paid for that transcript
 * on every call, and the guest's V8 CPU budget ran out before the model answered
 * (`agentos_bridge::queue_tracker v8_cpu_time_ms 30000/30000`). Per-pass journals make a pass
 * start from its own prompt. Cross-pass history is NOT carried: the only continuity is the
 * bounded one-line checkpoint the kernel passes as FACTORY_PASS_HANDOFF, summarised from the
 * previous receipt, and the factory receipt remains the pass record (ADR 0009, ADR 0017).
 *
 * Pi Durable's Harness owns the conversation, tool calls, checkpoints and retries. The factory
 * still owns the pass receipt, event queue, PR and phase. The worker gets the same
 * FACTORY_PROMPT the old script got; the difference is that the run is resumable — the journal
 * key is a function of the pass, so a crash inside a pass resumes that pass's conversation.
 *
 * Pi Durable is installed with Pi, not in this workspace's node_modules. The imports below
 * discover it from the Pi agent directory; when the worker runs inside a room, that directory
 * and the Pi runtime must be mounted with it. Failing to find it is a named worker failure, not
 * a silent fallback to `pi --print`.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

// The repository engines require Node >=24.18. The AgentOS guest currently embeds Node 22;
// a pass that runs there must fail before it imports Pi or spends a model call, rather than
// reporting a durable run on a runtime the repository does not support.
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number)
if ((nodeMajor ?? 0) < 24 || ((nodeMajor ?? 0) === 24 && (nodeMinor ?? 0) < 18)) {
  console.error(
    "factory-durable-worker: node " +
      process.versions.node +
      " is below the repository engine >=24.18; refusing to run",
  )
  process.exit(1)
}

const agentModules =
  process.env.PI_AGENT_MODULES ??
  join(homedir(), ".pi", "agent", "npm", "node_modules", "@earendil-works")
const durable = await import(
  pathToFileURL(join(agentModules, "pi-durable", "dist", "index.js")).href
)
const sqlite = await import(
  pathToFileURL(join(agentModules, "pi-durable", "dist", "storage", "sqlite", "node.js")).href
)
const jsonl = await import(
  pathToFileURL(join(agentModules, "pi-durable", "dist", "storage", "jsonl", "node.js")).href
)
const coding = await import(
  pathToFileURL(join(agentModules, "pi-durable", "dist", "tools", "index.js")).href
)
const environment = await import(
  pathToFileURL(join(agentModules, "pi-durable", "dist", "env", "node.js")).href
)
const modelsModule = await import(
  pathToFileURL(join(agentModules, "pi-ai", "dist", "models.js")).href
)
const opencode = await import(
  pathToFileURL(join(agentModules, "pi-ai", "dist", "providers", "opencode-go.js")).href
)
const chord = await import(
  pathToFileURL(join(agentModules, "chord", "dist", "context", "index.js")).href
)

const workstream = process.env.FACTORY_WORKSTREAM ?? "unknown"
const pass = (process.env.FACTORY_PASS ?? "").trim()
const prompt = process.env.FACTORY_PROMPT ?? ""
if (prompt.trim() === "") {
  console.error("factory-durable-worker: FACTORY_PROMPT is empty")
  process.exit(1)
}

// Pi authenticates from its own store, not necessarily from the factory's environment. The
// provider reads OPENCODE_API_KEY; ask the same CLI that has the login for it once, without
// printing the key.
if ((process.env.OPENCODE_API_KEY ?? "") === "") {
  try {
    process.env.OPENCODE_API_KEY = execFileSync(
      process.env.PI_BIN ?? "pi",
      ["auth", "print-api-key", "--provider", "opencode-go"],
      { encoding: "utf8" },
    ).trim()
  } catch (cause) {
    console.error("factory-durable-worker: no opencode-go credential: " + String(cause))
    process.exit(1)
  }
}

const models = modelsModule.createModels()
models.setProvider(opencode.opencodeGoProvider())
const registry = durable.createRegistry()
registry.install(coding.CodingTools)
const context = chord.BACKGROUND_CONTEXT
const directory = join(process.env.FACTORY_DURABLE_DIR ?? join(homedir(), ".factory", "durable"))
await mkdir(directory, { recursive: true })
const jsonlStorage = process.env.FACTORY_DURABLE_STORAGE === "jsonl"
// The kernel stamps FACTORY_PASS_JOURNAL (`<workstream>.pass-<n>`) so both sides agree on one
// name; a caller with only FACTORY_PASS (a hand run, an older kernel) gets the same shape here.
// No pass at all is a single long-lived session — the chief — and keeps the workstream's name.
const journalName =
  (process.env.FACTORY_PASS_JOURNAL ?? "").trim() ||
  (pass === "" ? workstream : workstream + ".pass-" + pass)
const journal = join(directory, journalName + (jsonlStorage ? "" : ".sqlite"))
const storage = jsonlStorage
  ? await jsonl.openNodeJsonlStorage(journal, context)
  : await sqlite.openNodeSqliteStorage(journal)
const harness = await durable.Harness.open(
  storage,
  {
    models,
    registry,
    env: ({ cwd }) => new environment.NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
  },
  context,
)

const close = async (code) => {
  await harness.close(context).catch(() => undefined)
  process.exit(code)
}
process.once("SIGTERM", () => void close(143))
process.once("SIGINT", () => void close(130))

const root = await harness.root(context, {
  agent: {
    model: {
      provider: "opencode-go",
      modelId: process.env.FACTORY_MODEL ?? "deepseek-v4.1-flash",
    },
    cwd: process.cwd(),
    instructions:
      "You are a factory worker. The user message is the pass prompt. Work in the current " +
      "worktree, make the smallest coherent change, commit and push it, then stop. Do not " +
      "wait for CI or run another pass. If the prompt names a human decision, stop and say so.",
  },
})
harness.resume()
// The handoff is the only thing this pass is told about earlier ones. It is bounded by the
// kernel (a receipt summary, not a transcript) and bounded again here, because the env is not
// the only way this can be set.
const handoff = (process.env.FACTORY_PASS_HANDOFF ?? "").trim().slice(0, 1200)
// Steering is additive and mid-pass: a human appends to this file while the worker runs, and
// the Harness delivers each new note at a turn boundary (`whenBusy: "steer"`), never as a
// queued factory event. The first turn gets whatever the file already held.
const steerPath = (process.env.FACTORY_STEER ?? "").trim()
const readSteer = async () => {
  if (steerPath === "") return ""
  try {
    return await readFile(steerPath, "utf8")
  } catch {
    return ""
  }
}
let deliveredSteer = 0
const parts = []
if (handoff !== "")
  parts.push(
    "Continuity checkpoint from the pass before this one (the earlier transcript is not " +
      "carried; open the worktree and the receipts for detail):\n" +
      handoff,
  )
const firstSteer = await readSteer()
deliveredSteer = firstSteer.length
if (firstSteer.trim() !== "")
  parts.push("Steering notes from a human (obey these before your own plan):\n" + firstSteer.trim())
parts.push(prompt)
const content = parts.join("\n\n")
// The request id names the journal as well as the prompt: the same pass replayed after a crash
// reuses its submission in its own journal, and a new pass can never match an older one.
const requestId = createHash("sha256")
  .update(journalName + "\u0000" + workstream + "\u0000" + prompt)
  .digest("hex")
  .slice(0, 24)
const submission = await root.submit({ type: "input", content, requestId }, context)
// Re-read the steer file while the pass runs. A new note is delivered as a steer submission,
// which the Harness places at the next post-tools boundary, so it lands before the assistant's
// next turn rather than after the pass. `whenIdle: "reject"` keeps a late note from starting a
// run of its own after the main submission settled.
let settled = false
let steering = false
const steerTimer =
  steerPath === ""
    ? undefined
    : setInterval(async () => {
        if (settled || steering) return
        steering = true
        try {
          const now = await readSteer()
          if (now.length > deliveredSteer) {
            const addition = now.slice(deliveredSteer).trim()
            deliveredSteer = now.length
            if (addition !== "")
              await root.submit(
                {
                  type: "input",
                  content: "Steering update from a human (obey it before your plan):\n" + addition,
                  whenBusy: "steer",
                  whenIdle: "reject",
                  requestId: createHash("sha256")
                    .update(journalName + "\u0000steer\u0000" + String(now.length))
                    .digest("hex")
                    .slice(0, 24),
                },
                context,
              )
          }
        } catch (cause) {
          console.error("factory-durable-worker: steering not delivered: " + String(cause))
        } finally {
          steering = false
        }
      }, 1500)
const settledResult = await submission.wait(context)
settled = true
if (steerTimer !== undefined) clearInterval(steerTimer)
if (settledResult.status !== "done") {
  console.error(
    "factory-durable-worker: " + settledResult.status + " " + JSON.stringify(settledResult),
  )
  await close(1)
}
console.log(
  "factory-durable-worker: done " +
    workstream +
    " pass " +
    (pass === "" ? "-" : pass) +
    " journal " +
    journal,
)
await close(0)
