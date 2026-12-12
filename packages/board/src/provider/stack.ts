/**
 * The Alchemy surface a control repo needs.
 *
 * Re-exported here so the control repo depends on one package, and every provider in this
 * directory is typed against the same Alchemy instance. Two copies of Alchemy in one workspace
 * make the provider generics nominal-incompatible (the `unique symbol` in `observe`).
 */
export { Stack, localState } from "alchemy"
