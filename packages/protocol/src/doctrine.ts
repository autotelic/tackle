import { arrayOf, bool, int, isRecord, oneOf, str, strings } from "./decode.ts"

/*
 * The UI doctrine: a repo's layer policy, and where its atoms come from.
 *
 * This record is authored, not derived. It says which paths belong to which layer, what a
 * layer may contain, and which layers it may build from, so a renderer (the composition
 * guide, a rule, an agent) can state the repo's own policy instead of hardcoding one. The
 * shape is additive and optional: a tool that does not know the record ignores it, and the
 * record's absence means "no doctrine declared", never "no layers allowed".
 */

/** The closed set of layer roles. A role is a policy statement, not a directory name. */
export const LAYER_ROLES = [
  "atom",
  "structural",
  "composed",
  "route-part",
  "route",
  "hook",
  "context",
  "provider",
  "barrel",
] as const

/** What a layer is, in the doctrine's vocabulary. */
export type LayerRole = (typeof LAYER_ROLES)[number]

/** One layer: where it lives, what it is, and what it may build from. */
export interface Layer {
  readonly id: string
  /** Repository-relative paths or glob patterns that belong to this layer. */
  readonly paths: ReadonlyArray<string>
  readonly role: LayerRole
  /** Whether raw HTML is allowed here. Absent means the doctrine does not say. */
  readonly htmlAllowed?: boolean
  /** Whether component state is allowed here. Absent means the doctrine does not say. */
  readonly stateAllowed?: boolean
  /** Layer ids this layer may depend on. */
  readonly requires: ReadonlyArray<string>
  /** Layer ids whose parts this layer assembles. */
  readonly composes: ReadonlyArray<string>
}

/**
 * The registry a repo draws atoms from.
 *
 * `source` names the upstream (`shadcn`, a package, or a URL). `vendored` names the
 * primitives the repo copied in and now owns. `inventory` optionally names what the
 * registry offers beyond that, so a doctrine can distinguish "available" from "adopted".
 */
export interface Registry {
  readonly source: string
  readonly vendored: ReadonlyArray<string>
  readonly inventory?: ReadonlyArray<string>
}

/** The whole authored policy. */
export interface Doctrine {
  readonly layers: ReadonlyArray<Layer>
  readonly registry: Registry
  /** The use count at which a repeated part is hoisted into the shared layer. */
  readonly hoist: number
}

/** Read one layer, or `undefined` when it is not one. */
export const decodeLayer = (value: unknown): Layer | undefined => {
  if (!isRecord(value)) return undefined
  const id = str(value.id)
  const paths = strings(value.paths)
  const role = oneOf(value.role, LAYER_ROLES)
  const requires = strings(value.requires)
  const composes = strings(value.composes)
  if (
    id === undefined ||
    id.length === 0 ||
    paths === undefined ||
    paths.length === 0 ||
    role === undefined ||
    requires === undefined ||
    composes === undefined
  ) {
    return undefined
  }
  const htmlAllowed = "htmlAllowed" in value ? bool(value.htmlAllowed) : undefined
  if ("htmlAllowed" in value && htmlAllowed === undefined) return undefined
  const stateAllowed = "stateAllowed" in value ? bool(value.stateAllowed) : undefined
  if ("stateAllowed" in value && stateAllowed === undefined) return undefined
  return {
    id,
    paths,
    role,
    requires,
    composes,
    ...(htmlAllowed === undefined ? {} : { htmlAllowed }),
    ...(stateAllowed === undefined ? {} : { stateAllowed }),
  }
}

/** Read the registry, or `undefined` when it is not one. */
export const decodeRegistry = (value: unknown): Registry | undefined => {
  if (!isRecord(value)) return undefined
  const source = str(value.source)
  const vendored = strings(value.vendored)
  if (source === undefined || source.length === 0 || vendored === undefined) return undefined
  const inventory = "inventory" in value ? strings(value.inventory) : undefined
  if ("inventory" in value && inventory === undefined) return undefined
  return {
    source,
    vendored,
    ...(inventory === undefined ? {} : { inventory }),
  }
}

/**
 * Read a doctrine, or `undefined` when the record is malformed.
 *
 * Unlike a cache, a doctrine is authored policy: an unreadable one is a miss the caller
 * must report, not an empty policy it may silently enforce.
 */
export const decodeDoctrine = (value: unknown): Doctrine | undefined => {
  if (!isRecord(value)) return undefined
  const layers = arrayOf(value.layers, decodeLayer)
  const registry = decodeRegistry(value.registry)
  const hoist = int(value.hoist)
  if (layers === undefined || registry === undefined || hoist === undefined || hoist < 1) {
    return undefined
  }
  return { layers, registry, hoist }
}
