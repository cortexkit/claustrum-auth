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
  // Routing says that the balance of every key offered is used up.
  | 'routing-no-balance'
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

// Where an entry accepts the placeholder, and the header the key is then sent
// in. OpenCode 2 presents the Anthropic Platform placeholder as Bearer, while
// Pi presents it as x-api-key; Anthropic itself gets the key as x-api-key.
function carriers(
  entry: ProviderEntry,
): readonly (readonly [from: Placement, to: Placement])[] {
  if (entry.placements) return entry.placements.map((kind) => [kind, kind])
  const kind = entry.placement ?? 'bearer'
  return kind === 'x-api-key'
    ? [
        [kind, kind],
        ['bearer', kind],
      ]
    : [[kind, kind]]
}

/** The header the key goes out in, or undefined without a placeholder in an accepted one. */
export function keyPlacement(
  headers: Headers,
  placeholder: string,
  entry: ProviderEntry,
): Placement | undefined {
  return carriers(entry).find(([from]) =>
    from === 'bearer'
      ? headers.get('authorization') === `Bearer ${placeholder}`
      : headers.get(from) === placeholder,
  )?.[1]
}

/** Names the headers an entry with several key headers takes, for refusal texts. */
export function keyHeaderNames(entry: ProviderEntry): string | undefined {
  const names = entry.placements?.map((kind) =>
    kind === 'bearer' ? 'Authorization' : kind,
  )
  return names && `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`
}

// Counts every header and query value that carries the placeholder. Zero is
// a request the plugin does not own. An owned request must carry it exactly
// once, in a header the entry accepts.
function placement(
  url: URL,
  headers: Headers,
  placeholder: string,
  entry: ProviderEntry,
): 'foreign' | Placement {
  let count = 0
  for (const [, value] of headers) {
    if (value.includes(placeholder)) count++
  }
  for (const [name, value] of url.searchParams) {
    if (name.includes(placeholder) || value.includes(placeholder)) count++
  }
  if (count === 0) return 'foreign'
  const placed = keyPlacement(headers, placeholder, entry)
  if (
    count !== 1 ||
    !placed ||
    (placed !== 'bearer' &&
      [...url.searchParams.keys()].some((name) => keyQueryNames.test(name)))
  )
    throw new ClaustrumAuthError('placement-refused')
  return placed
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
  const owned = placement(url, headers, placeholder, entry)
  if (owned === 'foreign') return owned
  if (entry.class === 'C' || entry.class === 'D')
    throw new ClaustrumAuthError('placement-refused')
  checkOrigin(url, entry)
  checkApi(url, entry, owned)
  return owned
}

// A key in Google's header is served only to the APIs whose replies carry usage
// that billing reads: Gemini's generateContent, and Interactions for an entry
// that names it. Any other API on the same origin is refused before any vault
// read, so it cannot send unbilled traffic with the vault key.
const geminiPath = /\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/u
const interactionsPath = /\/interactions$/u
export function checkApi(
  url: URL,
  entry: ProviderEntry,
  placed: Placement,
): void {
  if (
    placed === 'x-goog-api-key' &&
    !geminiPath.test(url.pathname) &&
    !(entry.googleInteractions && interactionsPath.test(url.pathname))
  )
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
