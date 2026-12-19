import { expect, test } from 'claude-code/testing'

import { MAX_RECORDS, MIN_GAP_MS, STALE_MS, noteEnd, noteReturn, noteStart, noteTurn, parseHistory } from './history.ts'
import type { History } from './history.ts'

const MINUTE = 60_000
const EMPTY: History = { records: [], pending: {} }
const S = 's1'

test('it records a pending leave when a main turn completes', () => {
  expect(noteTurn(EMPTY, S, 1000)).toEqual({ records: [], pending: { [S]: { leftAt: 1000 } } })
})

test('it records the gap when the person returns after three minutes or more and a turn completes', () => {
  const left = noteTurn(EMPTY, S, 0)
  const back = noteReturn(left, S, MIN_GAP_MS)
  expect(back.pending[S]).toEqual({ leftAt: 0, backAt: MIN_GAP_MS })
  expect(noteTurn(back, S, MIN_GAP_MS + 5000)).toEqual({
    records: [{ leftAt: 0, awayMs: MIN_GAP_MS, returned: true }],
    pending: { [S]: { leftAt: MIN_GAP_MS + 5000 } },
  })
})

test('it keeps the first return when the person submits twice before a turn completes', () => {
  const left = noteTurn(EMPTY, S, 0)
  const twice = noteReturn(noteReturn(left, S, 10 * MINUTE), S, 20 * MINUTE)
  expect(twice.pending[S]).toEqual({ leftAt: 0, backAt: 10 * MINUTE })
})

test('it drops a gap shorter than three minutes', () => {
  const back = noteReturn(noteTurn(EMPTY, S, 0), S, MIN_GAP_MS - 1)
  expect(noteTurn(back, S, MIN_GAP_MS + 1000).records).toEqual([])
})

test('it records no return for a command that starts no turn', () => {
  const back = noteReturn(noteTurn(EMPTY, S, 0), S, 60 * MINUTE)
  expect(back.records).toEqual([])
  expect(noteReturn(EMPTY, S, 5).pending).toEqual({})
})

test('it records an ended away time when the session ends, whatever the reason', () => {
  const ended = noteEnd(noteTurn(EMPTY, S, 100), S, 100 + 90 * MINUTE)
  expect(ended).toEqual({ records: [{ leftAt: 100, awayMs: 90 * MINUTE, returned: false }], pending: {} })
  expect(noteEnd(EMPTY, S, 5)).toEqual(EMPTY)
})

test('it records an ended away time, not a return, for /clear after the person came back', () => {
  const back = noteReturn(noteTurn(EMPTY, S, 0), S, 600 * MINUTE)
  expect(noteEnd(back, S, 601 * MINUTE).records).toEqual([{ leftAt: 0, awayMs: 601 * MINUTE, returned: false }])
})

test("it turns another session's week-old pending leave into never seen again", () => {
  const both: History = { records: [], pending: { old: { leftAt: 0 }, fresh: { leftAt: STALE_MS }, [S]: { leftAt: 0 } } }
  const next = noteStart(both, S, STALE_MS + 1, false)
  expect(next.records).toEqual([{ leftAt: 0, awayMs: null, returned: false }])
  expect(next.pending).toEqual({ fresh: { leftAt: STALE_MS }, [S]: { leftAt: 0 } })
})

test('it closes this session\'s own pending leave at the start of a fresh process', () => {
  const own: History = { records: [], pending: { [S]: { leftAt: 50, backAt: 60 }, other: { leftAt: 70 } } }
  const next = noteStart(own, S, 1000, true)
  expect(next.records).toEqual([{ leftAt: 50, awayMs: null, returned: false }])
  expect(next.pending).toEqual({ other: { leftAt: 70 } })
})

test('it keeps only the newest 500 records', () => {
  const records = Array.from({ length: MAX_RECORDS }, (_, i) => ({ leftAt: i, awayMs: 1, returned: true }))
  const next = noteEnd({ records, pending: { [S]: { leftAt: 9999 } } }, S, 10_000)
  expect(next.records.length).toBe(MAX_RECORDS)
  expect(next.records[0]?.leftAt).toBe(1)
  expect(next.records[MAX_RECORDS - 1]?.leftAt).toBe(9999)
})

test('it treats a stored value of the wrong shape as empty', () => {
  for (const bad of [undefined, null, 5, 'x', [], { records: 'a', pending: {} }, { records: [], pending: [] }, { records: [{ leftAt: 'x' }], pending: {} },
    { records: [{ leftAt: 1, awayMs: 'x', returned: true }], pending: {} },
    { records: [{ leftAt: 1, awayMs: null, returned: 'yes' }], pending: {} },
    { records: [], pending: { a: { backAt: 1 } } },
    { records: [], pending: { a: { leftAt: 1, backAt: 'x' } } }]) {
    expect(parseHistory(bad)).toEqual(EMPTY)
  }
  const good: History = { records: [{ leftAt: 1, awayMs: null, returned: false }], pending: { a: { leftAt: 2, backAt: 3 } } }
  expect(parseHistory(good)).toEqual(good)
})
