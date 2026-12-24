import { describe, expect, it } from 'vitest'
import { deniedMethods, loginFailure, plainPasswordPrompt, promptText } from '../src/infra/ssh/exec.js'
import { restrictedLine } from '../src/infra/ssh/jobs.js'

/** Add server 1.119.0: which questions get the one-time password, and the plain reasons for a refused login. */

const res = (stderr: string, extra: Partial<{ code: number; timedOut: boolean }> = {}) => ({ code: 255, stdout: '', stderr, timedOut: false, ...extra })

describe('the password goes only to a plain password question', () => {
  it('answers the questions OpenSSH and PAM ask for a password', () => {
    for (const p of ["admin@10.0.0.5's password: ", 'Password: ', 'Password:', '(admin@db1) Password: ', 'password: ']) expect(plainPasswordPrompt(p)).toBe(true)
  })
  it('answers nothing else', () => {
    for (const p of ['Verification code: ', 'One-time password (OATH) for `admin\': ', 'Current password: ', 'New password: ', 'Enter passphrase for key: ', 'Are you sure you want to continue connecting (yes/no)? ', 'Password for root and OTP: ', '']) expect(plainPasswordPrompt(p)).toBe(false)
  })
  it('shows a question only as letters, digits and a few marks', () => {
    expect(promptText('Verification\u001b[31m code:\n')).toBe('Verification 31m code:')
    expect(promptText('x'.repeat(200))).toHaveLength(80)
  })
})

describe('why a password login did not get in', () => {
  it('tells a wrong password from a server that takes keys only', () => {
    expect(deniedMethods('admin@h: Permission denied (publickey,password).')).toEqual(['publickey', 'password'])
    expect(loginFailure(res('Permission denied (publickey,password).'))).toBe('wrong_password')
    expect(loginFailure(res('Permission denied (publickey,keyboard-interactive).'))).toBe('wrong_password')
    expect(loginFailure(res('Permission denied (publickey).'))).toBe('passwords_off')
  })
  it('tells refused, timed out, unreachable and a changed key apart', () => {
    expect(loginFailure(res('ssh: connect to host 10.0.0.5 port 22: Connection refused'))).toBe('refused')
    expect(loginFailure(res('ssh: connect to host 10.0.0.5 port 22: Operation timed out'))).toBe('timeout')
    expect(loginFailure(res('', { timedOut: true }))).toBe('timeout')
    expect(loginFailure(res('ssh: Could not resolve hostname nowhere: Name or service not known'))).toBe('unreachable')
    expect(loginFailure(res('Host key verification failed.'))).toBe('host_key_changed')
    expect(loginFailure(res('', { code: 1 }))).toBe('failed')
  })
})

describe("Add server's own check of authorized_keys", () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ yoda-ops@dc-a'
  it('passes only the site key alone, with restrict and from=', () => {
    expect(restrictedLine(`restrict,from="10.20.0.15,172.17.0.1" ${key}\n`, key)).toBe(true)
    expect(restrictedLine(`${key}\n`, key)).toBe(false)
    expect(restrictedLine(`from="10.20.0.15" ${key}\n`, key)).toBe(false)
    expect(restrictedLine(`restrict,from="10.20.0.15" ${key}\nssh-ed25519 AAAAother x\n`, key)).toBe(false)
    expect(restrictedLine(`restrict,from="10.20.0.15" ssh-ed25519 AAAAother x\n`, key)).toBe(false)
  })
})
