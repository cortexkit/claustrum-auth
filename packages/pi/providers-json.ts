// Writes `dist/providers.json`: the served-provider table as plain data, for a
// program that decides which models to offer on a host without running this
// plugin. docs/providers.md ("providers.json") describes every member. It
// lives here because Pi's part is computed from Pi's own model catalog.
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Api, Model } from '@earendil-works/pi-ai'
import { getModels } from '@earendil-works/pi-ai/compat'
import {
  type Host,
  type ProviderEntry,
  reservedUnlessApiKey,
  supportedProviders,
} from '../core/src/providers.ts'
import { type ServedApi, servedApis } from './src/models.ts'

export const providersSchema = 'claustrum-auth-providers/v1'

interface HostModels {
  mirror_of?: string
  skip_prefixes?: readonly string[]
  refused_packages?: readonly string[]
  api?: ServedApi
  apis?: readonly ServedApi[]
}
export interface PublishedProvider {
  service: string
  provider_ids: readonly string[]
  credential_ids: readonly string[]
  api_key_only: boolean
  origins: readonly string[]
  hosts: Partial<Record<Host, { provider: string; models: HostModels }>>
}
export interface PublishedProviders {
  schema: typeof providersSchema
  version: string
  providers: PublishedProvider[]
}

const catalogModels = (provider: string) =>
  getModels(
    provider as Parameters<typeof getModels>[0],
  ) as readonly Model<Api>[]

function hostModels(
  entry: ProviderEntry,
  host: Host,
  provider: string,
  piModels: (provider: string) => readonly Model<Api>[],
): HostModels {
  const mirror = entry.mirror
  const copied: HostModels = mirror
    ? {
        mirror_of: mirror.provider,
        ...(mirror.skipPrefixes ? { skip_prefixes: mirror.skipPrefixes } : {}),
      }
    : {}
  if (host !== 'pi')
    return {
      ...copied,
      refused_packages: entry.refusedPackages?.[host] ?? [],
    }
  const apis = servedApis(entry, piModels(provider))
  const [api] = apis
  // The plugin registers nothing for such a provider, so listing it here
  // would promise models it never offers.
  if (!api)
    throw new Error(
      `${entry.service}: Pi's catalog has no models the plugin serves`,
    )
  return { ...copied, api, ...(apis.length > 1 ? { apis } : {}) }
}

export function publishedProviders(
  version: string,
  table: readonly ProviderEntry[] = supportedProviders,
  piModels: (provider: string) => readonly Model<Api>[] = catalogModels,
): PublishedProviders {
  return {
    schema: providersSchema,
    version,
    providers: table.map((entry) => ({
      service: entry.service,
      provider_ids: entry.ids,
      credential_ids: entry.credentialIds ?? [],
      api_key_only:
        entry.exactApiKeyRow === true ||
        entry.ids.some((id) => reservedUnlessApiKey.some((r) => r === id)),
      origins: entry.origins,
      hosts: Object.fromEntries(
        (['opencode1', 'opencode2', 'pi'] as const).flatMap((host) => {
          const provider = entry.hosts[host]
          return provider
            ? [
                [
                  host,
                  {
                    provider,
                    models: hostModels(entry, host, provider, piModels),
                  },
                ],
              ]
            : []
        }),
      ),
    })),
  }
}

if (import.meta.main) {
  const name = process.argv[2]
  if (name !== 'opencode' && name !== 'pi')
    throw new Error('Expected opencode or pi')
  const directory = path.join(import.meta.dir, '..', name)
  const { version } = JSON.parse(
    await readFile(path.join(directory, 'package.json'), 'utf8'),
  ) as { version: string }
  const content = publishedProviders(version)
  await writeFile(
    path.join(directory, 'dist', 'providers.json'),
    `${JSON.stringify(content, null, 2)}\n`,
  )
  console.log(
    `${name}: wrote providers.json with ${content.providers.length} providers.`,
  )
}
