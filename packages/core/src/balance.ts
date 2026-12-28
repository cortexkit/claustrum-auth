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
  return billingExhaustionCode(service, 402, body) !== undefined
}

/** A continuation needs a provider code proving that this attempt was not charged. */
export function billingExhaustionCode(
  service: string | undefined,
  status: number,
  body?: string,
): string | undefined {
  if (status !== 402 || service !== 'openrouter') return undefined
  try {
    const value: unknown = JSON.parse(body ?? '')
    if (typeof value !== 'object' || value === null || !('error' in value))
      return undefined
    const error = value.error
    if (typeof error !== 'object' || error === null || !('metadata' in error))
      return undefined
    const metadata = error.metadata
    if (
      typeof metadata === 'object' &&
      metadata !== null &&
      'limit_source' in metadata &&
      metadata.limit_source === 'openrouter_credits' &&
      (!('reason' in metadata) || metadata.reason !== 'weight_exceeds_budget')
    )
      return metadata.limit_source
  } catch {}
  return undefined
}
