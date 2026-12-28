import { randomUUID } from 'node:crypto'
import type { ClaustrumScopedAttempt } from '@cortexkit/common-auth/claustrum'
import { watchServerSentEvents } from '@cortexkit/common-auth/opencode2'
import {
  type BillingRequestKind,
  type BillingUsage,
  billingSignIn,
  reportRouting,
  sessionCachePolicy,
} from '@cortexkit/common-auth/routing-accessor'
import { billingExhaustionCode, hasBalanceRule } from './balance.js'
import type { BillingSemantics, ProviderEntry } from './providers.js'
import { routingProviderName } from './providers.js'

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function count(
  value: unknown,
  paths: readonly string[] = [],
): number | undefined {
  for (const path of paths) {
    let cursor = value
    for (const key of path.split('.'))
      cursor = object(cursor) ? cursor[key] : undefined
    if (
      typeof cursor === 'number' &&
      Number.isSafeInteger(cursor) &&
      cursor >= 0
    )
      return cursor
  }
  return undefined
}

interface RawBillingUsage {
  counts: BillingUsage
  semantics: BillingSemantics
  opencode: boolean
}

// A service can answer in several protocols, whatever header the key was sent
// in, so the reply itself decides how its usage is read.
function replySemantics(
  entry: ProviderEntry,
  value: unknown,
): BillingSemantics | undefined {
  const shapes = entry.replyBilling
  if (!shapes || !object(value)) return entry.billing
  const shape =
    value.type === 'message' || value.type === 'message_delta'
      ? shapes.messages
      : object(value.usageMetadata)
        ? shapes.generateContent
        : object(value.usage) && 'total_input_tokens' in value.usage
          ? shapes.interactions
          : undefined
  return shape ?? entry.billing
}

/** Retain measured totals without deriving values that later chunks can change. */
function rawBillingUsage(
  entry: ProviderEntry,
  value: unknown,
): RawBillingUsage | undefined {
  const semantics = replySemantics(entry, value)
  if (!semantics) return undefined
  const usage: BillingUsage = {}
  const tokens =
    object(value) && object(value.usage) && object(value.usage.opencode)
      ? value.usage.opencode.tokens
      : undefined
  const opencode = !!entry.billing?.opencodeTokens && object(tokens)
  if (opencode) {
    for (const [field, path] of [
      ['input', 'input'],
      ['output', 'output'],
      ['cacheRead', 'cache_read'],
      ['cacheWrite5m', 'cache_write_5m'],
      ['cacheWrite1h', 'cache_write_1h'],
      ['reasoning', 'reasoning'],
    ] as const) {
      const measured = count(tokens, [path])
      if (measured !== undefined) usage[field] = measured
    }
  } else {
    for (const field of [
      'input',
      'output',
      'cacheRead',
      'cacheWrite',
      'reasoning',
    ] as const) {
      const measured = count(value, semantics[field])
      if (measured !== undefined) usage[field] = measured
    }
  }
  return Object.keys(usage).length
    ? { counts: usage, semantics, opencode }
    : undefined
}

function finalizedUsage(
  semantics: BillingSemantics | undefined,
  counts: BillingUsage | undefined,
  opencode: boolean,
): BillingUsage | undefined {
  if (!counts) return undefined
  const usage = { ...counts }
  if (opencode) {
    if (usage.cacheWrite5m !== undefined || usage.cacheWrite1h !== undefined)
      usage.cacheWrite = (usage.cacheWrite5m ?? 0) + (usage.cacheWrite1h ?? 0)
    usage.reasoningIncludedInOutput = true
  } else {
    if (usage.input !== undefined && semantics?.promptIncludesCache)
      usage.input = Math.max(
        0,
        usage.input - (usage.cacheRead ?? 0) - (usage.cacheWrite ?? 0),
      )
    if (semantics?.reasoningIncludedInOutput !== undefined)
      usage.reasoningIncludedInOutput = semantics.reasoningIncludedInOutput
  }
  return usage
}

/** Read only documented fields; absent counters must not become measured zeroes. */
export function billingUsage(
  entry: ProviderEntry,
  value: unknown,
): BillingUsage | undefined {
  const raw = rawBillingUsage(entry, value)
  return raw
    ? finalizedUsage(raw.semantics, raw.counts, raw.opencode)
    : undefined
}

/** The accessor can be installed or released after the plugin starts. */
export function hasBillingAccessor(): boolean {
  try {
    return (
      typeof Reflect.get(globalThis, Symbol.for('cortexkit.routing')) ===
      'function'
    )
  } catch {
    return false
  }
}

function typedTerminal(value: Record<string, unknown>): boolean {
  return (
    value.type === 'response.completed' ||
    value.type === 'response.incomplete' ||
    value.type === 'message_stop' ||
    value.event_type === 'interaction.completed'
  )
}

function billingTerminal(value: unknown): boolean {
  if (!object(value)) return false
  if (value.event_type === 'interaction.completed') {
    // Interactions also uses this event name for failed replies. A checkpoint
    // that requires continuation still ends this physical HTTP send.
    const status = object(value.interaction) ? value.interaction.status : null
    return (
      status === 'completed' ||
      status === 'incomplete' ||
      status === 'requires_action' ||
      status === 'requires_continuation'
    )
  }
  if (typedTerminal(value)) return true
  // Gemini has no end marker. Its last chunk carries the finish reason and the
  // counts; without the counts they may still follow, so wait for the body's end.
  if (!Array.isArray(value.candidates) || !object(value.usageMetadata))
    return false
  const candidate = value.candidates[0]
  const reason = object(candidate) ? candidate.finishReason : undefined
  // Gemini describes failures and continuation checkpoints in finishReason
  // too; leave those to the existing body-end path.
  return (
    typeof reason === 'string' &&
    reason !== '' &&
    reason !== 'FINISH_REASON_UNSPECIFIED' &&
    reason !== 'CONTINUATION' &&
    reason !== 'MALFORMED_FUNCTION_CALL' &&
    reason !== 'UNEXPECTED_TOOL_CALL' &&
    reason !== 'NO_IMAGE' &&
    reason !== 'TOO_MANY_TOOL_CALLS' &&
    reason !== 'MISSING_THOUGHT_SIGNATURE' &&
    reason !== 'MALFORMED_RESPONSE'
  )
}

// Routing-only requests use the same terminal markers as billing without
// collecting usage or creating a billing report.
class ResponseCompletion {
  protected completed = false
  protected failed = false

  event(value: unknown): void {
    if (!object(value)) return
    if (
      value.type === 'error' ||
      value.type === 'response.failed' ||
      value.error
    )
      this.failed = true
    if (typedTerminal(value)) this.completed = true
    if (Array.isArray(value.choices)) {
      for (const choice of value.choices) {
        if (!object(choice)) continue
        if (choice.finish_reason != null || object(choice.message))
          this.completed = true
      }
    }
    // Gemini's generateContent chunks end with a candidate's finishReason.
    if (Array.isArray(value.candidates)) {
      for (const candidate of value.candidates) {
        if (object(candidate) && typeof candidate.finishReason === 'string')
          this.completed = true
      }
    }
  }

  bodyEnd(ended: boolean, status: number): boolean {
    return (
      !this.failed && this.completed && ended && status >= 200 && status < 300
    )
  }

  cancel(status: number): boolean {
    // Hosts may stop reading at the protocol terminal marker without reading
    // byte EOF. Cancellation before that marker is still a cut response.
    return this.bodyEnd(this.completed, status)
  }

  json(value: unknown): void {
    this.event(value)
    if (object(value) && !value.error) this.completed = true
  }

  done(): void {
    this.completed = true
  }
}

/** One receipt and one UUID for one physical send, including redirects and retries. */
export class BillingAttempt extends ResponseCompletion {
  readonly attemptId = randomUUID()
  private reported = false
  private outputStarted = false
  private responseId?: string
  private rawUsage?: BillingUsage
  private rawOpenCodeUsage?: BillingUsage
  private semantics?: BillingSemantics
  private status?: number
  private ended = false
  private billingExhausted = false

  constructor(
    private readonly entry: ProviderEntry,
    private readonly provider: string,
    private readonly sessionId: string,
    private readonly requestKind: BillingRequestKind,
    private readonly model: string,
    private readonly receipt: ClaustrumScopedAttempt,
    private readonly attempt?: number,
    private readonly pi = false,
  ) {
    super()
  }

  event(value: unknown): void {
    super.event(value)
    if (!object(value)) return
    if (typeof value.type === 'string' && value.type.endsWith('.delta'))
      this.outputStarted = true
    if (
      value.type === 'content_block_start' ||
      value.type === 'content_block_delta' ||
      value.event_type === 'step.delta'
    )
      this.outputStarted = true
    if (Array.isArray(value.choices)) {
      for (const choice of value.choices) {
        if (!object(choice)) continue
        if (
          object(choice.delta) &&
          Object.keys(choice.delta).some((key) => key !== 'role')
        )
          this.outputStarted = true
      }
    }
    if (Array.isArray(value.candidates)) {
      for (const candidate of value.candidates) {
        if (
          object(candidate) &&
          object(candidate.content) &&
          Array.isArray(candidate.content.parts) &&
          candidate.content.parts.length > 0
        )
          this.outputStarted = true
      }
    }
    // Messages reports initial usage and the response ID on message_start's
    // nested message, and updates usage on the top-level message_delta.
    // Google's Interactions nest both in the event's interaction.
    const response = object(value.response)
      ? value.response
      : object(value.interaction)
        ? value.interaction
        : value.type === 'message_start' && object(value.message)
          ? value.message
          : value
    if (!this.pi && typeof response.id === 'string')
      this.responseId = response.id
    else if (!this.pi && typeof response.responseId === 'string')
      this.responseId = response.responseId
    const raw = rawBillingUsage(this.entry, response)
    // Every real request has input or cached tokens, so a message_start whose
    // counts are all zero is a stand-in for counts that come later, not usage.
    if (
      raw &&
      value.type === 'message_start' &&
      Object.values(raw.counts).every((counted) => counted === 0)
    )
      return
    if (raw?.opencode) {
      // OpenCode's own input excludes cache already; do not mix it with
      // generic prompt totals, even if the namespaces arrive in different chunks.
      this.rawOpenCodeUsage = { ...this.rawOpenCodeUsage, ...raw.counts }
    } else if (raw) {
      this.semantics = raw.semantics
      this.rawUsage = { ...this.rawUsage, ...raw.counts }
    }
  }

  bodyEnd(ended: boolean, status: number): boolean {
    this.status = status
    this.ended = ended
    // Pi's stored responseId and stop reason arrive after its driver consumes
    // the successful body. Failed sends still settle before a retry starts.
    if (!this.pi || status < 200 || status >= 300) this.end()
    return super.bodyEnd(ended, status)
  }

  endAtTerminal(status: number): void {
    if (super.bodyEnd(true, status)) this.end(undefined, true, status)
  }

  piEnd(responseId?: string, stopReason?: string): void {
    // Use exactly the identifier Pi stores, not a competing wire identifier.
    this.responseId = responseId
    if (stopReason === 'error') this.failed = true
    if (stopReason === 'aborted') this.ended = false
    else if (stopReason && stopReason !== 'error') {
      this.completed = true
      this.ended = true
    }
    this.end()
  }

  balanceRefusal(
    status: number,
    body: string | undefined,
    proved: boolean,
  ): void {
    this.billingExhausted = proved
    if (body !== undefined) {
      try {
        this.json(JSON.parse(body))
      } catch {}
    }
    this.end(false, false, status)
  }

  end(
    outputStarted = this.outputStarted,
    ended = this.ended,
    status = this.status,
  ): void {
    if (this.reported) return
    this.reported = true
    const provider = routingProviderName(this.provider)
    const signIn = billingSignIn(this.receipt.rowFacts, provider)
    const warming = sessionCachePolicy(this.sessionId)?.keep_warm
    const implicit = this.entry.billing?.implicitCache
    const usage = finalizedUsage(
      this.semantics,
      this.rawOpenCodeUsage ?? this.rawUsage,
      this.rawOpenCodeUsage !== undefined,
    )
    reportRouting({
      sessionId: this.sessionId,
      kind: 'billing',
      attemptId: this.attemptId,
      requestKind: this.requestKind,
      credentialId: this.receipt.credentialId,
      ...(this.receipt.accountIdentity
        ? { accountId: this.receipt.accountIdentity }
        : {}),
      provider,
      ...(signIn ? { signIn } : {}),
      model: this.model,
      outcome:
        this.failed || (status !== undefined && (status < 200 || status >= 300))
          ? 'failed'
          : this.completed && ended
            ? 'completed'
            : outputStarted
              ? 'cut'
              : 'failed',
      ...(status !== undefined ? { status } : {}),
      ...(this.attempt !== undefined ? { attempt: this.attempt } : {}),
      ...(this.responseId ? { providerResponseId: this.responseId } : {}),
      ...(this.entry.chargeBasis
        ? { chargeBasis: this.entry.chargeBasis }
        : {}),
      ...(this.billingExhausted ? { billingExhausted: true } : {}),
      ...(usage ? { usage } : {}),
      ...(implicit || (warming && warming !== 'off')
        ? {
            cache: {
              ...(implicit ? { implicit } : {}),
              ...(warming && warming !== 'off'
                ? { warming: { on: false, stopReason: 'unsupported' } }
                : {}),
            },
          }
        : {}),
    })
  }
}

/** Read the refusal before closing its bill, without waiting on a cancelled body. */
export async function inspectBalanceResponse(
  service: string,
  status: number,
  body: (() => Promise<string>) | undefined,
  record: BillingAttempt | undefined,
  signal?: AbortSignal,
) {
  if (status !== 402 || !hasBalanceRule(service)) return {}
  let text: string | undefined
  if (body && (record || service === 'openrouter') && !signal?.aborted) {
    let cancel: (() => void) | undefined
    try {
      text = await new Promise<string | undefined>((resolve) => {
        cancel = () => resolve(undefined)
        signal?.addEventListener('abort', cancel, { once: true })
        void Promise.resolve().then(body).then(resolve, cancel)
      })
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel)
    }
  }
  const providerCode = billingExhaustionCode(service, status, text)
  record?.balanceRefusal(status, text, providerCode !== undefined)
  return { text, providerCode }
}

/** Observe once for billing and routed completion; otherwise leave the body untouched. */
export function observeBillingResponse(
  record: BillingAttempt | undefined,
  response: Response,
  onCompleted?: () => void,
  options?: { billAtTerminal?: boolean },
): Response {
  if (!record && !onCompleted) return response
  const observer = record ?? new ResponseCompletion()
  let notified = false
  const finish = (completed: boolean) => {
    if (!completed || notified || !onCompleted) return
    notified = true
    // Routing is advisory; an accessor failure must never break a reply.
    try {
      onCompleted()
    } catch {}
  }
  if (!response.body) {
    finish(observer.bodyEnd(true, response.status))
    return response
  }
  const sse = /^text\/event-stream(?:\s*;|$)/i.test(
    response.headers.get('content-type') ?? '',
  )
  const decoder = new TextDecoder()
  let json = ''
  let oversized = false
  const terminalBilling = options?.billAtTerminal ? record : undefined
  const body = sse
    ? response.body.pipeThrough(
        watchServerSentEvents(
          (event) => {
            // A host can finish the turn before it drains or cancels the
            // body. Bill after reading usage in the terminal frame, without
            // closing the stream or changing when routing sees completion.
            if (event.data === '[DONE]') {
              observer.done()
              terminalBilling?.endAtTerminal(response.status)
              return
            }
            try {
              const value: unknown = JSON.parse(event.data)
              observer.event(value)
              // Chat's finish_reason is not terminal: usage can follow it.
              if (terminalBilling && billingTerminal(value))
                terminalBilling.endAtTerminal(response.status)
            } catch {}
          },
          () => {},
        ),
      )
    : response.body
  const reader = body.getReader()
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const next = await reader.read()
            if (next.done) {
              if (!sse && !oversized) {
                try {
                  observer.json(JSON.parse(json + decoder.decode()))
                } catch {}
              }
              finish(observer.bodyEnd(true, response.status))
              controller.close()
            } else {
              if (!sse && !oversized) {
                json += decoder.decode(next.value, { stream: true })
                // Accounting must not retain an unbounded non-streaming response.
                if (json.length > 1024 * 1024) {
                  oversized = true
                  json = ''
                }
              }
              controller.enqueue(next.value)
            }
          } catch (error) {
            observer.bodyEnd(false, response.status)
            controller.error(error)
          }
        },
        cancel(reason) {
          finish(observer.cancel(response.status))
          return reader.cancel(reason)
        },
      },
      { highWaterMark: 0 },
    ),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  )
}
