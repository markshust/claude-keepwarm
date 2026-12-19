import { expect, test } from 'claude-code/testing'

import type { AwayRecord } from './history.ts'
import { decide, isAway, longCount, planPings, relevantRecords, returnChance, MIN_SAMPLES } from './learn.ts'

const H = 3_600_000
const MIN = 60_000
const hourOf = (ms: number): number => Math.floor(ms / H) % 24

const rec = (awayMs: number | null, returned = true, leftHour = 12): AwayRecord => ({
  leftAt: leftHour * H,
  awayMs,
  returned,
})
const many = (count: number, make: (i: number) => AwayRecord): AwayRecord[] => Array.from({ length: count }, (_, i) => make(i))

// A one-hour cache at a read price of 0.1: the fire is a minute before expiry.
const ONE_HOUR = { lifetimeMs: H, write: 2, read: 0.1, awayMs: H - MIN, coveredMs: H, maxPings: 50 }
const plan = (records: AwayRecord[], extra: object = {}): number => planPings({ records, ...ONE_HOUR, ...extra })

const decision = (records: AwayRecord[], extra: object = {}) =>
  decide({ records, leftAtHour: 12, hourOf, awayMs: H - MIN, coveredMs: H, ttl: '1h', read: 0.1, maxPings: 50, learn: true, ...extra })

test('it has no learned rule with fewer than 30 absences of an hour or more', () => {
  expect(decision(many(MIN_SAMPLES - 1, () => rec(5 * H))).rule).toBe('fixed')
  expect(decision(many(MIN_SAMPLES, () => rec(5 * H))).rule).toBe('learned')
  expect(decision(many(MIN_SAMPLES, () => rec(5 * H)), { learn: false }).rule).toBe('fixed')
})

test('it does not count absences under an hour toward the 30', () => {
  const records = [...many(29, () => rec(5 * H)), ...many(50, () => rec(30 * MIN))]
  expect(longCount(records)).toBe(29)
  expect(decision(records).rule).toBe('fixed')
  expect(longCount([rec(null), rec(H), rec(H - 1, false)])).toBe(2)
})

test('it still uses absences under an hour when working out the return chance', () => {
  const records = many(5, () => rec(30 * MIN))
  expect(returnChance(records, 10 * MIN, 20 * MIN, 40 * MIN)).toBe(1)
})

test('it uses records that left within three hours of the current hour when there are at least 30', () => {
  const near = many(30, () => rec(5 * H, true, 10))
  const far = many(30, () => rec(5 * H, true, 20))
  expect(relevantRecords([...near, ...far], 12, hourOf)).toEqual(near)
  expect(relevantRecords([...near, ...far], 13, hourOf)).toEqual(near)
  expect(relevantRecords([...near, ...far], 14, hourOf).length).toBe(60)
})

test('it wraps the hour window around midnight', () => {
  const late = many(30, () => rec(5 * H, true, 23))
  const noon = many(30, () => rec(5 * H, true, 12))
  expect(relevantRecords([...noon, ...late], 1, hourOf)).toEqual(late)
  expect(relevantRecords([...noon, ...late], 22, hourOf)).toEqual(late)
})

test('it falls back to all records when the hour window has too few', () => {
  const near = many(10, () => rec(5 * H, true, 10))
  const far = many(30, () => rec(5 * H, true, 20))
  expect(relevantRecords([...near, ...far], 10, hourOf).length).toBe(40)
  // Short records near the hour do not make the window enough.
  const short = many(40, () => rec(10 * MIN, true, 10))
  expect(relevantRecords([...short, ...far], 10, hourOf).length).toBe(70)
})

test('it gives the return chance as the share of those still away who return in the window', () => {
  const records = [...many(4, () => rec(2.5 * H)), ...many(6, () => rec(5 * H)), ...many(5, () => rec(30 * MIN))]
  expect(returnChance(records, H, 2 * H, 3 * H)).toBe(0.4)
  expect(returnChance(records, H, 2 * H, 2.5 * H)).toBe(0)
  expect(returnChance(records, H, 2.5 * H, 3 * H)).toBe(0.4)
})

test('it counts a session that ended without a return as away only until it ended', () => {
  const records = [...many(5, () => rec(2 * H, false)), ...many(5, () => rec(4 * H))]
  expect(isAway(rec(2 * H, false), 3 * H)).toBe(false)
  expect(isAway(rec(2 * H, false), H)).toBe(true)
  expect(returnChance(records, 3 * H, 3 * H, 5 * H)).toBe(1)
  expect(returnChance(records, H, 3 * H, 5 * H)).toBe(0.5)
})

test('it counts a session whose end was never seen as away through the horizon', () => {
  const records = [...many(5, () => rec(null, false)), ...many(5, () => rec(200 * H))]
  expect(isAway(rec(null, false), 150 * H)).toBe(true)
  expect(returnChance(records, 100 * H, 200 * H, 201 * H)).toBe(0.5)
})

test('it gives a return chance of zero when fewer than five records are still away', () => {
  expect(returnChance(many(4, () => rec(2.5 * H)), H, 2 * H, 3 * H)).toBe(0)
  expect(returnChance(many(5, () => rec(2.5 * H)), H, 2 * H, 3 * H)).toBe(1)
  expect(returnChance([...many(5, () => rec(2.5 * H)), ...many(4, () => rec(1.5 * H))], 2 * H, 2 * H, 3 * H)).toBe(1)
})

test('it gives no credit for returns before the current expiry', () => {
  // They come back at 59.5 minutes, inside the cache that is still warm: no ping earned that.
  expect(plan(many(40, () => rec(H - 30_000)))).toBe(0)
})

test('it steps by the lifetime less the margin', () => {
  // Everyone returns just past the first step's window: only the margin-short step reaches them in window 1.
  const records = many(40, () => rec(2 * H - MIN + 30_000))
  expect(plan(records)).toBe(2)
})

test("it plans a ping when the return chance over the next lifetime beats a ping's cost", () => {
  const records = [...many(20, () => rec(H + 10 * MIN)), ...many(80, () => rec(null, false))]
  expect(plan(records)).toBeGreaterThan(0)
})

test('it plans no ping when nobody in the history returns from here on', () => {
  expect(plan(many(40, () => rec(10 * MIN)))).toBe(0)
  expect(plan(many(40, () => rec(null, false)))).toBe(0)
  expect(plan([])).toBe(0)
})

const NIGHT = many(40, (i) => rec(14 * H + i * MIN))

test('it pings through a quiet night when most records return the next morning', () => {
  expect(plan(NIGHT)).toBeGreaterThan(10)
})

test('it stops in the evening when the morning return is beyond what the spend cap can reach', () => {
  expect(plan(NIGHT, { maxPings: 5 })).toBe(0)
  expect(plan(NIGHT, { maxPings: 0 })).toBe(0)
})

test('it stops in the evening when few records return the next morning', () => {
  const records = [rec(14 * H), ...many(39, () => rec(null, false))]
  expect(plan(records)).toBe(0)
})

test('it sets a higher bar on a five-minute cache than on a one-hour cache', () => {
  // Seven in a hundred return in the next window: above the one-hour bar (5.3%), below the five-minute one (8.7%).
  const returns = (afterMs: number) => [...many(7, () => rec(afterMs)), ...many(93, () => rec(null, false))]
  expect(plan(returns(H + 10 * MIN))).toBeGreaterThan(0)
  const five = { lifetimeMs: 5 * MIN, write: 1.25, awayMs: 4 * MIN, coveredMs: 5 * MIN }
  expect(plan(returns(6 * MIN), five)).toBe(0)
})

test('it sets a lower bar on a model with a cheaper cache read', () => {
  const records = [...many(4, () => rec(H + 10 * MIN)), ...many(96, () => rec(null, false))]
  expect(plan(records)).toBe(0)
  expect(plan(records, { read: 0.025 })).toBeGreaterThan(0)
})

test('it does not count a session that ended without a return as a return', () => {
  const records = [...many(5, () => rec(2.5 * H, false)), ...many(5, () => rec(5 * H))]
  expect(returnChance(records, H, 2 * H, 3 * H)).toBe(0)
})

test('it counts only the sessions that carry on when weighing a later return', () => {
  // Thirty sessions end at two hours; the ten left return about seventeen hours later. The wait is too long
  // to pay for when most of those sessions will be gone, but not when all of them stay.
  const late = many(10, () => rec(17.8 * H))
  expect(plan([...many(30, () => rec(2 * H, false)), ...late])).toBe(0)
  expect(plan(many(40, () => rec(17.8 * H)))).toBeGreaterThan(10)
})

test('it sets a bar of the ping cost over the saving, not over the write price', () => {
  // 51 in a thousand return in the next window: 5.1 percent, under the 5.26 percent bar.
  expect(plan([...many(51, () => rec(H + 10 * MIN)), ...many(949, () => rec(null, false))])).toBe(0)
  expect(plan([...many(54, () => rec(H + 10 * MIN)), ...many(946, () => rec(null, false))])).toBeGreaterThan(0)
})

test('it looks no further than a week ahead', () => {
  // A tiny read price makes even a hundred-hour wait worth it, so only the horizon can stop the second.
  const cheap = { maxPings: 1000, read: 0.001 }
  expect(plan(many(40, () => rec(200 * H)), cheap)).toBe(0)
  expect(plan(many(40, () => rec(100 * H)), cheap)).toBeGreaterThan(50)
})
