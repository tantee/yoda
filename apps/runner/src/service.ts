import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'

export const SERVICE_NAME = 'yoda-runner'
export const LAUNCHD_LABEL = 'org.yoda.runner'

/** What the service runs: this Node and this script, `start`, with the PATH it was installed from. */
export type ServiceSpec = { node: string; script: string; path: string; configPath?: string; home: string }

export type ServiceDeps = {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  say: (line: string) => void
  /** Runs a command with the terminal attached (status, logs) or captured; returns its exit code. */
  run?: (cmd: string, args: string[], opts?: { inherit?: boolean }) => { status: number; stdout: string }
  spec?: ServiceSpec
}

const defaultRun = (cmd: string, args: string[], opts: { inherit?: boolean } = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] })
  return { status: r.error ? 127 : (r.status ?? 1), stdout: r.stdout ?? '' }
}

export function currentSpec(env: NodeJS.ProcessEnv): ServiceSpec {
  const script = process.argv[1] ? realpathSync(process.argv[1]) : ''
  return { node: process.execPath, script, path: env.PATH ?? '/usr/local/bin:/usr/bin:/bin', configPath: env.YODA_RUNNER_CONFIG, home: homedir() }
}

const systemdQuote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * The systemd user unit. Restarts after a failure (30 s apart), except exit 1 (a rejected token or a bad config)
 * and 2 (an on-demand runner, or a personal subscription unattended), which a restart cannot fix.
 */
export function systemdUnit(spec: ServiceSpec): string {
  const env = [`Environment=${systemdQuote(`PATH=${spec.path}`)}`]
  if (spec.configPath) env.push(`Environment=${systemdQuote(`YODA_RUNNER_CONFIG=${spec.configPath}`)}`)
  return `[Unit]
Description=Yoda runner (works AI tasks for Yoda)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${systemdQuote(spec.node)} ${systemdQuote(spec.script)} start
${env.join('\n')}
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=1 2
# SIGTERM stops polling and gives running tasks back; give it time to release them.
TimeoutStopSec=60

[Install]
WantedBy=default.target
`
}

export const launchdLog = (home: string) => join(home, 'Library', 'Logs', 'yoda-runner.log')

/** The launchd agent: started at login and kept alive after a failure (30 s apart); output to ~/Library/Logs. */
export function launchdPlist(spec: ServiceSpec): string {
  const envs: [string, string][] = [['PATH', spec.path]]
  if (spec.configPath) envs.push(['YODA_RUNNER_CONFIG', spec.configPath])
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(spec.node)}</string>
    <string>${xml(spec.script)}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envs.map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>StandardOutPath</key><string>${xml(launchdLog(spec.home))}</string>
  <key>StandardErrorPath</key><string>${xml(launchdLog(spec.home))}</string>
</dict>
</plist>
`
}

export const unitPath = (home: string) => join(home, '.config', 'systemd', 'user', `${SERVICE_NAME}.service`)
export const plistPath = (home: string) => join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)

export const SERVICE_USAGE = 'usage: yoda-runner service install|uninstall|start|stop|restart|status|logs [-f]'

/** `yoda-runner service …`: returns the exit code. */
export function runService(action: string | undefined, args: string[], deps: ServiceDeps): number {
  const run = deps.run ?? defaultRun
  const spec = deps.spec ?? currentSpec(deps.env)
  const { say } = deps
  if (deps.platform === 'darwin') return launchd(action, args, spec, run, say)
  if (deps.platform === 'linux') return systemd(action, args, spec, run, say)
  say(`yoda-runner: no background service on ${deps.platform}: run yoda-runner start under your own supervisor (on Windows, inside WSL)`)
  return 1
}

function systemd(action: string | undefined, args: string[], spec: ServiceSpec, run: NonNullable<ServiceDeps['run']>, say: (l: string) => void): number {
  const sc = (...a: string[]) => run('systemctl', ['--user', ...a])
  const unit = unitPath(spec.home)
  if (action !== 'logs' && action !== 'uninstall' && sc('show-environment').status !== 0) {
    say('yoda-runner: systemd --user is not available here (in WSL, turn systemd on: [boot] systemd=true in /etc/wsl.conf, then wsl --shutdown); or run yoda-runner start yourself')
    return 1
  }
  switch (action) {
    case 'install': {
      if (!spec.script) {
        say('yoda-runner: cannot tell where this runner is installed')
        return 1
      }
      mkdirSync(dirname(unit), { recursive: true })
      writeFileSync(unit, systemdUnit(spec), { mode: 0o644 })
      if (sc('daemon-reload').status !== 0 || sc('enable', '--now', SERVICE_NAME).status !== 0) {
        say(`yoda-runner: wrote ${unit}, but systemctl --user enable --now ${SERVICE_NAME} failed`)
        return 1
      }
      say(`yoda-runner: service installed and started (${unit}); yoda-runner service status / logs`)
      const user = userInfo().username
      const linger = run('loginctl', ['show-user', user, '--property=Linger'])
      if (linger.status === 0 && !linger.stdout.includes('Linger=yes')) {
        say(`yoda-runner: it stops when you log out; to keep it running: loginctl enable-linger ${user} (may need sudo)`)
      }
      return 0
    }
    case 'uninstall':
      sc('disable', '--now', SERVICE_NAME)
      rmSync(unit, { force: true })
      sc('daemon-reload')
      say('yoda-runner: service removed (the config and work directory are kept)')
      return 0
    case 'start':
    case 'stop':
    case 'restart':
      if (!existsSync(unit)) return notInstalled(say)
      return sc(action, SERVICE_NAME).status === 0 ? 0 : 1
    case 'status':
      if (!existsSync(unit)) return notInstalled(say)
      // systemctl status exits 3 for a stopped unit: that is an answer, not an error.
      return [0, 3].includes(run('systemctl', ['--user', 'status', SERVICE_NAME, '--no-pager'], { inherit: true }).status) ? 0 : 1
    case 'logs':
      return run('journalctl', ['--user', '-u', SERVICE_NAME, '-n', '200', '--no-pager', ...(args.includes('-f') ? ['-f'] : [])], { inherit: true }).status === 0 ? 0 : 1
    default:
      say(SERVICE_USAGE)
      return 1
  }
}

function launchd(action: string | undefined, args: string[], spec: ServiceSpec, run: NonNullable<ServiceDeps['run']>, say: (l: string) => void): number {
  const plist = plistPath(spec.home)
  const domain = `gui/${process.getuid?.() ?? 501}`
  const target = `${domain}/${LAUNCHD_LABEL}`
  const loaded = () => run('launchctl', ['print', target]).status === 0
  switch (action) {
    case 'install':
      if (!spec.script) {
        say('yoda-runner: cannot tell where this runner is installed')
        return 1
      }
      mkdirSync(dirname(plist), { recursive: true })
      mkdirSync(dirname(launchdLog(spec.home)), { recursive: true })
      writeFileSync(plist, launchdPlist(spec), { mode: 0o644 })
      if (loaded()) run('launchctl', ['bootout', target])
      if (run('launchctl', ['bootstrap', domain, plist]).status !== 0) {
        say(`yoda-runner: wrote ${plist}, but launchctl bootstrap failed`)
        return 1
      }
      say(`yoda-runner: service installed and started (${plist}); it starts at login. yoda-runner service status / logs`)
      return 0
    case 'uninstall':
      if (loaded()) run('launchctl', ['bootout', target])
      rmSync(plist, { force: true })
      say('yoda-runner: service removed (the config and work directory are kept)')
      return 0
    case 'start':
      if (!existsSync(plist)) return notInstalled(say)
      return (loaded() ? run('launchctl', ['kickstart', target]) : run('launchctl', ['bootstrap', domain, plist])).status === 0 ? 0 : 1
    case 'stop':
      if (!existsSync(plist)) return notInstalled(say)
      return !loaded() || run('launchctl', ['bootout', target]).status === 0 ? 0 : 1
    case 'restart':
      if (!existsSync(plist)) return notInstalled(say)
      return (loaded() ? run('launchctl', ['kickstart', '-k', target]) : run('launchctl', ['bootstrap', domain, plist])).status === 0 ? 0 : 1
    case 'status': {
      if (!existsSync(plist)) return notInstalled(say)
      const p = run('launchctl', ['print', target])
      if (p.status !== 0) {
        say('yoda-runner: installed, not running (yoda-runner service start)')
        return 0
      }
      const pick = (k: string) => p.stdout.match(new RegExp(`^\\s*${k} = (.*)$`, 'm'))?.[1]
      say(`yoda-runner: ${pick('state') ?? 'unknown'}${pick('pid') ? `, pid ${pick('pid')}` : ''}${pick('last exit code') ? `, last exit ${pick('last exit code')}` : ''}; log: ${launchdLog(spec.home)}`)
      return 0
    }
    case 'logs':
      return run('tail', ['-n', '200', ...(args.includes('-f') ? ['-f'] : []), launchdLog(spec.home)], { inherit: true }).status === 0 ? 0 : 1
    default:
      say(SERVICE_USAGE)
      return 1
  }
}

function notInstalled(say: (l: string) => void): number {
  say('yoda-runner: the service is not installed (yoda-runner service install)')
  return 1
}

/**
 * 1.99.0 (security review of PR #194, L3): the PATH the installed service runs with (its unit or plist), so tool
 * detection finds the engine and commands the service will, not the installing shell's. Null: no service here.
 */
export function installedServicePath(platform: NodeJS.Platform, home: string, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): string | null {
  let text: string
  try {
    text = read(platform === 'darwin' ? plistPath(home) : platform === 'linux' ? unitPath(home) : '')
  } catch {
    return null
  }
  if (platform === 'darwin') {
    const m = /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(text)
    return m ? m[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null
  }
  const m = /^Environment="PATH=((?:[^"\\]|\\.)*)"$/m.exec(text)
  return m ? m[1]!.replace(/\\(.)/g, '$1') : null
}

/** Whether a background service is installed here and, as far as can be told without a terminal, running. */
export type ServiceState = { installed: boolean; running: boolean | null; detail: string }
export type ServiceStateDeps = {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  home: string
  run?: NonNullable<ServiceDeps['run']>
}

/** Reads the service's state without attaching a terminal, for the TUI and `yoda-runner agent`. */
export function serviceState(deps: ServiceStateDeps): ServiceState {
  const run = deps.run ?? defaultRun
  if (deps.platform === 'linux') {
    const unit = unitPath(deps.home)
    if (!existsSync(unit)) return { installed: false, running: false, detail: 'not installed' }
    const r = run('systemctl', ['--user', 'is-active', SERVICE_NAME])
    const state = (r.stdout || '').trim().split('\n')[0] ?? ''
    if (r.status === 0 && state === 'active') return { installed: true, running: true, detail: 'running (systemd --user)' }
    return { installed: true, running: false, detail: `installed, not running${state ? ` (${state})` : ''}` }
  }
  if (deps.platform === 'darwin') {
    const plist = plistPath(deps.home)
    if (!existsSync(plist)) return { installed: false, running: false, detail: 'not installed' }
    const target = `gui/${process.getuid?.() ?? 501}/${LAUNCHD_LABEL}`
    const r = run('launchctl', ['print', target])
    if (r.status === 0) return { installed: true, running: true, detail: 'running (launchd)' }
    return { installed: true, running: false, detail: 'installed, not running' }
  }
  return { installed: false, running: false, detail: `no background service on ${deps.platform}` }
}
