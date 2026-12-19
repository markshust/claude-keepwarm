import { expect, test } from 'claude-code/testing'
import {
  breakEvenPings,
  isHit,
  pingBudget,
  pingCost,
  pingDelay,
  pingsLeft,
  plan,
  readPrice,
  shouldPing,
  spendCap,
  tokensSaved,
} from './policy.ts'

const NOW = 1_000_000
const ready = {
  isEnabled: true,
  isHeadless: false,
  status: 'idle',
  now: NOW,
  expiresAt: NOW + 600_000,
  recacheTokens: 100_000,
  minTokens: 50_000,
  pingsUsed: 0,
  budget: 4,
  tokensSpent: 0,
  spendCap: 1_000_000,
  read: 0.1,
  fiveHourPercent: 10,
} as const

test('it prices a cache read at a fortieth of input on Fable and Mythos 5.1 and 5.2', async () => {
  for (const model of ['claude-fable-5-1', 'Fable 5.2', 'claude-mythos-5-1', 'Mythos 5.2']) {
    expect(readPrice(model)).toBe(0.025)
  }
})

test('it prices a cache read at a twentieth of input on Opus 5.5 and Sonnet 5.5', async () => {
  expect(readPrice('claude-opus-5-5')).toBe(0.05)
  expect(readPrice('claude-sonnet-5-5')).toBe(0.05)
})

test('it prices a cache read at a tenth of input on any other or unknown model', async () => {
  for (const model of ['claude-fable-5', 'claude-opus-5', 'opus', 'claude-haiku-4-5', 'gpt', '']) {
    expect(readPrice(model)).toBe(0.1)
  }
  expect(readPrice(undefined)).toBe(0.1)
})

test('it reads the model from a full id, a suffixed id or a display name', async () => {
  expect(readPrice('claude-opus-5-5-20261001')).toBe(0.05)
  expect(readPrice('claude-opus-5-5[1m]')).toBe(0.05)
  expect(readPrice('anthropic.claude-sonnet-5-5-v1:0')).toBe(0.05)
  expect(readPrice('claude-opus-5-5@20261001')).toBe(0.05)
  expect(readPrice('Opus 5.5')).toBe(0.05)
  expect(readPrice('Fable 5.1 (1M context)')).toBe(0.025)
})

test('it gives a break-even of 19, 39 and 79 pings on a one-hour cache at the three read prices', async () => {
  expect([0.1, 0.05, 0.025].map((r) => breakEvenPings('1h', r))).toEqual([19, 39, 79])
})

test('it gives a break-even of 11.5, 24 and 49 pings on a five-minute cache at the three read prices', async () => {
  expect([0.1, 0.05, 0.025].map((r) => breakEvenPings('5m', r))).toEqual([11.5, 24, 49])
})

test('it budgets 4, 9 and 19 pings on a one-hour cache at a share of a quarter', async () => {
  expect([0.1, 0.05, 0.025].map((r) => pingBudget('1h', 0.25, r))).toEqual([4, 9, 19])
})

test('it budgets 2, 6 and 12 pings on a five-minute cache at a share of a quarter', async () => {
  expect([0.1, 0.05, 0.025].map((r) => pingBudget('5m', 0.25, r))).toEqual([2, 6, 12])
})

test('it falls back to a share of a quarter when the share is out of range', async () => {
  for (const share of [-1, 2, Number.NaN]) {
    expect(pingBudget('1h', share, 0.1)).toBe(4)
    expect(spendCap('1h', share, 1000, 0.1)).toBe(spendCap('1h', 0.25, 1000, 0.1))
  }
})

test('it caps the spend at the share of what one cold restart costs', async () => {
  // (2 - 0.1) * 0.25 * 100000
  expect(Math.round(spendCap('1h', 0.25, 100_000, 0.1))).toBe(Math.round(47_500))
  // (1.25 - 0.05) * 0.5 * 10000
  expect(Math.round(spendCap('5m', 0.5, 10_000, 0.05))).toBe(Math.round(6_000))
})

test('it schedules the ping one minute before the cache expires', async () => {
  expect(pingDelay(1000, 1000 + 300_000)).toBe(240_000)
})

test('it schedules nothing when the cache expires within the margin', async () => {
  expect(pingDelay(1000, 1000 + 60_000)).toBeUndefined()
  expect(pingDelay(1000, 1000 + 30_000)).toBeUndefined()
  expect(pingDelay(1000, 500)).toBeUndefined()
})

test('it counts a ping as a hit when it read most of the context from cache and wrote almost nothing', async () => {
  const usage = { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 54_011, cache_creation_input_tokens: 4 }
  expect(isHit(usage, 54_012)).toBe(true)
})

test('it counts a ping as a miss when it read almost nothing from cache', async () => {
  const usage = { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }
  expect(isHit(usage, 54_012)).toBe(false)
})

test('it counts a ping as a miss when it read the tools but rewrote the conversation', async () => {
  const usage = { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 24_000 }
  expect(isHit(usage, 54_012)).toBe(false)
})

test("it prices a ping at the model's read price for the tokens it read plus its input and five times its output", async () => {
  const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 }
  expect(Math.round(pingCost(usage, '1h', 0.1))).toBe(Math.round(0.1 * 1000 + 10 + 5 * 20))
  const wrote = { ...usage, cache_creation_input_tokens: 100 }
  expect(Math.round(pingCost(wrote, '5m', 0.05))).toBe(Math.round(0.05 * 1000 + 1.25 * 100 + 10 + 100))
})

test('it reports tokens saved as the avoided rewrite minus what the pings cost', async () => {
  // (2 - 0.1) * 100000 - 500 = 189500
  expect(tokensSaved('1h', 100_000, 500, 0.1)).toBe(189_500)
  expect(tokensSaved('5m', 1001, 0.5, 0.1)).toBe(Math.round(1.15 * 1001 - 0.5))
})

test('it says not to ping when disabled', async () => {
  expect(shouldPing({ ...ready, isEnabled: false })).toEqual({ ping: false, reason: 'disabled' })
})

test('it says not to ping in a headless session', async () => {
  expect(shouldPing({ ...ready, isHeadless: true })).toEqual({ ping: false, reason: 'headless' })
})

test('it says not to ping while the session is busy or its status is unknown', async () => {
  expect(shouldPing({ ...ready, status: 'busy' })).toEqual({ ping: false, reason: 'busy' })
  expect(shouldPing({ ...ready, status: 'waiting' })).toEqual({ ping: false, reason: 'busy' })
  expect(shouldPing({ ...ready, status: undefined })).toEqual({ ping: false, reason: 'busy' })
})

test('it says not to ping when the cache record has no size', async () => {
  expect(shouldPing({ ...ready, recacheTokens: undefined })).toEqual({ ping: false, reason: 'cold' })
  expect(shouldPing({ ...ready, expiresAt: undefined })).toEqual({ ping: false, reason: 'cold' })
})

test('it says not to ping when the cache expires within ten seconds or has expired', async () => {
  expect(shouldPing({ ...ready, expiresAt: NOW + 9_999 })).toEqual({ ping: false, reason: 'cold' })
  expect(shouldPing({ ...ready, expiresAt: NOW - 5 })).toEqual({ ping: false, reason: 'cold' })
  expect(shouldPing({ ...ready, expiresAt: NOW + 10_000 })).toEqual({ ping: true })
})

test('it says not to ping when the context is under the minimum size', async () => {
  expect(shouldPing({ ...ready, recacheTokens: 49_999 })).toEqual({ ping: false, reason: 'too-small' })
})

test('it says not to ping once the budget is spent', async () => {
  expect(shouldPing({ ...ready, pingsUsed: 4 })).toEqual({ ping: false, reason: 'budget-spent' })
  expect(shouldPing({ ...ready, pingsUsed: 3 })).toEqual({ ping: true })
})

test('it says not to ping when the next ping would pass the spend cap', async () => {
  // next ping costs at least 0.1 * 100000 = 10000
  expect(shouldPing({ ...ready, tokensSpent: 5_000, spendCap: 14_999 })).toEqual({ ping: false, reason: 'budget-spent' })
  expect(shouldPing({ ...ready, tokensSpent: 5_000, spendCap: 15_000 })).toEqual({ ping: true })
})

test('it says not to ping when the five-hour usage window is 90 percent used', async () => {
  expect(shouldPing({ ...ready, fiveHourPercent: 90 })).toEqual({ ping: false, reason: 'usage-limit' })
  expect(shouldPing({ ...ready, fiveHourPercent: 89.9 })).toEqual({ ping: true })
  expect(shouldPing({ ...ready, fiveHourPercent: undefined })).toEqual({ ping: true })
})

test('it plans the budget rule on auto and nothing when off', () => {
  expect(plan('auto', '1h', 0.25, 100_000, 0.1)).toEqual({ budget: 4, cap: spendCap('1h', 0.25, 100_000, 0.1), isCut: false })
  expect(plan('off', '1h', 0.25, 100_000, 0.1).budget).toBe(0)
})

test('it plans one ping per lifetime less the margin for a requested duration', () => {
  // 8h = one lifetime plus 7h of pings of 59 minutes each: 8 pings.
  expect(plan({ forMs: 8 * 3_600_000 }, '1h', 0.25, 100_000, 0.1)).toEqual({
    budget: 8,
    cap: spendCap('1h', 1, 100_000, 0.1),
    isCut: false,
  })
  expect(plan({ forMs: 30 * 60_000 }, '1h', 0.25, 100_000, 0.1).budget).toBe(0)
})

test('it caps a requested duration at break-even', () => {
  expect(plan({ forMs: 100 * 3_600_000 }, '1h', 0.25, 100_000, 0.1)).toMatchObject({ budget: 19, isCut: true })
})

test('it counts the pings left by the budget and by the spend cap', () => {
  const p = { budget: 4, cap: 40_000, isCut: false }
  const base = { plan: p, pingsUsed: 1, tokensSpent: 0, recacheTokens: 100_000, read: 0.1 }
  expect(pingsLeft(base)).toBe(3)
  expect(pingsLeft({ ...base, tokensSpent: 25_000 })).toBe(1)
  expect(pingsLeft({ ...base, pingsUsed: 9, tokensSpent: 90_000 })).toBe(0)
})
