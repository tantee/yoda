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
 * gives them only where an admin allows code to run without a sandbox (as for `verifySandbox: "none"`).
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

/** The denied tool calls in a few words each (a Bash command, or the tool's name), deduplicated, at most 20. */
export function deniedCalls(denials: readonly Denial[] | undefined): string[] {
  const out = new Set<string>()
  for (const d of denials ?? []) {
    const input = d.tool_input as { command?: unknown } | undefined
    const text = d.tool_name === 'Bash' && typeof input?.command === 'string' ? input.command.replace(/\s+/g, ' ').trim().slice(0, 160) : (d.tool_name ?? '').slice(0, 80)
    if (text) out.add(text)
    if (out.size >= 20) break
  }
  return [...out]
}

/**
 * The task result's note on what the runner's policy refused the agent, and what the runner did about it. `buildHeld`:
 * the repository's build and test commands were not given to the agent on this machine (`codeBuildTools`).
 */
export function policyNote(denied: readonly string[], leftovers: boolean, buildHeld = false): string | null {
  const lines: string[] = []
  if (denied.length) {
    lines.push(
      'คำสั่งที่ runner ไม่อนุญาตให้ agent รัน / Commands the runner\'s tool policy refused the agent:',
      ...denied.map((d) => `- \`${d.replaceAll('`', "'")}\``),
      buildHeld
        ? 'runner นี้ไม่ให้ agent รัน build และ test ของ repository บนเครื่องนี้ (โค้ดที่ AI เขียนจะรันนอก sandbox) ผู้ดูแลระบบเปิดได้ที่ Runners → "Allow runners to check code without a sandbox" หรือเจ้าของ runner ตั้ง codeBuildTools: "on" ถ้าเปิด verify การตรวจของ runner จะรัน test ใน container ให้ / This runner does not let the agent run the repository\'s build and tests on this machine (code the AI wrote would run outside a sandbox). An admin allows it with Runners → "Allow runners to check code without a sandbox", or the runner\'s owner sets codeBuildTools: "on"; with verify on, the runner\'s checks run the tests in a container.'
        : 'ถ้าต้องให้ agent รันได้ เพิ่มใน allowedTools ของ runner / To let agents run them, add them to the runner\'s allowedTools.',
    )
  }
  if (leftovers) lines.push('agent ไม่ได้ commit เอง runner จึง commit และ push ให้ / The agent left its changes uncommitted: the runner committed and pushed them itself.')
  return lines.length ? lines.join('\n') : null
}
