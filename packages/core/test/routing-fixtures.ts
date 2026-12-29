import { installRoutingAccessor } from './routing-accessor-fixture.ts'

export function routing(
  answer: (call: number, request: Record<string, unknown>) => Promise<unknown>,
  billingContinuation = false,
) {
  const calls: {
    session: string
    request: Record<string, unknown>
    options: unknown
  }[] = []
  const reports: Record<string, unknown>[] = []
  installRoutingAccessor((session: string) => ({
    ...(billingContinuation ? { account_continue_billing: true } : {}),
    accountFor: (request: Record<string, unknown>, options: unknown) => {
      calls.push({ session, request, options })
      return answer(calls.length, request)
    },
    report: (payload: Record<string, unknown>) => reports.push(payload),
  }))
  return { calls, reports }
}

export const billingAdmissionId = 'paid-admission'

export function paidKeyChoice(account_id: string, credential_id: string) {
  return {
    account_id,
    credential_id,
    admission_id: billingAdmissionId,
    continued_from: billingAdmissionId,
    account_continue_billing: true,
  }
}

/** Use distinct `param` values to tell which key's refusal reaches the caller. */
export function emptyBalance(param: string | null = null) {
  return Response.json(
    {
      error: {
        message: 'Insufficient Balance',
        type: 'unknown_error',
        param,
        code: 'invalid_request_error',
      },
    },
    { status: 402 },
  )
}

/** OpenRouter's refusal, which doesn't prove that the key is empty. */
function emptyCredits(message: string) {
  return Response.json(
    { error: { message, metadata: { limit_source: 'openrouter_credits' } } },
    { status: 402 },
  )
}

export function capacityRouting(accountId: string, onFull?: () => void) {
  const timing = { resetsAtMs: 0, askedAgainAtMs: 0 }
  const capture = routing(async (call) => {
    if (call === 1) {
      timing.resetsAtMs = Date.now() + 100
      if (onFull) setTimeout(onFull, 0)
      return {
        refused: { code: 'concurrency_full', resets_at_ms: timing.resetsAtMs },
      }
    }
    timing.askedAgainAtMs = Date.now()
    return { account_id: accountId }
  })
  return { ...capture, timing }
}

/** The first refusal of a continuation scenario, on that scenario's provider. */
export function balanceRefusal(scenario: string, text: string) {
  if (scenario === 'openrouter') return emptyCredits(text)
  return scenario === 'bare 402'
    ? Response.json({ error: { message: text } }, { status: 402 })
    : emptyBalance(text)
}
