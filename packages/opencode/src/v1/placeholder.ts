import { cloudflareProvider } from '@cortexkit/claustrum-auth-core'

// OpenCode 1 decodes auth.json entries without unknown fields, so ownership can
// only live in the key value. The value is fixed per provider, carries no
// secret, and is always compared byte for byte, never by prefix.
export function placeholderFor(provider: string): string {
  return `cortexkit-claustrum-auth:v1:${provider}`
}

export type StoredEntry = Record<string, unknown> | undefined

export interface PlaceholderEntry {
  type: 'api'
  key: string
  // OpenCode 1 builds Cloudflare's URL from the stored login's account id and
  // refuses the provider without one. Set for that provider only.
  metadata?: { accountId: string }
}

// Only an entry that is exactly `{ type: 'api', key: <placeholder> }` belongs
// to the plugin, with the account id beside it for Cloudflare. An entry with
// any other field was written by someone else.
export function isPlaceholderEntry(
  entry: StoredEntry,
  provider: string,
): boolean {
  if (!entry) return false
  const { type, key, ...rest } = entry
  if (type !== 'api' || key !== placeholderFor(provider)) return false
  const extra = Object.keys(rest)
  if (!extra.length) return true
  return (
    provider === cloudflareProvider &&
    extra.length === 1 &&
    storedAccountId(entry) !== undefined
  )
}

// The account id stored beside a login, when it is the metadata's only field.
export function storedAccountId(entry: StoredEntry): string | undefined {
  const metadata = entry?.metadata
  if (!metadata || typeof metadata !== 'object') return undefined
  const fields = Object.entries(metadata)
  return fields.length === 1 &&
    fields[0]?.[0] === 'accountId' &&
    typeof fields[0][1] === 'string'
    ? fields[0][1]
    : undefined
}
