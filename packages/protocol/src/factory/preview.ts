/*
 * Where a running preview can be reached.
 *
 * Two shapes, because the two backends differ: a local/Archil bench is a host and a port,
 * while a hosted sandbox hands back a URL. Callers switch on `kind` rather than guessing
 * from which fields are present.
 */

export type Preview =
  | { readonly kind: "hostPort"; readonly host: string; readonly port: number }
  | { readonly kind: "providerUrl"; readonly url: string }
