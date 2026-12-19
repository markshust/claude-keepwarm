// Pure text for the person: plain values in, short strings out. No `$`, no state.

import { MARGIN_MS } from './policy.ts'

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR

export function duration(ms: number): string {
  const minutes = Math.round(ms / MINUTE)
  if (minutes < 60) return `${minutes}m`
  const rest = minutes % 60
  return rest === 0 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 60)}h ${rest}m`
}

export function tokenCount(count: number): string {
  if (count < 1000) return String(Math.round(count))
  if (Math.round(count / 1000) < 1000) return `${Math.round(count / 1000)}k`
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

// The offset is passed in so tests do not depend on the machine's time zone.
export function clockTime(ms: number, offsetMs: number): string {
  const local = (((ms + offsetMs) % DAY) + DAY) % DAY
  const hours = Math.floor(local / HOUR)
  const minutes = Math.floor((local % HOUR) / MINUTE)
  return `${hours % 12 === 0 ? 12 : hours % 12}:${String(minutes).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`
}

export type StatusInput = {
  isOn: boolean
  /** The effective expiry of the cache now (ms). */
  expiresAt: number | undefined
  /** Pings the budget and the spend cap still allow. */
  pingsLeft: number
  lifetimeMs: number
  offsetMs: number
}

// Each ping is sent a margin early, so it extends the cache by a lifetime less the margin:
// the time shown is never later than the truth.
export function warmUntil(expiresAt: number, pingsLeft: number, lifetimeMs: number): number {
  return expiresAt + Math.max(0, pingsLeft) * (lifetimeMs - MARGIN_MS)
}

export function statusText(input: StatusInput): string | undefined {
  if (!input.isOn || input.expiresAt === undefined) return undefined
  const until = clockTime(warmUntil(input.expiresAt, input.pingsLeft, input.lifetimeMs), input.offsetMs)
  return `cache warm until ${until}${input.pingsLeft <= 0 ? ' (last)' : ''}`
}

export type ReturnInput = {
  isWarm: boolean
  awayMs: number
  saved: number | undefined
  pings: number
  coldAt: number | undefined
  offsetMs: number
}

export function returnMessage(input: ReturnInput): string | undefined {
  if (input.isWarm) {
    const saving = input.saved !== undefined && input.saved > 0 ? ` Saved about ${tokenCount(input.saved)} tokens.` : ''
    return `Kept your cache warm for ${duration(input.awayMs)}.${saving}`
  }
  if (input.coldAt === undefined) return undefined
  const pings = `${input.pings} ping${input.pings === 1 ? '' : 's'}`
  return `Cache went cold at ${clockTime(input.coldAt, input.offsetMs)} after ${pings}.`
}

const DURATION = /^(?:(\d+)h)?(?:(\d+)m)?$/

export function parseDuration(text: string): number | undefined {
  const match = DURATION.exec(text.trim().toLowerCase().replace(/\s+/g, ''))
  if (!match || (match[1] === undefined && match[2] === undefined)) return undefined
  const ms = Number(match[1] ?? 0) * HOUR + Number(match[2] ?? 0) * MINUTE
  return ms > 0 ? ms : undefined
}

export type SummaryInput = {
  isOn: boolean
  /** The status line text when a ping is planned. */
  until: string | undefined
  pingsUsed: number
  budget: number
  tokensSpent: number
  /** The line from `ruleText`, when the history is known. */
  rule?: string
}

export type RuleInput = { isLearned: boolean; longCount: number; total: number; needed: number }

// No probabilities or formulas: only how much history there is.
export function ruleText(input: RuleInput): string {
  if (input.isLearned) return `Using your away history (${input.total} away times).`
  return `Learning your pattern (${input.longCount} of ${input.needed} long absences recorded).`
}

export function summaryText(input: SummaryInput): string {
  const first = !input.isOn ? 'keepwarm is off.' : input.until ? `keepwarm is on, ${input.until}.` : 'keepwarm is on.'
  const counts = `Pings used: ${input.pingsUsed} of ${input.budget}. Tokens spent: ${tokenCount(input.tokensSpent)}.`
  return `${first}\n${counts}${input.rule === undefined ? '' : `\n${input.rule}`}`
}
