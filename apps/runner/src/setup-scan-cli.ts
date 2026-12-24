import { homedir } from 'node:os'
import type { ScanItem } from '@yoda/shared'
import { ConfigError, configPath, migrateConfigFile, readConfigFile, resolveConfig, updateConfigFile } from './config.js'
import { installedServicePath, runService } from './service.js'
import { scanHost } from './setup-scan.js'

/**
 * `yoda-runner baseline`: whether a Yoda admin may list this host's Claude Code setup (`allowSetupScan`), changed
 * without editing the config by hand, and the same list shown here. The TUI uses the same functions.
 */
export const BASELINE_USAGE = 'usage: yoda-runner baseline [status] | baseline allow [on|off] | baseline enable | baseline disable | baseline scan'

/** Doctor's and the TUI's words for the setting. A list does leave the machine once it is on, so they say what is in it. */
export const setupScanDetail = (on: boolean): string =>
  on
    ? 'on: a Yoda admin may list this host’s Claude Code setup (turn off: yoda-runner baseline allow off)'
    : 'off — enable with yoda-runner baseline allow on (lets a Yoda admin list this host’s Claude Code setup: names, sources and sizes; text is sent only once picked and filtered)'

const WHAT_IT_SENDS = [
  'When on, a Yoda admin can ask this runner for a list of its Claude Code setup: names, short descriptions, sources,',
  'sizes and file hashes of the instructions, skills, plugins, hooks and memory notes. Never a secret, a token or an env value.',
  'Text (instructions, local skills, memory notes) is sent only for the items the admin then picks, and only after the',
  'secret and personal-data filter.',
]
const PORTAL_STEP = 'Next: a Yoda admin opens ชุดตั้งค่าเอเจนต์ → นำเข้าจากเครื่อง runner (Agent baseline → Import from a runner’s machine), picks this runner and presses สแกน (Scan)'

export type SetupScanDeps = {
  env: NodeJS.ProcessEnv
  /** Results. One line each. */
  out: (line: string) => void
  /** Progress, next steps and errors. One line each. */
  say: (line: string) => void
  platform?: NodeJS.Platform
  home?: string
  /** Whether a background service is installed, and its restart (tests replace them). */
  serviceInstalled?: () => boolean
  restartService?: () => number
}

/** Whether the config allows setup scans; throws a ConfigError without a configured instance. */
function setupScanAllowed(env: NodeJS.ProcessEnv): boolean {
  const first = resolveConfig(env).instances[0]
  if (!first) throw new ConfigError('no Yoda instance configured: run yoda-runner setup first')
  return first.allowSetupScan
}

/**
 * Turns setup scans on or off in the runner config (everything else kept, validated before it is written, 0600 and
 * atomic) and restarts an installed background service: a running one keeps the config it started with. Returns 1
 * when nothing was written, or when the service still runs with the old setting.
 */
export function setSetupScan(on: boolean, deps: SetupScanDeps): number {
  const { env, say } = deps
  const platform = deps.platform ?? process.platform
  try {
    const migrated = migrateConfigFile(env)
    if (migrated) say(migrated)
    const was = updateConfigFile(env, (file, path) => {
      const before = file.allowSetupScan
      file.allowSetupScan = on
      if (resolveConfig(env, { path, exists: true, legacy: false, file }).instances.length === 0) {
        throw new ConfigError('no Yoda instance configured: run yoda-runner setup first')
      }
      return before === true
    })
    say(`yoda-runner: setup scan ${was === on ? 'is already' : 'turned'} ${on ? 'on' : 'off'} (${configPath(env)})`)
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err
    say(`yoda-runner: ${err.message}`)
    return 1
  }
  const installed = deps.serviceInstalled ? deps.serviceInstalled() : installedServicePath(platform, deps.home ?? homedir()) !== null
  if (installed) {
    const code = (deps.restartService ?? (() => runService('restart', [], { platform, env, say })))()
    if (code !== 0) {
      say(`yoda-runner: the background service did not restart (exit ${code}) and still uses the old setting: run yoda-runner service restart`)
      return 1
    }
    say('yoda-runner: restarted the background service')
  } else {
    say('yoda-runner: no background service is installed here; restart yoda-runner start if it is running')
  }
  if (on) {
    say('yoda-runner: see what an admin would see: yoda-runner baseline scan')
    say(PORTAL_STEP)
  } else say('yoda-runner: a scan an admin asks for is now refused')
  return 0
}

const ADVICE: Record<ScanItem['advice'], string> = { include: 'recommended', exclude: 'not recommended', credential: 'needs an account, cannot be imported' }

/** What a scan found, in a few lines: how many of each kind, and how many Yoda would recommend. */
export function scanSummary(items: ScanItem[]): string[] {
  if (!items.length) return ['No Claude Code setup found on this host.']
  const kinds = new Map<string, number>()
  for (const i of items) kinds.set(i.kind, (kinds.get(i.kind) ?? 0) + 1)
  const advice = (Object.keys(ADVICE) as ScanItem['advice'][]).map((a) => [items.filter((i) => i.advice === a).length, ADVICE[a]] as const)
  return [
    `${items.length} item(s): ${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')}`,
    ...advice.filter(([n]) => n > 0).map(([n, label]) => `  ${n} ${label}`),
  ]
}

/** The TUI's scan: a summary of the list an admin gets (`claude mcp list` is not run, as in an admin's scan). */
export function scanReport(env: NodeJS.ProcessEnv, allowed: boolean | null): string[] {
  return [
    ...scanSummary(scanHost(env, () => '')),
    '',
    'Nothing was sent. The full list: yoda-runner baseline scan',
    allowed ? PORTAL_STEP : 'An admin cannot import from here yet: setup scan is off (turn it on in this menu, or yoda-runner baseline allow on)',
  ]
}

/** `yoda-runner baseline [status | allow [on|off] | enable | disable | scan]`. */
export function runBaselineCommand(args: string[], deps: SetupScanDeps): number {
  const { env, out, say } = deps
  const [sub = 'status', value, ...extra] = args
  if (args.length === 1 && ['help', '--help', '-h'].includes(sub)) {
    say(BASELINE_USAGE)
    return 0
  }
  const on = sub === 'enable' ? true : sub === 'disable' ? false : sub === 'allow' ? ({ on: true, off: false } as Record<string, boolean>)[value ?? 'on'] : undefined
  if (extra.length || !['status', 'show', 'allow', 'enable', 'disable', 'scan'].includes(sub) || (value !== undefined && sub !== 'allow') || (sub === 'allow' && on === undefined)) {
    say(BASELINE_USAGE)
    return 1
  }
  if (on !== undefined) return setSetupScan(on, deps)

  if (sub === 'scan') {
    const items = scanHost(env)
    for (const i of items) out(`${i.advice.padEnd(10)} ${i.kind.padEnd(12)} ${i.name}${i.source ? `  [${i.source}]` : ''}${i.why ? `  — ${i.why}` : ''}`)
    if (items.length) out('')
    for (const l of scanSummary(items)) out(l)
    say('yoda-runner: nothing was sent')
    // The list needs no config; only the next step depends on it.
    let allowed = false
    try {
      allowed = setupScanAllowed(env)
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err
      say(`yoda-runner: ${err.message}`)
      return 0
    }
    say(allowed ? PORTAL_STEP : 'yoda-runner: an admin cannot import from here yet: setup scan is off (yoda-runner baseline allow on)')
    return 0
  }

  try {
    const allowed = setupScanAllowed(env)
    out(`Setup scan: ${allowed ? 'on' : 'off'} (allowSetupScan in ${readConfigFile(env).path})`)
    out('')
    for (const l of WHAT_IT_SENDS) out(l)
    out('')
    out(allowed ? 'Turn off: yoda-runner baseline allow off' : 'Turn on:  yoda-runner baseline allow on (restarts the background service)')
    out('See the list here (sends nothing): yoda-runner baseline scan')
    if (allowed) out(PORTAL_STEP)
    return 0
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err
    say(`yoda-runner: ${err.message}`)
    return 1
  }
}
