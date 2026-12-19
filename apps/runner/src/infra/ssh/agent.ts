import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { b64Decode } from '@yoda/shared'

/**
 * A per-job `ssh-agent` (§4.4, §5): the key goes into it over its socket, straight from memory, with a lifetime; it is
 * never written to disk, put in an environment variable or on a command line. The agent is killed after the job.
 */

export class AgentError extends Error {
  override name = 'AgentError'
}

const MAGIC = 'openssh-key-v1\0'

function readU32(buf: Uint8Array, at: number): number {
  return ((buf[at]! << 24) | (buf[at + 1]! << 16) | (buf[at + 2]! << 8) | buf[at + 3]!) >>> 0
}

function readString(buf: Uint8Array, at: number): { value: Uint8Array; next: number } {
  if (at + 4 > buf.length) throw new AgentError('key is cut short')
  const len = readU32(buf, at)
  if (at + 4 + len > buf.length) throw new AgentError('key is cut short')
  return { value: buf.subarray(at + 4, at + 4 + len), next: at + 4 + len }
}

/** How many SSH-wire fields each key type's private part has before the comment (agent order = file order). */
const PRIVATE_FIELDS: Record<string, number> = {
  'ssh-ed25519': 2, // pub, priv
  'ssh-rsa': 6, // n, e, d, iqmp, p, q
  'ecdsa-sha2-nistp256': 3, // curve, Q, d
  'ecdsa-sha2-nistp384': 3,
  'ecdsa-sha2-nistp521': 3,
}

/**
 * The private key fields of an unencrypted `openssh-key-v1` key, in the order the agent's ADD_IDENTITY message takes
 * them (type, the type's fields, comment). Encrypted keys and other formats are refused (convert with `ssh-keygen -p`).
 */
export function agentKeyFields(pem: string): Uint8Array {
  const m = /-----BEGIN OPENSSH PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END OPENSSH PRIVATE KEY-----/.exec(pem)
  if (!m) throw new AgentError('not an OpenSSH private key')
  const buf = b64Decode(m[1]!.replace(/\s+/g, ''))
  try {
    if (new TextDecoder().decode(buf.subarray(0, MAGIC.length)) !== MAGIC) throw new AgentError('not an OpenSSH private key')
    const cipher = readString(buf, MAGIC.length)
    if (new TextDecoder().decode(cipher.value) !== 'none') throw new AgentError('the key has a passphrase; import it without one')
    const kdf = readString(buf, cipher.next)
    const kdfOpts = readString(buf, kdf.next)
    if (readU32(buf, kdfOpts.next) !== 1) throw new AgentError('one key per file')
    const pub = readString(buf, kdfOpts.next + 4)
    const priv = readString(buf, pub.next).value
    if (readU32(priv, 0) !== readU32(priv, 4)) throw new AgentError('the key does not check out')
    const type = readString(priv, 8)
    const name = new TextDecoder().decode(type.value)
    const n = PRIVATE_FIELDS[name]
    if (!n) throw new AgentError(`key type ${name} is not supported`)
    let at = type.next
    for (let i = 0; i < n; i++) at = readString(priv, at).next
    at = readString(priv, at).next // comment
    return priv.slice(8, at)
  } finally {
    buf.fill(0)
  }
}

const SSH_AGENTC_ADD_ID_CONSTRAINED = 25
const SSH_AGENT_CONSTRAIN_LIFETIME = 1
const SSH_AGENT_SUCCESS = 6

/** Adds a key to the agent at `socket` for `lifetimeSeconds` (the agent forgets it then, whatever happens to us). */
export function addKey(socket: string, pem: string, lifetimeSeconds: number): Promise<void> {
  const fields = agentKeyFields(pem)
  const body = new Uint8Array(1 + fields.length + 5)
  body[0] = SSH_AGENTC_ADD_ID_CONSTRAINED
  body.set(fields, 1)
  body[1 + fields.length] = SSH_AGENT_CONSTRAIN_LIFETIME
  new DataView(body.buffer).setUint32(2 + fields.length, lifetimeSeconds)
  fields.fill(0)
  const msg = new Uint8Array(4 + body.length)
  new DataView(msg.buffer).setUint32(0, body.length)
  msg.set(body, 4)
  body.fill(0)
  return new Promise((resolve, reject) => {
    const s = connect(socket)
    const chunks: Buffer[] = []
    s.on('connect', () => {
      s.write(msg, () => msg.fill(0))
    })
    s.on('data', (c: Buffer) => {
      chunks.push(c)
      const all = Buffer.concat(chunks)
      if (all.length >= 5) {
        s.end()
        if (all[4] === SSH_AGENT_SUCCESS) resolve()
        else reject(new AgentError('the agent refused the key'))
      }
    })
    s.on('error', () => reject(new AgentError('cannot reach the agent')))
    s.setTimeout(10_000, () => {
      s.destroy()
      reject(new AgentError('the agent did not answer'))
    })
  })
}

export type Agent = { socket: string; stop: () => Promise<void> }

/** Starts `ssh-agent -D -a <dir>/agent.sock` (foreground) and waits for its socket. */
export async function startAgent(dir: string, opts: { command?: string; env: NodeJS.ProcessEnv }): Promise<Agent> {
  const socket = join(dir, 'agent.sock')
  const child: ChildProcess = spawn(opts.command ?? 'ssh-agent', ['-D', '-a', socket], { stdio: ['ignore', 'ignore', 'ignore'], env: opts.env })
  let exited = false
  child.on('exit', () => (exited = true))
  child.on('error', () => (exited = true))
  for (let i = 0; i < 100 && !existsSync(socket); i++) {
    if (exited) throw new AgentError('ssh-agent did not start (is openssh-client installed?)')
    await new Promise((r) => setTimeout(r, 50))
  }
  if (!existsSync(socket)) {
    child.kill('SIGKILL')
    throw new AgentError('ssh-agent did not start')
  }
  return {
    socket,
    stop: () =>
      new Promise<void>((resolve) => {
        if (exited) return resolve()
        child.once('exit', () => resolve())
        child.kill('SIGTERM')
        setTimeout(() => {
          child.kill('SIGKILL')
          resolve()
        }, 2000).unref()
      }),
  }
}
