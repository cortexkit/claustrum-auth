import { randomUUID } from 'node:crypto'
import type { VaultRosterFile } from '@cortexkit/common-auth/claustrum'
import { resolveRetryAfter } from '@cortexkit/common-auth/limits'
import {
  type AskRoutingInput,
  askRoutingUntilCapacity,
  canContinueBilling,
  reportRouting,
} from '@cortexkit/common-auth/routing-accessor'
import { isBalanceFailure } from './balance.js'
import type { FirstRosterChoice } from './first-roster.js'
import { ClaustrumAuthError } from './placement.js'
import { routingProviderName } from './providers.js'
import type { ServingConsumer } from './serving.js'

export const routingDeclinedText =
  'Thalamus routing declined this request, so it was not sent.'
export const routingNoAnswerText =
  'Thalamus routing did not answer, so this API key request was not sent.'

export function routingRefusalText(code: string): string | undefined {
  if (code === 'routing-declined') return routingDeclinedText
  if (code === 'routing-no-answer') return routingNoAnswerText
  return undefined
}

// Thalamus may install or release its bridge after the plugin starts.
export function hasVaultRoutingAccessor(): boolean {
  try {
    return (
      typeof Reflect.get(globalThis, Symbol.for('cortexkit.routing')) ===
      'function'
    )
  } catch {
    return false
  }
}

export interface RoutedKey {
  routeId: string
  accountId: string
  credentialId: string
  requestId: string
  admissionId?: string
  billingContinuationCapable: boolean
  continueBilling?: true
}

export interface BillingContinuation {
  after: string
  exhausted: Extract<
    NonNullable<AskRoutingInput['exhausted']>,
    { limitWindow: 'billing_exhausted' }
  >
}

export function proveBillingExhaustion(
  key: RoutedKey | undefined,
  step: 'main' | undefined,
  startedAtMs: number | undefined,
  observedAtMs: number,
  status: number,
  providerCode: string | undefined,
  attemptId: string | undefined,
): BillingContinuation | undefined {
  if (
    !key?.billingContinuationCapable ||
    !key.continueBilling ||
    !key.admissionId ||
    !attemptId ||
    !providerCode ||
    step !== 'main' ||
    startedAtMs === undefined
  )
    return undefined
  return {
    after: key.requestId,
    exhausted: {
      limitWindow: 'billing_exhausted',
      admissionId: key.admissionId,
      attemptId,
      accountId: key.accountId,
      credentialId: key.credentialId,
      status,
      providerCode,
      startedAtMs,
      observedAtMs,
      uncharged: true,
      beforeOutput: true,
    },
  }
}

function routingCandidates(
  consumer: ServingConsumer,
  excluded: ReadonlySet<string>,
  routes = consumer.routingRows(),
  roster: VaultRosterFile['rows'] = consumer.snapshot?.()?.rows ?? [],
) {
  // routingRows applies the user's on/off switches. Snapshot supplies vault
  // identities, never the plugin's synthetic route id or a key version.
  const enabled = new Set(routes.map((row) => row.id))
  return roster
    .filter(
      (row) =>
        enabled.has(row.routeId) &&
        !excluded.has(row.routeId) &&
        row.credentialType === 'api_key',
    )
    .map((row) => ({
      routeId: row.routeId,
      credentialId: row.credentialId,
      accountId: row.accountIdentity ?? row.credentialId,
    }))
}

export async function continueRoutedKey(
  consumer: ServingConsumer,
  provider: string,
  modelId: string,
  sessionId: string,
  excluded: ReadonlySet<string>,
  continuation: BillingContinuation,
  signal?: AbortSignal,
): Promise<RoutedKey | undefined> {
  const currentCandidates = () => routingCandidates(consumer, excluded)
  const mode = 'continue'
  const answer = await askRoutingUntilCapacity(
    {
      sessionId,
      provider: routingProviderName(provider),
      modelId,
      mode,
      refusals: true,
      step: 'main',
      candidates: currentCandidates(),
      requestId: randomUUID(),
      ...continuation,
    },
    { signal, currentCandidates },
  )
  // A continuation is permission to send on the replacement key now, or no
  // permission at all. In particular a hold cannot become a fresh admission.
  if (!answer || 'refused' in answer || answer.hold || !answer.requestId)
    return undefined
  return {
    ...answer.candidate,
    requestId: answer.requestId,
    admissionId: continuation.exhausted.admissionId,
    billingContinuationCapable: true,
    continueBilling: answer.continueBilling,
  }
}

export const retryRosterChoice = Symbol('retry-roster-choice')

const candidateSet = (candidates: ReturnType<typeof routingCandidates>) =>
  JSON.stringify(
    candidates
      .map(({ accountId, credentialId }) =>
        JSON.stringify([accountId, credentialId]),
      )
      .sort(),
  )

export async function selectRoutedKey(
  consumer: ServingConsumer,
  provider: string,
  modelId: string,
  sessionId: string | undefined,
  excluded: ReadonlySet<string> = new Set(),
  nextRoute?: string,
  signal?: AbortSignal,
  step?: 'main',
  choice?: FirstRosterChoice,
): Promise<RoutedKey | typeof retryRosterChoice | undefined> {
  if (!hasVaultRoutingAccessor()) return undefined
  const routes = consumer.routingRows()
  const snapshot = consumer.snapshot?.()
  const roster = snapshot?.rows ?? []
  const next = nextRoute ?? routes.find((row) => !excluded.has(row.id))?.id
  // Subscription rows keep the plugin's existing order and retry behavior;
  // routing has not adopted those vault logins yet.
  if (roster.find((row) => row.routeId === next)?.credentialType === 'oauth')
    return undefined
  const candidates = routingCandidates(consumer, excluded, routes, roster)
  if (!candidates.length && snapshot?.saved && (await choice?.retry(signal)))
    return retryRosterChoice
  if (!sessionId) throw new ClaustrumAuthError('routing-no-answer')
  const requestId = randomUUID()
  const billingContinuationCapable = canContinueBilling(sessionId)
  const answer = await askRoutingUntilCapacity(
    {
      sessionId,
      provider: routingProviderName(provider),
      modelId,
      candidates,
      requestId,
      step,
      continueBilling: step === 'main',
    },
    { signal },
  )
  if (!answer) {
    // Common-auth treats a choice outside the offered keys like no answer.
    // Ask again only if a real list gives it different keys to choose from.
    if (snapshot?.saved && choice) {
      const listed = await choice.retry(signal).catch(() => {
        signal?.throwIfAborted()
        return false
      })
      signal?.throwIfAborted()
      if (
        listed &&
        candidateSet(routingCandidates(consumer, excluded)) !==
          candidateSet(candidates)
      )
        return retryRosterChoice
    }
    throw new ClaustrumAuthError('routing-no-answer')
  }
  if ('refused' in answer) {
    // `auth_required` means that none of the offered keys works, and the limit
    // window `credit` that their balance is used up. With a key left out, for
    // example after a rate limit, neither speaks for all.
    const { routingCode, limitWindow } = answer.refused
    if (excluded.size === 0 && routingCode === 'auth_required')
      throw new ClaustrumAuthError('routing-no-key')
    if (excluded.size === 0 && limitWindow === 'credit')
      throw new ClaustrumAuthError('routing-no-balance')
    throw new ClaustrumAuthError('routing-declined')
  }
  return {
    ...answer.candidate,
    requestId,
    billingContinuationCapable,
    continueBilling: answer.continueBilling,
    ...(answer.admissionId === undefined
      ? {}
      : { admissionId: answer.admissionId }),
  }
}

const retiredBodyMaxBytes = 64 * 1024
const retiredBodyTimeoutMs = 2000

async function readRetiredBody(
  response: Response,
): Promise<string | undefined> {
  const reader = response.clone().body?.getReader()
  if (!reader) return undefined
  let expired = false
  const cancel = () => {
    // Cancel only the inspection branch. The clone shares the source with the
    // original response, so cancellation can wait for its consumer to finish.
    void reader.cancel().catch(() => {})
  }
  const timer = setTimeout(() => {
    expired = true
    cancel()
  }, retiredBodyTimeoutMs)
  timer.unref()
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let bytes = 0
    let text = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (expired) return undefined
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > retiredBodyMaxBytes) return undefined
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    clearTimeout(timer)
    if (!expired) cancel()
    reader.releaseLock()
  }
}

/** Starts optional inspection without waiting for the body or routing. */
export function checkRoutedModelRetired(
  key: RoutedKey | undefined,
  sessionId: string | undefined,
  provider: string,
  model: string,
  response: Response,
): boolean {
  const admissionId = key?.admissionId
  if (
    !key ||
    !admissionId ||
    !sessionId ||
    provider !== 'opencode-go' ||
    !model ||
    response.status !== 410
  )
    return false
  void readRetiredBody(response)
    .then((text) => {
      if (text === undefined) return
      const body = JSON.parse(text) as { error?: { type?: unknown } } | null
      if (body?.error?.type !== 'ModelDeprecated') return
      reportRouting({
        kind: 'model_retired',
        sessionId,
        accountId: key.accountId,
        credentialId: key.credentialId,
        admissionId,
        provider,
        model,
        status: 410,
        providerCode: 'ModelDeprecated',
      })
    })
    .catch(() => {})
  return true
}

export function reportRoutedBalance(
  key: RoutedKey | undefined,
  sessionId: string | undefined,
  startedAtMs: number | undefined,
  service: string,
  status: number,
  body?: string,
  provedCode?: string,
): void {
  if (!key || !sessionId || status !== 402) return
  if (!isBalanceFailure(service, body)) return
  // A runner that continues on proof takes this report as an empty key, so it
  // only gets proved ones. Older runners keep the wider rule.
  const providerCode = key.billingContinuationCapable
    ? provedCode
    : service === 'openrouter'
      ? 'openrouter_credits'
      : 'http_402'
  if (!providerCode) return
  reportRouting({
    sessionId,
    accountId: key.accountId,
    credentialId: key.credentialId,
    requestId: key.requestId,
    startedAtMs,
    outcome: 'credential_refused',
    providerCode,
  })
}

function retryTimestamp(resetAt: number | undefined): number | undefined {
  if (resetAt === undefined) return undefined
  // The wire takes whole milliseconds. Round up so an admission cannot retry early.
  const timestamp = Math.ceil(resetAt)
  return timestamp > 0 && Number.isSafeInteger(timestamp)
    ? timestamp
    : undefined
}

export function reportRoutedBackoff(
  key: RoutedKey | undefined,
  sessionId: string | undefined,
  startedAtMs: number | undefined,
  headers: Headers,
  now: number,
): void {
  if (!key || !sessionId) return
  try {
    const rawMs = headers.get('retry-after-ms')?.trim()
    const retryAfterMs =
      rawMs && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(rawMs)
        ? retryTimestamp(now + Number(rawMs))
        : undefined
    const retryAtMs =
      retryAfterMs ??
      retryTimestamp(resolveRetryAfter(headers, now)?.resetAt) ??
      now + 5000
    // Common-auth sends without waiting and suppresses bridge failures.
    reportRouting({
      sessionId,
      accountId: key.accountId,
      credentialId: key.credentialId,
      requestId: key.requestId,
      startedAtMs,
      kind: 'transient_backoff',
      retryAtMs,
    })
  } catch {
    console.warn('claustrum-auth: routing backoff report failed')
  }
}

export function routedCompletion(
  key: RoutedKey | undefined,
  sessionId: string | undefined,
  startedAtMs: number | undefined,
  response: Response,
): (() => void) | undefined {
  if (!key || !sessionId || !response.ok) return undefined
  const headers: Record<string, string> = {}
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (
      lower.startsWith('x-ratelimit-') ||
      lower.startsWith('ratelimit') ||
      lower.startsWith('anthropic-ratelimit-') ||
      lower === 'retry-after'
    )
      headers[lower] = value
  })
  return () =>
    reportRouting({
      sessionId,
      accountId: key.accountId,
      credentialId: key.credentialId,
      requestId: key.requestId,
      startedAtMs,
      outcome: 'served',
      headers,
    })
}
