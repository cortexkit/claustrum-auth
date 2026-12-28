import { expect, test } from 'bun:test'
import { billingExhaustionCode } from '../src/balance.ts'

// The reply that DeepSeek sends for an empty balance, as recorded in
// https://github.com/router-for-me/CLIProxyAPI/issues/4853
const deepseek = {
  message: 'Insufficient Balance',
  type: 'unknown_error',
  param: null,
  code: 'invalid_request_error',
}
const openrouter = (metadata: object) => ({ code: 402, message: 'x', metadata })

test.each([
  ['deepseek', 402, deepseek, 'billing_exhausted'],
  ['deepseek', 400, deepseek, undefined],
  ['deepseek', 402, { ...deepseek, type: 'api_error' }, undefined],
  [
    'deepseek',
    402,
    { ...deepseek, message: 'Insufficient Balance.' },
    undefined,
  ],
  ['deepseek', 402, null, undefined],
  [
    'openrouter',
    402,
    openrouter({ limit_source: 'openrouter_credits' }),
    undefined,
  ],
  ['openrouter', 402, deepseek, undefined],
  ['xai', 402, deepseek, undefined],
] as const)(
  '%s %i %j proves an empty key as %p',
  (service, status, error, code) => {
    expect(
      billingExhaustionCode(service, status, JSON.stringify({ error })),
    ).toBe(code)
  },
)

test.each([undefined, '', 'Insufficient Balance', 'null', '[]'])(
  'the body %p proves nothing',
  (body) => {
    expect(billingExhaustionCode('deepseek', 402, body)).toBeUndefined()
    expect(billingExhaustionCode('openrouter', 402, body)).toBeUndefined()
  },
)
