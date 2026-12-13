import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import { describeTokenSaver, findSaver, forgetTokenSavers, readSavings, resolveTokenSaver, saverEnv, saverForRun, tokenSaverFor, trustedGroups, isUserPrivateGroup, untrusted } from '../src/token-saver.js'
import { TOKEN } from './helpers.js'

// Fixtures outside the temp folder, which a trusted binary is never in (and which is world-writable on Linux).
const base = mkdtempSync(join(import.meta.dirname, '..', 'node_modules', '.yoda-token-saver-'))
const work = join(base, 'work')
const uid = process.getuid?.() ?? 0
const RTK_HELP = 'Usage: rtk [OPTIONS] <COMMAND>\n\nCommands:\n  git    Git\n  gain   Show token savings\n  proxy  Execute command without filtering\n'
const probe = (version: string, help = RTK_HELP) => (_p: string, args: string[]) => (args[0] === '--version' ? version : help)
const cfg = (over: Record<string, unknown> = {}) => RunnerConfig.parse({ coreUrl: 'http://core.invalid/', token: TOKEN, workRoot: work, ...over })
/** The real rtk on this machine, if any (the owner's Mac: /opt/homebrew/bin/rtk). */
const realRtk = (() => {
  const st = resolveTokenSaver(cfg())
  return st.saver
})()

const exe = (path: string, body = '#!/bin/sh\necho "rtk 0.37.1"\n', mode = 0o755) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
  chmodSync(path, mode)
  return realpathSync(path)
}

beforeAll(() => mkdirSync(work, { recursive: true }))
afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('resolveTokenSaver (1.81.0)', () => {
  it('is the config default: auto', () => {
    expect(cfg().tokenSaver).toBe('auto')
    expect(() => cfg({ tokenSaver: 'nope' })).toThrow()
  })

  it('pins a trusted rtk by its real path, with its version', () => {
    const bin = join(base, 'trusted', 'bin')
    const file = exe(join(base, 'trusted', 'Cellar', 'rtk'))
    symlinkSync(file, join(bin, '..', 'rtk-link'))
    const st = resolveTokenSaver(cfg(), { find: () => join(bin, '..', 'rtk-link'), probe: probe('rtk 0.37.1\n'), uid })
    expect(st).toEqual({ saver: { name: 'rtk', path: file, version: '0.37.1' } })
    expect(describeTokenSaver(st)).toBe(`rtk 0.37.1 (${file})`)
  })

  it('is off when the config says so, when none is found, or when it is another program called rtk', () => {
    const file = exe(join(base, 'other', 'rtk'))
    expect(resolveTokenSaver(cfg({ tokenSaver: 'off' }), { find: () => file, probe: probe('rtk 0.37.1') })).toMatchObject({ saver: null, why: 'off in the runner config' })
    expect(resolveTokenSaver(cfg(), { find: () => null })).toMatchObject({ saver: null })
    // The Rust Type Kit is also `rtk`: no proxy, no gain.
    expect(resolveTokenSaver(cfg(), { find: () => file, probe: probe('rtk 0.1.0', 'Usage: rtk <COMMAND>\n  check  Type-check\n'), uid }).saver).toBeNull()
    expect(resolveTokenSaver(cfg(), { find: () => file, probe: probe('something else'), uid }).saver).toBeNull()
    expect(describeTokenSaver(resolveTokenSaver(cfg({ tokenSaver: 'rtk' }), { find: () => null }))).toMatch(/^off \(no rtk on/)
  })

  it('never pins a binary in the run folders, the temp folder, writable by everyone or in such a folder', () => {
    const inWork = exe(join(work, 'run-1', 'wt', 'rtk'))
    expect(resolveTokenSaver(cfg(), { find: () => inWork, probe: probe('rtk 0.37.1'), uid }).saver).toBeNull()
    expect(untrusted(inWork, { uid, forbidden: [work] })).toContain('where runs write')
    const tmpFile = exe(join(mkdtempSync(join(realpathSync(tmpdir()), 'yoda-ts-')), 'rtk'))
    expect(untrusted(tmpFile, { uid, forbidden: [work, tmpdir()] })).toContain('where runs write')
    rmSync(join(tmpFile, '..'), { recursive: true, force: true })
    const open = exe(join(base, 'open-file', 'rtk'), '#!/bin/sh\n', 0o777)
    chmodSync(open, 0o777)
    expect(untrusted(open, { uid, forbidden: [work] })).toContain('writable by everyone')
    const dir = join(base, 'open-dir')
    const inOpenDir = exe(join(dir, 'bin', 'rtk'))
    chmodSync(dir, 0o777)
    expect(untrusted(inOpenDir, { uid, forbidden: [work] })).toContain('writable by everyone')
    chmodSync(dir, 0o755)
    expect(untrusted(inOpenDir, { uid, forbidden: [work] })).toBeNull()
    // Another user's binary.
    expect(untrusted(inOpenDir, { uid: uid + 4242, forbidden: [work] }) ?? (uid === 0 ? 'root' : null)).not.toBeNull()
    const plain = join(base, 'plain', 'rtk')
    mkdirSync(join(plain, '..'), { recursive: true })
    writeFileSync(plain, 'x', { mode: 0o644 })
    expect(untrusted(plain, { uid, forbidden: [] })).toContain('not an executable file')
  })

  it('finds it on the runner\'s own PATH, never a relative folder of it', () => {
    const file = exe(join(base, 'path-bin', 'rtk'))
    // The system's package folders come first (security review of 1.81.0, L2): this machine's own rtk, if it has one.
    const system = ['/opt/homebrew/bin/rtk', '/usr/local/bin/rtk', '/usr/bin/rtk'].find((p) => existsSync(p))
    expect(findSaver('rtk', { PATH: `.:bin:${join(base, 'path-bin')}`, HOME: base })).toBe(system ?? join(base, 'path-bin', 'rtk'))
    expect(realpathSync(file)).toBe(file)
    const cwdRtk = exe(join(process.cwd(), 'node_modules', '.yoda-cwd-rtk', 'rtk'))
    try {
      expect(findSaver('rtk', { PATH: 'node_modules/.yoda-cwd-rtk', HOME: base })).not.toBe(cwdRtk)
    } finally {
      rmSync(join(cwdRtk, '..'), { recursive: true, force: true })
    }
  })

  it('is found once per process, and a run goes without it when its file is gone', () => {
    forgetTokenSavers()
    const file = exe(join(base, 'once', 'rtk'))
    let finds = 0
    const deps = { find: () => (finds++, file), probe: probe('rtk 0.37.1'), uid }
    const first = tokenSaverFor(cfg(), deps)
    expect(tokenSaverFor(cfg(), deps)).toBe(first)
    expect(finds).toBe(1)
    const logs: string[] = []
    expect(saverForRun(first, cfg(), (l) => logs.push(l))).toEqual(first.saver)
    rmSync(file)
    expect(saverForRun(first, cfg(), (l) => logs.push(l))).toBeNull()
    expect(logs[0]).toContain('is gone')
    forgetTokenSavers()
  })
})

describe('the trust rules after the 1.81.0 security review (L2)', () => {
  const gid = process.getgid?.() ?? 0
  it('refuses a binary or a folder above it writable by a group other than root\'s, admin or the user\'s own private group', () => {
    const dir = join(base, 'group-dir')
    const file = exe(join(dir, 'bin', 'rtk'))
    expect(untrusted(file, { uid, gid, forbidden: [work] })).toBeNull()
    chmodSync(join(dir, 'bin'), 0o775)
    const folderGid = statSync(join(dir, 'bin')).gid
    const always = folderGid === 0 || (process.platform === 'darwin' && folderGid === 80)
    // Security re-review R-L2: the runner's own primary group is trusted only when it is the user's private group;
    // macOS's staff (every local user's primary group) never is.
    expect(untrusted(file, { uid, gid: folderGid, privateGroup: false, forbidden: [work] }) ?? '').toMatch(always ? /^$/ : /writable by its group/)
    expect(untrusted(file, { uid, gid: folderGid, privateGroup: true, forbidden: [work] })).toBeNull()
    expect(untrusted(file, { uid, gid: 4242, forbidden: [work] }) ?? '').toMatch(always ? /^$/ : /writable by its group/)
    chmodSync(join(dir, 'bin'), 0o755)
    chmodSync(file, 0o775)
    expect(untrusted(file, { uid, gid: 4242, forbidden: [work] }) ?? '').toMatch(always ? /^$/ : /writable by its group/)
    chmodSync(file, 0o755)
  })

  it('security re-review (R-L2): a primary group is the user\'s own only when /etc/group names it after the user, alone', () => {
    const groups = join(base, 'group')
    writeFileSync(groups, 'staff:*:20:root,alice\nalice:x:1001:\nbob:x:1002:alice\nshared:x:1003:\n')
    const linux = process.platform !== 'darwin'
    expect(isUserPrivateGroup(1001, 'alice', groups)).toBe(linux)
    expect(isUserPrivateGroup(20, 'alice', groups)).toBe(false)
    expect(isUserPrivateGroup(1002, 'bob', groups)).toBe(false)
    expect(isUserPrivateGroup(1003, 'alice', groups)).toBe(false)
    expect(isUserPrivateGroup(1001, 'alice', join(base, 'no-such-file'))).toBe(false)
    // On macOS the user's primary group (staff, 20) is never trusted.
    if (process.platform === 'darwin') expect(trustedGroups(20, isUserPrivateGroup(20))).not.toContain(20)
  })

  it('takes the binary the operator names (tokenSaverPath), checked the same way, and only one called rtk', () => {
    const file = exe(join(base, 'named', 'rtk'))
    let found = 0
    const deps = { find: () => (found++, null), probe: probe('rtk 0.37.1'), uid }
    expect(resolveTokenSaver(cfg({ tokenSaverPath: file }), deps)).toEqual({ saver: { name: 'rtk', path: file, version: '0.37.1' } })
    expect(found).toBe(0)
    expect(() => cfg({ tokenSaverPath: '/bin/sh' })).toThrow()
    expect(() => cfg({ tokenSaverPath: 'rtk' })).toThrow()
    const inWork = exe(join(work, 'run-2', 'rtk'))
    expect(resolveTokenSaver(cfg({ tokenSaverPath: inWork }), deps).saver).toBeNull()
    // A link named rtk to another program is judged by its real name.
    const other = exe(join(base, 'named', 'sh-like'))
    symlinkSync(other, join(base, 'named', 'link-dir-rtk'))
    mkdirSync(join(base, 'named2'), { recursive: true })
    symlinkSync(other, join(base, 'named2', 'rtk'))
    expect(resolveTokenSaver(cfg({ tokenSaverPath: join(base, 'named2', 'rtk') }), deps)).toMatchObject({ saver: null, why: expect.stringContaining('is not named rtk') })
  })
})

describe('saverEnv (1.81.0)', () => {
  it('drops the owner\'s rtk variables, turns telemetry off and records the run\'s savings in its own file', () => {
    const env = { PATH: '/usr/bin', RTK_TRUST_PROJECT_FILTERS: '1', RTK_DB_PATH: '/owner.db', RTK_DISABLED: '1' }
    expect(saverEnv(env, null, null)).toEqual({ PATH: '/usr/bin' })
    // Security review of 1.81.0 (L5): no tee of failed output under the owner's HOME, no user or project filters.
    expect(saverEnv(env, { name: 'rtk', path: '/x/rtk' }, '/run/db')).toEqual({ PATH: '/usr/bin', RTK_TELEMETRY_DISABLED: '1', RTK_TEE: '0', RTK_NO_TOML: '1', RTK_DB_PATH: '/run/db' })
  })
})

describe.skipIf(!realRtk)('with the real rtk on this machine (1.81.0)', () => {
  it('pins it outside every run folder, and reads back what it saved in a run', () => {
    const saver = realRtk!
    expect(saver.path.startsWith('/')).toBe(true)
    expect(untrusted(saver.path, { uid, forbidden: [work] })).toBeNull()
    const run = join(base, 'run-savings')
    mkdirSync(run, { recursive: true })
    writeFileSync(join(run, 'a.txt'), 'hello\n'.repeat(50))
    const db = join(run, 'token-saver.db')
    const env = { ...saverEnv({ PATH: '/usr/bin:/bin', HOME: run }, saver, db) }
    expect(spawnSync(saver.path, ['ls', '-la', '.'], { cwd: run, env, encoding: 'utf8' }).status).toBe(0)
    expect(existsSync(db)).toBe(true)
    const saved = readSavings(saver, db)
    expect(saved).toMatchObject({ name: 'rtk', version: saver.version, commands: 1 })
    expect(saved!.inputTokens).toBeGreaterThanOrEqual(saved!.savedTokens)
  })
})

const hasRg = spawnSync('rg', ['--version']).status === 0
describe.skipIf(!realRtk || !hasRg)('security review of 1.81.0, B1, with the real rtk and ripgrep', () => {
  it('rtk grep follows a link out of the worktree (the control), so grep is never put through rtk', async () => {
    const { judgeLocally } = await import('../src/supervisor.js')
    const { rewriteForTokenSaver } = await import('@yoda/shared')
    const wt = join(base, 'b1-wt')
    const out = join(base, 'b1-outside')
    mkdirSync(wt, { recursive: true })
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'key.txt'), 'SECRETVALUE=hunter2\n')
    symlinkSync(out, join(wt, 'out'))
    // The control: rtk grep runs rg, and rg's -L follows the link.
    const viaRtk = spawnSync(realRtk!.path, ['grep', 'SECRETVALUE', '.', '-L'], { cwd: wt, encoding: 'utf8' })
    const plain = spawnSync('grep', ['-r', 'SECRETVALUE', '.', '-L'], { cwd: wt, encoding: 'utf8' })
    expect(`${viaRtk.stdout}`).toContain('hunter2')
    expect(`${plain.stdout}`).not.toContain('hunter2')
    // So the runner never makes one, and the agent's own is a person's call.
    const pinned = [{ name: 'rtk' as const, path: realRtk!.path }]
    expect(rewriteForTokenSaver('grep SECRETVALUE . -L', pinned[0]!)).toBeNull()
    expect(judgeLocally({ tool_name: 'Bash', input: { command: 'rtk grep SECRETVALUE . -L' } }, { worktree: wt, roots: [wt], writable: [wt], tokenSavers: pinned }).verdict).toBe('escalate')
  })
})
