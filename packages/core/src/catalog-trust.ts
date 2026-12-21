import {
  CATALOG_TRUST_REFUSED_MESSAGE,
  CATALOG_TRUST_UNCHECKED_MESSAGE,
  CatalogTrustRefusal,
  createCatalogTrustCheck,
} from '@cortexkit/common-auth/catalog-trust'

/**
 * Stops model requests once the model list this program was started with is no
 * longer trusted. Off, with no file read, unless Thalamus names a trust file
 * in the environment. Callers skip `assertTrusted` when `enabled` is false, so
 * a program without the check runs exactly the steps it ran before.
 */
export interface CatalogTrust {
  readonly enabled: boolean
  /** Throws `CatalogTrustRefusal` when no model request may be sent. */
  assertTrusted(): Promise<void>
}

export type CatalogTrustOptions = NonNullable<
  Parameters<typeof createCatalogTrustCheck>[0]
> & { info?: (message: string) => void }

export function createCatalogTrust(
  options: CatalogTrustOptions = {},
): CatalogTrust {
  const { info = console.info, ...check } = options
  const trust = createCatalogTrustCheck(check)
  let logged: string | undefined
  return {
    enabled: trust.enabled,
    async assertTrusted() {
      const result = await trust.check()
      const reason = result.ok ? undefined : result.reason
      if (reason !== logged) {
        logged = reason
        // The reason is one of common-auth's fixed words. The trust file's
        // path and contents never enter the log.
        if (reason)
          info(`claustrum-auth: model requests blocked, model list ${reason}`)
      }
      if (reason) throw new CatalogTrustRefusal(reason)
    },
  }
}

// Kept on globalThis because a host can load more than one bundled copy of
// this module, for example after a plugin reload, and a withdrawal seen by one
// copy must hold for all of them.
const sharedKey = Symbol.for('cortexkit.claustrum-auth.catalog-trust')
const processState = globalThis as typeof globalThis & {
  [sharedKey]?: CatalogTrust
}

/** The one check of this process, built from its environment on first use. */
export function sharedCatalogTrust(): CatalogTrust {
  processState[sharedKey] ??= createCatalogTrust()
  return processState[sharedKey]
}

/**
 * Recognised by name: the credential redactor copies errors into plain ones,
 * and another bundled copy of the class would fail `instanceof`.
 */
export function isCatalogTrustRefusal(error: unknown): error is Error {
  return error instanceof Error && error.name === 'CatalogTrustRefusal'
}

/** Whether a host's error text shows a refusal thrown by this check. */
export function isCatalogTrustText(text: string): boolean {
  return (
    text.includes(CATALOG_TRUST_REFUSED_MESSAGE) ||
    text.includes(CATALOG_TRUST_UNCHECKED_MESSAGE)
  )
}
