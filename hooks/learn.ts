// Pure: the learned return rule. Works in units of the context size, so a warm return
// saves `write - read` and one ping costs `read`.

import type { AwayRecord } from './history.ts'
import { MARGIN_MS, ttlMs, writePrice } from './policy.ts'
import type { Ttl } from './policy.ts'

export const HOUR_WINDOW = 3
export const LONG_GAP_MS = 3_600_000
export const MIN_SAMPLES = 30
export const MIN_SURVIVORS = 5
export const HORIZON_MS = 7 * 24 * 3_600_000

const isLong = (record: AwayRecord): boolean => record.awayMs === null || record.awayMs >= LONG_GAP_MS

// Only long absences switch the rule on: short gaps say little about a night away.
export const longCount = (records: AwayRecord[]): number => records.filter(isLong).length

// The hour is local; `hourOf` is passed in so this file needs no time zone.
export function relevantRecords(records: AwayRecord[], leftAtHour: number, hourOf: (ms: number) => number): AwayRecord[] {
  const near = records.filter((record) => {
    const apart = Math.abs(hourOf(record.leftAt) - leftAtHour)
    return Math.min(apart, 24 - apart) <= HOUR_WINDOW
  })
  return longCount(near) >= MIN_SAMPLES ? near : records
}

export const isAway = (record: AwayRecord, atMs: number): boolean => record.awayMs === null || record.awayMs > atMs

export function returnChance(records: AwayRecord[], atMs: number, fromMs: number, toMs: number): number {
  const away = records.filter((record) => isAway(record, atMs))
  if (away.length < MIN_SURVIVORS) return 0
  const back = away.filter((record) => record.returned && record.awayMs !== null && record.awayMs >= fromMs && record.awayMs < toMs)
  return back.length / away.length
}

// Sessions that end during a step leave without a saving or a later cost, so the share that
// carries on is counted, not one minus the return chance.
function stayChance(records: AwayRecord[], atMs: number, laterMs: number): number {
  const away = records.filter((record) => isAway(record, atMs))
  if (away.length < MIN_SURVIVORS) return 0
  return away.filter((record) => isAway(record, laterMs)).length / away.length
}

export type PlanInput = {
  records: AwayRecord[]
  /** Now less when the person left (ms), at the time a ping is sent. */
  awayMs: number
  /** The effective expiry less when the person left: returns before it are warm with no ping. */
  coveredMs: number
  lifetimeMs: number
  write: number
  read: number
  /** What the spend cap can still pay for. */
  maxPings: number
}

// The number of pings worth sending from now, by backward induction over the steps.
export function planPings(input: PlanInput): number {
  const { records, awayMs, coveredMs, lifetimeMs, write, read, maxPings } = input
  const stepMs = lifetimeMs - MARGIN_MS
  const saving = write - read
  const steps = Math.max(0, Math.min(maxPings, Math.ceil((HORIZON_MS - coveredMs) / stepMs)))
  const values = new Array<number>(steps + 1).fill(0)
  for (let j = steps - 1; j >= 0; j--) {
    const at = awayMs + j * stepMs
    const from = coveredMs + j * stepMs
    const chance = returnChance(records, at, from, from + stepMs)
    const stay = stayChance(records, at, at + stepMs)
    values[j] = Math.max(0, -read + chance * saving + stay * (values[j + 1] ?? 0))
  }
  const firstStop = values.findIndex((value, j) => j >= steps || value <= 0)
  return firstStop === -1 ? steps : firstStop
}

export type Decision = { rule: 'fixed' } | { rule: 'learned'; pingsPlanned: number }

export type DecideInput = {
  records: AwayRecord[]
  leftAtHour: number
  hourOf: (ms: number) => number
  awayMs: number
  coveredMs: number
  ttl: Ttl
  read: number
  maxPings: number
  learn: boolean
}

export function decide(input: DecideInput): Decision {
  if (!input.learn || longCount(input.records) < MIN_SAMPLES) return { rule: 'fixed' }
  const records = relevantRecords(input.records, input.leftAtHour, input.hourOf)
  const { awayMs, coveredMs, ttl, read, maxPings } = input
  return {
    rule: 'learned',
    pingsPlanned: planPings({ records, awayMs, coveredMs, lifetimeMs: ttlMs(ttl), write: writePrice(ttl), read, maxPings }),
  }
}
