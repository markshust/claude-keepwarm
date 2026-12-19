// Pure policy: plain values in, plain values out. No `$`, no clock, no state.

import type { Mode } from '../types/index.d.ts'

export type Ttl = '5m' | '1h'

export type PingUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

export type StopReason =
  | 'disabled'
  | 'headless'
  | 'busy'
  | 'cold'
  | 'too-small'
  | 'budget-spent'
  | 'usage-limit'
  | 'unlikely-return'

export type PingDecision = { ping: true } | { ping: false; reason: StopReason }

export type PingInput = {
  isEnabled: boolean
  isHeadless: boolean
  status: string | undefined
  now: number
  /** The effective expiry: the engine's, or the mod's own after a ping when later. */
  expiresAt: number | undefined
  recacheTokens: number | undefined
  minTokens: number
  pingsUsed: number
  budget: number
  tokensSpent: number
  spendCap: number
  read: number
  fiveHourPercent: number | undefined
}

// Prices relative to base input, confirmed 2026-12-19 at
// https://platform.claude.com/docs/en/about-claude/pricing
export const DEFAULT_READ = 0.1
export const WRITE_5M = 1.25
export const WRITE_1H = 2
export const OUTPUT = 5

export const MARGIN_MS = 60_000
export const MIN_LEAD_MS = 10_000
export const MIN_READ_SHARE = 0.5
export const MAX_WRITE_SHARE = 0.1

const DEFAULT_SHARE = 0.25
const USAGE_LIMIT_PERCENT = 90

// Version-specific names only: a bare alias or an older version gets the default.
const CHEAP_READ_MODELS: { pattern: RegExp; read: number }[] = [
  { pattern: /(fable|mythos)[\s_-]*5[\s._-]*[12](?!\d)/, read: 0.025 },
  { pattern: /(opus|sonnet)[\s_-]*5[\s._-]*5(?!\d)/, read: 0.05 },
]

export function readPrice(model: string | undefined): number {
  const name = (model ?? '').toLowerCase()
  return CHEAP_READ_MODELS.find((m) => m.pattern.test(name))?.read ?? DEFAULT_READ
}

export const writePrice =(ttl: Ttl): number => (ttl === '1h' ? WRITE_1H : WRITE_5M)

// Rounds away floating-point noise so 38.999... counts as 39.
const clean = (value: number): number => Math.round(value * 1e9) / 1e9

export function breakEvenPings(ttl: Ttl, read: number): number {
  return clean((writePrice(ttl) - read) / read)
}

const validShare = (share: number): number =>
  share >= 0 && share <= 1 ? share : DEFAULT_SHARE

export function pingBudget(ttl: Ttl, share: number, read: number): number {
  return Math.max(0, Math.floor(clean(validShare(share) * breakEvenPings(ttl, read))))
}

// A fork thinks at the session's effort and output costs OUTPUT times input, so the
// ping count alone does not bound the loss; this does.
export function spendCap(ttl: Ttl, share: number, recacheTokens: number, read: number): number {
  return validShare(share) * (writePrice(ttl) - read) * recacheTokens
}

export function pingDelay(now: number, expiresAt: number): number | undefined {
  const delay = expiresAt - now - MARGIN_MS
  return delay > 0 ? delay : undefined
}

// The write bound does the real work: a ping that reads only the system prompt and
// tools and rewrites the conversation is a miss. The read bound is loose because a
// fork resends the last request, which leaves out the final answer.
export function isHit(usage: PingUsage, recacheTokens: number): boolean {
  return (
    usage.cache_read_input_tokens >= MIN_READ_SHARE * recacheTokens &&
    usage.cache_creation_input_tokens <= MAX_WRITE_SHARE * recacheTokens
  )
}

export function pingCost(usage: PingUsage, ttl: Ttl, read: number): number {
  return (
    read * usage.cache_read_input_tokens +
    writePrice(ttl) * usage.cache_creation_input_tokens +
    usage.input_tokens +
    OUTPUT * usage.output_tokens
  )
}

export function tokensSaved(ttl: Ttl, recacheTokens: number, spent: number, read: number): number {
  return Math.round((writePrice(ttl) - read) * recacheTokens - spent)
}

export function shouldPing(input: PingInput): PingDecision {
  const stop = (reason: StopReason): PingDecision => ({ ping: false, reason })
  const { recacheTokens, expiresAt } = input

  if (!input.isEnabled) return stop('disabled')
  if (input.isHeadless) return stop('headless')
  if (input.status !== 'idle') return stop('busy')
  // A ping after the entry lapsed is a full write of the whole context.
  if (recacheTokens === undefined || expiresAt === undefined || expiresAt - input.now < MIN_LEAD_MS) {
    return stop('cold')
  }
  if (recacheTokens < input.minTokens) return stop('too-small')
  if (
    input.pingsUsed >= input.budget ||
    input.tokensSpent + input.read * recacheTokens > input.spendCap
  ) {
    return stop('budget-spent')
  }
  if (input.fiveHourPercent !== undefined && input.fiveHourPercent >= USAGE_LIMIT_PERCENT) {
    return stop('usage-limit')
  }
  return { ping: true }
}

const TTL_MS: Record<Ttl, number> = { '5m': 300_000, '1h': 3_600_000 }

export const ttlMs = (ttl: Ttl): number => TTL_MS[ttl]

export type Plan = { budget: number; cap: number; /** The request asked for more pings than break-even allows. */ isCut: boolean }

// The ping budget and the spend cap for a mode. A set duration lasts one lifetime after the
// last turn, and each ping adds a lifetime less the margin; past break-even pinging costs
// more than a restart, so the count stops there and the cap is a full restart's worth.
export function plan(mode: Mode, ttl: Ttl, share: number, recacheTokens: number, read: number): Plan {
  if (mode === 'off') return { budget: 0, cap: 0, isCut: false }
  if (mode === 'auto') {
    return { budget: pingBudget(ttl, share, read), cap: spendCap(ttl, share, recacheTokens, read), isCut: false }
  }
  const lifetime = ttlMs(ttl)
  const wanted = Math.ceil(Math.max(0, mode.forMs - lifetime) / (lifetime - MARGIN_MS))
  const most = Math.floor(breakEvenPings(ttl, read))
  return { budget: Math.min(wanted, most), cap: spendCap(ttl, 1, recacheTokens, read), isCut: wanted > most }
}

// Pings the budget and the cap still allow, so the time shown is not one the cap would cut short.
export function pingsLeft(input: {
  plan: Plan
  pingsUsed: number
  tokensSpent: number
  recacheTokens: number
  read: number
}): number {
  const affordable = Math.floor((input.plan.cap - input.tokensSpent) / (input.read * input.recacheTokens))
  return Math.max(0, Math.min(input.plan.budget - input.pingsUsed, affordable))
}
