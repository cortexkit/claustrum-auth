import {
  redactCredentialError,
  redactCredentialResponse,
  redactCredentialText,
} from '@cortexkit/common-auth/redaction'
import type { Placement, ProviderEntry } from './providers.js'

export type Refusal =
  | 'placement-refused'
  | 'origin-refused'
  | 'api-refused'
  | 'account-missing'
  | 'account-path-invalid'
  | 'credential-shadowed'
  | 'body-too-large'
  | 'redirect-limit'
  // The vault has listed its keys, and none is usable for the provider.
  | 'no-vault-account'
  | 'accounts-not-ready'
  | 'roster-pending'
  | 'roster-unsaved'
  | 'vault-unreachable'
  | 'route-gone'
  | 'vault-mode-off'
  | 'consent-required'
  | 'routing-declined'
  // Routing knows no working key among all that the vault lists here.
  | 'routing-no-key'
  | 'routing-no-answer'

export class ClaustrumAuthError extends Error {
  constructor(readonly code: Refusal) {
    super(`claustrum-auth: ${code}`)
    this.name = 'ClaustrumAuthError'
  }
}

// An owned header-key request carries no key or token query parameter,
// whatever its value: the key travels in its header only, never in a URL.
const keyQueryNames = /^(?:key|api[-_]?key|access[-_]?token)$/iu

// Counts every header and query value that carries the placeholder. Zero is
// a request the plugin does not own. An owned request must carry it exactly
// once, in a driver-supported header. OpenCode 2 presents its Anthropic
// placeholder as Bearer, while Pi presents it as x-api-key.
export function placement(
  url: URL,
  headers: Headers,
  placeholder: string,
  kind: Placement = 'bearer',
): 'foreign' | Placement {
  let carriers = 0
  for (const [, value] of headers) {
    if (value.includes(placeholder)) carriers++
  }
  for (const [name, value] of url.searchParams) {
    if (name.includes(placeholder) || value.includes(placeholder)) carriers++
  }
  if (carriers === 0) return 'foreign'
  const bearer = headers.get('authorization') === `Bearer ${placeholder}`
  const placed =
    kind === 'bearer'
      ? bearer
      : (headers.get(kind) === placeholder ||
          (kind === 'x-api-key' && bearer)) &&
        ![...url.searchParams.keys()].some((name) => keyQueryNames.test(name))
  if (carriers !== 1 || !placed)
    throw new ClaustrumAuthError('placement-refused')
  return kind
}

// Compare the normalized scheme, host and port for HTTP and handshakes alike.
// URL canonicalizes an explicit default port before the comparison.
export function originKey(url: URL): string {
  return `${url.protocol}${url.host}`
}

export function checkOrigin(url: URL, entry: ProviderEntry): void {
  if (
    url.username ||
    url.password ||
    !entry.origins.some(
      (origin) => originKey(new URL(origin)) === originKey(url),
    )
  )
    throw new ClaustrumAuthError('origin-refused')
}

// A WebSocket handshake is checked against the entry's own handshake origins,
// never its HTTP ones: an entry without any refuses every owned handshake.
export function checkHandshakeOrigin(url: URL, entry: ProviderEntry): void {
  if (
    url.username ||
    url.password ||
    !(entry.handshakeOrigins ?? []).some(
      (origin) => originKey(new URL(origin)) === originKey(url),
    )
  )
    throw new ClaustrumAuthError('origin-refused')
}

export function checkPlacement(
  url: URL,
  headers: Headers,
  placeholder: string,
  entry: ProviderEntry,
): 'foreign' | Placement {
  const owned = placement(url, headers, placeholder, entry.placement)
  if (owned === 'foreign') return owned
  if (entry.class === 'C' || entry.class === 'D')
    throw new ClaustrumAuthError('placement-refused')
  checkOrigin(url, entry)
  checkApi(url, entry)
  return owned
}

// Google's key is served only to Gemini's generateContent API, whose replies
// carry the `usageMetadata` billing reads. Another API on the same origin,
// such as Interactions (`/v1beta/interactions`), is refused before any vault
// read, so it cannot send unbilled traffic with the vault key.
const geminiPath = /\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/u
export function checkApi(url: URL, entry: ProviderEntry): void {
  if (entry.placement === 'x-goog-api-key' && !geminiPath.test(url.pathname))
    throw new ClaustrumAuthError('api-refused')
}

export function rewriteAccount(
  url: URL,
  entry: ProviderEntry,
  account: string | undefined,
): URL {
  if (entry.class !== 'B') return url
  if (!account) throw new ClaustrumAuthError('account-missing')
  if (account === '.' || account === '..')
    throw new ClaustrumAuthError('account-path-invalid')
  const result = new URL(url)
  const segments = result.pathname.split('/')
  const prefix = entry.accountPath
  if (
    !prefix ||
    prefix.some((segment, index) => segments[index + 1] !== segment)
  )
    throw new ClaustrumAuthError('account-path-invalid')
  const index = prefix.length + 1
  if (!segments[index]) throw new ClaustrumAuthError('account-path-invalid')
  // Encode an asserted identity as one path segment, never as URL syntax.
  segments[index] = encodeURIComponent(account)
  result.pathname = segments.join('/')
  return result
}

export async function redactResponse(
  response: Response,
  secrets: readonly string[],
) {
  let result = response
  for (const secret of secrets) {
    result = await redactCredentialResponse(result, secret, 'event-stream')
  }
  const headers = new Headers(result.headers)
  for (const [name, value] of headers) {
    let redacted = value
    for (const secret of secrets)
      redacted = redactCredentialText(redacted, secret)
    headers.set(name, redacted)
  }
  return new Response(result.body, {
    status: result.status,
    statusText: result.statusText,
    headers,
  })
}

export function redactError(error: unknown, secrets: readonly string[]) {
  let result = redactCredentialError(error)
  for (const secret of secrets) result = redactCredentialError(result, secret)
  // The redactor drops a consumer error's `kind`, the fixed enum that tells a
  // withdrawn route from an unreachable vault, and hands back a plain Error.
  // Restore it so a host can name the cause; it is the library's own enum and
  // never carries request data.
  const kind = ownKind(error)
  if (kind !== undefined)
    Object.defineProperty(result, 'kind', {
      value: kind,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  return result
}

// Read only a field the error holds itself: a getter could run anything, and
// an inherited value belongs to some other object.
function ownKind(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'kind')
    return typeof descriptor?.value === 'string' ? descriptor.value : undefined
  } catch {
    // An exotic object, such as a Proxy, may refuse the lookup.
    return undefined
  }
}
