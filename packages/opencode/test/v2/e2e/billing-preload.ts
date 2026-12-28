import { appendFileSync } from 'node:fs'
import '../../../../core/test/routing-preload.ts'

// Loaded before plugin setup, in the real host process rather than the runner.
const destination = process.env.CLAUSTRUM_AUTH_E2E_BILLING
// A runner that continues a paid admission on another key. It logs the
// questions as well as the reports.
if (destination && process.env.CLAUSTRUM_AUTH_E2E_CONTINUE_BILLING) {
  const log = (entry: object) =>
    appendFileSync(destination, `${JSON.stringify(entry)}\n`)
  Reflect.set(globalThis, Symbol.for('cortexkit.routing'), () => ({
    account_continue_billing: true,
    accountFor: async (question: {
      candidates: { accounts: { account_id: string; credential_id: string }[] }
    }) => {
      log({ kind: 'question', question })
      return {
        ...question.candidates.accounts[0],
        admission_id: 'admission',
        continued_from: 'admission',
        account_continue_billing: true,
      }
    },
    report: log,
  }))
} else if (destination) {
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
