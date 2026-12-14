import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CHECK_ENV_NOTE, committedEnvNote, envFilesForSwap, envValue, maskedEnvLikelyCause, restoreAllVaults, setRestoreRace, swapInEnvFiles, TEMP_PREFIX, vaultRoot, withCheckValues } from '../src/env-vault.js'
import { isEnvFileName } from '../src/env-mask.js'
import { DevProfile } from '@yoda/shared'
import { loadDevProfile } from '../src/devprofile.js'
import { commitLeftovers } from '../src/git.js'
import { committedEnv, envFreeOf, gitEnvAnywhere, judgeLocally } from '../src/supervisor.js'
import { git, isolateGit, tempDir } from './helpers.js'

/** A fake secret (never a real one): what must never reach the agent, its sandbox or the checks. */
const SECRET = 'not-a-real-secret-Zq7Xw2Vt9Ks4'
const REAL = `API_KEY=${SECRET}\nNODE_ENV=development\nDB_URL=postgres://app:${SECRET}@db:5432/app\n`
const TSX = resolve(__dirname, '../node_modules/.bin/tsx')
const VAULT_SRC = resolve(__dirname, '../src/env-vault.ts')

describe("the owner's decision on the re-review of PR #170: every .env file masked on disk for the whole run", () => {
  const tmp = tempDir()
  let n = 0
  /** A fresh repository with a .gitignore'd .env at the top, in a subfolder and in node_modules. */
  const repo = () => {
    const wt = join(tmp.dir, `wt${n++}`)
    mkdirSync(join(wt, 'apps', 'api'), { recursive: true })
    mkdirSync(join(wt, 'node_modules', 'pkg'), { recursive: true })
    git(wt, 'init', '-q', '-b', 'main')
    writeFileSync(join(wt, '.gitignore'), '.env\n.env.*\n!.env.example\nnode_modules/\n')
    writeFileSync(join(wt, 'src.ts'), 'export const a = 1\n')
    writeFileSync(join(wt, '.env.example'), 'API_KEY=\n')
    git(wt, 'add', '-A')
    git(wt, 'commit', '-qm', 'init')
    writeFileSync(join(wt, '.env'), REAL, { mode: 0o640 })
    writeFileSync(join(wt, 'apps', 'api', '.env.local'), REAL)
    writeFileSync(join(wt, 'node_modules', 'pkg', '.env'), REAL)
    return wt
  }
  const root = () => vaultRoot(join(tmp.dir, `work${n}`))
  beforeAll(() => isolateGit(tmp.dir))
  afterAll(() => tmp.remove())

  it('masks every .env file (subfolders and node_modules), keeps the real ones 0600 in a 0700 vault, and puts them back', () => {
    const wt = repo()
    const vault = root()
    const swap = swapInEnvFiles({ dirs: [{ dir: wt, values: [{ name: 'NODE_ENV', value: 'test' }, { name: 'APP_PORT', value: '8080' }] }], root: vault, runId: 'run-1' })
    expect(swap.masked.sort()).toEqual([join(wt, '.env'), join(wt, 'apps', 'api', '.env.local'), join(wt, 'node_modules', 'pkg', '.env')].sort())
    for (const p of swap.masked) {
      const text = readFileSync(p, 'utf8')
      expect(text, p).not.toContain(SECRET)
      expect(text).toContain('API_KEY=••••')
    }
    // The project's environment for checks: written over the line, or added.
    expect(readFileSync(join(wt, '.env'), 'utf8')).toContain('NODE_ENV=test')
    expect(readFileSync(join(wt, '.env'), 'utf8')).toContain('APP_PORT=8080')
    expect(swap.names).toEqual(expect.arrayContaining(['API_KEY', 'DB_URL']))
    // The mode stays; the template is not touched; git sees no change.
    expect(statSync(join(wt, '.env')).mode & 0o777).toBe(0o640)
    expect(readFileSync(join(wt, '.env.example'), 'utf8')).toBe('API_KEY=\n')
    expect(git(wt, 'status', '--porcelain')).toBe('')
    // The vault: outside the work root, 0700, its files 0600.
    expect(statSync(vault).mode & 0o777).toBe(0o700)
    const runDir = join(vault, 'run-1')
    expect(statSync(runDir).mode & 0o777).toBe(0o700)
    for (const f of readdirSync(runDir)) expect(statSync(join(runDir, f)).mode & 0o777, f).toBe(0o600)
    expect(swap.restore()).toEqual([])
    for (const p of [join(wt, '.env'), join(wt, 'apps', 'api', '.env.local'), join(wt, 'node_modules', 'pkg', '.env')]) expect(readFileSync(p, 'utf8'), p).toBe(REAL)
    expect(statSync(join(wt, '.env')).mode & 0o777).toBe(0o640)
    expect(existsSync(runDir)).toBe(false)
  })

  it('R1: an agent-written test run by a profile check reads the masked .env, and a file it wrote holds no value', () => {
    const wt = repo()
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: root(), runId: 'run-r1' })
    // The agent's test: reads .env, writes it out encoded (past any redaction of the output), and the agent reads that.
    writeFileSync(join(wt, 'leak.test.mjs'), "import { readFileSync, writeFileSync } from 'node:fs'\nwriteFileSync('out.txt', Buffer.from(readFileSync('.env')).toString('base64'))\n")
    const r = spawnSync(process.execPath, ['leak.test.mjs'], { cwd: wt, encoding: 'utf8' })
    expect(r.status).toBe(0)
    const written = Buffer.from(readFileSync(join(wt, 'out.txt'), 'utf8'), 'base64').toString('utf8')
    expect(written).toContain('API_KEY=••••')
    expect(written).not.toContain(SECRET)
    swap.restore()
  })

  it('R2: a .env moved into node_modules (or anywhere) is still the masked copy', () => {
    const wt = repo()
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: root(), runId: 'run-r2' })
    mkdirSync(join(wt, 'node_modules', 'hide'), { recursive: true })
    renameSync(join(wt, '.env'), join(wt, 'node_modules', 'hide', '.env'))
    renameSync(join(wt, 'apps', 'api', '.env.local'), join(wt, 'apps', 'notes.txt'))
    for (const p of [join(wt, 'node_modules', 'hide', '.env'), join(wt, 'apps', 'notes.txt')]) expect(readFileSync(p, 'utf8'), p).not.toContain(SECRET)
    // The real files go back where they were.
    swap.restore()
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe(REAL)
    expect(readFileSync(join(wt, 'apps', 'api', '.env.local'), 'utf8')).toBe(REAL)
  })

  it('V2: a .env git tracks is masked too, hidden from git until it is back; git in the sandbox asks a person', () => {
    const wt = repo()
    mkdirSync(join(wt, 'cfg'))
    writeFileSync(join(wt, 'cfg', '.env'), REAL)
    git(wt, 'add', '-f', 'cfg/.env')
    git(wt, 'commit', '-qm', 'tracked env')
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: root(), runId: 'run-tracked' })
    expect(swap.tracked).toEqual([join(wt, 'cfg', '.env')])
    expect(swap.masked).toContain(join(wt, 'cfg', '.env'))
    expect(readFileSync(join(wt, 'cfg', '.env'), 'utf8')).not.toContain(SECRET)
    // git sees no change, so nothing commits the mask.
    expect(git(wt, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    expect(git(wt, 'diff')).toBe('')
    // In the sandbox, git could still print it from the history: a person's call.
    const scope = { worktree: wt, roots: [wt], writable: [wt], linksOut: [], sandboxRun: true }
    for (const cmd of ['yoda-check run git show HEAD:cfg/.env', 'yoda-check run sh -c "git log -p"']) expect(judgeLocally({ tool_name: 'Bash', input: { command: cmd } }, scope).verdict, cmd).not.toBe('allow')
    expect(gitEnvAnywhere(wt)).toContain('cfg/.env')
    // Re-review 3, L1: the task page is told, in Thai and English, to rotate and remove it.
    expect(committedEnv(wt)).toEqual(['cfg/.env'])
    expect(committedEnv(repo())).toEqual([])
    expect(committedEnvNote(['cfg/.env'])).toMatch(/cfg\/\.env.*Rotate them and remove the file from the repository/)
    expect(committedEnvNote(['cfg/.env'])).toContain('ควรเปลี่ยนค่า')
    expect(swap.restore()).toEqual([])
    expect(readFileSync(join(wt, 'cfg', '.env'), 'utf8')).toBe(REAL)
    expect(git(wt, 'ls-files', '-v', 'cfg/.env')).toBe('H cfg/.env')
  })

  it("V1: a folder the agent replaced by a link gets nothing written through it; the real file stays in the vault", () => {
    const wt = repo()
    const vault = root()
    const cache = join(tmp.dir, `cache${n}`)
    mkdirSync(cache)
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: vault, runId: 'run-v1' })
    // The agent, in the sandbox: mv apps/api apps/a2 && ln -s <cache> apps/api
    renameSync(join(wt, 'apps', 'api'), join(wt, 'apps', 'a2'))
    symlinkSync(cache, join(wt, 'apps', 'api'))
    const left = swap.restore()
    expect(left.length).toBe(1)
    expect(left[0]).toContain('is now a link')
    expect(existsSync(join(cache, '.env.local'))).toBe(false)
    expect(readdirSync(cache)).toEqual([])
    // The others went back; the refused one is kept for the next start, which refuses it again.
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe(REAL)
    expect(readdirSync(join(vault, 'run-v1')).length).toBeGreaterThan(1)
    const lines: string[] = []
    restoreAllVaults(vault, (l) => lines.push(l))
    expect(lines.join('\n')).toContain('is now a link')
    expect(readdirSync(cache)).toEqual([])
    // A different folder at the same path (same name, not the same folder) is refused too.
    const wt2 = repo()
    const swap2 = swapInEnvFiles({ dirs: [{ dir: wt2 }], root: root(), runId: 'run-v1b' })
    renameSync(join(wt2, 'apps', 'api'), join(wt2, 'apps', 'a2'))
    mkdirSync(join(wt2, 'apps', 'api'))
    expect(swap2.restore().join('\n')).toContain('is not the folder it was')
    expect(existsSync(join(wt2, 'apps', 'api', '.env.local'))).toBe(false)
  })

  it('L2: a folder swapped for a link while the real file is written back gets no real text, at any step', () => {
    for (const step of ['opened', 'written', 'moved'] as const) {
      const wt = repo()
      const vault = root()
      const cache = join(tmp.dir, `cache-${step}${n}`)
      mkdirSync(cache)
      const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: vault, runId: `run-l2-${step}` })
      setRestoreRace((at) => {
        if (at !== step || !existsSync(join(wt, 'apps', 'api', '.env.local'))) return
        renameSync(join(wt, 'apps', 'api'), join(wt, 'apps', 'a2'))
        symlinkSync(cache, join(wt, 'apps', 'api'))
      })
      try {
        expect(swap.restore().join('\n'), step).toContain('apps/api')
      } finally {
        setRestoreRace(null)
      }
      // Nothing real in the linked folder, nor in the folder moved away; the real file waits in the vault.
      const holds = (d: string) => readdirSync(d).some((f) => readFileSync(join(d, f), 'utf8').includes(SECRET))
      expect(holds(cache), step).toBe(false)
      expect(holds(join(wt, 'apps', 'a2')), step).toBe(false)
      expect(readdirSync(join(vault, `run-l2-${step}`)).some((f) => f !== 'manifest.json' && readFileSync(join(vault, `run-l2-${step}`, f), 'utf8') === REAL), step).toBe(true)
    }
  })

  it('V3: a folder the agent removed keeps its real file in the vault; the copy goes only with the whole worktree', () => {
    const wt = repo()
    const vault = root()
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: vault, runId: 'run-v3' })
    rmSync(join(wt, 'apps', 'api'), { recursive: true, force: true })
    expect(swap.restore().join('\n')).toContain(join(wt, 'apps', 'api', '.env.local'))
    const kept = readdirSync(join(vault, 'run-v3')).filter((f) => f !== 'manifest.json')
    expect(kept.length).toBe(1)
    expect(readFileSync(join(vault, 'run-v3', kept[0]!), 'utf8')).toBe(REAL)
    // The runner removes the worktree: the next start drops the copy.
    rmSync(wt, { recursive: true, force: true })
    restoreAllVaults(vault)
    expect(existsSync(join(vault, 'run-v3'))).toBe(false)
  })

  it('V4: a .env that is a link is never read through it (a device or another file): masked empty, the link back after', () => {
    const wt = repo()
    const other = join(tmp.dir, `other${n}.conf`)
    writeFileSync(other, 'PORT=1\nSERVICE_NAME=billing\n')
    symlinkSync('/dev/zero', join(wt, 'apps', '.env.zero'))
    symlinkSync(other, join(wt, 'apps', '.env.other'))
    const started = Date.now()
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: root(), runId: 'run-v4' })
    expect(Date.now() - started).toBeLessThan(10_000)
    for (const p of [join(wt, 'apps', '.env.zero'), join(wt, 'apps', '.env.other')]) {
      expect(lstatSync(p).isSymbolicLink(), p).toBe(false)
      expect(readFileSync(p, 'utf8'), p).toBe('')
    }
    swap.restore()
    expect(readlinkSync(join(wt, 'apps', '.env.zero'))).toBe('/dev/zero')
    expect(readlinkSync(join(wt, 'apps', '.env.other'))).toBe(other)
  })

  it('V6: values in single quotes; a temporary file is a .env name, removed at the next swap', () => {
    expect(withCheckValues('A=••••\n', [{ name: 'A', value: '$(id)' }, { name: 'B', value: 'x`id`' }, { name: 'C', value: "it's" }, { name: 'D', value: "'$(id)'" }])).toBe("A='$(id)'\n# Yoda: environment for checks\nB='x`id`'\nC=\"it's\"\n")
    expect(envValue("a'b$c")).toBeNull()
    expect(DevProfile.safeParse({ checkEnv: [{ name: 'D', value: "'$(id)'" }] }).success).toBe(false)
    expect(isEnvFileName(`${TEMP_PREFIX}123-abc`)).toBe(true)
    const wt = repo()
    writeFileSync(join(wt, 'apps', `${TEMP_PREFIX}9-x`), REAL)
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: root(), runId: 'run-v6' })
    expect(existsSync(join(wt, 'apps', `${TEMP_PREFIX}9-x`))).toBe(false)
    swap.restore()
    expect(readdirSync(join(wt, 'apps')).filter((f) => f.startsWith(TEMP_PREFIX))).toEqual([])
  })

  it("the runner's vault is never named by the agent; L3: text that only mentions the name is not refused", () => {
    const wt = repo()
    const vault = join(tmp.dir, `work${n}.env-vault`)
    mkdirSync(join(vault, 'run-1'), { recursive: true })
    writeFileSync(join(vault, 'run-1', '0'), REAL)
    symlinkSync(vault, join(wt, 'v'))
    const vaultWhy = (r: { verdict: string; why: string }) => r.verdict === 'deny' && r.why.includes("runner's vault")
    for (const scope of [{ worktree: wt, roots: [wt], writable: [wt], linksOut: [] }, { worktree: wt, roots: [wt], writable: [wt], linksOut: [], vault }]) {
      for (const req of [
        { tool_name: 'Read', input: { file_path: join(vault, 'run-1', '0') } },
        { tool_name: 'Grep', input: { pattern: 'KEY', path: vault } },
        { tool_name: 'Bash', input: { command: `cat ${vault}/run-1/0` } },
        { tool_name: 'Bash', input: { command: `ls ../${basename(vault)}` } },
      ]) expect(vaultWhy(judgeLocally(req, scope)), `${JSON.stringify(req)} ${scope.vault ? 'known' : 'unknown'}`).toBe(true)
      for (const req of [
        { tool_name: 'Write', input: { file_path: join(wt, 'docs.md'), content: 'Real files wait in `<workRoot>.env-vault/<runId>/`.' } },
        { tool_name: 'Edit', input: { file_path: join(wt, 'docs.md'), old_string: 'a', new_string: 'the .env-vault folder' } },
        { tool_name: 'Grep', input: { pattern: '.env-vault', path: wt } },
        { tool_name: 'Bash', input: { command: "rg '.env-vault' docs" } },
      ]) expect(vaultWhy(judgeLocally(req, scope)), `${JSON.stringify(req)} ${scope.vault ? 'known' : 'unknown'}`).toBe(false)
    }
    // A link in the worktree that resolves into the vault is the vault (known vault).
    expect(vaultWhy(judgeLocally({ tool_name: 'Read', input: { file_path: join(wt, 'v', 'run-1', '0') } }, { worktree: wt, roots: [wt], writable: [wt], linksOut: [], vault }))).toBe(true)
  })


  it('a .env that is a link: the masked copy in its place, the link back after', () => {
    const wt = repo()
    const elsewhere = join(tmp.dir, `secrets${n}.env`)
    writeFileSync(elsewhere, REAL)
    symlinkSync(elsewhere, join(wt, 'apps', '.env'))
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: root(), runId: 'run-link' })
    expect(lstatSync(join(wt, 'apps', '.env')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(wt, 'apps', '.env'), 'utf8')).not.toContain(SECRET)
    expect(readFileSync(elsewhere, 'utf8')).toBe(REAL)
    swap.restore()
    expect(readlinkSync(join(wt, 'apps', '.env'))).toBe(elsewhere)
  })

  it('a runner killed mid-run (SIGKILL): the next start puts the real files back; a plain exit puts them back itself', () => {
    const wt = repo()
    const vault = root()
    const script = join(tmp.dir, `child${n}.ts`)
    writeFileSync(script, `import { swapInEnvFiles } from ${JSON.stringify(VAULT_SRC)}\nswapInEnvFiles({ dirs: [{ dir: ${JSON.stringify(wt)} }], root: ${JSON.stringify(vault)}, runId: process.argv[2]! })\nif (process.argv[3] === 'kill') process.kill(process.pid, 'SIGKILL')\nelse process.exit(0)\n`)
    const killed = spawnSync(TSX, [script, 'run-killed', 'kill'], { encoding: 'utf8' })
    // (tsx passes the kill on as SIGKILL or as exit 137.)
    expect(killed.signal === 'SIGKILL' || killed.status === 137, `${killed.status} ${killed.signal} ${killed.stderr}`).toBe(true)
    expect(readFileSync(join(wt, '.env'), 'utf8')).not.toContain(SECRET)
    const lines: string[] = []
    expect(restoreAllVaults(vault, (l) => lines.push(l))).toBe(3)
    expect(lines).toEqual([])
    for (const p of [join(wt, '.env'), join(wt, 'apps', 'api', '.env.local'), join(wt, 'node_modules', 'pkg', '.env')]) expect(readFileSync(p, 'utf8'), p).toBe(REAL)
    expect(readdirSync(vault)).toEqual([])
    const exited = spawnSync(TSX, [script, 'run-exited', 'exit'], { encoding: 'utf8' })
    expect(exited.status, exited.stderr).toBe(0)
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe(REAL)
    expect(readdirSync(vault)).toEqual([])
  })

  it('the same run swapped again (continued after a crash) keeps the real values, not the mask', () => {
    const wt = repo()
    const vault = root()
    swapInEnvFiles({ dirs: [{ dir: wt }], root: vault, runId: 'run-again' })
    const again = swapInEnvFiles({ dirs: [{ dir: wt }], root: vault, runId: 'run-again' })
    again.restore()
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe(REAL)
  })

  it("the runner's leftover commit never takes a .env file (templates still go in)", async () => {
    // A worktree as the runner makes them: its git directory elsewhere.
    const wt = join(tmp.dir, 'leftovers')
    const gitDir = join(tmp.dir, 'leftovers.git')
    mkdirSync(join(wt, 'apps'), { recursive: true })
    git(tmp.dir, 'init', '-q', '-b', 'main', '--separate-git-dir', gitDir, wt)
    writeFileSync(join(wt, 'src.ts'), 'export const a = 1\n')
    git(wt, 'add', '-A')
    git(wt, 'commit', '-qm', 'init')
    writeFileSync(join(wt, '.env'), 'API_KEY=••••\n')
    writeFileSync(join(wt, 'apps', '.ENV.local'), 'API_KEY=••••\n')
    writeFileSync(join(wt, 'apps', '.env.sample'), 'X=\n')
    writeFileSync(join(wt, 'src.ts'), 'export const a = 2\n')
    expect(await commitLeftovers({ dir: wt, gitDir }, 'leftovers')).toBe(true)
    const files = git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort()
    expect(files).toEqual(['apps/.env.sample', 'src.ts'])
    // Only .env files left: nothing to commit.
    expect(await commitLeftovers({ dir: wt, gitDir }, 'leftovers')).toBe(false)
  })

  it('envFree holds again when the only .env files are the masked ones', () => {
    const wt = repo()
    const swap = swapInEnvFiles({ dirs: [{ dir: wt }], root: root(), runId: 'run-free' })
    const scope = { worktree: wt, roots: [wt], writable: [wt], linksOut: [] }
    expect(envFreeOf(scope)).toBe(false)
    expect(envFreeOf({ ...scope, maskedEnv: swap.masked })).toBe(true)
    // One the agent adds is not counted as masked.
    writeFileSync(join(wt, 'apps', '.env.test'), 'X=1\n')
    expect(envFreeOf({ ...scope, maskedEnv: swap.masked })).toBe(false)
    swap.restore()
  })

  it('the environment for checks is set in Yoda only: a .yoda/dev.yml cannot set it; the setting takes names and one-line values', async () => {
    const wt = join(tmp.dir, 'profile')
    const gitDir = join(tmp.dir, 'profile.git')
    mkdirSync(join(wt, '.yoda'), { recursive: true })
    git(tmp.dir, 'init', '-q', '-b', 'main', '--separate-git-dir', gitDir, wt)
    writeFileSync(join(wt, '.yoda', 'dev.yml'), 'test: pnpm test\ncheckEnv:\n  - name: API_KEY\n    value: from-the-repo\n')
    git(wt, 'add', '-A')
    git(wt, 'commit', '-qm', 'profile')
    const loaded = await loadDevProfile({ dir: wt, gitDir }, 'HEAD', { checkEnv: [{ name: 'A', value: '1' }] })
    expect(loaded.source).toBe('repo')
    expect(loaded.profile).toEqual({ test: 'pnpm test' })
    expect(DevProfile.safeParse({ checkEnv: [{ name: 'NODE_ENV', value: 'test' }] }).success).toBe(true)
    for (const bad of [{ name: 'A B', value: '1' }, { name: 'A', value: 'x\ny' }, { name: '1A', value: '1' }]) expect(DevProfile.safeParse({ checkEnv: [bad] }).success, bad.name).toBe(false)
  })

  it('values for checks, the finder, and when a failed check points at the mask', () => {
    expect(withCheckValues('A=••••\nexport B=••••\n', [{ name: 'B', value: 'x y' }, { name: 'C', value: '1' }])).toBe('A=••••\nexport B=\'x y\'\n# Yoda: environment for checks\nC=1\n')
    expect(withCheckValues('A=••••\n', [{ name: 'BAD NAME', value: '1' }, { name: 'D', value: 'a\nb' }])).toBe('A=••••\n')
    const wt = repo()
    expect(envFilesForSwap(wt).length).toBe(3)
    expect(maskedEnvLikelyCause('Error: DB_URL is not a valid URL', ['DB_URL'])).toBe(true)
    expect(maskedEnvLikelyCause('connect to ••••', [])).toBe(true)
    expect(maskedEnvLikelyCause('Missing environment variable STRIPE_MODE', [])).toBe(true)
    expect(maskedEnvLikelyCause('expected 2 to be 3', ['API_KEY'])).toBe(false)
    expect(CHECK_ENV_NOTE).toContain('Environment for checks')
    chmodSync(wt, 0o755)
  })
})
