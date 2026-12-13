// The source helper the spec mirrors below. A function in a test file that
// re-implements this one is a Contract target: the fix is to import this.
export function formatFor(value: string): string {
  return value.trim()
}
