/**
 * `@autotelic/cutlist` — the vocabulary, computed once and rendered many ways.
 *
 * Re-exports the crawler, the model, and the renderers so a host (`jig`, or a test) can
 * compute a catalog without shelling out.
 */
export * from "./config.ts"
export * from "./crawl.ts"
export * from "./paths.ts"
export * from "./owners.ts"
export * from "./tier.ts"
export * from "./signature.ts"
export * from "./roles.ts"
export * from "./features.ts"
export * from "./tokens.ts"
export * from "./palette.ts"
export * from "./palette-policy.ts"
export * from "./catalog.ts"
export * from "./check.ts"
export * from "./outputs.ts"
export * from "./intent.ts"
export { renderCatalog } from "./render/catalog.ts"
export { renderManifest } from "./render/manifest.ts"
export { renderMenu, renderMenuJson } from "./render/menu.ts"
export {
  compositionMermaid,
  hooksMermaid,
  ownersMermaid,
  renderDiagrams,
  type Diagram,
} from "./render/diagram.ts"
export { renderHooks } from "./render/hooks.ts"
export { renderTokens } from "./render/tokens.ts"
