import type { ServingConsumer } from './serving.js'

// Cloudflare Workers AI puts the person's account id in the request path. The
// hosts read it from their own setting or from this variable, neither of which
// holds a key.
export const cloudflareProvider = 'cloudflare-workers-ai'
export const cloudflareAccountVariable = 'CLOUDFLARE_ACCOUNT_ID'

/**
 * The account ids the vault lists for a provider's enabled rows, in routing
 * order. A row whose account id the vault doesn't know yet is left out. These
 * only let a host build the provider: each request gets the account id of the
 * receipt that serves it.
 */
export function listedAccountIds(
  consumer: Pick<ServingConsumer, 'routingRows' | 'snapshot'> | undefined,
): string[] {
  const roster = consumer?.snapshot?.()
  if (!roster || roster.saved) return []
  const listed = new Map(
    roster.rows.map((row) => [row.routeId, row.accountIdentity]),
  )
  return (consumer?.routingRows() ?? []).flatMap((row) => {
    const account = listed.get(row.id)
    return account ? [account] : []
  })
}
