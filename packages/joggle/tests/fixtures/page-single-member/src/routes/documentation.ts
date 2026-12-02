const Actions = () => null

/**
 * The anti-pattern: a composition namespace that holds one member and outlived
 * the provider it was invented beside. `page-needs-composition` should flag it
 * from structure alone, without asking a model.
 */
export const DocumentationPage = {
  Actions,
}
