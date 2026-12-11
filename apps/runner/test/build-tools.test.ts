import { describe, expect, it } from 'vitest'
import { codeBuildRules, deniedCalls, policyNote } from '../src/build-tools.js'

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
    expect(policyNote(['./mvnw test'], false, true)).toContain('Allow runners to check code without a sandbox')
  })
})
