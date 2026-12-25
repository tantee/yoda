import { randomUUID } from 'node:crypto'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { secretLine, type LookItemJob, type LookReport } from '@yoda/shared'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { cleanOutput, lookLoop, lookLog, runItem, runLook, type LookCore } from '../src/infra/ssh/look.js'
import { readerBody } from '../src/infra/ssh/look-readers.js'
import { SECRET_GREP, commandProperties, commandScript, readCommandOutput, unitName } from '../src/infra/ssh/look-sandbox.js'
import { McpToolError } from '../src/core.js'
import { tempDir } from './helpers.js'

/** Looking sessions without a server (the real ones: infra-look-systemd.test.ts). */

const SESSION = randomUUID()
const sleep = () => new Promise<void>((r) => setTimeout(r, 5))
type Result = { code: number; stdout: string; stderr: string; timedOut: boolean }
const res = (stdout: string, code = 0): Result => ({ code, stdout, stderr: '', timedOut: false })

function setup(o: { mode?: 'off' | 'readers' | 'commands'; commands?: boolean; sandbox?: string; answer?: (script: string, stdin?: string) => Result | Promise<Result>; active?: () => boolean; write?: () => void } = {}) {
  const reports: LookReport[] = []
  const ran: { script: string; stdin?: string }[] = []
  const core: LookCore = {
    infraLookClaim: async () => ({ session: null }),
    infraLookNext: async () => ({ active: o.active?.() ?? true, item: null }),
    infraLookReport: async (r) => (reports.push(r), { active: true }),
  }
  const ctx = {
    core,
    deps: { log: () => undefined, look: { mode: o.mode ?? 'commands', servers: [] } } as never,
    job: { sessionId: SESSION, commands: o.commands ?? true, scope: { appLogs: false, names: false }, patientNumber: 'HN######' } as never,
    root: async (script: string, x: { stdin?: string } = {}) => {
      if (/^systemctl kill/.test(script)) return res('gone\n')
      ran.push({ script, stdin: x.stdin })
      return o.answer?.(script, x.stdin) ?? res('')
    },
    sandbox: { state: o.sandbox ?? 'ok', version: '1', systemd: 252, failed: [], copied: 1, leftOut: 1 } as never,
    used: { disk: 0, dockerSizes: false },
    write: o.write ?? (() => undefined),
    secrets: ['s3cr3t-login-value'],
    t: { sleep, pollMs: 5 },
  }
  const run = (item: Partial<LookItemJob>) => runItem(ctx, { id: randomUUID(), seq: 1, kind: 'command', args: { command: 'id' }, ...item } as LookItemJob)
  return { run, reports, ran, ctx, core }
}
const nonceOf = (script: string) => /check ([0-9a-f]{32}) /.exec(script)![1]!
const last = (r: LookReport[]) => r.at(-1) as Extract<LookReport, { type: 'item' }>

describe('a command the AI wrote', () => {
  it.each([
    ['the runner has only readers on', { mode: 'readers' as const }],
    ['core did not allow commands', { commands: false }],
    ['the sandbox did not pass', { sandbox: 'failed' }],
    ['the systemd is old', { sandbox: 'old_systemd' }],
  ])('never runs when %s', async (_n, o) => {
    const s = setup(o)
    await s.run({})
    expect(s.ran).toEqual([])
    expect(last(s.reports)).toMatchObject({ status: 'refused' })
  })

  it('goes in on standard input only, and nothing of the output is used without the check of that very unit', async () => {
    const good = setup({ answer: (script) => res(`${nonceOf(script)} ok\nuid=61184\n`) })
    await good.run({ args: { command: 'id # marker-of-the-command' } })
    expect(good.ran[0]!.stdin).toBe('id # marker-of-the-command')
    expect(good.ran[0]!.script).not.toContain('marker-of-the-command')
    expect(last(good.reports)).toMatchObject({ status: 'done', output: 'uid=61184\n' })
    for (const out of ['uid=0\n', `${'a'.repeat(32)} ok\nuid=0\n`]) {
      const s = setup({ answer: () => res(out) })
      await expect(s.run({})).rejects.toMatchObject({ why: 'check_failed' })
      expect(last(s.reports)).toMatchObject({ status: 'refused' })
      expect(last(s.reports).output).not.toContain('uid=0')
    }
    const failed = setup({ answer: (script) => res(`${nonceOf(script)} failed network sockets\n`, 97) })
    await expect(failed.run({})).rejects.toMatchObject({ why: 'check_failed', detail: 'network, sockets' })
  })

  it('waits for a busy server without ending the session', async () => {
    const s = setup({ answer: () => res('The server is too busy now.\n', 75) })
    await s.run({})
    expect(s.ran[0]!.script).toMatch(/^awk .*loadavg/)
    expect(last(s.reports)).toMatchObject({ status: 'busy' })
  })

  it('does not run when it cannot be logged', async () => {
    const s = setup({
      write: () => {
        throw new Error('disk full')
      },
    })
    await expect(s.run({})).rejects.toThrow()
    expect(s.ran).toEqual([])
  })

  it('is stopped on the server when the session ends while it runs, and its output is dropped', async () => {
    let calls = 0
    const s = setup({ active: () => ++calls < 3, answer: (script) => new Promise((r) => setTimeout(() => r(res(`${nonceOf(script)} ok\nlate\n`)), 80)) })
    await expect(s.run({})).rejects.toMatchObject({ why: 'gone' })
    expect(s.reports).toEqual([])
  })
})

describe('what leaves the runner', () => {
  it("is masked: the login's own secret, named secrets, command lines and telling file names", () => {
    const out = cleanOutput('a s3cr3t-login-value b\ntoken=abc\nDec 1 sudo[1]: bob : COMMAND=/bin/x --pw hunter2\n12\t/var/backup-password=x.sql\nplain', false, ['s3cr3t-login-value']).text
    for (const s of ['s3cr3t-login-value', 'abc', 'hunter2', 'password=x']) expect(out).not.toContain(s)
    expect(out).toContain('plain')
  })
  it('a Thai ID or a patient number: only that there was one', async () => {
    const s = setup({ answer: () => res('visit HN123456\n') })
    await s.run({ kind: 'reader', args: { reader: 'services' } })
    expect(last(s.reports)).toMatchObject({ status: 'withheld', output: 'patient_number' })
  })
  it("a digits-only patient number is not looked for in the numbers of Yoda's own readers, but in a command's", async () => {
    const df = '/dev/sda1      6553600 1000030 5553570   16% /\n'
    const s = setup({ answer: (script) => res(/look\/check/.test(script) ? `${nonceOf(script)} ok\n${df}` : df) })
    ;(s.ctx.job as { patientNumber: string }).patientNumber = '#######'
    await s.run({ kind: 'reader', args: { reader: 'disks' } })
    expect(last(s.reports)).toMatchObject({ status: 'done', output: df })
    await s.run({ args: { command: 'df -i' } })
    expect(last(s.reports)).toMatchObject({ status: 'withheld', output: 'patient_number' })
  })
})

describe('readers', () => {
  it('refuses what is not a reader, reads the disks for a limited time, and asks Docker for its sizes once', async () => {
    const s = setup()
    await s.run({ kind: 'reader', args: { reader: 'cat', path: '/etc/shadow' } })
    expect(s.ran).toEqual([])
    await s.run({ kind: 'reader', args: { reader: 'docker', what: 'sizes' } })
    await s.run({ kind: 'reader', args: { reader: 'docker', what: 'sizes' } })
    expect(s.ran).toHaveLength(1)
    s.ctx.used.disk = 1000
    await s.run({ kind: 'reader', args: { reader: 'files', path: '/var' } })
    expect(last(s.reports)).toMatchObject({ status: 'refused' })
    expect(s.ran).toHaveLength(1)
  })
  it('never prints an environment, a label or a command line', () => {
    const scope = { appLogs: true, names: true }
    const all = [{ reader: 'container', id: 'abcdefabcdef' }, { reader: 'service', unit: 'a.service', lines: 5 }, { reader: 'processes', sort: 'cpu' }, { reader: 'docker', what: 'containers' }].map((r) => readerBody(r as never, scope)).join('\n')
    expect(all).toMatch(/\nimage=\{\{\.Config\.Image\}\}\nstatus=/) // docker prints a written \n as it stands
    expect(all).not.toMatch(/Environment|\.Env|Labels|\.Cmd|\.Args|ExecStart|\bargs\b|systemctl (status|cat)|\.Health\.Log/)
  })
})

describe('the sandbox', () => {
  it('hides every file line that the masking would hide', () => {
    const lines = [
      'password=x', 'PASSWD: x', 'secret: y', 'db_pwd = z', 'api_key=1', 'apikey: 1', 'access-key: q', 'private_key=1', 'Authorization: Basic abc', 'token = q', 'postgres://user:pw@db/x', '-----BEGIN RSA PRIVATE KEY-----',
      ['gl', 'pat-abcdefghijklmnopqrst'].join(''), ['gh', 'p_abcdefghijklmnopqrstuvwxyz0123456789'].join(''), 'root:$6$abc$def:1:0', 'auth_basic_user_file /etc/x', 'requirepass foo', 'bearer abc',
    ]
    for (const l of lines) {
      const hit = spawnSync('grep', ['-qiE', '-e', SECRET_GREP], { input: `${l}\n` }).status === 0
      expect(hit || !secretLine(l), l).toBe(true)
    }
  })
  it('names units by session and refuses what is not one', () => {
    expect(unitName(SESSION, 3)).toBe(`yoda-look-${SESSION}-3.service`)
    expect(() => commandProperties('../../etc')).toThrow()
    expect(() => commandScript(SESSION, unitName(SESSION, 1), 'x; id')).toThrow()
    expect(readCommandOutput('', 'a'.repeat(32))).toEqual({ ok: false, failed: ['not-started'] })
  })
})

describe('the session', () => {
  it('ends before it connects when its log cannot be written, or the switch is off', async () => {
    const tmp = tempDir()
    try {
      const file = join(tmp.dir, 'not-a-folder')
      writeFileSync(file, '')
      const host = { assetId: SESSION, address: '10.0.0.1', port: 22, sudoMode: 'nopasswd', sudo: null, login: { loginUser: 'yoda-ops' } }
      const job = { sessionId: SESSION, host, expiresAt: new Date(Date.now() + 60_000).toISOString(), scope: { appLogs: false, names: false }, commands: true, patientNumber: '' } as never
      const { core, reports } = setup()
      await runLook(core, { log: () => undefined, opsLogDir: file, look: { mode: 'commands', servers: [] } } as never, job, { sleep })
      await runLook(core, { log: () => undefined, look: { mode: 'commands', servers: [] } } as never, job, { sleep })
      await runLook(core, { log: () => undefined, opsLogDir: tmp.dir, look: { mode: 'off', servers: [] } } as never, job, { sleep })
      expect(reports.map((r) => r.type === 'ended' && r.reason)).toEqual(['log_failed', 'log_failed', 'runner_refused'])
      const write = lookLog(join(tmp.dir, 'log'), SESSION)
      write({ a: 1 })
      chmodSync(join(tmp.dir, 'log'), 0o700)
    } finally {
      tmp.remove()
    }
  })
  it('the loop says what the runner allows also when that is nothing, and waits an hour for an older core', async () => {
    const said: string[] = []
    const waits: number[] = []
    const stop = new AbortController()
    let n = 0
    const core = { infraLookClaim: async ({ mode }: { mode: string }) => {
      said.push(mode)
      if (++n === 2) throw new McpToolError('unknown_tool')
      return { session: null }
    } } as never
    await lookLoop(core, { log: () => undefined, look: { mode: 'off', servers: [] } } as never, { signal: stop.signal, sleep: async (ms) => {
      waits.push(ms)
      if (waits.length === 2) stop.abort()
    } })
    expect(said).toEqual(['off', 'off'])
    expect(waits).toEqual([60_000, 3_600_000])
  })
  it('the loop says once that Yoda does not answer, and asks less often then', async () => {
    const log: string[] = []
    const waits: number[] = []
    const stop = new AbortController()
    const core = { infraLookClaim: async () => {
      throw new McpToolError('unavailable')
    } } as never
    await lookLoop(core, { log: (l: string) => void log.push(l), look: { mode: 'readers', servers: [] } } as never, { signal: stop.signal, sleep: async (ms) => {
      waits.push(ms)
      if (waits.length === 3) stop.abort()
    } })
    expect(log).toHaveLength(1)
    expect(waits).toEqual([30_000, 30_000, 30_000])
  })
})
