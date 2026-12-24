import { appendFileSync } from 'node:fs'
import '../../../../core/test/routing-preload.ts'

// Loaded before plugin setup, in the real host process rather than the runner.
const destination = process.env.CLAUSTRUM_AUTH_E2E_BILLING
if (destination) {
  Reflect.set(globalThis, Symbol.for('cortexkit.routing'), () => ({
    accountFor: async ({
      candidates,
    }: {
      candidates: { accounts: { account_id: string }[] }
    }) => ({ account_id: candidates.accounts[0]?.account_id }),
    report(payload: { kind: string }) {
      if (payload.kind === 'billing')
        appendFileSync(destination, `${JSON.stringify(payload)}\n`)
    },
  }))
}

// Pi loads an extension file for its default export, so a test can use this file
// as one.
export default () => {}
