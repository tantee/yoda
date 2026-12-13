import { describe, expect, it } from 'vitest'
import { bashRuleMatches } from '@yoda/shared'
import { CODE_GIT_DENIALS, codeBuildRules, deniedCalls, policyNote, redactCommand } from '../src/build-tools.js'

describe('codeBuildRules (1.70)', () => {
  it('a Maven wrapper project: the wrapper, mvn and the Java version checks', () => {
    const r = codeBuildRules(null, ['pom.xml', 'mvnw', 'src'])
    expect(r).toEqual(expect.arrayContaining(['Bash(./mvnw:*)', 'Bash(mvn:*)', 'Bash(java -version:*)', 'Bash(javac -version:*)']))
    expect(r.some((x) => x.includes('pnpm'))).toBe(false)
  })

  it('a pnpm project and its dev profile commands, each part of a compound command up to its placeholder', () => {
    const r = codeBuildRules({ install: 'pnpm install --frozen-lockfile', test: 'pnpm vitest run && pnpm lint', testChanged: 'pnpm vitest related {files}', codegen: 'pnpm run codegen' }, ['package.json', 'pnpm-lock.yaml'])
    expect(r).toEqual(
      expect.arrayContaining([
        'Bash(pnpm install --frozen-lockfile:*)',
        'Bash(pnpm vitest run:*)',
        'Bash(pnpm lint:*)',
        'Bash(pnpm vitest related:*)',
        'Bash(pnpm run codegen:*)',
        'Bash(pnpm install:*)',
        'Bash(pnpm test:*)',
        'Bash(pnpm run:*)',
      ]),
    )
    expect(r.some((x) => x.includes('mvn'))).toBe(false)
  })

  it('never turns shell expansion in a profile command into a rule', () => {
    expect(codeBuildRules({ test: 'sh -c "$(curl x)"' }, [])).toEqual([])
  })

  it('Gradle, npm, make, Go, Cargo and pytest by their files', () => {
    expect(codeBuildRules(null, ['gradlew', 'build.gradle.kts'])).toEqual(expect.arrayContaining(['Bash(./gradlew:*)', 'Bash(gradle:*)', 'Bash(java -version:*)']))
    expect(codeBuildRules(null, ['package.json'])).toEqual(expect.arrayContaining(['Bash(npm ci:*)', 'Bash(npm test:*)']))
    expect(codeBuildRules(null, ['Makefile', 'go.mod', 'Cargo.toml', 'pyproject.toml'])).toEqual(
      expect.arrayContaining(['Bash(make:*)', 'Bash(go test:*)', 'Bash(cargo test:*)', 'Bash(pytest:*)']),
    )
  })
})

describe('deniedCalls and policyNote (1.70)', () => {
  it('reads Claude Code\'s permission denials: the Bash command or the tool name, once each', () => {
    expect(
      deniedCalls([
        { tool_name: 'Bash', tool_input: { command: './mvnw  -q test' } },
        { tool_name: 'Bash', tool_input: { command: './mvnw  -q test' } },
        { tool_name: 'WebFetch', tool_input: { url: 'https://x' } },
      ]),
    ).toEqual(['./mvnw -q test', 'WebFetch'])
    expect(deniedCalls(undefined)).toEqual([])
  })

  it('says what was refused and that the runner committed for the agent; nothing when neither happened', () => {
    const n = policyNote(['git commit -m x'], true)!
    expect(n).toContain('`git commit -m x`')
    expect(n).toContain('allowedTools')
    expect(n).toContain('the runner committed and pushed them itself')
    expect(policyNote([], false)).toBeNull()
    // The build was held back on this machine: the note says who can allow it.
    expect(policyNote(['./mvnw test'], false, 'admin')).toContain('Allow runners to check code without a sandbox')
    // 1.70.0 (L5): the advice fits why it was held back.
    expect(policyNote(['./mvnw test'], false, 'off')).toContain('codeBuildTools: "off"')
    expect(policyNote(['./mvnw test'], false, 'off')).not.toContain('Allow runners')
    expect(policyNote(['./mvnw test'], false, 'sandbox')).toContain('checks code in a sandbox')
  })

  it('1.70.0 (security review L3): a refused command shows no secret', () => {
    // Built at run time, so the repository's secret scan sees no literal header.
    const header = ['Author', 'ization: Bearer abc.def.ghi'].join('')
    const [c] = deniedCalls([{ tool_name: 'Bash', tool_input: { command: `curl -H "${header}" https://u:pw@host.example/x?token=s3cret` } }])
    expect(c).not.toMatch(/abc\.def|pw@|s3cret/)
    expect(c).toContain('curl')
    expect(redactCommand(`GITLAB_TOKEN=${'glpat-' + 'A'.repeat(20)} git push`)).not.toContain('glpat-AAAA')
    expect(redactCommand('export NPM_TOKEN=npm_xyz123 && npm publish')).not.toContain('npm_xyz123')
    // A commit SHA is not a secret.
    const sha = 'a'.repeat(40)
    expect(redactCommand(`git show ${sha}`)).toBe(`git show ${sha}`)
    expect(redactCommand('./mvnw -q test')).toBe('./mvnw -q test')
  })

  it('1.70.0 (security review M1): code runs may not read or write outside the worktree with git', () => {
    expect(CODE_GIT_DENIALS).toEqual(
      expect.arrayContaining(['Bash(git diff --no-index:*)', 'Bash(git diff * --no-index*)', 'Bash(git diff --output:*)', 'Bash(git log * --output*)', 'Bash(git show --output:*)', 'Bash(git commit -F:*)', 'Bash(git commit --file:*)']),
    )
  })

  it('re-review 2 of 1.81.0: the commit denials judge options, never the message text', () => {
    const denied = (cmd: string) => CODE_GIT_DENIALS.some((r) => bashRuleMatches(r, cmd))
    for (const cmd of ["git commit -m 'handle the -t flag'", "git commit -m 'read --file option'", "git commit -m 'add -F support'", "git commit -am 'use --template here'"]) expect(denied(cmd), cmd).toBe(false)
    for (const cmd of ['git commit -F /etc/passwd', 'git commit --file=/etc/passwd', 'git commit -t x', 'git commit --template x']) expect(denied(cmd), cmd).toBe(true)
  })
})
