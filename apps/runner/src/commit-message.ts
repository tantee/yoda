/**
 * 1.79.0: the message of the commit the runner makes when the agent left changes uncommitted (a fallback: the agent is
 * told to commit each logical change itself, `commitRules` in prompt.ts). Before 1.79 every such commit read
 * "yoda: uncommitted changes from agent run", so a merge request's history said nothing. Now the message is a
 * Conventional Commit made from the change itself: its type from what the files are (tests, docs, build files), its
 * scope from the folder they share, the subject from what happened to them, the files in the body, and the issue.
 */

/** One changed path as `git status --porcelain` shows it. */
export type LeftoverChange = { status: 'added' | 'modified' | 'deleted' | 'renamed'; path: string }

/** `git status --porcelain` (v1) lines into changes (untracked files count as added). */
export function parsePorcelain(out: string): LeftoverChange[] {
  const changes: LeftoverChange[] = []
  for (const line of out.split('\n')) {
    if (line.length < 4) continue
    const code = line.slice(0, 2)
    let path = line.slice(3)
    if (path.includes(' -> ')) path = path.split(' -> ')[1]!
    path = path.replace(/^"(.*)"$/, '$1')
    const status = code.includes('R') ? 'renamed' : code.includes('D') ? 'deleted' : code === '??' || code.includes('A') ? 'added' : 'modified'
    changes.push({ status, path })
  }
  return changes
}

const TEST = /(^|\/)(test|tests|__tests__|spec|e2e)\/|\.(test|spec)\.[a-z]+$|(^|\/)[^/]*Test\.(java|kt)$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/
const DOCS = /\.(md|mdx|rst|adoc|txt)$|(^|\/)docs?\//i
const BUILD = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties|go\.(mod|sum)|Cargo\.(toml|lock)|pyproject\.toml|requirements[^/]*\.txt|Dockerfile|Makefile)$|(^|\/)\.mvn\//
const CI = /(^|\/)(\.gitlab-ci\.yml|\.github\/workflows\/)/

/** The Conventional Commit type the files show (`chore` when they are a mix that says nothing more). */
export function typeOf(paths: string[]): string {
  if (!paths.length) return 'chore'
  if (paths.every((p) => CI.test(p))) return 'ci'
  if (paths.every((p) => TEST.test(p))) return 'test'
  if (paths.every((p) => DOCS.test(p) && !TEST.test(p))) return 'docs'
  if (paths.every((p) => BUILD.test(p))) return 'build'
  return 'chore'
}

const GENERIC = new Set(['src', 'main', 'java', 'kotlin', 'lib', 'app', 'apps', 'packages', 'test', 'tests', 'com', 'org', 'resources', 'internal', 'pkg'])

/** The folder the files share, as a scope (the first meaningful one), or null. */
export function scopeOf(paths: string[]): string | null {
  if (!paths.length) return null
  const parts = paths.map((p) => p.split('/').slice(0, -1))
  const common: string[] = []
  for (let i = 0; ; i++) {
    const seg = parts[0]![i]
    if (seg === undefined || !parts.every((x) => x[i] === seg)) break
    common.push(seg)
  }
  const named = common.filter((s) => !GENERIC.has(s.toLowerCase()))
  const scope = named.at(-1) ?? null
  return scope && /^[A-Za-z0-9._-]{1,30}$/.test(scope) ? scope : null
}

const base = (p: string) => p.split('/').at(-1) ?? p

/** The subject after `type(scope): `, at most `max` characters. */
function subjectOf(changes: LeftoverChange[], max: number): string {
  const verbs = new Set(changes.map((c) => c.status))
  const verb = verbs.size === 1 ? { added: 'add', deleted: 'remove', renamed: 'rename', modified: 'update' }[[...verbs][0]!] : 'update'
  if (changes.length === 1) return `${verb} ${base(changes[0]!.path)}`.slice(0, max)
  const names = changes.map((c) => base(c.path))
  let text = `${verb} ${names.slice(0, 2).join(', ')}`
  if (names.length > 2) text += ` and ${names.length - 2} more`
  return text.length <= max ? text : `${verb} ${changes.length} files`
}

/**
 * The commit message for the agent's leftovers. `issueRef`: `#12` (or a full reference) for a `Refs:` line; `summary`:
 * the agent's own summary, when the run has one, its first sentence in the body.
 */
export function leftoverCommitMessage(changes: LeftoverChange[], opts: { issueRef?: string | null; summary?: string | null } = {}): string {
  const paths = changes.map((c) => c.path)
  const type = typeOf(paths)
  const scope = scopeOf(paths)
  const head = `${type}${scope ? `(${scope})` : ''}: `
  const subject = `${head}${subjectOf(changes, 72 - head.length)}`
  const mark = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } as const
  const files = changes.slice(0, 30).map((c) => `- ${mark[c.status]} ${c.path}`)
  if (changes.length > 30) files.push(`- … and ${changes.length - 30} more`)
  const first = opts.summary?.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/)[0]?.slice(0, 300)
  const body = [
    first ? first : null,
    'Committed by the Yoda runner: the agent left these changes uncommitted.',
    files.join('\n'),
    opts.issueRef ? `Refs: ${opts.issueRef}` : null,
  ].filter(Boolean)
  return [subject, '', ...body.flatMap((b, i) => (i ? ['', b!] : [b!]))].join('\n')
}

/** The issue reference a commit names for a repository's issue (`#12`), or null. */
export const issueRefOf = (repo: { issueIid?: number | null } | undefined): string | null => (repo?.issueIid ? `#${repo.issueIid}` : null)
