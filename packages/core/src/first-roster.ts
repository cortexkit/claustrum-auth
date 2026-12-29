import { ClaustrumCredentialError } from '@cortexkit/claustrum-client'
import {
  type ClaustrumConsumer,
  type ClaustrumDiscoveryHub,
  classifyVaultFailure,
} from '@cortexkit/common-auth/claustrum'
import { ClaustrumAuthError } from './placement.js'

export const firstRosterWaitMs = 2_000
const firstRosterTimeout = Symbol.for('claustrum-auth:first-roster-timeout')
export const rosterChoiceUsed = Symbol.for('claustrum-auth:roster-choice-used')
const pendingRoster = () =>
  Object.assign(new ClaustrumAuthError('roster-pending'), {
    cause: firstRosterTimeout,
  })

// Kept internal so tests can advance the deadline without sleeping.
export const firstRosterClock = {
  now: () => performance.now(),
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
    onRoster: (listener: () => void) => () => void
  }
>()

type RosterConsumer = Partial<
  Pick<ClaustrumConsumer, 'snapshot' | 'refresh' | 'routingRows'>
>

export function hasListedRoster(consumer: RosterConsumer | undefined) {
  const roster = consumer?.snapshot?.()
  return roster !== undefined && roster.saved !== true
}

function hasUsableSavedRoster(
  consumer: RosterConsumer,
  saved = consumer.snapshot?.()?.saved,
) {
  return saved === true && !!consumer.routingRows?.().length
}

/** A host that already waits for startup discovery can route a saved key sooner. */
export async function waitForSavedRosterOrDiscovery(
  consumer: RosterConsumer | undefined,
  discovery: Promise<void>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (!consumer) return discovery
  if (hasUsableSavedRoster(consumer)) return
  const source = rosterSources.get(consumer)
  if (!source) return discovery
  const installed = Promise.withResolvers<void>()
  const unsubscribe = source.onRoster(() => {
    if (hasUsableSavedRoster(consumer)) installed.resolve()
  })
  const abort = () => installed.reject(signal?.reason)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([discovery, installed.promise])
  } finally {
    signal?.removeEventListener('abort', abort)
    unsubscribe()
  }
}

/**
 * Wait for a real list or a saved list usable for routing. An unusable saved
 * list says nothing about the vault's keys, just like an absent list.
 */
export async function waitForFirstRoster(
  consumer: RosterConsumer,
  signal?: AbortSignal,
  realOnly = false,
  waitMs = firstRosterWaitMs,
) {
  signal?.throwIfAborted()
  if (!consumer.snapshot || !consumer.refresh) return
  const ready = () => {
    const roster = consumer.snapshot?.()
    return (
      roster !== undefined &&
      (!roster.saved ||
        (!realOnly && hasUsableSavedRoster(consumer, roster.saved)))
    )
  }
  if (ready()) return
  // Hub members share a coalesced refresh: joining discovery here does not
  // list once per request.
  const source = rosterSources.get(consumer)
  const installed = Promise.withResolvers<void>()
  const unsubscribe = source?.onRoster(() => {
    if (ready()) installed.resolve()
  })
  const discovery: Promise<unknown> =
    source?.hub.refresh() ?? consumer.refresh()
  let failure: { error: unknown } | undefined
  try {
    await waitForRosterDiscovery(
      Promise.race([
        installed.promise,
        discovery.catch((error) => {
          failure = { error }
        }),
      ]),
      signal,
      waitMs,
    )
  } finally {
    unsubscribe?.()
  }
  if (ready()) return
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

/** One deadline and at most one new choice before a request is sent. */
export function firstRosterChoice(
  consumer: RosterConsumer,
  signal?: AbortSignal,
) {
  const deadline = firstRosterClock.now() + firstRosterWaitMs
  let retried = false
  return {
    wait: (realOnly = false) => waitForFirstRoster(consumer, signal, realOnly),
    get retried() {
      return retried
    },
    async retry(retrySignal = signal): Promise<boolean> {
      retrySignal?.throwIfAborted()
      if (retried) return false
      retried = true
      const remaining = deadline - firstRosterClock.now()
      if (remaining <= 0 && !hasListedRoster(consumer)) throw pendingRoster()
      await waitForFirstRoster(consumer, retrySignal, true, remaining)
      return true
    },
  }
}

export type FirstRosterChoice = ReturnType<typeof firstRosterChoice>

/** A selected route disappeared or was disabled before a provider send. */
export function isGoneRoute(error: unknown): boolean {
  if (error instanceof ClaustrumCredentialError)
    return error.code === 'not_found'
  if (error instanceof ClaustrumAuthError) return error.code === 'route-gone'
  return (
    error instanceof Error &&
    'kind' in error &&
    (error.kind === 'route-unavailable' || error.kind === 'route-declined')
  )
}

export async function waitForRosterDiscovery(
  discovery: Promise<unknown>,
  signal?: AbortSignal,
  waitMs = firstRosterWaitMs,
) {
  let cancel: (() => void) | undefined
  let abort: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = firstRosterClock.schedule(() => reject(pendingRoster()), waitMs)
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
