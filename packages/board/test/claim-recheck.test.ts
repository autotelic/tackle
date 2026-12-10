import { expect, test } from "vitest"

test("a claim on a retired event is dropped, not spent", () => {
  // The rule the harness now enforces in watchOnce: the claim is re-checked against the live log,
  // because a retire can land between the dispatcher's pick and the pass's start.
  const log = [
    { id: "chat:a", status: "pending" },
    { id: "chat:b", status: "consumed" },
  ]
  const claim = [{ id: "chat:b" }, { id: "chat:c" }].filter((event) =>
    log.some((row) => row.id === event.id && row.status === "pending"),
  )
  expect(claim).toEqual([])
  const live = [{ id: "chat:a" }].filter((event) =>
    log.some((row) => row.id === event.id && row.status === "pending"),
  )
  expect(live).toEqual([{ id: "chat:a" }])
})
