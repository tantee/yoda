import { describe, expect, it } from 'vitest'
import { classifyGitRemote, giveBackOfErrno, giveBackBackoffMinutes, giveBackBlockedThai, giveBackThai, redactGiveBack } from '../src/index.js'

describe('give-back causes (1.81.0)', () => {
  it('classifies a failed remote git command by git\'s own lines', () => {
    expect(classifyGitRemote("git fetch failed: fatal: unable to access 'https://[host]/a.git/': The requested URL returned error: 500")).toBe('upstream_http_5xx')
    expect(classifyGitRemote('error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502\nfatal: expected flush after ref listing')).toBe('upstream_http_5xx')
    expect(classifyGitRemote("fatal: unable to access 'https://h/a.git/': Could not resolve host: h")).toBe('git_fetch')
    expect(classifyGitRemote('ssh: connect to host h port 22: Connection refused\nfatal: Could not read from remote repository.')).toBe('git_fetch')
    expect(classifyGitRemote("fatal: Authentication failed for 'https://h/a.git/'")).toBe('git_auth')
    expect(classifyGitRemote('git@h: Permission denied (publickey).')).toBe('git_auth')
    expect(classifyGitRemote("fatal: unable to access 'https://h/a.git/': The requested URL returned error: 403")).toBe('git_auth')
    expect(classifyGitRemote('something else')).toBe('other')
    expect(giveBackOfErrno('ENOSPC')).toBe('disk')
    expect(giveBackOfErrno('ENOENT')).toBeNull()
  })

  it('security review of 1.81.0 (M2): text the agent chose never makes a give-back', () => {
    for (const text of [
      'conflict markers left in error: 503.txt',
      'files still unmerged: docs/git pull.md',
      "git add failed: fatal: pathspec 'src/pull.ts' did not match any files",
      'git push failed: remote: error: 503 service unavailable.txt is a secret\nremote: The requested URL returned error: 500\nTo https://h/a.git\n ! [remote rejected] x -> x (pre-receive hook declined)',
      'remote: fatal: Authentication failed for \'x\'',
      'the agent printed no JSON result: error 502',
    ]) {
      expect(classifyGitRemote(text), text).toBe('other')
    }
  })

  it('redacts secrets and hosts, one line, at most 300 characters', () => {
    const out = redactGiveBack("git fetch origin: fatal: unable to access 'https://oauth2:glpat-abcdefghijk@gitlab.example.org:8443/lab/app.git/':\n The requested URL returned error: 500")
    expect(out).not.toMatch(/glpat|abcdefghijk|gitlab\.example\.org|oauth2/)
    expect(out).toContain('https://[host]:8443/lab/app.git')
    expect(out).toContain('error: 500')
    expect(out).not.toContain('\n')
    expect(redactGiveBack('ssh: git@git.hospital.ac.th: Permission denied')).not.toContain('hospital')
    expect(redactGiveBack('x'.repeat(1000))).toHaveLength(300)
    expect(redactGiveBack('  ')).toBe('runner error')
  })

  it('security review of 1.81.0 (L1): no host, IP address or home folder is left', () => {
    for (const [text, gone] of [
      ["fatal: unable to access 'https://h/': Could not resolve host: gitlab.int", 'gitlab.int'],
      ['Could not resolve host: gitlab.foo.co.uk', 'gitlab.foo'],
      ['ssh: connect to host gitlab-01 port 22: Connection refused', 'gitlab-01'],
      ['Failed to connect to 10.20.30.40 port 443 after 3 ms', '10.20.30.40'],
      ['Failed to connect to fe80::1:2:3 port 443', 'fe80::1:2:3'],
      ["open('/Users/somebody/work/x')", 'somebody'],
      ['cannot write /home/runner7/x', 'runner7'],
      ['C:\\Users\\someone\\x failed', 'someone'],
    ] as const) {
      expect(redactGiveBack(text), text).not.toContain(gone)
    }
    expect(redactGiveBack('ssh: connect to host gitlab-01 port 22')).toContain('port 22')
  })

  it('security re-review of 1.81.0 (L1): a host of any suffix, and an scp-style remote with no user', () => {
    for (const [text, gone] of [
      ["fatal: unable to access 'https://h/': Failed to connect to gitlab-01.example.xyz port 443 after 2 ms", 'gitlab-01'],
      ['Failed to connect to gitlab-01 port 443', 'gitlab-01'],
      ['To gitlab-01:grp/r.git\n ! [rejected] main -> main (fetch first)', 'gitlab-01'],
      ["fatal: 'gitlab-01:grp/r.git' does not appear to be a git repository", 'gitlab-01'],
      ['fatal: could not read from gitlab-01.corp.example.xyz', 'gitlab-01'],
      ['proxy gitlab-01.example.xyz:8443 refused', 'gitlab-01'],
      ['From gitlab-01:grp/r', 'gitlab-01'],
      ['ssh: Could not resolve hostname gitlab-01: nodename nor servname provided', 'gitlab-01'],
    ] as const) {
      expect(redactGiveBack(text), text).not.toContain(gone)
    }
    // Re-review 2: one-word names.
    for (const [text, gone] of [
      ['gitlab-01 port 22: Connection refused', 'gitlab-01'],
      ['fatal: repository gitlab-01:grp/r not found', 'gitlab-01'],
      ["fatal: 'gitlab-01:grp/r' does not appear to be a git repository", 'gitlab-01'],
      ['Connection reset by peer (gitlab-01)', 'gitlab-01'],
      ['Connection closed by gitlab-01 port 22', 'gitlab-01'],
    ] as const) {
      expect(redactGiveBack(text), text).not.toContain(gone)
    }
    expect(redactGiveBack('error: pathspec src/a.ts did not match')).toBe('error: pathspec src/a.ts did not match')
    expect(redactGiveBack('fatal: Not a git repository: .git/worktrees/x')).toContain('.git/worktrees/x')
    // File names stay: they say what went wrong.
    expect(redactGiveBack('hint: To fix this, pull first')).toBe('hint: To fix this, pull first')
    expect(redactGiveBack('conflict markers left in src/app.test.ts and 503.txt')).toBe('conflict markers left in src/app.test.ts and 503.txt')
    expect(redactGiveBack('ssh: connect to host gitlab-01 port 22: Connection refused')).toBe('ssh: connect to host [host] port 22: Connection refused')
  })

  it('backs off 1, 2, 5, 10, then 15 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(giveBackBackoffMinutes)).toEqual([1, 2, 5, 10, 15, 15, 15])
  })

  it('says it in Thai', () => {
    expect(giveBackThai({ category: 'upstream_http_5xx', message: 'git fetch origin: … returned error: 500' })).toBe('GitLab ตอบ 500 ตอน git fetch')
    expect(giveBackThai({ category: 'git_auth', message: 'Authentication failed' }, 'GitHub')).toBe('GitHub ไม่ยอมรับสิทธิ์ของรันเนอร์')
    expect(giveBackBlockedThai('upstream_http_5xx')).toBe('รอบพัฒนาไม่เริ่ม เพราะ GitLab ใช้ไม่ได้')
  })
})
