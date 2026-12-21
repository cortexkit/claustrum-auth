import { onTestFinished } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  CATALOG_TRUST_REFUSED_MESSAGE,
  CATALOG_TRUST_UNCHECKED_MESSAGE,
} from '@cortexkit/common-auth/catalog-trust'
import { createCatalogTrust } from '../src/catalog-trust.ts'

export const launchId = 'launch-list'
type State = 'verified' | 'first_release_pending' | 'withdrawn'

/**
 * A real trust file in a scratch folder and a check that reads it. Each
 * change moves the check's clock past its one-second reuse, so the next
 * request sees it without the test waiting.
 */
export async function trustFile(
  initial: { state: State; id?: string } | undefined,
  launch: string | undefined = launchId,
) {
  const scratch = path.join(
    import.meta.dir,
    '..',
    '..',
    '..',
    'target',
    'scratch',
  )
  await mkdir(scratch, { recursive: true })
  const dir = await mkdtemp(path.join(scratch, 'trust-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'trust.json')
  let clock = 0
  const set = async (next: { state: State; id?: string } | undefined) => {
    clock += 5_000
    if (!next) return rm(file, { force: true })
    await writeFile(
      file,
      JSON.stringify({
        format: 'cortexkit-catalog-trust/v1',
        state: next.state,
        id: next.id ?? launchId,
      }),
    )
  }
  await set(initial)
  const logs: string[] = []
  const trust = createCatalogTrust({
    env: {
      CORTEXKIT_MODEL_FACTS_TRUST: file,
      CORTEXKIT_MODEL_FACTS_TRUST_ID: launch,
    },
    now: () => clock,
    sleep: async () => {},
    info: (message) => logs.push(message),
  })
  return { trust, set, logs, file }
}

export const withdrawnText = CATALOG_TRUST_REFUSED_MESSAGE
export const uncheckedText = CATALOG_TRUST_UNCHECKED_MESSAGE

/** What every host must do for each state of the file. */
export const trustCases: readonly {
  name: string
  file: Parameters<typeof trustFile>[0]
  // An empty launch id reads as none given.
  launch?: string
  refusal?: string
}[] = [
  { name: 'a verified list with the launch id', file: { state: 'verified' } },
  {
    name: 'a withdrawn list',
    file: { state: 'withdrawn' },
    refusal: withdrawnText,
  },
  {
    name: 'a verified list with another id',
    file: { state: 'verified', id: 'other-list' },
    refusal: withdrawnText,
  },
  {
    name: 'a missing file with a launch id',
    file: undefined,
    refusal: uncheckedText,
  },
  {
    name: 'a missing file without a launch id',
    file: undefined,
    launch: '',
  },
]
