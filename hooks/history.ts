// Pure: the away history and the rules that change it. Each function takes the old value
// and returns the new one. It holds only timestamps, durations and session ids.

export type AwayRecord = {
  /** When the last main turn ended (ms). */
  leftAt: number
  /** Away time until a return, or open time until the session ended; null when its end was never seen. */
  awayMs: number | null
  returned: boolean
}

export type Pending = { leftAt: number; backAt?: number }

export type History = { records: AwayRecord[]; pending: Record<string, Pending> }

export const MIN_GAP_MS = 3 * 60_000
export const STALE_MS = 7 * 24 * 3_600_000
export const MAX_RECORDS = 500

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isRecord = (value: unknown): value is AwayRecord =>
  isObject(value) &&
  typeof value.leftAt === 'number' &&
  (value.awayMs === null || typeof value.awayMs === 'number') &&
  typeof value.returned === 'boolean'

const isPending = (value: unknown): value is Pending =>
  isObject(value) && typeof value.leftAt === 'number' && (value.backAt === undefined || typeof value.backAt === 'number')

export function parseHistory(value: unknown): History {
  if (!isObject(value) || !Array.isArray(value.records) || !isObject(value.pending)) return { records: [], pending: {} }
  const { pending } = value
  const keys = Object.keys(pending)
  if (!value.records.every(isRecord) || !keys.every((key) => isPending(pending[key]))) return { records: [], pending: {} }
  return { records: value.records, pending: pending as Record<string, Pending> }
}

const withRecords = (history: History, added: AwayRecord[], pending: Record<string, Pending>): History => ({
  records: [...history.records, ...added].slice(-MAX_RECORDS),
  pending,
})

const without = (pending: Record<string, Pending>, id: string): Record<string, Pending> => {
  const { [id]: _gone, ...rest } = pending
  return rest
}

// A command such as /exit raises this too and starts no turn, so nothing is recorded yet.
export function noteReturn(history: History, sessionId: string, now: number): History {
  const entry = history.pending[sessionId]
  if (entry === undefined || entry.backAt !== undefined) return history
  return { ...history, pending: { ...history.pending, [sessionId]: { ...entry, backAt: now } } }
}

export function noteTurn(history: History, sessionId: string, now: number): History {
  const entry = history.pending[sessionId]
  const pending = { ...history.pending, [sessionId]: { leftAt: now } }
  if (entry?.backAt === undefined || entry.backAt - entry.leftAt < MIN_GAP_MS) return { ...history, pending }
  return withRecords(history, [{ leftAt: entry.leftAt, awayMs: entry.backAt - entry.leftAt, returned: true }], pending)
}

// Even after a return: a /clear or /exit after a night away is not a warm return.
export function noteEnd(history: History, sessionId: string, now: number): History {
  const entry = history.pending[sessionId]
  if (entry === undefined) return history
  return withRecords(history, [{ leftAt: entry.leftAt, awayMs: now - entry.leftAt, returned: false }], without(history.pending, sessionId))
}

// Entries whose end was never seen (a crash, a killed terminal) count as open through the horizon.
export function noteStart(history: History, sessionId: string, now: number, isFreshProcess: boolean): History {
  const lost = Object.keys(history.pending).filter(
    (id) => (id === sessionId ? isFreshProcess : now - (history.pending[id]?.leftAt ?? now) > STALE_MS),
  )
  if (lost.length === 0) return history
  let pending = history.pending
  const added: AwayRecord[] = []
  for (const id of lost) {
    added.push({ leftAt: pending[id]?.leftAt ?? now, awayMs: null, returned: false })
    pending = without(pending, id)
  }
  return withRecords(history, added, pending)
}
