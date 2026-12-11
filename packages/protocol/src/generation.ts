/*
 * Provenance primitives shared by the factory records.
 *
 * A factory artifact is only meaningful if a reader can say which source it came from and
 * whether it is the artifact that build produced. `Generation` names the build; `Digest`
 * names the bytes. They are shared primitives rather than factory-private types because a
 * report outside the factory loop may still need to say which generation it judged.
 */

/** The build a record belongs to: the source revision and the toolchain build. */
export interface Generation {
  readonly gitSha: string
  readonly buildHash: string
}

/**
 * A content address.
 *
 * Branded so a digest is not interchangeable with any other string in a record — the whole
 * point is that a reader can verify it rather than trust its position.
 */
export type Digest = string & { readonly __brand: "Digest" }

/** A repository at a revision. Identity survives moves; the url is only how to fetch it. */
export interface RepoRef {
  readonly url: string
  readonly sha: string
}

/** What one tool did in one generation, and the artifact it produced. */
export interface ToolReport {
  readonly tool: string
  readonly version: string
  readonly generation: Generation
  readonly exitCode: number
  readonly artifact: {
    readonly path: string
    readonly digest: Digest
  }
}
