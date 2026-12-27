import { update } from 'claude-code'
import type { Hook, PluginOptions, Register } from 'claude-code'

import type { Away, Mode } from '../types/index.d.ts'
import { parseDuration, returnMessage, ruleText, statusText, summaryText, duration } from './format.ts'
import { noteEnd, noteReturn, noteStart, noteTurn, parseHistory } from './history.ts'
import type { History } from './history.ts'
import { decide, longCount, MIN_SAMPLES } from './learn.ts'
import type { Decision } from './learn.ts'
import { breakEvenPings, isHit, pingCost, pingDelay, pingsLeft, plan, readPrice, shouldPing, spendCap, tokensSaved, ttlMs, MARGIN_MS } from './policy.ts'
import type { Ttl } from './policy.ts'

type Dollar = Parameters<Hook<'turn.complete'>>[0]
type Timer = { cancel: () => void }
type PromptCache = Awaited<ReturnType<Dollar['session']['usage']>>['promptCache']
type Config = { isEnabled: boolean; isLearning: boolean; share: number; minTokens: number }

// Asks for a bare cache read: a fork that names no effort reads the whole cached prefix.
const PING_PROMPT =
  'Reply with the single word ok. You have no tools here, so answer at once without thinking it over.'
// After these a fork would bill the prefix afresh or run at a level the cache was not sent at.
const SETTINGS_COMMANDS = ['model', 'effort', 'fast']
const FRESH: Away = { pingsUsed: 0, tokensSpent: 0 }
// Stops that say nothing about the cache going cold, so the person is told nothing of them.
const SILENT_STOPS = ['settings', 'too-small', 'disabled', 'headless']
const COMMAND_FAILED = { text: 'keepwarm could not do that. Try again.', isTextDisplayOnly: true } as const
const USAGE_HINT = 'Use /keepwarm, /keepwarm off, /keepwarm auto or /keepwarm 8h.'
const AWAY = { plugin: 'keepwarm', key: 'away' } as const
const HISTORY_KEY = 'history'
const FIXED: Decision = { rule: 'fixed' }
// Stops a person's `/keepwarm auto` or `8h` may outgrow.
const LIFTED_STOPS = ['disabled', 'budget-spent', 'unlikely-return']

// Module variables reset at a reload; `session.start` fires again then and re-arms.
let isInteractive = false
let isPinging = false
let generation = 0
let timer: Timer | undefined
let config: Config = { isEnabled: true, isLearning: true, share: 0.25, minTokens: 50_000 }
// History updates run one after another, in the order the hooks raised them.
let historyQueue: Promise<void> = Promise.resolve()

function readConfig(options: PluginOptions): Config {
  const { enabled, learn, budgetShare, minTokens } = options
  return {
    isEnabled: enabled !== false,
    isLearning: learn !== false,
    share: typeof budgetShare === 'number' ? budgetShare : config.share,
    minTokens: typeof minTokens === 'number' ? minTokens : config.minTokens,
  }
}

const readAway = async ($: Dollar): Promise<Away> => (await $.state.get(AWAY)).value ?? FRESH

type Changes = { [K in keyof Away]?: Away[K] | undefined }

// A key set to `undefined` is removed, so the stored record never holds one.
function merge(current: Away, changes: Changes): Away {
  const next: Record<string, unknown> = { ...current, ...changes }
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]
  return next as Away
}

// The change is computed from the value that stands when it is written, so a reset that
// landed meanwhile is never overwritten by a stale read.
const patch = ($: Dollar, changes: Changes): Promise<Away> => update($, AWAY, (current) => merge(current ?? FRESH, changes))

// For the loop's own writes: when the generation moved, the standing value is kept as it is.
const patchIfCurrent = (
  $: Dollar,
  myGeneration: number,
  change: (current: Away) => Changes,
): Promise<Away> =>
  update($, AWAY, (stored) => {
    const current = stored ?? FRESH
    return myGeneration !== generation ? current : merge(current, change(current))
  })

const cancelTimer = (): void => {
  timer?.cancel()
  timer = undefined
}

// The engine's expiry, or the mod's own after a ping when that is later.
const effectiveExpiry = (expiresAt: number | undefined, warmUntil: number | undefined): number | undefined =>
  expiresAt === undefined || warmUntil === undefined ? (expiresAt ?? warmUntil) : Math.max(expiresAt, warmUntil)

const quietly = async (body: () => Promise<unknown>): Promise<void> => {
  try {
    await body()
  } catch {
    // The mod must never break a turn or a prompt.
  }
}

// A broken UI must never stop the timer, a reset or a prompt.
const showStatus = ($: Dollar, text: string | undefined): Promise<void> =>
  quietly(async () => void (await $.ui.status(text)))

// A stale "warm until" is the one thing the person reads: only the current generation writes it.
const clearStatus = async ($: Dollar, myGeneration: number): Promise<void> => {
  if (myGeneration === generation) await showStatus($, undefined)
}

const localOffset = (ms: number): number => -new Date(ms).getTimezoneOffset() * 60_000

const readModelPrice = async ($: Dollar): Promise<number> =>
  readPrice(await $.session.model().catch(() => undefined))

const hourOf = (ms: number): number => new Date(ms).getHours()

// A plain read: a versioned one may write, and so may reject.
async function readHistory($: Dollar): Promise<History | undefined> {
  if (!config.isLearning) return undefined
  try {
    return parseHistory(await $.store.get(HISTORY_KEY))
  } catch {
    return undefined
  }
}

// Sessions share the store, so a write holds only while the version it read still stands.
async function updateHistory($: Dollar, change: (history: History) => History, attempts: number): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const held = await $.store.get(HISTORY_KEY, { isVersioned: true })
    const result = await $.store.set(HISTORY_KEY, change(parseHistory(held.value)), { ifVersion: held.version })
    if (result.isSet) return
  }
}

const isRecording = (): boolean => isInteractive && config.isEnabled && config.isLearning

// The time and the id are taken here, in the hook, and the update is queued without being
// awaited: a turn or a prompt never waits on the store, and a rejected write only drops the record.
async function record($: Dollar, change: (history: History, sessionId: string, now: number) => History, at?: number): Promise<void> {
  if (!isRecording()) return
  await quietly(async () => {
    const now = at ?? (await $.clock.now())
    const sessionId = await $.session.id()
    historyQueue = historyQueue
      .then(() => updateHistory($, (history) => change(history, sessionId, now), 3))
      .catch(() => {})
  })
}

// The rule at the moment a ping would be sent: the learned one once the history is long enough.
function ruleAt(history: History | undefined, away: Away, promptCache: PromptCache, read: number, fireAt: number): Decision {
  const recacheTokens = promptCache?.recacheTokens
  const expiry = effectiveExpiry(promptCache?.expiresAt, away.warmUntil)
  if (
    history === undefined ||
    (away.mode ?? 'auto') !== 'auto' ||
    recacheTokens === undefined ||
    expiry === undefined ||
    away.awaySince === undefined
  ) {
    return FIXED
  }
  const ttl: Ttl = promptCache?.ttl ?? '1h'
  const afford = (spendCap(ttl, 1, recacheTokens, read) - away.tokensSpent) / (read * recacheTokens)
  return decide({
    records: history.records,
    leftAtHour: hourOf(away.awaySince),
    hourOf,
    awayMs: fireAt - away.awaySince,
    coveredMs: expiry - away.awaySince,
    ttl,
    read,
    maxPings: Math.max(0, Math.floor(afford + 1e-9)),
    learn: config.isLearning,
  })
}

// When the next ping will go: the status line plans from there, not from now.
const plannedFire = (promptCache: PromptCache, away: Away): number =>
  (effectiveExpiry(promptCache?.expiresAt, away.warmUntil) ?? 0) - MARGIN_MS

type Warm = { away: Away; promptCache: NonNullable<PromptCache>; read: number; rule: Decision }

// What the status line and the /keepwarm answer say: when the cache lapses if every ping the
// budget and the spend cap still allow is sent.
function warmText({ away, promptCache, read, rule }: Warm): string | undefined {
  const { recacheTokens, expiresAt } = promptCache
  if (recacheTokens === undefined || away.mode === 'off') return undefined
  const ttl: Ttl = promptCache.ttl ?? '1h'
  const left =
    recacheTokens < config.minTokens
      ? 0
      : rule.rule === 'learned'
        ? rule.pingsPlanned
        : pingsLeft({ plan: plan(away.mode ?? 'auto', ttl, config.share, recacheTokens, read), pingsUsed: away.pingsUsed, tokensSpent: away.tokensSpent, recacheTokens, read })
  const until = effectiveExpiry(expiresAt, away.warmUntil)
  return statusText({ isOn: true, expiresAt: until, pingsLeft: left, lifetimeMs: ttlMs(ttl), offsetMs: localOffset(until ?? 0) })
}

async function arm($: Dollar): Promise<void> {
  if (isPinging) return
  const myGeneration = generation
  if (!isInteractive || !config.isEnabled) return clearStatus($, myGeneration)
  const away = await readAway($)
  if (away.stopped !== undefined || away.mode === 'off') return clearStatus($, myGeneration)
  const { promptCache } = await $.session.usage()
  if (promptCache?.recacheTokens === undefined || promptCache.expiresAt === undefined) return clearStatus($, myGeneration)
  const read = await readModelPrice($)
  const history = await readHistory($)
  const delay = pingDelay(await $.clock.now(), effectiveExpiry(promptCache.expiresAt, away.warmUntil) ?? 0)
  if (myGeneration !== generation) return
  if (delay === undefined) return clearStatus($, myGeneration)
  // Cancel and assign in one step after the last await: two arms that overlap must leave one timer.
  cancelTimer()
  timer = $.clock.after(delay, () => void fire($, myGeneration))
  await showStatus($, warmText({ away, promptCache, read, rule: ruleAt(history, away, promptCache, read, plannedFire(promptCache, away)) }))
}

async function fire($: Dollar, myGeneration: number): Promise<void> {
  try {
    if (myGeneration !== generation || isPinging) return
    timer = undefined
    // Only an idle session is pinged; a running turn arms again when it completes.
    if ((await $.session.info()).state?.status !== 'idle') return clearStatus($, myGeneration)
    const away = await readAway($)
    const { promptCache, rateLimits } = await $.session.usage()
    const model = await $.session.model().catch(() => undefined)
    const read = readPrice(model)
    const now = await $.clock.now()
    const history = await readHistory($)
    const ttl: Ttl = promptCache?.ttl ?? '1h'
    const recacheTokens = promptCache?.recacheTokens
    const expiresAt = effectiveExpiry(promptCache?.expiresAt, away.warmUntil)
    const rule = ruleAt(history, away, promptCache, read, now)
    // The learned rule leaves the spend cap of one restart in place against bad or thin data.
    const { budget, cap } =
      rule.rule === 'learned' && recacheTokens !== undefined
        ? { budget: Math.floor(breakEvenPings(ttl, read)), cap: spendCap(ttl, 1, recacheTokens, read) }
        : plan(away.mode ?? 'auto', ttl, config.share, recacheTokens ?? 0, read)
    const decision = shouldPing({
      isEnabled: config.isEnabled,
      isHeadless: !isInteractive,
      status: 'idle',
      now,
      expiresAt,
      recacheTokens,
      minTokens: config.minTokens,
      pingsUsed: away.pingsUsed,
      budget,
      tokensSpent: away.tokensSpent,
      spendCap: recacheTokens === undefined ? 0 : cap,
      read,
      fiveHourPercent: rateLimits.find((limit) => limit.kind === 'five_hour')?.percentUsed,
    })
    if (myGeneration !== generation) return
    const stop = !decision.ping ? decision.reason : rule.rule === 'learned' && rule.pingsPlanned === 0 ? 'unlikely-return' : undefined
    if (stop !== undefined) {
      if (stop !== 'busy') await patchIfCurrent($, myGeneration, () => ({ stopped: stop, stoppedAt: expiresAt }))
      return clearStatus($, myGeneration)
    }
    if (recacheTokens === undefined) return

    isPinging = true
    let result
    try {
      result = await $.model.fork({ prompt: PING_PROMPT })
    } finally {
      isPinging = false
    }
    // The person, a /clear, a load or a compaction got in first: their reset stands.
    if (myGeneration !== generation) return

    const spent = 'usage' in result && result.usage ? pingCost(result.usage, ttl, read) : 0
    if (result.isAnswered && isHit(result.usage, recacheTokens)) {
      await patchIfCurrent($, myGeneration, (current) => ({
        pingsUsed: current.pingsUsed + 1,
        tokensSpent: current.tokensSpent + spent,
        warmUntil: now + ttlMs(ttl),
      }))
      // A reset landed while saving: its own turn or prompt arms the next timer.
      if (myGeneration === generation) await arm($)
    } else {
      await patchIfCurrent($, myGeneration, (current) => ({
        tokensSpent: current.tokensSpent + spent,
        stopped: result.isAnswered ? 'miss' : result.reason,
        stoppedAt: expiresAt,
      }))
      await clearStatus($, myGeneration)
    }
  } catch {
    // Stop quietly: a timer callback has nobody to tell.
  }
}

const noteReturnAt = (history: History, sessionId: string, now: number): History => noteReturn(history, sessionId, now)

const isPersonsPrompt = (e: { origin: { kind: string }; isMeta?: true; command?: { name: string } }): boolean =>
  (e.origin.kind === 'composer' || e.origin.kind === 'bridge') && !e.isMeta && e.command?.name !== 'keepwarm'

async function forget($: Dollar): Promise<void> {
  generation++
  cancelTimer()
  await showStatus($, undefined)
  await patch($, { warmUntil: undefined })
}

// What happened while the person was away, in one plain line; nothing when nothing did.
async function returnLine($: Dollar): Promise<string | undefined> {
  const away = await readAway($)
  // The next request may have to write the cache again, so a claim of savings could be false.
  if (away.stopped === 'settings') return undefined
  const isStop = away.stopped !== undefined && !SILENT_STOPS.includes(away.stopped)
  if (away.pingsUsed === 0 && !isStop) return undefined
  const { promptCache } = await $.session.usage()
  const read = await readModelPrice($)
  const now = await $.clock.now()
  const expiry = effectiveExpiry(promptCache?.expiresAt, away.warmUntil)
  // The clock decides, not `stopped`: a spent budget can leave the cache warm.
  const isWarm = expiry !== undefined && now < expiry
  // Nothing was kept warm without a successful ping.
  if (isWarm && (away.awaySince === undefined || away.pingsUsed === 0)) return undefined
  const { recacheTokens } = promptCache ?? {}
  const coldAt = away.stoppedAt ?? expiry
  return returnMessage({
    isWarm,
    awayMs: now - (away.awaySince ?? now),
    saved: recacheTokens === undefined ? undefined : tokensSaved(promptCache?.ttl ?? '1h', recacheTokens, away.tokensSpent, read),
    pings: away.pingsUsed,
    coldAt,
    offsetMs: localOffset(coldAt ?? now),
    reason: away.stopped,
  })
}

// Sets the mode, lifts a stop that the mode may now outgrow, and arms so a timer exists
// without waiting for a turn.
async function setMode($: Dollar, mode: Mode): Promise<void> {
  await update($, AWAY, (stored) => {
    const current = stored ?? FRESH
    const isLifted = current.stopped !== undefined && LIFTED_STOPS.includes(current.stopped)
    return merge(current, { mode, stopped: isLifted ? undefined : current.stopped, stoppedAt: isLifted ? undefined : current.stoppedAt })
  })
  await arm($)
}

async function summary($: Dollar): Promise<string> {
  const away = await readAway($)
  const { promptCache } = await $.session.usage()
  const read = await readModelPrice($)
  const ttl: Ttl = promptCache?.ttl ?? '1h'
  const history = await readHistory($)
  const rule = ruleAt(history, away, promptCache, read, plannedFire(promptCache, away))
  const budget = rule.rule === 'learned' ? away.pingsUsed + rule.pingsPlanned : plan(away.mode ?? 'auto', ttl, config.share, promptCache?.recacheTokens ?? 0, read).budget
  const isOn = isInteractive && config.isEnabled && away.mode !== 'off'
  const isAuto = (away.mode ?? 'auto') === 'auto'
  return summaryText({
    isOn,
    until: isOn && away.stopped === undefined && promptCache ? warmText({ away, promptCache, read, rule }) : undefined,
    pingsUsed: away.pingsUsed,
    budget,
    tokensSpent: away.tokensSpent,
    stopped: isOn ? away.stopped : undefined,
    rule:
      isOn && isAuto && history !== undefined
        ? ruleText({ isLearned: longCount(history.records) >= MIN_SAMPLES, longCount: longCount(history.records), total: history.records.length, needed: MIN_SAMPLES })
        : undefined,
  })
}

async function requestDuration($: Dollar, forMs: number): Promise<string> {
  await setMode($, { forMs })
  const { promptCache } = await $.session.usage()
  const asked = `Keeping your cache warm for ${duration(forMs)} after your last message.`
  if (promptCache?.recacheTokens === undefined) return asked
  const ttl: Ttl = promptCache.ttl ?? '1h'
  const { budget, isCut } = plan({ forMs }, ttl, config.share, promptCache.recacheTokens, await readModelPrice($))
  if (!isCut) return asked
  const most = ttlMs(ttl) + budget * (ttlMs(ttl) - MARGIN_MS)
  return `Keeping your cache warm for about ${duration(most)}: pinging longer costs more than a restart.`
}

const DISABLED_TEXT = 'keepwarm is turned off in the plugin settings.'
const AFTER_NEXT_MESSAGE = ' It starts after your next message.'

// A stop that still stands (a miss, a usage limit, /model) keeps nothing armed until the person's next prompt.
const startsLater = async ($: Dollar): Promise<string> => ((await readAway($)).stopped === undefined ? '' : AFTER_NEXT_MESSAGE)

async function runCommand($: Dollar, args: string): Promise<string> {
  if (args === '') return summary($)
  if (args === 'off') {
    generation++
    cancelTimer()
    await patch($, { mode: 'off' })
    await showStatus($, undefined)
    return 'Stopped keeping your cache warm for this session.'
  }
  const forMs = parseDuration(args)
  if (args !== 'auto' && forMs === undefined) return USAGE_HINT
  if (!config.isEnabled) return DISABLED_TEXT
  if (args === 'auto') {
    await setMode($, 'auto')
    return `Back to the automatic budget.${await startsLater($)}`
  }
  return `${await requestDuration($, forMs ?? 0)}${await startsLater($)}`
}

export const register: Register = (on, options) => {
  config = readConfig(options)

  on('session.start', async ($, e, next) => {
    isInteractive = e.isInteractive
    if (isInteractive) {
      await quietly(async () =>
        void (await $.command.register({ name: 'keepwarm', description: 'Keep the prompt cache warm while you are away' })),
      )
    }
    await quietly(async () => {
      const isFreshProcess = isRecording() && (await readAway($)).awaySince === undefined
      await record($, (history, sessionId, now) => noteStart(history, sessionId, now, isFreshProcess))
    })
    await quietly(() => arm($))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && isInteractive && !isPinging) {
      await quietly(async () => {
        // A real request just refreshed the cache: the engine's record is the truth again.
        const now = await $.clock.now()
        await patch($, { awaySince: now, warmUntil: undefined, stopped: undefined, stoppedAt: undefined })
        await record($, (history, sessionId) => noteTurn(history, sessionId, now), now)
        await arm($)
      })
    }
    return result
  })

  on('session.measure', { changed: 'promptCache' }, async ($, e, next) => {
    await quietly(() => arm($))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    if (isInteractive && isPersonsPrompt(e)) {
      generation++
      await record($, noteReturnAt)
      // Before the reset: it zeroes what the line is made from.
      await quietly(async () => {
        const line = await returnLine($)
        if (line !== undefined) await $.ui.log(line)
      })
      await quietly(async () => {
        const wasSettings = (await readAway($)).stopped === 'settings'
        await patch($, { pingsUsed: 0, tokensSpent: 0, stopped: wasSettings ? 'settings' : undefined, stoppedAt: undefined })
        await arm($)
      })
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    cancelTimer()
    generation++
    await showStatus($, undefined)
    await quietly(() => update($, AWAY, () => FRESH))
    // One attempt, within the hook's time bound: the session id is the ending session's own.
    if (isRecording()) {
      await quietly(async () => {
        const now = await $.clock.now()
        historyQueue = historyQueue.then(() => updateHistory($, (history) => noteEnd(history, e.sessionId, now), 1)).catch(() => {})
        await historyQueue
      })
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Observe only: the cache record is no longer ours once the transcript is rewritten.
  on('session.compact', async ($, e, next) => {
    await quietly(() => forget($))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.load', async ($, e, next) => {
    await quietly(() => forget($))
    return next(e)
  }).catch(($, e, next) => next(e))

  // Built-in commands raise `command.run`, not `prompt.submit`: a ping must not run against a
  // cache that a model, effort or fast change may have made useless.
  on('command.run', async ($, e, next) => {
    if (isInteractive && SETTINGS_COMMANDS.includes(e.command)) {
      generation++
      cancelTimer()
      await showStatus($, undefined)
      await quietly(() => patch($, { stopped: 'settings', stoppedAt: undefined }))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'keepwarm' }, async ($, e) => ({
    text: await runCommand($, e.args.trim()),
    isTextDisplayOnly: true,
  })).catch(() => COMMAND_FAILED)
}
