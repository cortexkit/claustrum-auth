import { randomUUID } from 'node:crypto'
import type { ClaustrumConsumer } from '@cortexkit/common-auth/claustrum'
import {
  acquireLimitsRegistry,
  buildRefusal,
  canonicalLimitsPath,
  clearLimitsAfterProbe,
  type HostRetry,
  type IdentityBinding,
  type LimitCandidate,
  type LimitDecision,
  type LimitHost,
  type LimitMark,
  type LimitMarkCause,
  type LimitSignal,
  LimitsEnvelopeConflictError,
  LimitsEnvelopeUnsupportedError,
  type LimitsNamespace,
  type LimitsRegistry,
  markFromSignal,
  sameAccount,
  statusVaultOrder,
} from '@cortexkit/common-auth/limits'
import { createVaultLimitsAdapter } from '@cortexkit/common-auth/limits/vault'
import { isBalanceFailure } from './balance.js'
import { ClaustrumAuthError } from './placement.js'

export interface ReplyFacts {
  account: IdentityBinding['account']
  service: string
  status: number
  headers: Headers
  body?: () => Promise<string>
  now: number
}

/** Provider balance rules stay separate from generic rate-limit header hints. */
export async function limitFromReply(input: ReplyFacts) {
  let balance = false
  if (input.status === 402) {
    let text: string | undefined
    if (input.service === 'openrouter') {
      try {
        text = await input.body?.()
      } catch {}
    }
    balance = isBalanceFailure(input.service, text)
    if (!balance) return undefined
  }
  if (input.status !== 429 && !balance) return undefined
  const raw = input.headers.get('retry-after')
  let retryAfterMs: number | undefined
  if (raw !== null) {
    const seconds = Number(raw)
    if (raw.trim() && Number.isFinite(seconds) && seconds >= 0)
      retryAfterMs = seconds * 1000
    else {
      // Preserve the provider parser's existing Date.parse acceptance rather
      // than narrowing it to the generic classifier's HTTP-date grammar.
      // RFC 9110 dates are always GMT, but the zone-less asctime form
      // ("Thu Jan  1 00:00:18 1970") carries no zone and Date.parse reads
      // it in the machine's local zone. Read only that form as UTC; the
      // RFC 1123 and RFC 850 forms already carry GMT.
      const text = raw.trim()
      const asctime =
        /^[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/
      const date = Date.parse(asctime.test(text) ? `${text} GMT` : raw)
      if (Number.isFinite(date) && date > input.now)
        retryAfterMs = date - input.now
    }
  }
  const signal: LimitSignal = {
    account: input.account,
    status: input.status,
    kind: balance ? 'payment-balance' : 'rate-limit',
    reason: balance ? 'payment-required' : 'rate-limit',
    scope: { kind: 'pool' },
    observedAt: input.now,
    windows: [
      {
        window: 'retry',
        confirmed: false,
        confirmedByReading: false,
        observedAt: input.now,
        provenance: 'http-status',
        ...(retryAfterMs === undefined
          ? {}
          : {
              resetAt: input.now + retryAfterMs,
              resetSource: 'retry-after',
            }),
      },
    ],
    ...(retryAfterMs === undefined
      ? {}
      : { retryAfterMs, retryAfterSource: 'retry-after' }),
  }
  return signal
}

export function limitMarkUntil(
  signal: LimitSignal,
  host: LimitHost,
  now: number,
) {
  return markFromSignal(signal, statusVaultOrder.markers[host], { now })?.until
}

export interface LimitObservation {
  binding: IdentityBinding
  baseRevision: number
  observedAt: number
  rateProbe: boolean
  paymentProbe: boolean
}

export interface AccountLimits {
  marks(): Promise<Map<string, number>>
  candidates(): Promise<LimitCandidate[]>
  beforeDispatch(route: string): Promise<boolean>
  observe(route: string): LimitObservation
  mark(
    observation: LimitObservation,
    mark: LimitMark,
    evidenceAt?: number,
  ): void
  clear(observation: LimitObservation, cause: LimitMarkCause): void
  flush(): Promise<void>
  dispose(): Promise<void>
}

export interface CoreLimits {
  limits?(provider: string): Promise<AccountLimits>
  disposeLimits?(): Promise<void>
}

// Share terminal state across core recreation and separately bundled host entries.
// Disabled stores carry no replacement limit marks.
const disabledKey = Symbol.for('claustrum-auth:disabled-limits')
const disabled = (Reflect.get(globalThis, disabledKey) ?? {
  stores: new Set<string>(),
  loggedDroppedReply: false,
}) as { stores: Set<string>; loggedDroppedReply: boolean }
Reflect.set(globalThis, disabledKey, disabled)
const isEnvelopeError = (error: unknown) =>
  error instanceof LimitsEnvelopeConflictError ||
  error instanceof LimitsEnvelopeUnsupportedError

export async function createAccountLimits(
  options: {
    provider: string
    path: string
    consumer: Pick<ClaustrumConsumer, 'snapshot' | 'routingRows'>
    now?: () => number
    onError?: (error: unknown) => void
  },
  acquire = acquireLimitsRegistry,
  warn: (message: string) => void = console.warn,
): Promise<AccountLimits> {
  const now = options.now ?? Date.now
  const namespace = JSON.stringify([
    'claustrum-auth',
    options.provider,
    // Canonical paths merge aliases. Old resolved-path marks are replaced on
    // the next save; each account may need at most one extra provider response
    // to relearn its rate-limit or balance mark.
    canonicalLimitsPath(options.path),
  ])
  const producerId = randomUUID()
  let adapter: Awaited<ReturnType<typeof createVaultLimitsAdapter>> | undefined
  let hydrated: LimitsNamespace | undefined
  let registry: LimitsRegistry | undefined
  let released: Promise<void> | undefined
  const abandon = () => {
    const previous = registry
    registry = undefined
    if (previous) released = previous.dispose().catch(() => {})
    if (!disabled.stores.has(namespace)) {
      disabled.stores.add(namespace)
      warn('claustrum-auth: limits tracking disabled')
    }
  }
  if (!disabled.stores.has(namespace))
    try {
      adapter = await createVaultLimitsAdapter({
        namespace,
        path: options.path,
        now,
      })
      const persistence = adapter
      registry = await acquire({
        adapter: {
          ...persistence,
          async read(previous) {
            const view = await persistence.read(previous)
            if (view.authoritative) hydrated = view.snapshot
            return view
          },
        },
        isAccessRestrictive: () => false,
        onAbandon: abandon,
        onRejected(command) {
          if (command.producerId === producerId && command.type === 'clear') {
            // A rejected clear did not consume recovery evidence. Let the next
            // accepted view re-arm its probe instead of suppressing recovery.
            seenEvidence.delete(probeKey(command.binding.account))
            consumedHydration = undefined
          }
        },
        clock: {
          now,
          setTimeout(callback, delay) {
            const timer = setTimeout(callback, delay)
            timer.unref?.()
            return timer
          },
          clearTimeout(timer) {
            clearTimeout(timer as ReturnType<typeof setTimeout>)
          },
        },
      })
      if (registry.abandoned || disabled.stores.has(namespace)) abandon()
    } catch (error) {
      if (!isEnvelopeError(error) && !disabled.stores.has(namespace))
        throw error
      abandon()
    }
  // An existing owner can supply the registry without using this adapter.
  // Read its initial recovery evidence once, never once per provider request.
  if (registry && adapter && !hydrated) {
    try {
      const view = await adapter.read()
      if (view.authoritative) hydrated = view.snapshot
    } catch (error) {
      if (isEnvelopeError(error)) {
        // Let the registry see the terminal error before releasing its owner,
        // so disposal cannot flush an incompatible envelope.
        await registry?.reload()
        abandon()
      } else {
        await registry?.dispose().catch(() => {})
        throw error
      }
    }
  }
  // Recovery evidence survives expiry pruning, but never controls eligibility.
  // Remember each mark only once so a consumed clear cannot re-arm itself.
  const rateDeadlines = new Map<string, number>()
  const paymentDeadlines = new Map<string, number>()
  const seenEvidence = new Map<string, string>()
  let consumedHydration: string | undefined
  const probeKey = (account: IdentityBinding['account']) =>
    JSON.stringify([account.namespace, account.accountId, account.incarnation])
  const retainDeadline = (
    key: string,
    cause: LimitMarkCause | undefined,
    until: number,
  ) => {
    rateDeadlines.delete(key)
    paymentDeadlines.delete(key)
    if (cause === 'rate-limit') rateDeadlines.set(key, until)
    if (cause === 'payment-balance') paymentDeadlines.set(key, until)
  }
  const remember = (snapshot: LimitsNamespace) => {
    for (const mark of snapshot.marks) {
      if (mark.key.scope.kind !== 'pool' || mark.key.window !== 'retry')
        continue
      const key = probeKey(mark.key.account)
      for (const entry of mark.entries) {
        if (!Number.isFinite(entry.until)) continue
        // A pending mark can receive a different committed revision on flush.
        // Its original observation still needs only one recovery clear.
        const evidence = JSON.stringify([
          snapshot.generation,
          entry.baseRevision,
          entry.evidenceAt,
          entry.until,
          entry.cause,
        ])
        if (seenEvidence.get(key) === evidence) continue
        seenEvidence.set(key, evidence)
        retainDeadline(key, entry.cause, entry.until)
      }
    }
  }
  const snapshotWithProbeEvidence = () => {
    const snapshot = registry?.snapshot
    if (!snapshot) return undefined
    // The adapter's authoritative load retains expired entries; the registry's
    // public view prunes them. Only consume a load the registry accepted, not a
    // stale read that completed after a newer commit.
    if (
      hydrated &&
      hydrated.namespace === snapshot.namespace &&
      hydrated.generation === snapshot.generation &&
      hydrated.revision === snapshot.revision
    ) {
      const key = JSON.stringify([hydrated.generation, hydrated.revision])
      if (consumedHydration !== key) {
        consumedHydration = key
        remember(hydrated)
      }
    }
    remember(snapshot)
    return snapshot
  }
  const binding = (route: string): IdentityBinding => {
    const row = options.consumer
      .snapshot()
      ?.rows.find((row) => row.routeId === route)
    if (!row) throw new ClaustrumAuthError('route-gone')
    return {
      account: {
        namespace,
        accountId: route,
        incarnation: String(row.addedAt),
      },
      credentialEpoch: String(row.addedAt),
      ...(row.accountIdentity === undefined
        ? {}
        : { identity: row.accountIdentity }),
    }
  }
  const target = { scope: { kind: 'pool' as const }, window: 'retry' }
  const rosterBindings = () =>
    JSON.stringify(
      options.consumer
        .snapshot()
        ?.rows.map((row) => [row.routeId, row.addedAt, row.accountIdentity]) ??
        [],
    )
  let loadedBindings: string | undefined
  const reloadForRoster = async () => {
    if (!registry) return
    let current = rosterBindings()
    if (current === loadedBindings && now() - registry.lastReloadAt < 1000)
      return
    // Discovery can publish accounts after registry hydration, inside its
    // fresh interval. Reload their persisted bindings before admitting them;
    // limit-only roster writes do not change this binding projection.
    do {
      await registry.reload()
      if (!registry) return
      loadedBindings = current
      current = rosterBindings()
    } while (current !== loadedBindings)
  }
  const candidates = async (): Promise<LimitCandidate[]> => {
    await reloadForRoster()
    const snapshot = snapshotWithProbeEvidence()
    return options.consumer.routingRows().map((row) => {
      const current = binding(row.id)
      const blockers = (snapshot?.marks ?? [])
        .filter(
          (mark) =>
            sameAccount(mark.key.account, current.account) &&
            mark.key.scope.kind === 'pool' &&
            mark.key.window === 'retry',
        )
        .flatMap((mark) =>
          mark.entries
            .filter((entry) => entry.until > now())
            .map((entry) => ({
              kind: 'hard' as const,
              until: entry.until,
              cause: entry.cause,
            })),
        )
      return {
        account: current.account,
        admitted: true,
        placementEligible: true,
        ready: blockers.length === 0,
        blockers,
      }
    })
  }
  // Keep the same facade after losing the registry. Returning no limits would
  // activate the hosts' standalone in-memory marks instead of disabling tracking.
  return {
    candidates,
    async marks() {
      const view = await candidates()
      if (registry?.lastFailure) options.onError?.(registry.lastFailure)
      return new Map(
        view
          .filter((row) => !row.ready)
          .map((row) => [
            row.account.accountId,
            Math.max(...row.blockers.map((blocker) => blocker.until ?? 0)),
          ]),
      )
    },
    async beforeDispatch(route) {
      await reloadForRoster()
      const view = await registry?.beforeDispatch(binding(route))
      return !registry || !view?.blocked
    },
    observe(route) {
      snapshotWithProbeEvidence()
      const current = binding(route)
      return {
        ...(registry?.observe(current) ?? {
          binding: current,
          baseRevision: 0,
        }),
        observedAt: now(),
        rateProbe:
          !!registry &&
          (rateDeadlines.get(probeKey(current.account)) ??
            Number.POSITIVE_INFINITY) <= now(),
        paymentProbe:
          !!registry && paymentDeadlines.has(probeKey(current.account)),
      }
    },
    mark(observation, mark, evidenceAt = now()) {
      if (!registry) {
        if (!disabled.loggedDroppedReply) {
          disabled.loggedDroppedReply = true
          warn('claustrum-auth: limit reply dropped; tracking disabled')
        }
        return
      }
      const key = probeKey(observation.binding.account)
      retainDeadline(key, mark.cause, mark.until)
      registry.enqueue({
        ...observation,
        producerId,
        operationId: randomUUID(),
        type: 'mark',
        ...target,
        until: mark.until,
        cause: mark.cause,
        evidenceAt,
        mergeLaw: mark.mergeLaw,
      })
    },
    clear(observation, cause) {
      if (!registry) return
      if (cause === 'rate-limit')
        rateDeadlines.delete(probeKey(observation.binding.account))
      if (cause === 'payment-balance')
        paymentDeadlines.delete(probeKey(observation.binding.account))
      // A fresh process may start after expiry pruned the timer. Publish a
      // recovery fence even when no mark remains in its current view.
      clearLimitsAfterProbe(registry, {
        ...observation,
        producerId,
        operationId: randomUUID(),
        keys: [target],
        evidenceAt: observation.observedAt,
        cause,
      })
    },
    flush: async () => {
      await registry?.flush()
    },
    dispose: async () => {
      await (registry?.dispose() ?? released)
    },
  }
}

const localRefusals = new WeakMap<Response, HostRetry>()
export function localLimitRefusal(
  response: Response,
  hostRetry: HostRetry = 'veto',
) {
  localRefusals.set(response, hostRetry)
  return response
}
export function isLocalLimitRefusal(response: Response) {
  return localRefusals.has(response)
}
export function localLimitRetry(response: Response) {
  return localRefusals.get(response)
}

export function limitRefusal(
  decision: Extract<LimitDecision, { action: 'refuse' }>,
  host: LimitHost,
  now: number,
) {
  if (
    decision.family !== 'claustrum-429' &&
    decision.family !== 'claustrum-402'
  )
    throw new Error('claustrum-auth: unsupported limit refusal family')
  const wire = buildRefusal({ ...decision, family: decision.family, host, now })
  if (wire.kind !== 'http')
    throw new Error('claustrum-auth: unsupported limit refusal')
  return localLimitRefusal(
    new Response(wire.body, { status: wire.status, headers: wire.headers }),
    wire.hostRetry,
  )
}
