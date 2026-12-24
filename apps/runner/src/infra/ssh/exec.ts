import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knownHostsName, parseKnownHostsLine, sha256Fingerprint, b64Decode, type AuthMethod, type BundleHost, type ScannedHostKey } from '@yoda/shared'
import { addKey, startAgent, type Agent } from './agent.js'

/**
 * Running fixed, read-only commands on a host over SSH (§5): a per-job folder (0700) with a known_hosts built from the
 * pin only, the login's key in a per-job agent or its password served once to SSH_ASKPASS over a unix socket in that
 * folder. Connection options are fixed here; nothing the host or core sends can change them.
 */

export type SshTools = { ssh: string; keyscan: string; agent: string }
export const DEFAULT_TOOLS: SshTools = { ssh: 'ssh', keyscan: 'ssh-keyscan', agent: 'ssh-agent' }

export type RunResult = { code: number; stdout: string; stderr: string; timedOut: boolean }

/** A minimal environment for the ssh tools: no inherited variables (tokens, proxies, the runner's own SSH_AUTH_SOCK). */
export function toolEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C', LC_ALL: 'C', ...extra }
}

const MAX_OUTPUT = 4 * 1024 * 1024

export function run(command: string, args: string[], opts: { env: NodeJS.ProcessEnv; stdin?: string; timeoutMs: number }): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    let timedOut = false
    const take = (into: Buffer[]) => (c: Buffer) => {
      size += c.length
      if (size <= MAX_OUTPUT) into.push(c)
    }
    child.stdout.on('data', take(out))
    child.stderr.on('data', take(err))
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, opts.timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ code: 127, stdout: '', stderr: `${command}: not found`, timedOut: false })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 255, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut })
    })
    child.stdin.on('error', () => undefined)
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin)
    else child.stdin.end()
  })
}

/** Host key algorithms ssh should offer for a pinned key type (an `ssh-rsa` pin accepts the SHA-2 signatures). */
export function hostKeyAlgorithms(pinned: string): string {
  return pinned === 'ssh-rsa' ? 'rsa-sha2-512,rsa-sha2-256,ssh-rsa' : pinned
}

/** Quotes `text` for a POSIX shell. */
export const shQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`

export type HostSession = {
  /** Runs a fixed command on the host; `stdin` (the sudo password for `sudo -S`) goes through a pipe. */
  exec: (command: string, opts?: { stdin?: string; timeoutMs?: number }) => Promise<RunResult>
  close: () => Promise<void>
  /** A password login: the last question ssh passed on that was not a plain password question (left unanswered). */
  refusedPrompt?: () => string | null
}

/**
 * A plain password question, as OpenSSH asks it for `password` (`user@host's password:`) and as PAM usually asks it
 * through keyboard-interactive (`Password:`, `(user@host) Password:`). Anything else (a one-time code, "new password",
 * a token) is not answered (1.120.0).
 */
export function plainPasswordPrompt(prompt: string): boolean {
  return /^(\([^()\n]{1,200}\) )?([^\s'()]{1,200}'s )?password:$/i.test(prompt.trim())
}

/** A prompt as it may be shown: letters, digits and a few marks, at most 80 characters. */
export const promptText = (prompt: string) => prompt.replace(/[^A-Za-z0-9 :()'@._-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)

/**
 * Opens what a host needs for one job: the folder, the pinned known_hosts, and the login (key in a fresh agent, or a
 * password server for SSH_ASKPASS). `secret` is the login's value in memory; it is never written anywhere.
 */
export async function openHost(host: BundleHost, secret: { privateKey?: string; password?: string }, opts: { tools: SshTools; lifetimeSeconds: number; connectTimeout?: number; authMethod?: AuthMethod; connectTo?: string }): Promise<HostSession> {
  const dir = mkdtempSync(join(tmpdir(), 'yoda-ssh-'))
  chmodSync(dir, 0o700)
  let agent: Agent | null = null
  let pwServer: Server | null = null
  // The password socket answers once per ssh call (security review of #205, L2): `exec` arms it for one connection,
  // the first connection disarms it, and anything else that connects gets nothing.
  let armed = false
  let refused: string | null = null
  const cleanup = async () => {
    await agent?.stop().catch(() => undefined)
    await new Promise<void>((r) => (pwServer ? pwServer.close(() => r()) : r()))
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const known = join(dir, 'known_hosts')
    // Re-check of #280, A9: `connectTo` is the address the runner resolved and checked; ssh connects there and matches
    // the pin under an alias, so it does not look the name up again.
    const alias = opts.connectTo ? 'yoda-checked-host' : null
    writeFileSync(known, `${alias ?? knownHostsName(host.address, host.port)} ${host.hostKey.algorithm} ${host.hostKey.key}\n`, { mode: 0o600 })
    const env: Record<string, string> = {}
    const args = [
      '-F', '/dev/null',
      '-o', `UserKnownHostsFile=${known}`,
      '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'UpdateHostKeys=no',
      '-o', 'CheckHostIP=no',
      '-o', `HostKeyAlgorithms=${hostKeyAlgorithms(host.hostKey.algorithm)}`,
      '-o', 'ForwardAgent=no',
      '-o', 'ForwardX11=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'PermitLocalCommand=no',
      '-o', 'ControlMaster=no',
      '-o', `ConnectTimeout=${opts.connectTimeout ?? 10}`,
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-o', 'LogLevel=ERROR',
      '-o', 'IdentitiesOnly=yes',
      ...(alias ? ['-o', `HostKeyAlias=${alias}`] : []),
    ]
    if (host.login.kind === 'ssh_key') {
      if (!secret.privateKey || !host.login.publicKey) throw new Error('no key')
      agent = await startAgent(dir, { command: opts.tools.agent, env: toolEnv(dir) })
      await addKey(agent.socket, secret.privateKey, opts.lifetimeSeconds)
      const pub = join(dir, 'login.pub')
      writeFileSync(pub, `${host.login.publicKey}\n`, { mode: 0o600 })
      args.push('-o', 'BatchMode=yes', '-o', `IdentityAgent=${agent.socket}`, '-o', `IdentityFile=${pub}`, '-o', 'PreferredAuthentications=publickey', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no')
    } else {
      if (!secret.password) throw new Error('no password')
      const sock = join(dir, 'pw.sock')
      const password = secret.password
      // 1.120.0: askpass sends the question first; only a plain password question gets the password (once per call).
      pwServer = createServer({ allowHalfOpen: true }, (c) => {
        let prompt = ''
        c.setEncoding('utf8')
        c.on('data', (d: string) => {
          if (prompt.length < 400) prompt += d
        })
        c.on('end', () => {
          if (!plainPasswordPrompt(prompt)) {
            refused = promptText(prompt) || '?'
            return c.end()
          }
          if (!armed) return c.end()
          armed = false
          c.end(`${password}\n`)
        })
        c.on('error', () => undefined)
      })
      await new Promise<void>((r, j) => pwServer!.listen(sock, () => r()).once('error', j))
      chmodSync(sock, 0o600)
      const askpass = join(dir, 'askpass')
      // Reads the password from the job's own socket: never from an environment variable, an argument or a file.
      writeFileSync(
        askpass,
        `#!/bin/sh\nexec ${shQuote(process.execPath)} -e ${shQuote(`const c=require('net').connect(${JSON.stringify(sock)});c.end(String(process.argv[1]||'').slice(0,400));c.pipe(process.stdout)`)} -- "$1"\n`,
        { mode: 0o700 },
      )
      Object.assign(env, { SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'none' })
      const kbd = opts.authMethod === 'keyboard-interactive'
      args.push(
        '-o', 'BatchMode=no',
        '-o', `PreferredAuthentications=${kbd ? 'keyboard-interactive' : 'password'}`,
        '-o', `KbdInteractiveAuthentication=${kbd ? 'yes' : 'no'}`,
        '-o', `PasswordAuthentication=${kbd ? 'no' : 'yes'}`,
        '-o', 'PubkeyAuthentication=no',
        '-o', 'NumberOfPasswordPrompts=1',
        '-o', 'IdentityAgent=none',
      )
    }
    args.push('-p', String(host.port), '-l', host.login.loginUser ?? 'root')
    return {
      exec: async (command, o = {}) => {
        armed = !!pwServer
        try {
          return await run(opts.tools.ssh, [...args, '--', opts.connectTo ?? host.address, command], { env: toolEnv(dir, env), stdin: o.stdin, timeoutMs: o.timeoutMs ?? 90_000 })
        } finally {
          armed = false
        }
      },
      close: cleanup,
      refusedPrompt: () => refused,
    }
  } catch (err) {
    await cleanup()
    throw err
  }
}

/** What an ssh failure means for the host, from its exit code and message (never forwarded as is). */
export function classifyFailure(r: RunResult): 'host_key_changed' | 'auth_failed' | 'unreachable' | 'failed' {
  if (r.code !== 255) return 'failed'
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key for .* has changed|No .* host key is known/i.test(r.stderr)) return 'host_key_changed'
  if (/Permission denied|Too many authentication failures|Authentication failed/i.test(r.stderr)) return 'auth_failed'
  return 'unreachable'
}

/** The methods in ssh's "Permission denied (publickey,password)." (lowercase names, at most 10). */
export function deniedMethods(stderr: string): string[] | null {
  const m = /Permission denied \(([a-z0-9@,.-]{1,300})\)/i.exec(stderr)
  return m ? m[1]!.toLowerCase().split(',').filter(Boolean).slice(0, 10) : null
}

/** Why a password login did not get in, in the plain terms Add server shows (1.120.0). */
export function loginFailure(r: RunResult): 'host_key_changed' | 'wrong_password' | 'passwords_off' | 'refused' | 'timeout' | 'unreachable' | 'failed' {
  const why = classifyFailure(r)
  if (why === 'host_key_changed') return why
  if (why === 'auth_failed') {
    const methods = deniedMethods(r.stderr)
    return methods && !methods.includes('password') && !methods.includes('keyboard-interactive') ? 'passwords_off' : 'wrong_password'
  }
  if (why === 'failed') return 'failed'
  if (/Connection refused/i.test(r.stderr)) return 'refused'
  if (r.timedOut || /timed out/i.test(r.stderr)) return 'timeout'
  return 'unreachable'
}

/**
 * Which login methods a server offers `user` (1.120.0): ssh with every method turned off gets the server's list from
 * its answer to no credential at all. Nothing secret is sent; the host key must be one of `keys` (the scan's).
 */
export async function probeAuthMethods(address: string, port: number, user: string, keys: readonly ScannedHostKey[], tools: SshTools): Promise<string[] | null> {
  if (!keys.length) return null
  const dir = mkdtempSync(join(tmpdir(), 'yoda-probe-'))
  chmodSync(dir, 0o700)
  try {
    const known = join(dir, 'known_hosts')
    writeFileSync(known, keys.map((k) => `${knownHostsName(address, port)} ${k.algorithm} ${k.key}\n`).join(''), { mode: 0o600 })
    const r = await run(
      tools.ssh,
      [
        '-F', '/dev/null',
        '-o', `UserKnownHostsFile=${known}`,
        '-o', 'GlobalKnownHostsFile=/dev/null',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'UpdateHostKeys=no',
        '-o', 'CheckHostIP=no',
        '-o', 'BatchMode=yes',
        '-o', 'PreferredAuthentications=none',
        '-o', 'PubkeyAuthentication=no',
        '-o', 'PasswordAuthentication=no',
        '-o', 'KbdInteractiveAuthentication=no',
        '-o', 'GSSAPIAuthentication=no',
        '-o', 'HostbasedAuthentication=no',
        '-o', 'IdentityAgent=none',
        '-o', 'IdentitiesOnly=yes',
        '-o', 'IdentityFile=/dev/null',
        '-o', 'ConnectTimeout=10',
        '-o', 'ControlMaster=no',
        '-o', 'LogLevel=ERROR',
        '-p', String(port),
        '-l', user,
        '--', address, 'true',
      ],
      { env: toolEnv(dir), timeoutMs: 30_000 },
    )
    return deniedMethods(r.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** `ssh-keyscan` from inside the site: the host keys a host offers (public; a person confirms one). */
export async function scanHostKeys(address: string, port: number, tools: SshTools): Promise<{ keys: ScannedHostKey[]; error?: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'yoda-scan-'))
  try {
    const r = await run(tools.keyscan, ['-T', '10', '-p', String(port), '-t', 'ed25519,ecdsa,rsa', '--', address], { env: toolEnv(dir), timeoutMs: 40_000 })
    const keys: ScannedHostKey[] = []
    for (const line of r.stdout.split('\n')) {
      const k = parseKnownHostsLine(line)
      if (!k || k.hashed) continue
      if (keys.some((x) => x.key === k.key)) continue
      keys.push({ algorithm: k.algorithm, key: k.key, fingerprint: await sha256Fingerprint(b64Decode(k.key)) })
    }
    return keys.length ? { keys } : { keys, error: r.timedOut ? 'timed out' : 'no host key answered' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
