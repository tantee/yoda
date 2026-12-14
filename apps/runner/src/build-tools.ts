import type { DevProfile } from '@yoda/shared'

/**
 * 1.70.0: what the agent of a code run may run besides the runner's `allowedTools`.
 *
 * Before 1.70 a code run's agent got only the configured `allowedTools` (by default the yoda tools and five git
 * commands), so on a Java project it could not run `./mvnw test` or `mvn`, and on a runner whose `allowedTools` was
 * set by hand it could not even commit. The prompt still asked it to run the tests and commit, so it worked blind and
 * said so in its summary. Now a code run always gets the git commands it needs to commit on its branch
 * (`CODE_GIT_RULES`; pushing and switching branches stay denied), and, where `codeBuildTools` allows it, the
 * repository's build and test commands: the dev profile's commands and the build tools the repository's default branch
 * shows (`codeBuildRules`). Those run code the agent wrote as the runner's user, outside the checks' sandbox, so `auto`
 * gives them only on a runner whose checks already run on its host (`verifySandbox: "none"`) where an admin allows
 * that. Since 1.70.0 a code run's agent has the agent environment (no credentials or secrets, git pushing nowhere) and
 * may not change `.git`; its git is the wrapper of `git-guard.ts`, which keeps it inside the worktree (`CODE_GIT_DENIALS`
 * is only a first line: prefix rules cannot follow git's option parsing).
 */

/** Git commands an agent needs to commit its work on the run's branch (denials in `disallowedTools` still win). */
export const CODE_GIT_RULES = [
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git restore:*)',
  'Bash(git rm:*)',
  'Bash(git mv:*)',
]

/**
 * What the code run's git commands may never do (1.70.0, security review M1): read or write a file outside the
 * worktree (`git diff --no-index`, `--output=<file>`, a commit message read from a file). Prefix rules, and the same
 * with a wildcard for the option after others.
 */
export const CODE_GIT_DENIALS = [
  'Bash(git diff --no-index:*)',
  'Bash(git diff * --no-index*)',
  ...['diff', 'log', 'show'].flatMap((c) => [`Bash(git ${c} --output:*)`, `Bash(git ${c} * --output*)`]),
  // Re-review 2 of 1.81.0 (note): only the option right after `commit`. A wildcard form (`git commit * -F *`) also
  // matched a message that mentions the option (`-m 'add -F support'`); the git guard parses the options as git does
  // and refuses these anywhere, and the supervisor's policy refuses them too.
  ...['-F', '-t', '--file', '--template'].map((o) => `Bash(git commit ${o}:*)`),
]

/**
 * 1.80.0: a code run's git may list branches (`git branch --show-current`, the supervisor allows it): the default
 * blanket denial gives way to the denials of what changes a branch. A list the operator wrote stays as written.
 */
export const CODE_BRANCH_DENIALS = ['-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description'].flatMap((o) => [
  `Bash(git branch ${o}:*)`,
  `Bash(git branch * ${o}*)`,
])
/** A code run's denials: the operator's, with the blanket `git branch` denial narrowed to what changes a branch. */
export const codeDenials = (disallowed: readonly string[], opts: { push?: boolean } = {}): string[] => {
  // 1.82.0: with the runner's git broker, the agent pushes its task branch (the git guard and the supervisor take the
  // push apart: only that branch, a fast-forward or --force-with-lease), so the blanket push denial gives way.
  const out = opts.push ? disallowed.filter((t) => t !== 'Bash(git push:*)') : [...disallowed]
  return out.includes('Bash(git branch:*)') ? [...out.filter((t) => t !== 'Bash(git branch:*)'), ...CODE_BRANCH_DENIALS] : out
}
/**
 * The Bash deny rules of a code run, for the supervisor (security re-review of 1.81.0, R-M1): it matches them again on
 * each command with its wrappers off (`rtk git commit`, `command git commit`).
 */
export const codeBashDenials = (disallowed: readonly string[], opts: { push?: boolean } = {}): string[] =>
  [...codeDenials(disallowed, opts), ...CODE_GIT_DENIALS].filter((r) => r === 'Bash' || r.startsWith('Bash('))

const rule = (cmd: string) => `Bash(${cmd}:*)`

/** The commands of a dev profile command line, each up to its first placeholder (`{files}`, `{port}`). */
function profileParts(cmd: string): string[] {
  return cmd
    .split(/&&|\|\||;|\|/)
    .map((p) => p.split(/\{(files|port)\}/)[0]!.trim())
    .filter((p) => p.length >= 2 && !/[`$<>()\n]/.test(p))
}

/**
 * The build and test commands of a repository: its dev profile's commands, and the build tools its top-level files
 * (`files`, on the default branch) show. Claude Code rules, prefix-matched.
 */
export function codeBuildRules(profile: DevProfile | null | undefined, files: string[]): string[] {
  const out = new Set<string>()
  for (const key of ['install', 'test', 'testChanged', 'lint', 'typecheck', 'coverage', 'codegen', 'seed', 'start'] as const) {
    const cmd = profile?.[key]
    if (cmd) for (const p of profileParts(cmd)) out.add(rule(p))
  }
  const has = (f: string) => files.includes(f)
  let jvm = false
  if (has('mvnw')) out.add(rule('./mvnw')).add(rule('sh mvnw')).add(rule('sh ./mvnw'))
  if (has('pom.xml')) {
    out.add(rule('mvn'))
    jvm = true
  }
  if (has('gradlew')) out.add(rule('./gradlew'))
  if (has('build.gradle') || has('build.gradle.kts') || has('settings.gradle') || has('settings.gradle.kts')) {
    out.add(rule('gradle'))
    jvm = true
  }
  if (jvm || has('mvnw') || has('gradlew')) for (const v of ['java -version', 'java --version', 'javac -version', 'javac --version']) out.add(rule(v))
  if (has('package.json')) {
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm'
    for (const sub of ['install', 'test', 'run']) out.add(rule(`${pm} ${sub}`))
    if (pm === 'npm') out.add(rule('npm ci'))
  }
  if (has('Makefile') || has('makefile')) out.add(rule('make'))
  if (has('go.mod')) for (const sub of ['build', 'test', 'vet']) out.add(rule(`go ${sub}`))
  if (has('Cargo.toml')) for (const sub of ['build', 'test', 'check']) out.add(rule(`cargo ${sub}`))
  if (has('pyproject.toml') || has('setup.py') || has('pytest.ini') || has('tox.ini')) out.add(rule('pytest')).add(rule('python -m pytest')).add(rule('python3 -m pytest'))
  return [...out]
}

/** A permission denial as Claude Code reports it (`permission_denials` of its result event). */
export type Denial = { tool_name?: string; tool_input?: unknown }

/**
 * A denied command as the task shows it (security review L3): what looks like a secret is cut out (an
 * `Authorization` or token header's value, `token=`/`password=` values, a URL's user and password, long tokens).
 */
export function redactCommand(cmd: string): string {
  return cmd
    .replace(/((?:authorization|private-token|x-api-key|api-key|x-auth-token|cookie)\s*:\s*)(?:(?:bearer|basic|token)\s+)?[^\s'"]+/gi, '$1…')
    .replace(/\b([A-Za-z0-9_]*(?:token|secret|password|passwd|apikey|api_key|key)[A-Za-z0-9_]*\s*[=:]\s*)(['"]?)[^\s'"]+\2/gi, '$1…')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi, '$1…@')
    .replace(/\b(?:gh[pousr]_|glpat-|github_pat_|yoda_rt_|xox[abp]-|sk-)[A-Za-z0-9_-]{8,}/g, '…')
    .replace(/\b(?![0-9a-f]{40,64}\b)[A-Za-z0-9+/_-]{40,}={0,2}/g, '…')
}

/** The denied tool calls in a few words each (a Bash command, redacted, or the tool's name), deduplicated, at most 20. */
export function deniedCalls(denials: readonly Denial[] | undefined): string[] {
  const out = new Set<string>()
  for (const d of denials ?? []) {
    const input = d.tool_input as { command?: unknown } | undefined
    const text = d.tool_name === 'Bash' && typeof input?.command === 'string' ? redactCommand(input.command.replace(/\s+/g, ' ').trim()).slice(0, 160) : (d.tool_name ?? '').slice(0, 80)
    if (text) out.add(text)
    if (out.size >= 20) break
  }
  return [...out]
}

/**
 * Why the repository's build and test commands were not given to the agent (`codeBuildTools`): `off`, the runner's
 * owner turned them off; `sandbox`, (auto) this runner checks code in a sandbox, so builds stay there; `admin`, (auto)
 * the admin does not allow code to run without a sandbox. Null: given, or the repository shows none.
 */
export type BuildHeld = 'off' | 'sandbox' | 'admin' | null

const HELD_ADVICE: Record<Exclude<BuildHeld, null>, string> = {
  off: 'เจ้าของ runner ปิดไว้ (codeBuildTools: "off") ตั้งเป็น "on" ถ้าต้องการให้ agent รัน build และ test บนเครื่องนี้ / The runner\'s owner turned this off (codeBuildTools: "off"); set it to "on" to let the agent build and test on this machine.',
  sandbox:
    'runner นี้ตรวจโค้ดใน sandbox (verifySandbox) agent จึงรัน build และ test ผ่าน `yoda-check` ใน sandbox แทนการเรียกเครื่องมือโดยตรง (ตั้งแต่ 1.79.0) ถ้าต้องการให้ agent รันเองบนเครื่องนี้ เจ้าของ runner ตั้ง codeBuildTools: "on" / This runner checks code in a sandbox (verifySandbox), so the agent runs builds and tests with `yoda-check` in that sandbox instead of calling the build tool directly (since 1.79.0); to let it run them on this machine, the runner\'s owner sets codeBuildTools: "on".',
  admin:
    'ผู้ดูแลระบบยังไม่อนุญาตให้รันโค้ดนอก sandbox เปิดได้ที่ Runners → "Allow runners to check code without a sandbox" หรือเจ้าของ runner ตั้ง codeBuildTools: "on" / An admin has not allowed code to run without a sandbox: Runners → "Allow runners to check code without a sandbox", or the runner\'s owner sets codeBuildTools: "on".',
}

/**
 * The task result's note on what the runner's policy refused the agent, and what the runner did about it. `held`: why
 * the repository's build and test commands were not given to the agent on this machine (`codeBuildTools`).
 */
export function policyNote(denied: readonly string[], leftovers: boolean, held: BuildHeld = null): string | null {
  const lines: string[] = []
  if (denied.length) {
    lines.push(
      'คำสั่งที่ runner ไม่อนุญาตให้ agent รัน / Commands the runner\'s tool policy refused the agent:',
      ...denied.map((d) => `- \`${d.replaceAll('`', "'")}\``),
      held
        ? `runner นี้ไม่ให้ agent รัน build และ test ของ repository บนเครื่องนี้ (โค้ดที่ AI เขียนจะรันนอก sandbox) / This runner does not let the agent run the repository's build and tests on this machine (code the AI wrote would run outside a sandbox). ${HELD_ADVICE[held]}`
        : 'ถ้าต้องให้ agent รันได้ เพิ่มใน allowedTools ของ runner / To let agents run them, add them to the runner\'s allowedTools.',
    )
  }
  if (leftovers) lines.push('agent ไม่ได้ commit เอง runner จึง commit และ push ให้ / The agent left its changes uncommitted: the runner committed and pushed them itself.')
  return lines.length ? lines.join('\n') : null
}
