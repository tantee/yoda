import { describe, expect, it } from 'vitest'
import { issueRefOf, leftoverCommitMessage, parsePorcelain, scopeOf, typeOf } from '../src/commit-message.js'
import { commitRules } from '../src/prompt.js'

// 1.79.0: the runner's fallback commit describes the change instead of "yoda: uncommitted changes from agent run".

describe('leftover commit message', () => {
  it('reads git status --porcelain', () => {
    expect(parsePorcelain('M  src/a.ts\nA  src/b.ts\nD  old.txt\nR  x.ts -> y.ts\n?? new.md\n')).toEqual([
      { status: 'modified', path: 'src/a.ts' },
      { status: 'added', path: 'src/b.ts' },
      { status: 'deleted', path: 'old.txt' },
      { status: 'renamed', path: 'y.ts' },
      { status: 'added', path: 'new.md' },
    ])
  })

  it('takes the type from what the files are and the scope from the folder they share', () => {
    expect(typeOf(['src/test/java/com/x/NoteTest.java', 'web/src/note.spec.ts'])).toBe('test')
    expect(typeOf(['README.md', 'docs/guide.md'])).toBe('docs')
    expect(typeOf(['pom.xml', 'package-lock.json'])).toBe('build')
    expect(typeOf(['.gitlab-ci.yml'])).toBe('ci')
    expect(typeOf(['src/main/java/Note.java', 'README.md'])).toBe('chore')
    expect(scopeOf(['src/main/java/com/acme/order/Note.java', 'src/main/java/com/acme/order/NoteRepo.java'])).toBe('order')
    expect(scopeOf(['apps/web/src/a.ts', 'apps/api/src/b.ts'])).toBeNull()
    expect(scopeOf(['a.ts'])).toBeNull()
  })

  it('a Conventional Commit subject (at most 72 characters), the files and the issue in the body', () => {
    const msg = leftoverCommitMessage(
      [
        { status: 'modified', path: 'src/main/java/com/acme/order/Note.java' },
        { status: 'added', path: 'src/main/java/com/acme/order/NoteResolver.java' },
        { status: 'added', path: 'src/main/java/com/acme/order/NoteMapper.java' },
      ],
      { issueRef: '#42', summary: 'Added the note field to the order. Then tidied up.' },
    )
    const [subject, blank, ...rest] = msg.split('\n')
    expect(subject).toBe('chore(order): update Note.java, NoteResolver.java and 1 more')
    expect(subject!.length).toBeLessThanOrEqual(72)
    expect(blank).toBe('')
    const body = rest.join('\n')
    expect(body).toContain('Added the note field to the order.')
    expect(body).not.toContain('Then tidied up')
    expect(body).toContain('- A src/main/java/com/acme/order/NoteResolver.java')
    expect(body).toContain('Refs: #42')
    expect(leftoverCommitMessage([{ status: 'added', path: 'test/a.test.ts' }]).split('\n')[0]).toBe('test: add a.test.ts')
    expect(issueRefOf({ issueIid: 7 })).toBe('#7')
    expect(issueRefOf({ issueIid: null })).toBeNull()
  })

  it('the agent is told to commit per change with messages the runner allows', () => {
    const text = commitRules({ issueRef: '#9', checks: { names: ['install', 'test'], where: 'container' } }).join('\n')
    expect(text).toContain('Conventional Commits')
    expect(text).toContain('Refs: #9')
    expect(text).toContain('Never use a heredoc')
    expect(text).toContain('yoda-check <install|test>')
    expect(text).toContain("runner's sandbox container")
    expect(commitRules({ issueRef: null, checks: null }).join('\n')).not.toMatch(/Refs:|yoda-check/)
  })
})
