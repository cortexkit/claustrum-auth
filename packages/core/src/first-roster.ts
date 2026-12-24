import {
  type ClaustrumConsumer,
  type ClaustrumDiscoveryHub,
  classifyVaultFailure,
} from '@cortexkit/common-auth/claustrum'
import { ClaustrumAuthError } from './placement.js'

export const firstRosterWaitMs = 2_000
const firstRosterTimeout = Symbol.for('claustrum-auth:first-roster-timeout')

// Kept internal so tests can advance the deadline without sleeping.
export const firstRosterClock = {
  schedule(run: () => void, ms: number): () => void {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}

/**
 * What tells the causes of a missing list apart, for each consumer
 * `createCore` built. A consumer's own refresh rejects both when the vault's
 * list fails and when the list arrived but could not be saved; the hub's
 * rejects only for the first. With vault mode off, both resolve.
 */
export const rosterSources = new WeakMap<
  object,
  {
    hub: Pick<ClaustrumDiscoveryHub, 'refresh'>
    active: () => Promise<boolean>
  }
>()

/**
 * Waits for the vault's first list and refuses the request when there is none
 * afterwards. An absent list says nothing about the vault's keys, so each
 * cause has its own refusal, never the one for a missing key.
 */
export async function waitForFirstRoster(
  consumer: Partial<Pick<ClaustrumConsumer, 'snapshot' | 'refresh'>>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (!consumer.snapshot || consumer.snapshot() || !consumer.refresh) return
  // Hub members share a coalesced refresh: joining discovery here does not
  // list once per request.
  const source = rosterSources.get(consumer)
  const discovery: Promise<unknown> =
    source?.hub.refresh() ?? consumer.refresh()
  let failure: { error: unknown } | undefined
  await waitForRosterDiscovery(
    discovery.catch((error) => {
      failure = { error }
    }),
    signal,
  )
  if (consumer.snapshot()) return
  if (failure)
    throw new ClaustrumAuthError(
      classifyVaultFailure(failure.error) === 'unreachable'
        ? 'vault-unreachable'
        : 'roster-pending',
    )
  throw new ClaustrumAuthError(
    (await source?.active()) === false ? 'vault-mode-off' : 'roster-unsaved',
  )
}

export async function waitForRosterDiscovery(
  discovery: Promise<unknown>,
  signal?: AbortSignal,
) {
  let cancel: (() => void) | undefined
  let abort: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = firstRosterClock.schedule(
        () =>
          reject(
            Object.assign(new ClaustrumAuthError('roster-pending'), {
              cause: firstRosterTimeout,
            }),
          ),
        firstRosterWaitMs,
      )
      abort = () => reject(signal?.reason)
      signal?.addEventListener('abort', abort, { once: true })
      // A failed discovery ends the wait too; what it means is the caller's.
      discovery.then(
        () => resolve(),
        () => resolve(),
      )
      if (signal?.aborted) abort()
    })
  } finally {
    cancel?.()
    if (abort) signal?.removeEventListener('abort', abort)
  }
  signal?.throwIfAborted()
}
