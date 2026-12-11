import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Data } from "effect"
import { Host, Runtime, fromBytes, toBytes, type Snapshot } from "psychoscript"
import { factoryHome } from "./config.ts"

/**
 * The conversation runtime: a psychoscript session, saved as bytes.
 *
 * A conversation is the unit of continuity (ADR 0023): the kernel runs it on the host, the bench
 * is disposable, and the snapshot is generation-stamped so a stale mind is refused instead of
 * resumed. Nothing here touches a VM.
 */

type RuntimeOptions = NonNullable<Parameters<typeof Runtime.make>[0]>
export type Globals = NonNullable<RuntimeOptions["globals"]>
type RuntimeInstance = ReturnType<typeof Runtime.make>
type Session = ReturnType<RuntimeInstance["experimental"]["session"]>
export type SessionResult = Awaited<ReturnType<Session["eval"]>>
export type SessionBindings = ReturnType<Session["bindings"]>

/** The blob store psychoscript uses to unload cold bindings and fault them back. */
export interface BlobStore {
  readonly put: (bytes: Uint8Array) => string | Promise<string>
  readonly get: (key: string) => Uint8Array | Promise<Uint8Array>
}

export class GenerationMismatch extends Data.TaggedError("GenerationMismatch")<{
  readonly key: string
  readonly expected: string
  readonly found: string
}> {}

export interface ConversationFiles {
  readonly state: string
  readonly meta: string
  readonly blobs: string
}

export const conversationFiles = (key: string, home = factoryHome()): ConversationFiles => {
  const safe = key.replaceAll("/", "__")
  const dir = join(home, "sessions")
  return {
    state: join(dir, safe + ".bin"),
    meta: join(dir, safe + ".json"),
    blobs: join(dir, safe + ".blobs"),
  }
}

const stateTemp = (path: string): string => path + "." + process.pid + "." + randomUUID() + ".tmp"

export interface ConversationStore extends BlobStore {
  readonly key: string
  readonly readState: () => Promise<Uint8Array | undefined>
  readonly readGeneration: () => Promise<string | undefined>
  readonly writeState: (bytes: Uint8Array, generation: string) => Promise<void>
  readonly remove: () => Promise<void>
}

export const fileConversationStore = (key: string, home = factoryHome()): ConversationStore => {
  const files = conversationFiles(key, home)
  return {
    key,
    put: async (bytes) => {
      const name = randomUUID()
      await mkdir(files.blobs, { recursive: true })
      await writeFile(join(files.blobs, name), bytes)
      return name
    },
    get: async (name) => readFile(join(files.blobs, name)),
    readState: async () => {
      const bytes = await readFile(files.state).catch(() => undefined)
      return bytes === undefined ? undefined : new Uint8Array(bytes)
    },
    readGeneration: async () => {
      const text = await readFile(files.meta, "utf8").catch(() => undefined)
      if (text === undefined) return undefined
      try {
        const value = JSON.parse(text) as unknown
        return value !== null && typeof value === "object"
          ? ((value as { generation?: unknown }).generation as string | undefined)
          : undefined
      } catch {
        return undefined
      }
    },
    writeState: async (bytes, generation) => {
      await mkdir(dirname(files.state), { recursive: true })
      const temporary = stateTemp(files.state)
      await writeFile(temporary, bytes)
      await rename(temporary, files.state)
      await writeFile(files.meta, JSON.stringify({ generation }, null, 2) + "\n")
    },
    remove: async () => {
      await rm(files.state, { force: true })
      await rm(files.meta, { force: true })
      await rm(files.blobs, { recursive: true, force: true })
    },
  }
}

export interface ConversationSession {
  readonly key: string
  readonly generation: string
  readonly evaluate: (code: string) => Promise<SessionResult>
  readonly save: () => Promise<Uint8Array>
  readonly trim: (options?: Parameters<Session["trim"]>[0]) => ReturnType<Session["trim"]>
  readonly bindings: () => SessionBindings
}

export interface OpenConversationInput {
  readonly key: string
  readonly generation: string
  readonly globals: Globals
  readonly home?: string | undefined
  /** The host functions the session may call; a resumed session must provide the same shape. */
  readonly store?: ConversationStore | undefined
}

export const openConversation = async (
  input: OpenConversationInput,
): Promise<ConversationSession> => {
  const store = input.store ?? fileConversationStore(input.key, input.home)
  const runtime = Runtime.make({ globals: input.globals })
  const saved = await store.readState()
  let session: Session
  if (saved === undefined) {
    session = runtime.experimental.session({ store })
  } else {
    const generation = await store.readGeneration()
    if (generation !== input.generation)
      throw new GenerationMismatch({
        key: input.key,
        expected: input.generation,
        found: generation ?? "<none>",
      })
    session = runtime.experimental.restore(fromBytes(saved) as Snapshot, { store })
  }
  return {
    key: input.key,
    generation: input.generation,
    evaluate: (code) => session.eval(code),
    save: async () => {
      const bytes = toBytes(session.save())
      await store.writeState(bytes, input.generation)
      return bytes
    },
    trim: (options) => session.trim(options),
    bindings: () => session.bindings(),
  }
}

/** A host function that a test (or the kernel) can hand a conversation. */
export const hostFn = Host.fn
