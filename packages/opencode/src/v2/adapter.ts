import { randomUUID } from 'node:crypto'
import {
  type AccountLimits,
  BillingAttempt,
  type BillingContinuation,
  type CatalogTrust,
  ClaustrumAuthError,
  checkHandshakeOrigin,
  checkRoutedModelRetired,
  continueRoutedKey,
  firstRosterChoice,
  hasBalanceRule,
  hasBillingAccessor,
  hasVaultRoutingAccessor,
  inspectBalanceResponse,
  isBalanceFailure,
  isCatalogTrustRefusal,
  isGoneRoute,
  isLocalLimitRefusal,
  type LimitObservation,
  limitFromReply,
  localLimitRefusal,
  localLimitRetry,
  observeBillingResponse,
  type ProviderEntry,
  proveBillingExhaustion,
  type RoutedKey,
  redactError,
  redactResponse,
  reportRoutedBackoff,
  reportRoutedBalance,
  retryRosterChoice,
  routedCompletion,
  type ServingConsumer,
  selectRoutedKey,
  servingCallbacks,
  sharedCatalogTrust,
} from '@cortexkit/claustrum-auth-core'
import type {
  ClaustrumScopedAttempt,
  ClaustrumScopedAuthorizeOptions,
} from '@cortexkit/common-auth/claustrum'
import {
  createRequestHistory,
  decideAfterLimit,
  type LimitCandidate,
  markFromSignal,
  type LimitSignal as SharedLimitSignal,
  statusVaultOrder,
  toOpenCode2LimitSignal,
} from '@cortexkit/common-auth/limits'
import {
  type AccountHeadersResult,
  type ChooseAccountResult,
  type EventVerdict,
  type LimitSignal,
  type OpenCode2AuthAdapter,
  placeholderSecret,
  type RequestKind,
} from '@cortexkit/common-auth/opencode2'
import { redactCredentialFrame } from '@cortexkit/common-auth/redaction'
import {
  handshakeOriginText,
  noAccountText,
  servingError,
  vaultOffText,
} from './messages.ts'

// Cap each routing choice even if the host never cancels the hook.
const routingCapacityWaitMs = 10 * 60 * 1000

function startRoutingWaitTimer(ms: number, expire: () => void): () => void {
  const timer = setTimeout(expire, ms)
  timer.unref()
  return () => clearTimeout(timer)
}

/**
 * The attempt's own value. On HTTP, `accountHeaders` cannot read the vault
 * (it is not given the request, so the origin is unknown there);
 * `rewriteRequest` fills the receipt once the origin has been checked. On a
 * WebSocket handshake, `accountHeaders` reads it, but only for a handshake
 * whose origin the plugin's own handshake hook has already checked
 * (`HandshakeState`). The response, the frames and the end of the attempt
 * read it back, so a response is only ever tied to the receipt that this host
 * was served for that very request.
 */
export interface VaultAttempt {
  limits?: AccountLimits
  observation?: LimitObservation
  sentAt?: number
  limit?: SharedLimitSignal
  localRefusal?: 'leave' | 'veto'
  receipt?: ClaustrumScopedAttempt
  /** The member that issued `receipt`, the only one that may report it. */
  consumer?: ServingConsumer
  /** The handshake URL whose origin was checked before `receipt` was read. */
  handshakeURL?: string
  /** A provider status an error frame of this attempt carried. */
  frameStatus?: number
  billing?: BillingAttempt
  billingAttempt?: number
  routed?: RoutedKey
  routingRefusalReported?: boolean
  billingRefusal?: { limit: LimitSignal; continuation?: BillingContinuation }
  firstBillingRefusal?: SavedRefusal
  modelRetiredCheckStarted?: boolean
}

interface SavedRefusal {
  body: ArrayBuffer
  init: ResponseInit
}

/** Identifies a session's socket: the host keeps one per session and kind. */
export const socketKey = (sessionID: string, kind: string) =>
  `${sessionID}\u0000${kind}`

function authorizeOptions(
  kind: RequestKind,
): ClaustrumScopedAuthorizeOptions | undefined {
  // Automatic titles are the only background requests that read a credential.
  // Roster and usage bookkeeping do not read credentials; keep-warm is unsupported.
  return kind === 'title' ? { refreshRetry: false } : undefined
}

/**
 * What the plugin's own WebSocket hooks share with the adapter of one
 * provider. The host runs every handshake hook of a provider in registration
 * order, so the plugin's handshake hook (registered before the installer)
 * checks the origin and leaves the URL here, and `accountHeaders`, which the
 * installer calls next for the same handshake, reads the vault only when it
 * finds one.
 */
export interface HandshakeState {
  /** Owned handshakes whose origin passed, by `socketKey`. */
  readonly pending: Map<string, string>
  /** Secrets served into each socket's handshakes, newest last. */
  readonly served: Map<string, string[]>
}

export function createHandshakeState(): HandshakeState {
  return { pending: new Map(), served: new Map() }
}

// Bounds for the redaction memory: a few handshakes per socket, and the
// sockets of a few hundred sessions.
const servedPerSocket = 4
const servedSockets = 256

function rememberServed(state: HandshakeState, key: string, secret: string) {
  const secrets = (state.served.get(key) ?? []).filter((s) => s !== secret)
  secrets.push(secret)
  state.served.delete(key)
  state.served.set(key, secrets.slice(-servedPerSocket))
  while (state.served.size > servedSockets) {
    const oldest = state.served.keys().next().value
    if (oldest === undefined) break
    state.served.delete(oldest)
  }
}

/** Removes every secret served into this socket from one received frame. */
export function redactFrame(state: HandshakeState, key: string, frame: string) {
  let result = frame
  for (const secret of state.served.get(key) ?? [])
    result = redactCredentialFrame(result, secret)
  return result
}

/**
 * The plugin's own handshake check, run before the installer's: a handshake
 * that carries this provider's placeholder anywhere must go to one of the
 * entry's handshake origins, or it is refused here, before any account is
 * chosen or the vault read. Returns the refusal to throw, or undefined.
 */
export function checkOwnedHandshake(
  state: HandshakeState,
  entry: ProviderEntry,
  provider: string,
  draft: {
    sessionID: string
    kind: string
    url: string
    headers: Record<string, string>
  },
): Error | undefined {
  const key = socketKey(draft.sessionID, draft.kind)
  state.pending.delete(key)
  const placeholder = placeholderSecret(provider)
  if (
    !Object.values(draft.headers).some((value) => value.includes(placeholder))
  )
    return undefined
  try {
    checkHandshakeOrigin(new URL(draft.url), entry)
  } catch {
    return handshakeRefusal(entry, provider)
  }
  state.pending.set(key, draft.url)
  return undefined
}

function handshakeRefusal(entry: ProviderEntry, provider: string) {
  const error = new ClaustrumAuthError('origin-refused')
  error.message = handshakeOriginText(provider, entry.handshakeOrigins ?? [])
  return error
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function frameStatus(event: Record<string, unknown>) {
  for (const value of [
    event.status,
    event.status_code,
    isRecord(event.error) ? event.error.status : undefined,
    isRecord(event.response) && isRecord(event.response.error)
      ? event.response.error.status
      : undefined,
  ])
    if (typeof value === 'number') return value
  return undefined
}

function frameCode(event: Record<string, unknown>) {
  const nested = isRecord(event.error)
    ? event.error
    : isRecord(event.response) && isRecord(event.response.error)
      ? event.response.error
      : undefined
  const code = event.code ?? nested?.code ?? nested?.type
  return typeof code === 'string' ? code : undefined
}

/**
 * Reads one Responses frame of an owned socket: output, the end of the
 * response, and the provider's error frames. A confirmed balance 402 or a 429
 * limits the account; a 401 is reported like an HTTP 401. The error text handed
 * to the installer is fixed: a frame may echo the served key.
 */
export function inspectResponsesFrame(
  data: string,
  attempt: VaultAttempt | undefined,
  service?: string,
): EventVerdict<never> | undefined {
  let event: unknown
  try {
    event = JSON.parse(data)
  } catch {
    return { outputStarted: true }
  }
  if (!isRecord(event)) return { outputStarted: true }
  const type =
    typeof event.type === 'string'
      ? event.type
      : event.error != null
        ? 'error'
        : undefined
  // Only known envelopes are safe to replay. response.output_text.done can
  // publish text without a delta; reasoning, tool calls and unfamiliar
  // frames may likewise have already produced host output.
  if (
    type === 'response.created' ||
    type === 'response.in_progress' ||
    type?.startsWith('codex.')
  )
    return undefined
  if (type === 'response.completed' || type === 'response.incomplete')
    return { done: true, outputStarted: true }
  if (type === 'error' || type === 'response.failed') {
    const status = frameStatus(event)
    if (attempt && status !== undefined) attempt.frameStatus = status
    const code = frameCode(event)
    const limited =
      status !== 402 &&
      (status === 429 || (code !== undefined && /rate.?limit/iu.test(code)))
    return {
      error: 'the provider answered with an error frame',
      ...(status === 402 && isBalanceFailure(service, data)
        ? { limit: { reason: 'payment-required', status } }
        : limited
          ? { limit: { reason: 'rate-limit', status: status ?? 429 } }
          : {}),
    }
  }
  return { outputStarted: true }
}

export interface VaultAdapterOptions {
  entry: ProviderEntry
  /** The provider id on OpenCode 2, which is also its integration id. */
  provider: string
  /**
   * The provider's hub member, once the hub is built; undefined when the
   * host's catalog does not hold the provider.
   */
  consumer: (signal?: AbortSignal) => Promise<ServingConsumer | undefined>
  /**
   * Accounts a balance 402 or 429 marked, with the time the mark ends. Shared with the
   * installation's `limit` listener, which writes it.
   */
  rateLimitMarks: Map<string, number>
  limits?: (signal?: AbortSignal) => Promise<AccountLimits | undefined>
  now?: () => number
  routingWaitTimer?: typeof startRoutingWaitTimer
  /** Errors of the 401 report, which never reach the host. */
  onError?: (error: unknown) => void
  onRefusal?: (code: 'placement-refused' | 'origin-refused') => void
  /**
   * Shared with the plugin's own WebSocket hooks. Without it, every owned
   * handshake is refused before the vault is read.
   */
  handshakes?: HandshakeState
  /** Told each key that goes out in a header other than Authorization. */
  onHeaderKey?: (secret: string) => void
  /**
   * This host's account mode, read fresh, so a refusal for want of an
   * account or a list can say that vault mode is off instead.
   */
  authority?: () => Promise<'host' | 'vault' | 'local' | 'unreadable'>
  /** Test seam; the published entry uses the process's shared check. */
  catalogTrust?: CatalogTrust
}

async function rebuild(request: Request, url: URL, headers: Headers) {
  const body =
    request.body === null ? undefined : await request.clone().arrayBuffer()
  return new Request(url, {
    method: request.method,
    headers,
    body,
    signal: request.signal,
    redirect: request.redirect,
  })
}

type Adapter = OpenCode2AuthAdapter<never, VaultAttempt, ChooseAccountResult>

/**
 * The OpenCode 2 adapter for one served provider. The installer runs it only
 * for owned transports: requests carrying this provider's placeholder in
 * a driver-supported header and nowhere else. The installer and the shared
 * placement check reject misplaced carriers before any vault read.
 */
export function createVaultAdapter(
  options: VaultAdapterOptions,
): Adapter & { dispose(): void } {
  const now = options.now ?? Date.now
  const trust = options.catalogTrust ?? sharedCatalogTrust()
  const localCauses = new Map<
    string,
    { until: number; cause?: 'rate-limit' | 'payment-balance' }
  >()
  const placeholder = placeholderSecret(options.provider)
  let billingAttempts: Map<string, number> | undefined
  let waitForListed = false
  const recordGoneSavedRoute = (fromSaved: boolean, error: unknown) => {
    // The host has already fixed its attempt's account. A later request can
    // choose again from the real list, but this attempt cannot switch keys.
    if (
      fromSaved &&
      (isGoneRoute(error) ||
        (error instanceof ClaustrumAuthError &&
          error.code === 'no-vault-account'))
    )
      waitForListed = true
  }
  const routingChoices = new Map<
    string,
    { routed: RoutedKey; firstBillingRefusal?: SavedRefusal }
  >()
  // The common-auth OpenCode 2 installer passes the exact limit object from
  // the failed HTTP attempt to chooseAccount, after onAttemptEnd. Key the proof
  // by that object so a new request in the same session and kind cannot use it.
  let billingRefusals = new WeakMap<
    LimitSignal,
    {
      key: string
      accountId: string
      modelId: string
      signal?: AbortSignal
      data: VaultAttempt
    }
  >()
  const veto = { hostRetry: 'veto' } as const
  const rememberRoutingChoice = (
    key: string,
    routed: RoutedKey,
    firstBillingRefusal?: SavedRefusal,
  ) => {
    routingChoices.set(key, { routed, firstBillingRefusal })
    if (routingChoices.size > 256) {
      for (const [oldest, choice] of routingChoices) {
        // Keep the routed key's admission metadata until accountHeaders uses
        // the key or common-auth calls dropChoice. Without it a balance refusal
        // could be mistaken for one that permits a fresh ask.
        if (choice.routed.billingContinuationCapable) continue
        routingChoices.delete(oldest)
        break
      }
    }
  }
  const refuse = (error: unknown) => {
    if (
      error instanceof ClaustrumAuthError &&
      (error.code === 'placement-refused' || error.code === 'origin-refused')
    )
      options.onRefusal?.(error.code)
    return servingError(error, options.provider, options.entry)
  }
  const inspectEvent: Adapter['inspectEvent'] = options.entry.handshakeOrigins
    ?.length
    ? ({ transport, data, attempt }) => {
        if (transport !== 'ws') return undefined
        if (attempt.data?.billing) {
          try {
            attempt.data.billing.event(JSON.parse(data))
          } catch {}
        }
        const verdict = inspectResponsesFrame(
          data,
          attempt.data,
          options.entry.service,
        )
        if (verdict?.limit && attempt.data) {
          attempt.data.limit = {
            account: attempt.data.observation?.binding.account ?? {
              namespace: 'claustrum-auth:standalone',
              accountId: attempt.accountId,
              incarnation: 'standalone',
            },
            kind:
              verdict.limit.status === 402 ? 'payment-balance' : 'rate-limit',
            reason: verdict.limit.reason,
            status: verdict.limit.status,
            scope: { kind: 'pool' },
            windows: [],
            observedAt: now(),
          }
        }
        return verdict
      }
    : undefined
  const rewriteWebSocketFrame: Adapter['rewriteWebSocketFrame'] = ({
    attempt,
  }) => {
    const data = attempt?.data
    // A reused socket's handshake can predate the model request. Stop moving
    // the evidence time once a limit reply has already been observed.
    if (data && !data.limit) data.sentAt = now()
    return undefined
  }
  // With vault mode turned off, the hub empties every roster at its next
  // authority read, so any cause found in the roster would be the wrong one.
  // Only a refusal asks for the mode; a served request never does.
  const vaultOff = async () => {
    let mode: string | undefined
    try {
      mode = await options.authority?.()
    } catch {}
    return mode !== undefined && mode !== 'vault' && mode !== 'host'
  }
  const unserved = async (error: unknown) => {
    if (
      error instanceof ClaustrumAuthError &&
      (error.code === 'no-vault-account' ||
        error.code === 'accounts-not-ready' ||
        error.code === 'roster-pending' ||
        error.code === 'roster-unsaved') &&
      (await vaultOff())
    )
      return refuse(new ClaustrumAuthError('vault-mode-off'))
    return refuse(error)
  }
  return {
    providerID: options.provider,
    dispose() {
      routingChoices.clear()
      billingRefusals = new WeakMap()
      billingAttempts?.clear()
    },
    dropChoice(input) {
      const key = socketKey(input.sessionID, input.kind)
      if (routingChoices.get(key)?.routed.routeId === input.accountId)
        routingChoices.delete(key)
    },
    async chooseAccount(input) {
      const { signal } = input
      const key = socketKey(input.sessionID, input.kind)
      const failed = input.rerouteFrom
      const billingRefusal = failed && billingRefusals.get(failed.limit)
      let continuation: BillingContinuation | undefined
      if (billingRefusal) {
        if (
          input.phase !== 'retry' ||
          key !== billingRefusal.key ||
          failed?.accountId !== billingRefusal.accountId ||
          input.modelID !== billingRefusal.modelId
        )
          return veto
        continuation = billingRefusal.data.billingRefusal?.continuation
        // Consume before any await. The same refusal may be delivered twice,
        // or a retry can be dropped after the routing wait begins.
        if (billingRefusal.data.billingRefusal)
          billingRefusal.data.billingRefusal.continuation = undefined
        if (!continuation || billingRefusal.signal?.aborted || signal?.aborted)
          return veto
      }
      signal?.throwIfAborted()
      // A new request was checked by the plugin's transport hooks before this
      // call. The host's retry hook asks here first, so check it too: choosing
      // nothing asks routing nothing and leaves the retry to the host, whose
      // next request the transport hooks then refuse with the fixed text.
      if (trust.enabled && input.phase === 'retry') {
        try {
          await trust.assertTrusted()
        } catch (error) {
          if (isCatalogTrustRefusal(error))
            return billingRefusal ? veto : undefined
          throw error
        }
      }
      if (hasBillingAccessor() && input.hostAttempt !== undefined) {
        billingAttempts ??= new Map()
        billingAttempts.set(
          socketKey(input.sessionID, input.kind),
          input.hostAttempt,
        )
        if (billingAttempts.size > 256) {
          const oldest = billingAttempts.keys().next().value
          if (oldest !== undefined) billingAttempts.delete(oldest)
        }
      }
      // A provider whose driver never sends its key in Authorization is
      // refused the same way for every account, before any vault read.
      if (options.entry.class === 'C' || options.entry.class === 'D')
        throw refuse(new ClaustrumAuthError('placement-refused'))
      if (continuation && billingRefusal) {
        const wait = new AbortController()
        const waitSignal = AbortSignal.any([
          wait.signal,
          ...(signal ? [signal] : []),
          ...(billingRefusal.signal ? [billingRefusal.signal] : []),
        ])
        const cancel = (options.routingWaitTimer ?? startRoutingWaitTimer)(
          routingCapacityWaitMs,
          () => wait.abort(),
        )
        try {
          const consumer = await options.consumer(waitSignal)
          if (!consumer || waitSignal.aborted) return veto
          const excluded = new Set(input.excluded)
          excluded.add(billingRefusal.accountId)
          const routed = await continueRoutedKey(
            consumer,
            options.provider,
            input.modelID,
            input.sessionID,
            excluded,
            continuation,
            waitSignal,
          )
          if (!routed || waitSignal.aborted) return veto
          rememberRoutingChoice(
            key,
            routed,
            billingRefusal.data.firstBillingRefusal,
          )
          return routed.routeId
        } catch {
          // Throwing from this hook leaves OpenCode's retry policy in force.
          // A failed continuation must instead keep the provider's refusal.
          return veto
        } finally {
          cancel()
        }
      }
      const consumer = await options.consumer(signal)
      signal?.throwIfAborted()
      if (!consumer) {
        if (input.phase === 'retry') return undefined
        // The host's catalog doesn't hold this provider, so the vault's list
        // says nothing about it and Thalamus must not ask for a new sign-in.
        throw new Error(
          (await vaultOff())
            ? vaultOffText(options.provider)
            : noAccountText(options.provider),
        )
      }
      const choice = firstRosterChoice(consumer, signal)
      if (input.phase === 'request' || waitForListed)
        try {
          await choice.wait(waitForListed)
        } catch (error) {
          signal?.throwIfAborted()
          throw await unserved(error)
        }
      const limits = await options.limits?.(signal)
      signal?.throwIfAborted()
      const readCandidates = async (): Promise<LimitCandidate[]> =>
        limits
          ? await limits.candidates()
          : consumer.routingRows().map((row) => {
              const until = options.rateLimitMarks.get(row.id)
              const blockers =
                until !== undefined && until > now()
                  ? [
                      {
                        kind: 'hard' as const,
                        until,
                        cause:
                          localCauses.get(row.id)?.until === until
                            ? localCauses.get(row.id)?.cause
                            : undefined,
                      },
                    ]
                  : []
              return {
                account: {
                  namespace: 'claustrum-auth:standalone',
                  accountId: row.id,
                  incarnation: 'standalone',
                },
                admitted: true,
                placementEligible: true,
                ready: blockers.length === 0,
                blockers,
              }
            })
      const localChoice = async () => {
        const fromSaved = consumer.snapshot?.()?.saved === true
        let candidates = await readCandidates()
        if (
          !candidates.length &&
          fromSaved &&
          input.phase === 'request' &&
          (await choice.retry())
        )
          candidates = await readCandidates()
        signal?.throwIfAborted()
        const attempted = candidates.find(
          (row) => row.account.accountId === failed?.accountId,
        )?.account
        const available = candidates.filter(
          (row) => row.account.accountId !== failed?.accountId,
        )
        const selected =
          available.find((row) => row.ready) ??
          (input.phase === 'request' ? available[0] : undefined)
        return { candidates, attempted, selected }
      }
      let local: Awaited<ReturnType<typeof localChoice>>
      const routingWait = hasVaultRoutingAccessor()
        ? new AbortController()
        : undefined
      const routingSignal =
        routingWait && signal
          ? AbortSignal.any([routingWait.signal, signal])
          : (routingWait?.signal ?? signal)
      const cancelRoutingWait = routingWait
        ? (options.routingWaitTimer ?? startRoutingWaitTimer)(
            routingCapacityWaitMs,
            () =>
              routingWait.abort(new ClaustrumAuthError('routing-no-answer')),
          )
        : undefined
      try {
        const excluded = new Set(input.excluded ?? [])
        if (failed) excluded.add(failed.accountId)
        for (;;) {
          local = await localChoice()
          if (!local.candidates.length) {
            if (input.phase === 'retry') return undefined
            throw new ClaustrumAuthError('no-vault-account')
          }
          const routed = await selectRoutedKey(
            consumer,
            options.provider,
            input.modelID,
            input.sessionID,
            excluded,
            local.selected?.account.accountId,
            routingSignal,
            input.kind === 'primary' ? 'main' : undefined,
            input.phase === 'request' ? choice : undefined,
          )
          signal?.throwIfAborted()
          if (routed === retryRosterChoice) continue
          if (!routed) break
          rememberRoutingChoice(key, routed)
          return routed.routeId
        }
      } catch (error) {
        signal?.throwIfAborted()
        throw await unserved(error)
      } finally {
        cancelRoutingWait?.()
      }
      const { candidates, attempted, selected } = local
      const decision = decideAfterLimit(
        {
          phase: input.phase === 'request' ? 'pre-send' : 'after-limit',
          host: 'opencode2',
          hostPhase: input.phase,
          now: now(),
          clockNow: now(),
          sessionId: input.sessionID,
          requestScope: { kind: 'pool' },
          // OC2 owns the retry sequence and supplies no turn token here. The
          // preset leaves terminal history to that host, rather than combining
          // separate turns that happen to share a session and request kind.
          history: createRequestHistory({
            requestId: randomUUID(),
            originalUrl: '',
            clockNow: now(),
          }),
          attempted,
          signal:
            failed && attempted
              ? {
                  account: attempted,
                  kind:
                    failed.limit.status === 402
                      ? 'payment-balance'
                      : 'rate-limit',
                  reason: failed.limit.reason,
                  status: failed.limit.status,
                  retryAfterMs: failed.limit.retryAfterMs,
                  scope: { kind: 'pool' },
                  windows: [],
                  observedAt: now(),
                }
              : undefined,
          delivery: { owned: true, attributable: true, replayable: true },
          candidates,
          selection: selected
            ? { account: selected.account, pin: 'preserve' }
            : undefined,
        },
        statusVaultOrder,
      )
      if (decision.action === 'reroute' || decision.action === 'retain')
        return decision.account.accountId
      if (decision.hostRetry === 'veto') return { hostRetry: 'veto' }
      return undefined
    },
    async accountHeaders({
      sessionID,
      kind,
      modelID,
      accountId,
      signal,
    }): Promise<AccountHeadersResult<VaultAttempt>> {
      // HTTP: the vault is read in `rewriteRequest`, after the origin check.
      // A handshake gives the adapter no async step after its URL is known,
      // so the plugin's handshake hook checked the origin before this call
      // and left the URL here; only then is the vault read now.
      const key = socketKey(sessionID, kind)
      const choice = routingChoices.get(key)
      routingChoices.delete(key)
      const routed =
        choice?.routed.routeId === accountId ? choice.routed : undefined
      const hostAttempt = billingAttempts?.get(key)
      billingAttempts?.delete(key)
      const url = options.handshakes?.pending.get(key)
      if (url === undefined)
        return {
          headers: {},
          attempt: {
            billingAttempt: hostAttempt,
            routed,
            firstBillingRefusal: routed
              ? choice?.firstBillingRefusal
              : undefined,
          } satisfies VaultAttempt,
        }
      options.handshakes?.pending.delete(key)
      // The handshake URL has no account segment the plugin could fill.
      if (options.entry.class !== 'A')
        throw refuse(new ClaustrumAuthError('placement-refused'))
      // Routing can hold a request for minutes after the first check, so
      // check again before the vault is read.
      if (trust.enabled) await trust.assertTrusted()
      const consumer = await options.consumer(signal)
      signal?.throwIfAborted()
      if (!consumer) throw new Error(noAccountText(options.provider))
      const limits = await options.limits?.(signal)
      signal?.throwIfAborted()
      const fromSaved = consumer.snapshot?.()?.saved === true
      let observation: LimitObservation | undefined
      let receipt: ClaustrumScopedAttempt
      try {
        if (!routed && limits && !(await limits.beforeDispatch(accountId)))
          throw new ClaustrumAuthError('accounts-not-ready')
        signal?.throwIfAborted()
        observation = limits?.observe(accountId)
        receipt = await consumer.authorize(
          accountId,
          signal,
          authorizeOptions(kind),
        )
        signal?.throwIfAborted()
        if (routed && receipt.credentialId !== routed.credentialId)
          throw new ClaustrumAuthError('routing-no-answer')
      } catch (error) {
        recordGoneSavedRoute(fromSaved, error)
        throw await unserved(error)
      }
      if (options.handshakes)
        rememberServed(options.handshakes, key, receipt.accessToken)
      return {
        headers: { authorization: `Bearer ${receipt.accessToken}` },
        attempt: {
          receipt,
          routed,
          consumer,
          handshakeURL: url,
          limits,
          observation,
          ...(hasBillingAccessor()
            ? {
                billing: new BillingAttempt(
                  options.entry,
                  options.provider,
                  sessionID,
                  kind,
                  modelID,
                  receipt,
                  hostAttempt,
                ),
              }
            : {}),
        } satisfies VaultAttempt,
      }
    },
    rewriteHandshakeURL({ url, attempt }) {
      // Runs before the account headers enter the handshake. The URL must be
      // the one whose origin was checked before the vault was read; anything
      // else (no check ran, or a hook in between moved the URL) is refused,
      // so the served key is never written into this handshake.
      const data = attempt.data
      let allowed = data?.receipt !== undefined && data.handshakeURL === url
      if (allowed) {
        try {
          checkHandshakeOrigin(new URL(url), options.entry)
        } catch {
          allowed = false
        }
      }
      if (!allowed) {
        options.onRefusal?.('origin-refused')
        throw handshakeRefusal(options.entry, options.provider)
      }
      if (data) data.sentAt = now()
      return undefined
    },
    async rewriteRequest({
      request,
      accountId,
      attempt,
      signal = request.signal,
    }) {
      const holder = attempt.data
      // Routing can hold a request for minutes after the first check, so
      // check again before the vault is read.
      if (trust.enabled) await trust.assertTrusted()
      const consumer = await options.consumer(signal)
      if (!consumer) throw new Error(noAccountText(options.provider))
      const fromSaved = consumer.snapshot?.()?.saved === true
      // Only the chosen account may serve this attempt, so routing inside the
      // shared callbacks sees that one row and no marks.
      const callbacks = servingCallbacks(
        {
          entry: options.entry,
          placeholder,
          consumer: {
            routingRows: () =>
              consumer.routingRows().filter((row) => row.id === accountId),
            authorize: (route, signal) =>
              consumer.authorize(route, signal, authorizeOptions(attempt.kind)),
            send: (...args) => consumer.send(...args),
            reportFailure: (...args) => consumer.reportFailure(...args),
          },
          now,
          limits: async () => options.limits?.(signal),
        },
        holder?.routed !== undefined,
      )
      // In order: placement and origin (no vault read), authorize, the
      // class-B account rewrite from the served receipt, then key placement.
      let served: Awaited<ReturnType<typeof callbacks.request>>
      try {
        served = await callbacks.request(
          new URL(request.url),
          new Headers(request.headers),
          signal,
        )
        signal.throwIfAborted()
      } catch (error) {
        recordGoneSavedRoute(fromSaved, error)
        throw await unserved(error)
      }
      if (!served) return undefined
      if (
        holder?.routed &&
        served.receipt.credentialId !== holder.routed.credentialId
      )
        throw refuse(new ClaustrumAuthError('routing-no-answer'))
      if (holder) {
        holder.receipt = served.receipt
        holder.consumer = consumer
        holder.limits = served.limits
        holder.observation = served.observation
        if (hasBillingAccessor())
          holder.billing = new BillingAttempt(
            options.entry,
            options.provider,
            attempt.sessionID,
            attempt.kind,
            attempt.modelID,
            served.receipt,
            holder.billingAttempt,
          )
      }
      if (served.placed !== 'bearer')
        options.onHeaderKey?.(served.receipt.accessToken)
      try {
        // Dedicated header requests are sent directly by the HTTP hook. They
        // keep the host's body stream and abort signal instead of buffering.
        const outgoing =
          served.placed !== 'bearer' && served.url.href === request.url
            ? new Request(request, { headers: served.headers })
            : await rebuild(request, served.url, served.headers)
        // Record the start before the host or dedicated-header hook can send.
        // Thalamus clears a limit only if the successful request started
        // after the limit was observed.
        if (holder) holder.sentAt = now()
        return outgoing
      } catch (error) {
        throw redactError(error, [served.receipt.accessToken])
      }
    },
    answeredBy({ response, attempt }) {
      // The installer wraps response streams before rewriteResponse. Capture
      // our in-memory refusal identity first; provider text cannot forge it.
      const data = attempt.data
      if (data && isLocalLimitRefusal(response))
        data.localRefusal = localLimitRetry(response)
      else if (data?.receipt && !data.modelRetiredCheckStarted)
        data.modelRetiredCheckStarted = checkRoutedModelRetired(
          data.routed,
          attempt.sessionID,
          options.provider,
          attempt.modelID,
          response,
        )
      return undefined
    },
    async rewriteResponse({ response, attempt }) {
      const data = attempt.data
      const secret = data?.receipt?.accessToken
      if (!secret) return undefined
      const rewritten = observeBillingResponse(
        data.billing,
        await redactResponse(response, [secret]),
        routedCompletion(data.routed, attempt.sessionID, data.sentAt, response),
        { billAtTerminal: true },
      )
      if (data.billingRefusal?.continuation) {
        // OpenCode's retry hook can veto a retry but cannot replace its error.
        // When another key in the same admission also proves it has no credit,
        // bill its actual response but keep the first refusal readable.
        const body = await rewritten.arrayBuffer()
        data.firstBillingRefusal ??= {
          body,
          init: {
            status: rewritten.status,
            statusText: rewritten.statusText,
            headers: rewritten.headers,
          },
        }
        return new Response(
          data.firstBillingRefusal.body,
          data.firstBillingRefusal.init,
        )
      }
      return isLocalLimitRefusal(response)
        ? localLimitRefusal(rewritten, localLimitRetry(response))
        : rewritten
    },
    responseRetry({ response, attempt }) {
      if (
        attempt.data?.billingRefusal &&
        !attempt.data.billingRefusal.continuation
      )
        return 'veto'
      return attempt.data?.localRefusal ?? localLimitRetry(response)
    },
    async limitFromResponse({ status, headers, body, attempt, signal }) {
      const data = attempt.data
      if (data?.localRefusal) return undefined
      if (data?.billingRefusal) return data.billingRefusal.limit
      const observedAtMs = now()
      const balance =
        data?.routed && status === 402 && hasBalanceRule(options.entry.service)
          ? await inspectBalanceResponse(
              options.entry.service,
              status,
              body,
              data.routed.billingContinuationCapable ? data.billing : undefined,
              signal,
            )
          : undefined
      const parsed = await limitFromReply({
        account: data?.observation?.binding.account ?? {
          namespace: 'claustrum-auth:standalone',
          accountId: attempt.accountId,
          incarnation: 'standalone',
        },
        service: options.entry.service,
        status,
        headers,
        body: balance ? async () => balance.text ?? '' : body,
        now: observedAtMs,
      })
      const limit = parsed ? toOpenCode2LimitSignal(parsed) : undefined
      if (parsed && data) data.limit = parsed
      if (data?.routed && !data.routingRefusalReported) {
        data.routingRefusalReported = true
        const continuation = proveBillingExhaustion(
          data.routed,
          attempt.kind === 'primary' ? 'main' : undefined,
          data.sentAt,
          observedAtMs,
          status,
          balance?.providerCode,
          data.billing?.attemptId,
        )
        if (
          limit &&
          parsed?.kind === 'payment-balance' &&
          data.routed.billingContinuationCapable
        ) {
          data.billingRefusal = { limit, continuation }
          billingRefusals.set(limit, {
            key: socketKey(attempt.sessionID, attempt.kind),
            accountId: attempt.accountId,
            modelId: attempt.modelID,
            signal,
            data,
          })
        }
        if (status === 429)
          reportRoutedBackoff(
            data.routed,
            attempt.sessionID,
            data.sentAt,
            headers,
            observedAtMs,
          )
        else if (!continuation)
          reportRoutedBalance(
            data.routed,
            attempt.sessionID,
            data.sentAt,
            options.entry.service,
            status,
            balance?.text,
            balance?.providerCode,
          )
      }
      return limit
    },
    // Frames of an owned socket; HTTP streams keep the installer's default
    // (nothing read from their events), as before WebSocket was served.
    ...(inspectEvent ? { inspectEvent, rewriteWebSocketFrame } : {}),
    async onAttemptEnd(attempt, outcome) {
      const data = attempt.data
      if (attempt.transport === 'ws' || outcome.status === undefined)
        data?.billing?.end(
          outcome.outputStarted,
          outcome.error === undefined,
          outcome.status ?? data.frameStatus,
        )
      const parsed = data?.limit
      const mark = markFromSignal(parsed, statusVaultOrder.markers.opencode2, {
        now: now(),
      })
      if (mark) {
        if (data?.limits && data.observation) {
          if (data.sentAt !== undefined)
            data.limits.mark(data.observation, mark, data.sentAt)
        } else {
          options.rateLimitMarks.set(attempt.accountId, mark.until)
          localCauses.set(attempt.accountId, mark)
        }
      }
      if (
        data?.limits &&
        data.observation &&
        !parsed &&
        ((outcome.status !== undefined &&
          outcome.status >= 200 &&
          outcome.status < 300) ||
          outcome.status === 402 ||
          (attempt.transport === 'ws' && outcome.error === undefined))
      ) {
        if (
          hasBalanceRule(options.entry.service) &&
          data.observation.paymentProbe
        )
          data.limits.clear(data.observation, 'payment-balance')
        if (data.observation.rateProbe)
          data.limits.clear(data.observation, 'rate-limit')
      }
      // Only the receipt this attempt was served can be reported, never a
      // row of another provider or plugin. Custody drops a kept receipt's
      // 401 without reporting it, since the vault is unreachable then. On a
      // socket the 401 arrives in an error frame, not as a status.
      const receipt = attempt.data?.receipt
      const consumer = attempt.data?.consumer
      const status = outcome.status ?? attempt.data?.frameStatus
      if (status !== 401 || !receipt || !consumer) return
      try {
        await consumer.reportFailure(receipt, 401, 'direct')
      } catch (error) {
        options.onError?.(redactError(error, [receipt.accessToken]))
      }
    },
  }
}
