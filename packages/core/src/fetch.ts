import { randomUUID } from 'node:crypto'
import type { ClaustrumScopedAttempt } from '@cortexkit/common-auth/claustrum'
import {
  createRequestHistory,
  decideAfterLimit,
  type LimitCandidate,
  type LimitMark,
  markFromSignal,
  statusVaultOrder,
} from '@cortexkit/common-auth/limits'
import { hasBalanceRule } from './balance.js'
import {
  type BillingAttempt,
  inspectBalanceResponse,
  observeBillingResponse,
} from './billing.js'
import { type CatalogTrust, sharedCatalogTrust } from './catalog-trust.js'
import { certificateRefusal } from './certificates.js'
import {
  firstRosterChoice,
  isGoneRoute,
  rosterChoiceUsed,
} from './first-roster.js'
import { type AccountLimits, limitFromReply, limitRefusal } from './limits.js'
import {
  ClaustrumAuthError,
  checkApi,
  checkOrigin,
  checkPlacement,
  originKey,
  redactError,
  redactResponse,
} from './placement.js'
import {
  type BillingContinuation,
  checkRoutedModelRetired,
  continueRoutedKey,
  proveBillingExhaustion,
  reportRoutedBackoff,
  reportRoutedBalance,
  retryRosterChoice,
  routedCompletion,
  selectRoutedKey,
} from './routing.js'
import { placeReceipt, type ServingOptions } from './serving.js'

export const maxBodyBytes = 64 * 1024 * 1024
export type CoreFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>
export interface FetchOptions extends ServingOptions {
  host?: 'opencode1' | 'pi'
  fetch: CoreFetch
  // The host supplies its own effective-key resolution, including environment
  // case rules and config precedence. The check is repeated on every request.
  effectiveCredential?: () => boolean | Promise<boolean>
  billing?: (receipt: ClaustrumScopedAttempt) => BillingAttempt | undefined
  routing?: {
    sessionId: string | undefined
    provider: string
    modelId: string
    step?: 'main'
  }
  // Tests pass their own; every host serves with the process's shared check.
  catalogTrust?: CatalogTrust
}

async function bufferBody(request: Request): Promise<Uint8Array | undefined> {
  if (!request.body) return undefined
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  const abort = () => {
    void reader.cancel().catch(() => {})
  }
  request.signal.addEventListener('abort', abort, { once: true })
  try {
    for (;;) {
      request.signal.throwIfAborted()
      const { value, done } = await reader.read()
      request.signal.throwIfAborted()
      if (done) break
      length += value.byteLength
      if (length > maxBodyBytes) {
        await reader.cancel().catch(() => {})
        throw new ClaustrumAuthError('body-too-large')
      }
      chunks.push(value)
    }
  } finally {
    request.signal.removeEventListener('abort', abort)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

export function createFetch(options: FetchOptions): CoreFetch {
  const now = options.now ?? Date.now
  const host = options.host ?? 'opencode1'
  const rateLimitMarks = options.rateLimitMarks ?? new Map<string, number>()
  const localMarks = new Map<string, LimitMark>()
  const trust = options.catalogTrust ?? sharedCatalogTrust()
  return async (input, init) => {
    // Before everything else, and for requests with the user's own key too: a
    // blocked request asks routing nothing and reads no credential.
    if (trust.enabled) await trust.assertTrusted()
    const url = new URL(input instanceof Request ? input.url : input)
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    )
    const placed = checkPlacement(
      url,
      headers,
      options.placeholder,
      options.entry,
    )
    if (placed === 'foreign') return options.fetch(input, init)
    if (await options.effectiveCredential?.())
      throw new ClaustrumAuthError('credential-shadowed')
    const request = new Request(input, init)
    const signal = request.signal
    signal.throwIfAborted()
    // Read the body before anything else touches it. Under the Fetch standard
    // (Node's undici) `new Request(request, { body: null })` takes the body
    // over instead of dropping it, so no request is derived from this one.
    const body = await bufferBody(request)
    const choice = firstRosterChoice(options.consumer, signal)
    await choice.wait()
    const limits = options.limits ? await options.limits() : undefined
    const template = {
      method: request.method,
      credentials: request.credentials,
      cache: request.cache,
    }
    const tried = new Set<string>()
    let routedAttempt = false
    let firstBillingRefusal: Response | undefined
    const rejected = new Set<string>()
    const gone = new Set<string>()
    let hasSent = false
    const recoverRoute = async (
      error: unknown,
      route: string,
      fromSaved: boolean,
    ) => {
      if (
        hasSent ||
        !fromSaved ||
        !isGoneRoute(error) ||
        !(await choice.retry())
      )
        return false
      gone.add(route)
      return true
    }
    const secrets: string[] = []
    let redirectBilling:
      | { receipt: ClaustrumScopedAttempt; status: number }
      | undefined
    let pending:
      | {
          response: Response
          account: LimitCandidate['account']
          parsed: Awaited<ReturnType<typeof limitFromReply>>
          continuation?: BillingContinuation
        }
      | undefined
    let history = createRequestHistory({
      requestId: randomUUID(),
      originalUrl: url.href,
      clockNow: now(),
    })
    const candidates = async (): Promise<LimitCandidate[]> => {
      const rows = limits
        ? await limits.candidates()
        : options.consumer.routingRows().map((row) => {
            const until = rateLimitMarks.get(row.id)
            const blockers =
              until !== undefined && until > now()
                ? [
                    {
                      kind: 'hard' as const,
                      until,
                      cause:
                        localMarks.get(row.id)?.until === until
                          ? localMarks.get(row.id)?.cause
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
      return rows
        .filter((row) => !gone.has(row.account.accountId))
        .map((row) => ({
          ...row,
          admitted: row.admitted && !rejected.has(row.account.accountId),
          placementEligible:
            row.placementEligible && !tried.has(row.account.accountId),
        }))
    }
    const decide = (
      phase: 'pre-send' | 'after-limit',
      rows: LimitCandidate[],
      status?: number,
      attempted?: LimitCandidate['account'],
      parsed?: Awaited<ReturnType<typeof limitFromReply>>,
    ) => {
      const next = rows.find(
        (row) => row.admitted && row.ready && row.placementEligible,
      )
      const decision = decideAfterLimit(
        {
          phase,
          host,
          now: now(),
          clockNow: now(),
          sessionId: history.requestId,
          requestScope: { kind: 'pool' },
          history,
          attempted,
          signal: parsed,
          status,
          delivery: { owned: true, attributable: true, replayable: true },
          candidates: rows,
          selection: next
            ? { account: next.account, pin: 'preserve' }
            : undefined,
        },
        statusVaultOrder,
      )
      history = decision.history
      return decision
    }
    try {
      selection: for (;;) {
        signal.throwIfAborted()
        if (routedAttempt && pending && !pending.parsed)
          return await redactResponse(pending.response, secrets)
        const fromSaved = options.consumer.snapshot?.()?.saved === true
        const rows = await candidates()
        if (!hasSent && fromSaved && !rows.length && (await choice.retry()))
          continue
        const ownDecision = pending
          ? decide(
              'after-limit',
              rows,
              pending.response.status,
              pending.account,
              pending.parsed,
            )
          : decide('pre-send', rows)
        const continuation = pending?.continuation
        if (ownDecision.action === 'pass' && pending && !continuation)
          return await redactResponse(pending.response, secrets)
        const nextRoute =
          ownDecision.action === 'reroute'
            ? ownDecision.account.accountId
            : rows.find((row) => row.admitted && row.placementEligible)?.account
                .accountId
        // Refuse before asking routing, which could only answer that none of
        // zero candidates can serve and would hide why there are none.
        if (!pending && !rows.some((row) => row.admitted))
          throw new ClaustrumAuthError(
            rows.some((row) => rejected.has(row.account.accountId))
              ? 'accounts-not-ready'
              : 'no-vault-account',
          )
        // Another account's turn is a new model request, so it is checked
        // before routing is asked for that account.
        if (pending && trust.enabled) await trust.assertTrusted()
        const excluded = new Set([...tried, ...rejected, ...gone])
        const routing = options.routing
        const routed = continuation
          ? routing?.sessionId
            ? await continueRoutedKey(
                options.consumer,
                routing.provider,
                routing.modelId,
                routing.sessionId,
                excluded,
                continuation,
                signal,
              )
            : undefined
          : await selectRoutedKey(
              options.consumer,
              routing?.provider ?? options.entry.service,
              routing?.modelId ?? '',
              routing?.sessionId,
              excluded,
              nextRoute,
              signal,
              routing?.step,
              hasSent ? undefined : choice,
            )
        if (routed === retryRosterChoice) continue
        if (pending?.continuation && !routed) {
          const refusal = firstBillingRefusal ?? pending.response
          if (pending.response !== refusal)
            await pending.response.body?.cancel().catch(() => {})
          return await redactResponse(refusal, secrets)
        }
        routedAttempt = routed !== undefined
        const routedId = routed?.routeId
        // Keep a failed provider response readable until a replacement send
        // is committed, so a vault roster reload cannot turn a retry into a
        // fresh-request refusal instead of returning the provider's response.
        const initial = routed
          ? {
              action: 'reroute' as const,
              account: rows.find((row) => row.account.accountId === routedId)
                ?.account ?? {
                namespace: 'claustrum-auth:routing',
                accountId: routed.routeId,
                incarnation: 'routing',
              },
            }
          : ownDecision
        if (initial.action === 'pass' && pending)
          return await redactResponse(pending.response, secrets)
        if (initial.action === 'refuse') {
          await pending?.response.body?.cancel().catch(() => {})
          return limitRefusal(initial, host, now())
        }
        if (initial.action !== 'reroute')
          throw new Error('claustrum-auth: unsupported limit action')
        const route = initial.account.accountId
        let observation: ReturnType<AccountLimits['observe']> | undefined
        try {
          if (!routed && limits && !(await limits.beforeDispatch(route))) {
            rejected.add(route)
            continue
          }
          if (
            fromSaved &&
            !options.consumer.routingRows().some((row) => row.id === route)
          )
            throw new ClaustrumAuthError('route-gone')
          if (
            !routed &&
            limits &&
            !(await candidates()).find((row) => row.account.accountId === route)
              ?.ready
          )
            continue
          observation = limits?.observe(route)
        } catch (error) {
          if (await recoverRoute(error, route, fromSaved)) continue
          throw error
        }
        if (pending?.response !== firstBillingRefusal)
          await pending?.response.body?.cancel().catch(() => {})
        pending = undefined
        tried.add(route)
        const previousMark = rateLimitMarks.get(route)
        let target = url
        let method = template.method
        let bytes = body
        let response: Response
        let sentAt: number | undefined
        let balance:
          | {
              observedAtMs: number
              attemptId?: string
              text?: string
              providerCode?: string
            }
          | undefined
        let redirects = 0
        for (;;) {
          signal.throwIfAborted()
          checkOrigin(target, options.entry)
          const dispatch = async (
            receipt: ClaustrumScopedAttempt,
            dispatchSignal?: AbortSignal,
          ) => {
            if (routed && receipt.credentialId !== routed.credentialId)
              throw new ClaustrumAuthError('routing-no-answer')
            secrets.push(receipt.accessToken)
            const draft = placeReceipt(
              target,
              headers,
              options.entry,
              receipt,
              placed,
            )
            const dispatchHeaders = new Headers(draft.headers)
            if (!bytes) {
              dispatchHeaders.delete('content-length')
              if (method !== template.method)
                dispatchHeaders.delete('content-type')
            }
            const outbound = new Request(draft.url, {
              method,
              headers: dispatchHeaders,
              body: bytes ? new Uint8Array(bytes) : undefined,
              signal: dispatchSignal ?? signal,
              redirect: 'manual',
              credentials: template.credentials,
              cache: template.cache,
            })
            // A 401 or a redirect sends again from here, and routing can hold
            // a request for minutes, so the last word is right before the send.
            if (trust.enabled) await trust.assertTrusted()
            let billing: BillingAttempt | undefined
            try {
              const startedAtMs = now()
              sentAt = startedAtMs
              hasSent = true
              const reply = await options.fetch(outbound)
              if (
                options.billing &&
                [301, 302, 303, 307, 308].includes(reply.status) &&
                reply.headers.has('location')
              ) {
                // A followed redirect is a routing hop, not a billable model
                // call. Wait until the redirect checks decide to return it.
                redirectBilling = { receipt, status: reply.status }
                return reply
              }
              billing = options.billing?.(receipt)
              if (
                routed &&
                reply.status === 402 &&
                hasBalanceRule(options.entry.service)
              ) {
                const observedAtMs = now()
                const refusalBill = routed.billingContinuationCapable
                  ? billing
                  : undefined
                balance = {
                  observedAtMs,
                  attemptId: refusalBill?.attemptId,
                  ...(await inspectBalanceResponse(
                    options.entry.service,
                    reply.status,
                    () => reply.clone().text(),
                    refusalBill,
                    outbound.signal,
                  )),
                }
                if (outbound.signal.aborted) {
                  void reply.body?.cancel().catch(() => {})
                  outbound.signal.throwIfAborted()
                }
                if (refusalBill) return reply
              }
              return observeBillingResponse(
                billing,
                reply,
                routedCompletion(
                  routed,
                  options.routing?.sessionId,
                  startedAtMs,
                  reply,
                ),
              )
            } catch (error) {
              const failedBilling = billing ?? options.billing?.(receipt)
              failedBilling?.end(false, false)
              // Every key would fail the same way, so this ends the request.
              throw (
                certificateRefusal(error, host === 'pi' ? 'Pi' : 'OpenCode') ??
                error
              )
            }
          }
          try {
            response = await options.consumer.send(route, dispatch, {
              site: 'claustrum-auth',
              signal,
            })
          } catch (error) {
            if (await recoverRoute(error, route, fromSaved)) continue selection
            throw error
          }
          signal.throwIfAborted()
          // Anthropic's dedicated key header must not travel on a redirect.
          if (placed === 'x-api-key') break
          const location = response.headers.get('location')
          if (![301, 302, 303, 307, 308].includes(response.status) || !location)
            break
          const next = new URL(location, target)
          if (originKey(next) !== originKey(target)) break
          // Never turn a provider's echo of a bearer into a URL credential.
          if (
            secrets.some(
              (secret) =>
                next.href.includes(secret) ||
                next.href.includes(encodeURIComponent(secret)),
            )
          )
            break
          checkOrigin(next, options.entry)
          // A redirect to another API of the same origin is returned to the
          // host, never followed with the key.
          try {
            checkApi(next, options.entry, placed)
          } catch {
            break
          }
          if (redirects++ >= 5) {
            await response.body?.cancel().catch(() => {})
            throw new ClaustrumAuthError('redirect-limit')
          }
          redirectBilling = undefined
          await response.body?.cancel().catch(() => {})
          if (
            (response.status === 303 && method !== 'HEAD') ||
            ([301, 302].includes(response.status) && method === 'POST')
          ) {
            method = 'GET'
            bytes = undefined
          }
          target = next
        }
        if (redirectBilling) {
          const billing = options.billing?.(redirectBilling.receipt)
          redirectBilling = undefined
          response = observeBillingResponse(billing, response)
        }
        const account = observation?.binding.account ?? {
          ...initial.account,
          accountId: route,
        }
        const observedAt = balance?.observedAtMs ?? now()
        if (options.routing)
          checkRoutedModelRetired(
            routed,
            options.routing.sessionId,
            options.routing.provider,
            options.routing.modelId,
            response,
          )
        if (response.status === 429)
          reportRoutedBackoff(
            routed,
            options.routing?.sessionId,
            sentAt,
            response.headers,
            observedAt,
          )
        const parsed = await limitFromReply({
          account,
          service: options.entry.service,
          status: response.status,
          headers: response.headers,
          body: () =>
            balance
              ? Promise.resolve(balance.text ?? '')
              : response.clone().text(),
          now: observedAt,
        })
        const balance402 = parsed?.kind === 'payment-balance'
        const nextContinuation = proveBillingExhaustion(
          routed,
          routing?.step,
          sentAt,
          observedAt,
          response.status,
          balance?.providerCode,
          balance?.attemptId,
        )
        if (!nextContinuation)
          reportRoutedBalance(
            routed,
            routing?.sessionId,
            sentAt,
            options.entry.service,
            response.status,
            balance?.text,
            balance?.providerCode,
          )
        if (response.ok || (response.status === 402 && !balance402)) {
          if (limits && observation) {
            if (
              hasBalanceRule(options.entry.service) &&
              observation.paymentProbe
            )
              limits.clear(observation, 'payment-balance')
            if (observation.rateProbe) limits.clear(observation, 'rate-limit')
          } else if (
            previousMark !== undefined &&
            previousMark <= now() &&
            rateLimitMarks.get(route) === previousMark
          )
            rateLimitMarks.delete(route)
        }
        signal.throwIfAborted()
        const mark = markFromSignal(parsed, statusVaultOrder.markers[host], {
          now: now(),
        })
        if (mark) {
          if (limits && observation) {
            // A reply that arrives after recovery can still describe a pre-clear send.
            if (sentAt !== undefined) limits.mark(observation, mark, sentAt)
          } else {
            rateLimitMarks.set(route, mark.until)
            localMarks.set(route, mark)
          }
        }
        if (nextContinuation) firstBillingRefusal ??= response
        else {
          await firstBillingRefusal?.body?.cancel().catch(() => {})
          firstBillingRefusal = undefined
          if (balance402 && routed?.billingContinuationCapable)
            return await redactResponse(response, secrets)
        }
        pending = {
          response,
          account,
          parsed,
          continuation: nextContinuation,
        }
      }
    } catch (error) {
      if (redirectBilling)
        options
          .billing?.(redirectBilling.receipt)
          ?.end(false, false, redirectBilling.status)
      await pending?.response.body?.cancel().catch(() => {})
      if (firstBillingRefusal !== pending?.response)
        await firstBillingRefusal?.body?.cancel().catch(() => {})
      const refusal = redactError(error, secrets)
      if (choice.retried && refusal.cause === undefined)
        refusal.cause = rosterChoiceUsed
      throw refusal
    }
  }
}
