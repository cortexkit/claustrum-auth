import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript-api'
import { bundleOptions } from './build-options.ts'

const requiredRuntimeExternals = [
  '@cortexkit/claustrum-client',
  '@cortexkit/subc-client',
  '@cortexkit/private-files',
]

export function assertImportShape(source: string) {
  const file = ts.createSourceFile(
    'bundle.js',
    source,
    ts.ScriptTarget.Latest,
    true,
  )
  const imports = new Set<string>()
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (node.moduleSpecifier.text === '@cortexkit/private-files')
        throw new Error('private-files must load lazily, never statically')
      imports.add(node.moduleSpecifier.text)
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const argument = node.arguments[0]
      // Only @cortexkit/private-files, the Windows backend, loads lazily. Vault clients stay static, and
      // relative or computed imports could hide unreviewed runtime chunks.
      if (
        !argument ||
        !ts.isStringLiteral(argument) ||
        argument.text !== '@cortexkit/private-files'
      )
        throw new Error('Lazy imports are forbidden except private-files')
      imports.add(argument.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return imports
}

export function assertExternalImports(source: string) {
  const imports = assertImportShape(source)
  for (const name of requiredRuntimeExternals) {
    if (!imports.has(name)) throw new Error(`${name} was not kept external`)
  }
}

export function assertNoChunks(files: string[], entries: string[]) {
  const expected = new Set(
    entries.flatMap((entry) => [`${entry}.js`, `${entry}.d.ts`]),
  )
  const unexpected = files.filter((file) => !expected.has(file))
  if (unexpected.length)
    throw new Error(
      `Unexpected bundle outputs (lazy chunks or test entries): ${unexpected.join(', ')}`,
    )
  for (const entry of entries) {
    if (!files.includes(`${entry}.js`))
      throw new Error(`Missing bundle entry: ${entry}`)
  }
}

export async function checkExternalProbe(root = process.cwd()) {
  const scratch = path.join(root, 'target', 'scratch')
  await mkdir(scratch, { recursive: true })
  const directory = await mkdtemp(path.join(scratch, 'external-probe-'))
  // The plugin entries do not yet import the external runtime dependencies.
  // Exercise the production options with those packages so an unused external
  // list cannot pass unnoticed.
  await symlink(
    path.join(root, 'packages', 'core', 'node_modules'),
    path.join(directory, 'node_modules'),
    'junction',
  )
  const entry = path.join(directory, 'entry.ts')
  await writeFile(
    entry,
    requiredRuntimeExternals
      .filter((name) => name !== '@cortexkit/private-files')
      .map(
        (name, index) =>
          `export * as dependency${index} from ${JSON.stringify(name)};`,
      )
      .join('\n') +
      '\nexport const backend = () => import("@cortexkit/private-files");',
  )
  try {
    const result = await Bun.build({
      ...bundleOptions,
      entrypoints: [entry],
      outdir: path.join(directory, 'dist'),
    })
    if (!result.success)
      throw new AggregateError(result.logs, 'External probe failed to build')
    const [output] = result.outputs
    if (!output || result.outputs.length !== 1)
      throw new Error('External probe emitted lazy chunks')
    assertExternalImports(await output.text())
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function checkExternals(root = process.cwd()) {
  await checkExternalProbe(root)
  for (const [name, entries] of [
    ['opencode', ['index', 'server', 'setup-bin']],
    ['pi', ['index']],
  ] as const) {
    const dist = path.join(root, 'packages', name, 'dist')
    // providers.json is data for other programs; no entry imports it.
    const code = (await readdir(dist)).filter(
      (file) => file !== 'providers.json',
    )
    assertNoChunks(code, [...entries])
    for (const entry of entries) {
      const source = await readFile(path.join(dist, `${entry}.js`), 'utf8')
      assertImportShape(source)
    }
  }
  console.log(
    'External boundary passed: claustrum-client, subc-client and private-files remain bare imports; no lazy chunks.',
  )
}

if (import.meta.main) await checkExternals()
