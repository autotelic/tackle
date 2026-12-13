// The mirror of `formatFor` in format.ts. A FUNCTION in a test file is not
// fixture data: the spec asserts against its own copy, so it passes whatever the
// source does, and the copy is the finding.
function formatForExpectation(value: string): string {
  return value.trim()
}

export { formatForExpectation }
