// Two identical fixtures in one spec: a table and the copy used to exercise the
// code that rewrites it. Test declarations are compared only against each
// other, so this group is silent.
const ROWS = [
  { id: "a", name: "one", total: 1 },
  { id: "b", name: "two", total: 2 },
]

const ROWS_COPY = [
  { id: "a", name: "one", total: 1 },
  { id: "b", name: "two", total: 2 },
]

// A test helper and a second one beside it. Shape equality cannot tell this
// pair from a real duplicate, and neither is this rule's claim.
function ok(value: string): boolean {
  return value.length > 0
}

function execOk(value: string): boolean {
  return value.length > 0
}

export { ROWS, ROWS_COPY, ok, execOk }
