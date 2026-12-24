import { SIGN_IN_REQUIRED_MESSAGE } from '@cortexkit/common-auth/routing-accessor'
import { hasVaultHost } from './host.js'

/**
 * The sentence for a request that no key could serve, for the causes that read
 * the same on every host. Undefined for every other refusal.
 * Pi and OpenCode 1 retry a request whose error contains certain words, so
 * none of these may use them; `hasUnsafeWording` checks that in the tests.
 */
export function accountRefusalText(
  code: string,
  provider: string,
): string | undefined {
  switch (code) {
    case 'roster-pending':
      return "The vault hasn't listed its keys yet. Send the message again in a moment."
    case 'roster-unsaved':
      return `The vault's key list for ${provider} couldn't be saved on this computer, so nothing was sent. Send the message again in a moment.`
    case 'accounts-not-ready':
      return `No ${provider} key is ready right now. Send the message again in a moment.`
    case 'routing-no-key':
      return `There's no working API key for ${provider}. Add or replace it in the vault.`
    case 'routing-no-balance':
      return `The balance of this API key is used up. Top it up with ${provider}, or choose another model.`
    default:
      return undefined
  }
}

// 'key-refused' is the vault's `needs_reauth`: the provider refused the key.
const signInCodes = new Set([
  'no-vault-account',
  'route-gone',
  'routing-no-key',
  'key-refused',
])

/**
 * What the person reads for a refusal whose own text is `text`. Thalamus
 * offers a new sign-in only for one exact sentence, so when it started this
 * host, a missing or withdrawn key shows that sentence and the plugin's text
 * goes to the log. Call it once per refused request, and pass only the
 * plugin's fixed texts: they name the provider, never a key or an account.
 */
export function signInText(code: string, text: string): string {
  if (!signInCodes.has(code)) return text
  if (!hasVaultHost()) return text
  console.warn(text)
  return SIGN_IN_REQUIRED_MESSAGE
}
