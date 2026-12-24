import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCommand } from '../src/commands.js'
import { tempDir, TOKEN } from './helpers.js'

let tmp: ReturnType<typeof tempDir>
let path: string
let out: string
let err: string
const CONFIG = {
  version: 2,
  executor: 'codex',
  agentTools: { python: ['sandbox'] },
  instances: [{ name: 'yoda', coreUrl: 'https://core.example.invalid/api', token: TOKEN, repos: {}, maxConcurrent: 1 }],
}

beforeEach(() => {
  tmp = tempDir('yoda-runner-scan-cli-')
  path = join(tmp.dir, 'config.json')
  out = ''
  err = ''
})
afterEach(() => tmp.remove())

const write = (file: unknown) => writeFileSync(path, JSON.stringify(file))
const read = () => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
function cli(args: string[], o: { installed?: boolean; restart?: () => number; env?: NodeJS.ProcessEnv } = {}) {
  return runCommand(['baseline', ...args], {
    env: { YODA_RUNNER_CONFIG: path, HOME: tmp.dir, PATH: '/nonexistent', ...o.env },
    stdout: (s) => void (out += s),
    stderr: (s) => void (err += s),
    agent: { home: tmp.dir, serviceInstalled: () => o.installed ?? false, restartService: o.restart ?? (() => 0) },
  })
}

describe('yoda-runner baseline', () => {
  it('status (also bare) says whether it is on, how to change it and what a scan sends', async () => {
    write(CONFIG)
    expect(await cli([])).toBe(0)
    expect(out).toContain('Setup scan: off')
    expect(out).toContain('yoda-runner baseline allow on')
    expect(out).toContain('Never a secret')
    expect(out).toContain('only for the items the admin then picks')
    out = ''
    write({ ...CONFIG, allowSetupScan: true })
    expect(await cli(['status'])).toBe(0)
    expect(out).toContain('Setup scan: on')
    expect(out).toContain('yoda-runner baseline allow off')
    expect(out + err).not.toContain(TOKEN)
  })

  it('allow on/off changes only allowSetupScan, privately and in one step, and restarts an installed service', async () => {
    write(CONFIG)
    const restart = vi.fn(() => 0)
    expect(await cli(['allow', 'on'], { installed: true, restart })).toBe(0)
    expect(read()).toEqual({ ...CONFIG, allowSetupScan: true })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(tmp.dir)).toEqual(['config.json']) // no lock or temporary file left
    expect(restart).toHaveBeenCalledTimes(1)
    expect(err).toContain('setup scan turned on')
    expect(err).toContain('restarted the background service')
    expect(err).toContain('นำเข้าจากเครื่อง runner')
    expect(await cli(['allow', 'off'], { installed: true, restart })).toBe(0)
    expect(read()).toEqual({ ...CONFIG, allowSetupScan: false })
    expect(restart).toHaveBeenCalledTimes(2)
    expect(out + err).not.toContain(TOKEN)
  })

  it('allow alone and enable turn it on, disable turns it off; without a service it says what to restart', async () => {
    for (const [args, on] of [[['allow'], true], [['disable'], false], [['enable'], true]] as const) {
      write({ ...CONFIG, allowSetupScan: !on })
      const restart = vi.fn(() => 0)
      expect(await cli([...args], { restart })).toBe(0)
      expect(read().allowSetupScan).toBe(on)
      expect(restart).not.toHaveBeenCalled()
    }
    expect(err).toContain('no background service is installed here')
  })

  it('fails when the service keeps the old setting', async () => {
    write({ ...CONFIG, allowSetupScan: true })
    expect(await cli(['allow', 'off'], { installed: true, restart: () => 5 })).toBe(1)
    expect(read().allowSetupScan).toBe(false)
    expect(err).toContain('still uses the old setting')
    expect(err).not.toContain('is now refused')
  })

  it('repairs an invalid value, and writes nothing when the rest of the config is invalid or has no instance', async () => {
    write({ ...CONFIG, allowSetupScan: 'yes' })
    expect(await cli(['status'])).toBe(1)
    expect(err).toContain('allowSetupScan')
    expect(await cli(['allow', 'on'])).toBe(0)
    expect(read().allowSetupScan).toBe(true)

    const restart = vi.fn(() => 0)
    for (const bad of [{ ...CONFIG, executor: 'bogus' }, { version: 2, instances: [] }]) {
      write(bad)
      expect(await cli(['allow', 'on'], { installed: true, restart })).toBe(1)
      expect(read()).toEqual(bad)
    }
    expect(err).toContain('run yoda-runner setup first')
    expect(restart).not.toHaveBeenCalled()
  })

  it('refuses unknown words with the usage and changes nothing', async () => {
    write(CONFIG)
    for (const args of [['allow', 'yes'], ['allow', 'on', 'x'], ['scan', 'x'], ['enable', 'on'], ['bogus']]) {
      err = ''
      expect(await cli(args)).toBe(1)
      expect(err).toContain('usage: yoda-runner baseline')
    }
    expect(read()).toEqual(CONFIG)
    err = ''
    expect(await cli(['--help'])).toBe(0)
    expect(err).toContain('usage: yoda-runner baseline')
    expect(await runCommand(['help'], { env: {}, stdout: () => undefined, stderr: (s) => void (err += s) })).toBe(0)
    expect(err).toContain('baseline allow [on|off]')
  })

  it('scan lists names here with a summary and the next step, and works without a config', async () => {
    const skill = join(tmp.dir, '.claude', 'skills', 'my-skill')
    mkdirSync(skill, { recursive: true })
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: my-skill\n---\nSKILL-TEXT')
    expect(await cli(['scan'])).toBe(0)
    expect(out).toContain('my-skill  [local]')
    expect(out).toContain('1 item(s): skill 1')
    expect(out).not.toContain('SKILL-TEXT')
    expect(err).toContain('nothing was sent')
    expect(existsSync(path)).toBe(false)
    write(CONFIG)
    err = ''
    await cli(['scan'])
    expect(err).toContain('yoda-runner baseline allow on')
    write({ ...CONFIG, allowSetupScan: true })
    err = ''
    await cli(['scan'])
    expect(err).toContain('นำเข้าจากเครื่อง runner')
    expect(err).not.toContain('baseline allow on')
  })
})
