import { Readable, Writable } from 'node:stream'
import { type MenuAction, runMenu } from '@cortexkit/common-auth/auth-menu'
import type {
  ClaustrumConsumer,
  ClaustrumDiscoveryHub,
} from '@cortexkit/common-auth/claustrum'
import {
  classifyVaultFailure,
  isDeclined,
  VAULT_HOST_STATUS,
} from '@cortexkit/common-auth/claustrum'
import { command } from './names.js'
import { unlimitedVaultWait, type VaultWait } from './vault-wait.js'

export type MenuConsumer = Pick<ClaustrumConsumer, 'snapshot' | 'reorder'>
export type MenuHub = Pick<
  ClaustrumDiscoveryHub,
  'watchState' | 'keptReceiptState' | 'refusals' | 'refresh'
>

export interface VaultMenuOptions {
  authority(): Promise<'host' | 'vault' | 'local' | 'unreadable'>
  hub: MenuHub
  consumers: ReadonlyMap<string, MenuConsumer>
  providerStatus(provider: string): string | Promise<string>
  latestRefusal?: ReadonlyMap<string, string>
  /** Limits how long the text waits on the vault; without it, no limit. */
  wait?: VaultWait
}

export const menuUsage = `${command} [status | accounts | refusals | reorder <provider> <route-id> ...]`

/** A text-only projection of the shared menu; it never reads host stdin. */
export async function vaultMenuText(
  options: VaultMenuOptions,
  args = '',
): Promise<string> {
  const wait = options.wait ?? unlimitedVaultWait
  // Re-read authority even for account lists and refused reorder requests.
  const authority = await wait.for(
    options.authority().catch(() => 'unreadable' as const),
  )
  const vaultOn = authority === 'host' || authority === 'vault'
  const [verb = '', provider, ...ids] = args.trim().split(/\s+/u)
  if (verb === 'reorder') {
    if (!vaultOn)
      return 'claustrum-auth: vault mode is off or unreadable; no order was changed.'
    const consumer = provider && options.consumers.get(provider)
    if (!consumer || !ids.length) return menuUsage
    // Changing the order is the command's own work: it never starts after the
    // limit has passed, and the limit never interrupts it.
    wait.begin()
    try {
      const result = await consumer.reorder(ids)
      return `claustrum-auth: ${provider} order ${result.outcome}.`
    } catch {
      return 'claustrum-auth: order refused; include every route id exactly once, in the desired order.'
    }
  }
  if (verb && !['status', 'accounts', 'refusals'].includes(verb))
    return menuUsage
  if (provider) return menuUsage
  let reachability: string = vaultOn
    ? 'reachable'
    : authority === 'local'
      ? 'off'
      : 'unreadable'
  if (vaultOn)
    reachability = await wait.for(
      options.hub.refresh().then(
        () => 'reachable',
        (error) =>
          classifyVaultFailure(error) === 'unreachable'
            ? 'unreachable'
            : 'refused',
      ),
    )
  const status: string[] = []
  if (!verb || verb === 'status') {
    const outage = options.hub.keptReceiptState()
    status.push(
      `Vault mode: ${authority === 'host' ? VAULT_HOST_STATUS : authority === 'vault' ? 'on' : authority === 'local' ? 'off' : 'unreadable'}`,
      `Watch: ${options.hub.watchState()}`,
      `Vault: ${reachability}`,
      `Outage receipts: ${outage.active ? 'active' : 'none'}`,
    )
    for (const provider of options.consumers.keys()) {
      const state = await wait.for(
        (async () => options.providerStatus(provider))().catch(
          () => 'unreadable',
        ),
      )
      status.push(`${provider}: ${state}`)
      const refusal = options.latestRefusal?.get(provider)
      if (refusal) status.push(`  Latest request refusal: ${refusal}`)
    }
  }
  if (!verb || verb === 'accounts') {
    const accounts = [...options.consumers].map(
      ([provider, consumer]) =>
        [provider, vaultOn ? consumer.snapshot() : undefined] as const,
    )
    status.push(
      accounts.some(([, roster]) => roster?.saved)
        ? 'Accounts (routing order; includes accounts saved earlier):'
        : 'Accounts (routing order):',
    )
    for (const [provider, roster] of accounts) {
      const rows = roster?.rows ?? []
      status.push(`${provider}: ${rows.length} vault account(s)`)
      for (const [index, row] of rows.entries()) {
        const declined = isDeclined(
          roster?.declined ?? [],
          row.credentialId,
          row.accountIdentity,
        )
        status.push(
          `  ${index + 1}. ${row.label} [${row.routeId}]: ${row.state}, ${row.enabled ? 'enabled' : 'disabled'}${declined ? ', declined' : ''}${row.stale ? ', stale' : ''}`,
        )
      }
    }
    if (!options.consumers.size) status.push('No provider is available yet.')
  }
  if (!verb || verb === 'refusals') {
    const refusals = vaultOn ? options.hub.refusals() : undefined
    status.push('Refused vault rows:')
    if (!refusals) status.push('Unknown (no current complete discovery).')
    else {
      for (const row of refusals.refused)
        status.push(`  ${row.credentialId ?? '(unnamed)'}: ${row.code}`)
      if (!refusals.refused.length) status.push('None.')
      status.push(`Rows left to other plugins: ${refusals.notMine}`)
    }
  }
  const actions: MenuAction[] = [
    { id: 'status', label: `${command} status`, run() {} },
    { id: 'accounts', label: `${command} accounts`, run() {} },
    { id: 'refusals', label: `${command} refusals`, run() {} },
    {
      id: 'reorder',
      label: `${command} reorder <provider> <route-id> ...`,
      run() {},
    },
  ]
  let text = ''
  await runMenu({
    title: 'claustrum-auth plugin',
    status,
    actions,
    terminal: {
      input: Object.assign(Readable.from([]), {
        isTTY: false,
        setRawMode() {},
      }),
      output: new Writable({
        write(chunk, _encoding, done) {
          text += String(chunk)
          done()
        },
      }),
    },
  })
  return text.trimEnd()
}
