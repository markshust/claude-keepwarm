import { expect, test } from 'claude-code/testing'

import { clockTime, duration, parseDuration, returnMessage, ruleText, statusText, stopReasonText, summaryText, tokenCount } from './format.ts'

const MINUTE = 60_000
const HOUR = 3_600_000
// 17:00 UTC on some day: the tests pass an offset of 0, so they do not depend on the machine's zone.
const FIVE_PM = 17 * HOUR

test('it formats a duration under an hour in minutes', () => {
  expect(duration(45 * MINUTE)).toBe('45m')
})

test('it formats a duration over an hour in hours and minutes', () => {
  expect(duration(2 * HOUR + 10 * MINUTE)).toBe('2h 10m')
  expect(duration(5 * HOUR)).toBe('5h')
})

test('it formats token counts in thousands and millions', () => {
  expect(tokenCount(850)).toBe('850')
  expect(tokenCount(62_000)).toBe('62k')
  expect(tokenCount(317_600)).toBe('318k')
  expect(tokenCount(1_200_000)).toBe('1.2M')
  expect(tokenCount(999_999)).toBe('1M')
})

test('it formats a clock time', () => {
  expect(clockTime(FIVE_PM + 40 * MINUTE, 0)).toBe('5:40 PM')
  expect(clockTime(40 * MINUTE, 0)).toBe('12:40 AM')
  expect(clockTime(12 * HOUR, 0)).toBe('12:00 PM')
  expect(clockTime(FIVE_PM + 40 * MINUTE, -5 * HOUR)).toBe('12:40 PM')
})

const base = { isOn: true, expiresAt: FIVE_PM, pingsLeft: 2, lifetimeMs: HOUR, offsetMs: 0 }

test('it formats the status text with the time the cache stays warm until', () => {
  // Each ping is sent a minute early, so it adds a lifetime less the margin.
  expect(statusText(base)).toBe(`cache warm until ${clockTime(FIVE_PM + 2 * (HOUR - MINUTE), 0)}`)
  expect(statusText({ ...base, pingsLeft: 1 })).toBe('cache warm until 5:59 PM')
})

test('it marks the status text on the last stretch of the budget', () => {
  expect(statusText({ ...base, pingsLeft: 0 })).toBe('cache warm until 5:00 PM (last)')
})

test('it clears the status text when the mod is off', () => {
  expect(statusText({ ...base, isOn: false })).toBe(undefined)
  expect(statusText({ ...base, expiresAt: undefined })).toBe(undefined)
})

test('it writes the return message with how long the cache was kept warm and the tokens saved', () => {
  const text = returnMessage({ isWarm: true, awayMs: 2 * HOUR + 10 * MINUTE, saved: 317_600, pings: 3, coldAt: undefined, offsetMs: 0 })
  expect(text).toBe('Kept your cache warm for 2h 10m. Saved about 318k tokens.')
})

test('it leaves the saving out of the return message when it is not positive', () => {
  const input = { isWarm: true, awayMs: HOUR, pings: 1, coldAt: undefined, offsetMs: 0 }
  expect(returnMessage({ ...input, saved: 0 })).toBe('Kept your cache warm for 1h.')
  expect(returnMessage({ ...input, saved: -5 })).toBe('Kept your cache warm for 1h.')
  expect(returnMessage({ ...input, saved: undefined })).toBe('Kept your cache warm for 1h.')
})

test('it writes the return message with when the cache went cold', () => {
  const input = { isWarm: false, awayMs: 6 * HOUR, saved: 10, coldAt: FIVE_PM + 40 * MINUTE, offsetMs: 0 }
  expect(returnMessage({ ...input, pings: 4 })).toBe('Cache went cold at 5:40 PM after 4 pings.')
  expect(returnMessage({ ...input, pings: 1 })).toBe('Cache went cold at 5:40 PM after 1 ping.')
  expect(returnMessage({ ...input, pings: 1, coldAt: undefined })).toBe(undefined)
})

test('it parses hours, minutes and both together as a duration', () => {
  expect(parseDuration('8h')).toBe(8 * HOUR)
  expect(parseDuration('90m')).toBe(90 * MINUTE)
  expect(parseDuration('2h30m')).toBe(2 * HOUR + 30 * MINUTE)
})

test('it rejects a duration it cannot read', () => {
  for (const text of ['', 'soon', '8', '0h', '8x', '-2h', '1.5h', 'h']) expect(parseDuration(text)).toBe(undefined)
})

test('it says how many away times are recorded while learning', () => {
  expect(ruleText({ isLearned: false, longCount: 12, total: 40, needed: 30 })).toBe(
    'Learning your pattern (12 of 30 long absences recorded).',
  )
})

test('it says it is using the away history once there is enough', () => {
  expect(ruleText({ isLearned: true, longCount: 31, total: 214, needed: 30 })).toBe('Using your away history (214 away times).')
})

test('it gives a plain phrase for a spent budget, a usage limit, an unlikely return and a missed ping', () => {
  expect(stopReasonText('budget-spent')).toBe('the ping budget was spent')
  expect(stopReasonText('usage-limit')).toBe('you were near your usage limit')
  expect(stopReasonText('unlikely-return')).toBe('your history said you were unlikely to be back in time')
  expect(stopReasonText('miss')).toBe('a ping missed the cache')
})

test('it gives one phrase for a ping that failed, whatever the failure', () => {
  for (const reason of ['api-error', 'empty-reply', 'aborted']) expect(stopReasonText(reason)).toBe('a ping failed')
})

test('it gives no phrase for a silent, cold or unknown stop reason', () => {
  const reasons = ['cold', 'busy', 'nothing-to-fork', 'settings', 'too-small', 'disabled', 'headless', 'new-reason', 'constructor', undefined]
  for (const reason of reasons) expect(stopReasonText(reason)).toBe(undefined)
})

const cold = { isWarm: false, awayMs: 6 * HOUR, saved: undefined, pings: 4, coldAt: FIVE_PM + 40 * MINUTE, offsetMs: 0 }

test('it ends the cold return message with the stop reason', () => {
  expect(returnMessage({ ...cold, reason: 'budget-spent' })).toBe(
    'Cache went cold at 5:40 PM after 4 pings: the ping budget was spent.',
  )
})

test('it leaves the cold return message as it was when the reason has no phrase', () => {
  for (const reason of ['cold', 'busy', 'nothing-to-fork', undefined]) {
    expect(returnMessage({ ...cold, reason })).toBe('Cache went cold at 5:40 PM after 4 pings.')
  }
})

test('it shows no stop reason in the warm return message', () => {
  expect(returnMessage({ ...cold, isWarm: true, reason: 'budget-spent' })).toBe('Kept your cache warm for 6h.')
})

test('it adds a stopped line to the summary between the counts and the rule', () => {
  const input = { isOn: true, until: undefined, pingsUsed: 4, budget: 4, tokensSpent: 40_000, rule: 'Using your away history (214 away times).' }
  expect(summaryText({ ...input, stopped: 'budget-spent' })).toBe(
    'keepwarm is on.\nPings used: 4 of 4. Tokens spent: 40k.\nStopped: the ping budget was spent.\nUsing your away history (214 away times).',
  )
})
