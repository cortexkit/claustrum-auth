import type {
  ClaustrumConsumer,
  ClaustrumScopedAttempt,
} from '@cortexkit/common-auth/claustrum'
import { routeOrdered } from '@cortexkit/common-auth/routing'
import { waitForFirstRoster } from './first-roster.js'
import type { AccountLimits } from './limits.js'
import {
  ClaustrumAuthError,
  checkPlacement,
  redactError,
  redactResponse,
  rewriteAccount,
} from './placement.js'
import type { Placement, ProviderEntry } from './providers.js'

export type ServingConsumer = Pick<
  ClaustrumConsumer,
  'routingRows' | 'authorize' | 'send' | 'reportFailure'
> &
  Partial<Pick<ClaustrumConsumer, 'snapshot' | 'refresh'>>
export interface ServingOptions {
  entry: ProviderEntry
  placeholder: string
  consumer: ServingConsumer
  now?: () => number
  rateLimitMarks?: Map<string, number>
  limits?: () => Promise<AccountLimits | undefined>
}

// Pass these provider rows to routing as api-key without quota data, even when
// their credentials are OAuth. Custody still checks OAuth expiry.
export function orderedRoutes(
  options: ServingOptions,
  tried: ReadonlySet<string> = new Set(),
) {
  return routeOrdered({
    rows: options.consumer
      .routingRows()
      .map((row) => ({ id: row.id, kind: 'api-key' as const })),
    now: (options.now ?? Date.now)(),
    rateLimitMarks: options.rateLimitMarks,
  }).order.filter((id) => !tried.has(id))
}

export function placeReceipt(
  url: URL,
  headers: Headers,
  entry: ProviderEntry,
  receipt: ClaustrumScopedAttempt,
  // Where the request carried the placeholder, as `checkPlacement` returned it.
  placed: Placement,
) {
  const target = rewriteAccount(url, entry, receipt.assertedAccountIdentity)
  const edited = new Headers(headers)
  // The service reads the key from one header. Drop whatever else could name a
  // credential to it instead of forwarding it.
  if (placed !== 'bearer') edited.delete('authorization')
  for (const kind of entry.placements ?? [])
    if (kind !== 'bearer') edited.delete(kind)
  if (placed === 'bearer')
    edited.set('authorization', `Bearer ${receipt.accessToken}`)
  else edited.set(placed, receipt.accessToken)
  return { url: target, headers: edited }
}

// Host-independent callbacks for the OpenCode 2 adapter. The returned holder
// retains the issuing receipt, so a response cannot be attributed to a row
// merely because it shares a provider or session with an owned request.
export function servingCallbacks(
  options: ServingOptions,
  // Routing owns cooldown decisions for admitted API keys, so skip the
  // plugin's rate-limit and balance cooldowns.
  // Vault authorization and the user's on/off switch still apply.
  routingAdmitted = false,
) {
  return {
    async request(url: URL, headers: Headers, signal?: AbortSignal) {
      const placed = checkPlacement(
        url,
        headers,
        options.placeholder,
        options.entry,
      )
      if (placed === 'foreign') return undefined
      await waitForFirstRoster(options.consumer, signal)
      const route = orderedRoutes(options)[0]
      if (!route) throw new ClaustrumAuthError('no-vault-account')
      const limits = await options.limits?.()
      if (!routingAdmitted && limits && !(await limits.beforeDispatch(route)))
        throw new ClaustrumAuthError('accounts-not-ready')
      const observation = limits?.observe(route)
      const receipt = await options.consumer.authorize(route, signal)
      try {
        const draft = placeReceipt(url, headers, options.entry, receipt, placed)
        return { ...draft, placed, receipt, route, limits, observation }
      } catch (error) {
        throw redactError(error, [receipt.accessToken])
      }
    },
    async response(
      holder: { receipt: ClaustrumScopedAttempt; route: string } | undefined,
      response: Response,
    ) {
      if (!holder) return response
      const secret = holder.receipt.accessToken
      try {
        if (response.status === 401)
          await options.consumer.reportFailure(holder.receipt, 401, 'direct')
        return await redactResponse(response, [secret])
      } catch (error) {
        throw redactError(error, [secret])
      }
    },
  }
}
