// DeepSeek documents no body field and gives 402 only one meaning:
// "Insufficient Balance" ("You have run out of balance").
// https://api-docs.deepseek.com/quick_start/error_codes
// OpenRouter documents error.metadata.limit_source = "openrouter_credits"
// for account credits, but reason = "weight_exceeds_budget" is a request
// size limit, not an empty balance. Key and in-flight caps must not reroute.
// https://openrouter.ai/docs/api-reference/limits#handling-402-errors
export function hasBalanceRule(service: string | undefined) {
  return service === 'deepseek' || service === 'openrouter'
}

export function isBalanceFailure(service: string | undefined, body?: string) {
  if (service === 'deepseek') return true
  if (service !== 'openrouter') return false
  const metadata = member(errorOf(body), 'metadata')
  return (
    member(metadata, 'limit_source') === 'openrouter_credits' &&
    member(metadata, 'reason') !== 'weight_exceeds_budget'
  )
}

function member(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined
}

function errorOf(body: string | undefined): unknown {
  try {
    return member(JSON.parse(body ?? ''), 'error')
  } catch {
    return undefined
  }
}

/**
 * The code for a refusal that proves two things: this attempt was not charged,
 * and the key's balance is empty. A continuation on another key needs both.
 * OpenRouter's credits refusal doesn't qualify: it can also mean that this one
 * request costs more than what is left.
 */
export function billingExhaustionCode(
  service: string | undefined,
  status: number,
  body?: string,
): 'billing_exhausted' | undefined {
  if (service !== 'deepseek' || status !== 402) return undefined
  // DeepSeek's `type` and `code` are generic here and only the fixed message
  // names the cause, so compare all of it.
  // https://github.com/router-for-me/CLIProxyAPI/issues/4853 has the reply.
  const error = errorOf(body)
  return member(error, 'type') === 'unknown_error' &&
    member(error, 'message') === 'Insufficient Balance'
    ? 'billing_exhausted'
    : undefined
}
