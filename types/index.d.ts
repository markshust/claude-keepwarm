// The one record this mod keeps in `$.state`. It is written without `lasts`, so it
// is not carried by a resume; the mod resets it at `/clear` and at session end.
/** How long to keep warm this session: the budget rule, never, or for a set time after the last message. */
export type Mode = 'auto' | 'off' | { forMs: number }

export type Away = {
  pingsUsed: number
  tokensSpent: number
  /** When the last main turn ended (ms). */
  awaySince?: number
  /** The mod's own expiry after its last ping (ms); absent otherwise. */
  warmUntil?: number
  /** Why the loop stopped (a policy stop reason, `miss`, `settings` or `unlikely-return`); absent while it runs. */
  stopped?: string
  /** The effective expiry at the moment it stopped (ms). */
  stoppedAt?: number
  /** Set by /keepwarm for this session; absent means `auto`. Reset with the rest at session end. */
  mode?: Mode
}

declare module 'claude-code' {
  interface PluginState {
    keepwarm: { away: Away }
  }
}
