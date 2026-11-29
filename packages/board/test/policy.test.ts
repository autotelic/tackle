import { expect, test } from "vitest"
import {
  classifyPass,
  costAt,
  offPeakPreference,
  PEAK_MULTIPLIER,
  PEAK_WINDOWS,
} from "../src/factory/policy.ts"

/* oxlint-disable plumb/prefer-property-tests -- fixed clock boundaries, one case per edge. */

// 2024-03-06 is a Wednesday; 2024-03-09 is a Saturday.
const at = (iso: string): Date => new Date(iso)

test("both peak bands carry the 2x multiplier", () => {
  for (const band of PEAK_WINDOWS) {
    const reading = costAt(at(`2024-03-06T${String(band.start).padStart(2, "0")}:00:00Z`))
    expect(reading.multiplier).toBe(PEAK_MULTIPLIER)
    expect(reading.peak).toBe(true)
  }
  expect(PEAK_WINDOWS.map((band) => [band.start, band.end])).toEqual([
    [1, 4],
    [6, 10],
  ])
})

test("a band ends at its end hour and names that instant", () => {
  const early = costAt(at("2024-03-06T02:30:00Z"))
  expect(early.multiplier).toBe(2)
  expect(early.offPeakAt.toISOString()).toBe("2024-03-06T04:00:00.000Z")

  const late = costAt(at("2024-03-06T09:59:00Z"))
  expect(late.multiplier).toBe(2)
  expect(late.offPeakAt.toISOString()).toBe("2024-03-06T10:00:00.000Z")
})

test("the gaps are off-peak and point at the instant itself", () => {
  for (const iso of ["2024-03-06T00:30:00Z", "2024-03-06T04:00:00Z", "2024-03-06T10:00:00Z"]) {
    const reading = costAt(at(iso))
    expect(reading.multiplier).toBe(1)
    expect(reading.peak).toBe(false)
    expect(reading.offPeakAt.toISOString()).toBe(at(iso).toISOString())
  }
})

test("the multiplier is a weekday rule: the weekend is 1x all day", () => {
  for (const iso of ["2024-03-09T02:00:00Z", "2024-03-09T08:00:00Z"]) {
    expect(costAt(at(iso)).peak).toBe(false)
  }
})

test("one event and one ticket is bounded; anything larger is bulk", () => {
  expect(classifyPass({ events: 1 })).toBe("bounded")
  expect(classifyPass({ events: 1, tickets: 1 })).toBe("bounded")
  expect(classifyPass({ events: 2 })).toBe("bulk")
  expect(classifyPass({ events: 1, tickets: 3 })).toBe("bulk")
  expect(classifyPass({ events: 1, sweep: true })).toBe("bulk")
})

test("bulk work at peak is deferred to the price drop", () => {
  const preference = offPeakPreference({
    shape: { events: 12 },
    at: at("2024-03-06T07:15:00Z"),
  })
  expect(preference.size).toBe("bulk")
  expect(preference.multiplier).toBe(2)
  expect(preference.preferOffPeak).toBe(true)
  expect(preference.deferUntil).toBe("2024-03-06T10:00:00.000Z")
  expect(preference.blocks).toBe(false)
})

test("a bounded pass at peak runs; it is never held and never blocked", () => {
  const preference = offPeakPreference({
    shape: { events: 1, tickets: 1 },
    at: at("2024-03-06T02:00:00Z"),
  })
  expect(preference.size).toBe("bounded")
  expect(preference.peak).toBe(true)
  expect(preference.multiplier).toBe(2)
  expect(preference.preferOffPeak).toBe(false)
  expect(preference.deferUntil).toBeNull()
  expect(preference.blocks).toBe(false)
})

test("off-peak nothing is deferred, bulk or bounded alike", () => {
  for (const shape of [{ events: 1 }, { events: 40 }, { events: 2, sweep: true }]) {
    const preference = offPeakPreference({ shape, at: at("2024-03-06T12:00:00Z") })
    expect(preference.preferOffPeak).toBe(false)
    expect(preference.deferUntil).toBeNull()
    expect(preference.blocks).toBe(false)
  }
})

test("no shape of pass is ever blocked, at any hour", () => {
  const shapes = [
    { events: 1 },
    { events: 1, tickets: 1 },
    { events: 5 },
    { events: 1, tickets: 9 },
    { events: 1, sweep: true },
  ]
  for (let hour = 0; hour < 24; hour += 1) {
    for (const shape of shapes) {
      const preference = offPeakPreference({
        shape,
        at: at(`2024-03-06T${String(hour).padStart(2, "0")}:00:00Z`),
      })
      expect(preference.blocks).toBe(false)
      if (preference.preferOffPeak) expect(preference.deferUntil).not.toBeNull()
      else expect(preference.deferUntil).toBeNull()
    }
  }
})
