import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { DevProfile } from '@yoda/shared'

/**
 * Work across repositories (1.67.0): how a repository regenerates code from another repository's contract (GraphQL
 * types from a backend schema, an API client from an OpenAPI file), learnt from the repository itself, and the
 * contract files an upstream checkout offers. Read-only helpers: nothing here runs a command.
 */

export type Codegen = {
  /** The command to run in the worktree. */
  command: string
  /** Where it came from: the dev profile, a package.json script, or a codegen config file alone. */
  source: 'profile' | 'script' | 'config'
  /** The script name or config file it was found by (for the convention note). */
  by: string
  /** Codegen config files found in the repository (codegen.yml, codegen.ts, …). */
  configs: string[]
}

/** package.json script names that regenerate code from a contract, best first. */
const SCRIPT_NAMES = [/^codegen$/i, /^(graphql|gql)[:-]?codegen$/i, /^codegen[:-]/i, /^generate[:-](types|graphql|gql|api|client|schema)$/i, /^(gen|generate)$/i, /^(graphql|gql)[:-]gen(erate)?$/i]
const CONFIG_FILES = ['codegen.yml', 'codegen.yaml', 'codegen.ts', 'codegen.js', 'codegen.json', 'codegen.config.ts', 'codegen.config.js', 'graphql.config.yml', 'graphql.config.ts', 'graphql.config.js', '.graphqlrc', '.graphqlrc.yml', '.graphqlrc.json', 'apollo.config.js', 'orval.config.ts', 'openapitools.json']

/** What detection reads: a repository's top-level file names and a file's text (null when missing). */
export type RepoFiles = { list(): Promise<string[]>; read(path: string): Promise<string | null> }

/** A checkout on disk (the tests, and a fallback). */
export const filesInDir = (dir: string): RepoFiles => ({
  list: () => readdir(dir).catch(() => [] as string[]),
  read: (path) => readFile(join(dir, path), 'utf8').catch(() => null),
})

/** A script name safe to put in a command and a stored note (security review L3): no spaces, quotes or shell syntax. */
const SAFE_NAME = /^[\w:.-]{1,100}$/

/** The package manager a repository uses (its lock file), for running a script. */
function runner(top: Set<string>): string {
  if (top.has('pnpm-lock.yaml')) return 'pnpm run'
  if (top.has('yarn.lock')) return 'yarn run'
  if (top.has('bun.lockb') || top.has('bun.lock')) return 'bun run'
  return 'npm run'
}

/**
 * The repository's codegen command: the dev profile's `codegen` (a `.yoda/dev.yml` or the project settings), else a
 * package.json script that reads as one, else a codegen config without a script (`npx graphql-codegen`). Null when the
 * repository has none. The runner reads it from the default branch (`origin/<default>`), as it reads the dev profile:
 * never from a branch an agent or an import wrote.
 */
export async function detectCodegen(from: string | RepoFiles, profile: DevProfile | null | undefined): Promise<Codegen | null> {
  const files = typeof from === 'string' ? filesInDir(from) : from
  const top = new Set(await files.list())
  const configs = CONFIG_FILES.filter((f) => top.has(f))
  if (profile?.codegen) return { command: profile.codegen, source: 'profile', by: 'dev profile', configs }
  let scripts: Record<string, unknown> = {}
  try {
    const text = top.has('package.json') ? await files.read('package.json') : null
    const pkg = (text ? JSON.parse(text) : {}) as { scripts?: Record<string, unknown> }
    scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
  } catch {
    scripts = {}
  }
  const names = Object.keys(scripts).filter((k) => typeof scripts[k] === 'string' && SAFE_NAME.test(k))
  for (const re of SCRIPT_NAMES) {
    const name = names.find((n) => re.test(n))
    if (name) return { command: `${runner(top)} ${name}`, source: 'script', by: `package.json script "${name}"`, configs }
  }
  // A script that calls a known generator under another name.
  const calls = names.find((n) => /graphql-codegen|gql-gen|apollo client:codegen|openapi-generator|orval|openapi-typescript/i.test(String(scripts[n])))
  if (calls) return { command: `${runner(top)} ${calls}`, source: 'script', by: `package.json script "${calls}"`, configs }
  if (configs.some((c) => c.startsWith('codegen'))) return { command: 'npx graphql-codegen', source: 'config', by: configs.find((c) => c.startsWith('codegen'))!, configs }
  return null
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.output', 'coverage', 'vendor', 'target'])
const CONTRACT = /(\.graphqls?$|\.gql$|^schema\.json$|openapi\.(ya?ml|json)$|swagger\.(ya?ml|json)$)/i

/** Contract files (GraphQL schemas, OpenAPI documents) in a checkout, relative to it, at most `max`. */
export async function contractFiles(dir: string, max = 12, depth = 6): Promise<string[]> {
  const out: string[] = []
  const walk = async (d: string, left: number) => {
    if (left < 0 || out.length >= max) return
    let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[] = []
    try {
      entries = await readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (out.length >= max) return
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !e.name.startsWith('.')) await walk(join(d, e.name), left - 1)
      } else if (e.isFile() && CONTRACT.test(e.name)) {
        out.push(relative(dir, join(d, e.name)))
      }
    }
  }
  await walk(dir, depth)
  return out
}

/** The knowledge note that records a codegen learnt from the repository as the project's convention. */
export function codegenConvention(repoPath: string, cg: Codegen): { title: string; body: string } {
  return {
    title: `Convention: codegen in ${repoPath}`,
    body: [
      `${repoPath} regenerates code from another repository's contract with \`${cg.command}\` (found by ${cg.by}).`,
      cg.configs.length ? `Its codegen configuration: ${cg.configs.map((c) => `\`${c}\``).join(', ')}.` : '',
      'Run it after the upstream change (for example the backend\'s updated GraphQL schema) is available, and commit the generated files with the change. To make it explicit, set `codegen` in the repository\'s dev profile (`.yoda/dev.yml` or the project settings).',
    ]
      .filter(Boolean)
      .join('\n\n'),
  }
}
