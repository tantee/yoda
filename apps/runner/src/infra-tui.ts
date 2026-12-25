import { emitKeypressEvents } from 'node:readline'
import type { Fetch } from './api.js'
import { defaultRun, formatChecks, type DoctorDeps } from './doctor.js'
import { abilities, ago, gatherInfra, infraChecks, newerRelease, updateHint, type InfraFacts, type InfraFactsDeps } from './infra-doctor.js'
import { readInfraStatus, infraStatusPath } from './infra-status.js'
import { plain } from './plain.js'
import { doctorSummaryLines } from './tui.js'
import type { TuiKey } from './tui.js'

/**
 * 1.124.0: the infra runner's own menu (`sudo yoda-runner-infra`, or `yoda-runner` as its user). It runs as the infra
 * runner's user, which has no root, on purpose: what needs root is named as the exact command, never run from here.
 */

export type InfraMenuId = 'doctor' | 'logs' | 'collect' | 'invite' | 'join' | 'update' | 'auto' | 'restart' | 'refresh'
export const INFRA_MENU: readonly { id: InfraMenuId; label: string }[] = [
  { id: 'doctor', label: 'Run doctor' },
  { id: 'logs', label: 'Recent log lines' },
  { id: 'collect', label: 'Collect now (every source)' },
  { id: 'invite', label: 'Invite a second runner to this site' },
  { id: 'join', label: 'Join this site’s other runners with an invite' },
  { id: 'update', label: 'Update now' },
  { id: 'auto', label: 'Auto-update' },
  { id: 'restart', label: 'Restart the service' },
  { id: 'refresh', label: 'Refresh' },
]

export type InfraTuiState = { screen: 'menu' | 'result' | 'join'; index: number; busy: boolean; title: string; lines: string[]; typed: string }
export const initialInfraTui = (): InfraTuiState => ({ screen: 'menu', index: 0, busy: false, title: '', lines: [], typed: '' })
export type InfraEffect = { type: 'quit' } | { type: 'run'; id: InfraMenuId } | { type: 'join'; invite: string }

const label = (id: InfraMenuId, text: string, f: InfraFacts): string => {
  if (id === 'update') return newerRelease(f) ? `${text} (${newerRelease(f)} is available)` : text
  if (id === 'auto') return `${text}: ${f.auto === 'on' ? 'on (turn off)' : f.auto === 'stopped' ? 'on, but not running (start it)' : f.auto === 'off' ? 'off (turn on)' : 'not set up'}`
  return text
}

/** The commands for what this menu may not do itself. */
export function rootLines(id: 'update' | 'auto' | 'restart', f: InfraFacts): string[] {
  const root = (what: string, cmd: string, ...more: string[]) => [`${what} needs root, which this runner’s user never has. Leave this menu (q) and run:`, '', `  ${cmd}`, '', ...more]
  if (id === 'restart') {
    return root('Restarting the service', 'sudo yoda-runner-infra restart', `A job that runs longer than a minute is cut off by a restart${f.core?.infra ? `; now ${f.core.infra.jobs.running} running` : ''}.`)
  }
  if (!f.placed) return ['This runner was set up by hand, not in /opt/yoda-runner:', '', `  ${id === 'update' ? 'yoda-runner upgrade' : `yoda-runner auto-update ${f.cfg?.autoUpdate ? 'off' : 'on'}`}`]
  if (f.auto === 'none') return ['This install has no updater yet. Run the installer once on this machine, from an admin account that runs no AI', 'agent (it asks for sudo, upgrades this runner, and asks whether to update it automatically from then on):', '', `  ${updateHint(f).split(': ').at(-1)}`]
  if (id === 'auto') return root(f.auto === 'on' ? 'Turning automatic updates off' : 'Turning automatic updates on', `sudo yoda-runner-infra auto-update ${f.auto === 'on' ? 'off' : 'on'}`)
  return root('Installing a release', 'sudo yoda-runner-infra update', 'It checks the signature, waits until no job runs, and puts the old version back if the new one does not work.')
}

export function formatInfraStatus(f: InfraFacts): string[] {
  const { cfg, core } = f
  const lines = [`Yoda INFRA runner ${f.version} (server operations over SSH)`]
  lines.push('This menu is for the infra runner. A runner that works tasks on this machine has its own menu: yoda-runner')
  const newer = newerRelease(f)
  lines.push(`Version: ${f.version}${newer ? `; ${newer} is available` : f.latest ? ', the latest release' : ' (cannot tell the latest release)'}`)
  if (!cfg) lines.push(`Yoda: ${f.configError} (${f.configPath})`)
  else {
    const contact = f.status?.contactAt ? `last contact ${ago(f.status.contactAt)}` : 'no contact since the service started'
    lines.push(`Yoda: ${cfg.coreUrl.replace(/\/\/[^/@\s]+@/, '//***@')}${core ? ` as "${plain(core.runner.name)}"` : ` — ${f.coreError}`}; ${contact}`)
  }
  const infra = core?.infra
  const unknown = core ? 'unknown (Yoda is older than 1.124.0)' : 'unknown (Yoda did not answer)'
  lines.push(`Site: ${infra ? (infra.site ? plain(infra.site.name) : 'none yet: an admin confirms the key and its site (Infrastructure → Vault)') : unknown}`)
  lines.push(`Keys are limited to (from=): ${infra ? infra.site?.fromAddresses.map((a) => plain(a)).join(', ') || 'no address set' : unknown}`)
  lines.push(`Service: ${f.service.detail}`)
  lines.push(`Sealing key: ${f.key?.fingerprint ?? f.keyError ?? 'unknown'}`)
  lines.push(
    `Other runners of the site: ${infra ? infra.runners.map((r) => `${plain(r.name)} (${r.online ? 'online' : 'offline'}${r.version ? `, ${plain(r.version)}` : ''})`).join(', ') || 'none' : unknown}; this one seals to ${f.peers.length || 'none'} of them`,
  )
  lines.push(`May do: ${abilities(f).join(', ')}`)
  lines.push(`Jobs: ${infra ? `${infra.jobs.running} running, ${infra.jobs.waiting} waiting` : unknown}`)
  lines.push(`Auto-update: ${plain(f.autoText, 400)}`)
  return lines
}

const RULE = '-'.repeat(64)

/** Whole screen for a state (ANSI clear and home). Pure. */
export function renderInfraTui(s: InfraTuiState, f: InfraFacts, doctor: string[]): string {
  const lines: string[] = []
  let footer = 'Enter/Esc back · q quit'
  if (s.screen === 'menu') {
    lines.push(...formatInfraStatus(f), ...doctor, RULE)
    INFRA_MENU.forEach((m, i) => lines.push(`${i === s.index ? '>' : ' '} ${i + 1}. ${label(m.id, m.label, f)}`))
    lines.push(RULE)
    footer = `↑/↓ move · Enter select · 1-${INFRA_MENU.length} choose · q/Esc quit`
  } else if (s.screen === 'join') {
    lines.push('Join this site’s other runners', '', 'On a runner already in the site, make an invite: sudo yoda-runner-infra ssh invite', 'Paste it here, then press Enter. It is not shown.', '', s.typed ? `(${s.typed.length} characters)` : '(nothing pasted yet)', RULE)
    footer = 'Enter join · Esc cancel · Ctrl+C quit'
  } else lines.push(s.title, '', ...s.lines, RULE)
  lines.push(s.busy ? 'working… (Ctrl+C exits)' : footer)
  return `\u001b[2J\u001b[H${lines.join('\n')}\n`
}

const isEnter = (k: TuiKey) => k.name === 'return' || k.name === 'enter'

/** The next state for a key, and what to run. Pure. */
export function reduceInfraTui(s: InfraTuiState, k: TuiKey): { state: InfraTuiState; effect?: InfraEffect } {
  if ((k.ctrl && k.name === 'c') || k.str === '\u0003') return { state: s, effect: { type: 'quit' } }
  if (s.busy) return { state: s }
  const menu = { ...s, screen: 'menu' as const, lines: [], typed: '' }
  if (s.screen === 'join') {
    if (k.name === 'escape') return { state: menu }
    if (k.name === 'backspace') return { state: { ...s, typed: s.typed.slice(0, -1) } }
    if (isEnter(k)) return s.typed ? { state: { ...menu, screen: 'result', busy: true, title: 'Join', lines: ['Reading the invite…'] }, effect: { type: 'join', invite: s.typed } } : { state: s }
    return /^[\x21-\x7e]+$/.test(k.str ?? '') && !k.ctrl ? { state: { ...s, typed: (s.typed + k.str).slice(0, 200) } } : { state: s }
  }
  if (k.name === 'q' || k.str === 'q') return { state: s, effect: { type: 'quit' } }
  if (s.screen === 'result') return k.name === 'escape' || k.name === 'backspace' || isEnter(k) ? { state: menu } : { state: s }
  const n = INFRA_MENU.length
  if (k.name === 'escape') return { state: s, effect: { type: 'quit' } }
  if (k.name === 'up' || k.name === 'k') return { state: { ...s, index: (s.index + n - 1) % n } }
  if (k.name === 'down' || k.name === 'j') return { state: { ...s, index: (s.index + 1) % n } }
  const index = isEnter(k) ? s.index : /^[1-9]$/.test(k.str ?? '') ? Number(k.str) - 1 : -1
  const item = INFRA_MENU[index]
  if (!item) return { state: s }
  if (item.id === 'join') return { state: { ...s, index, screen: 'join', typed: '' } }
  if (item.id === 'refresh') return { state: { ...s, index, busy: true }, effect: { type: 'run', id: item.id } }
  return { state: { ...s, index, screen: 'result', busy: true, title: item.label, lines: ['One moment…'] }, effect: { type: 'run', id: item.id } }
}

export type InfraTuiDeps = {
  env: NodeJS.ProcessEnv
  input: NodeJS.ReadStream
  output: NodeJS.WriteStream
  fetch?: Fetch
  run?: DoctorDeps['run']
  facts?: Partial<InfraFactsDeps>
  /** Runs one of this runner's own commands and returns what it printed (commands.ts). */
  command: (argv: string[], stdin?: string) => Promise<{ code: number; lines: string[] }>
}

/** Runs the menu until it is left. Returns the exit code. */
export async function runInfraTui(d: InfraTuiDeps): Promise<number> {
  const { input, output } = d
  if (!input.isTTY || !output.isTTY) {
    output.write('usage: sudo yoda-runner-infra (a menu; needs a terminal)\n')
    return 1
  }
  const facts: InfraFactsDeps = { env: d.env, fetch: d.fetch, run: d.run ?? defaultRun, ...d.facts }
  let f = await gatherInfra(facts)
  const summary = () => doctorSummaryLines(infraChecks(f, facts))
  let doctor = summary()
  let s = initialInfraTui()
  const refresh = async () => {
    f = await gatherInfra(facts)
    doctor = summary()
  }
  const perform = async (e: Exclude<InfraEffect, { type: 'quit' }>): Promise<string[] | null> => {
    if (e.type === 'join') return (await d.command(['ssh', 'join', '-'], e.invite)).lines
    switch (e.id) {
      case 'refresh':
        await refresh()
        return null
      case 'doctor': {
        await refresh()
        const checks = infraChecks(f, facts)
        const failed = checks.filter((c) => c.level === 'fail').length
        return [...formatChecks(checks).split('\n'), '', failed ? `${failed} problem(s) to fix` : 'All checks passed']
      }
      case 'logs': {
        const recent = readInfraStatus(infraStatusPath(facts.home))?.recent.slice(-20) ?? []
        return [...(recent.length ? recent.map((l) => plain(l, 300)) : ['The service has written nothing yet.']), '', 'All of it: sudo yoda-runner-infra logs (add -f to follow)']
      }
      case 'collect': {
        const r = await d.command(['infra', 'collect', '--all'])
        return [...r.lines, '', r.code === 0 ? 'Done.' : 'Not every source was collected.']
      }
      case 'invite':
        return [...(await d.command(['ssh', 'invite'])).lines, '', 'It is shown only now and works once. Leaving this page clears it from the screen.']
      default:
        return rootLines(e.id as 'update' | 'auto' | 'restart', f)
    }
  }

  return new Promise<number>((resolve) => {
    let closed = false
    const draw = () => {
      if (!closed) output.write(renderInfraTui(s, f, doctor))
    }
    const close = () => {
      if (closed) return
      closed = true
      input.off('keypress', onKey).off('end', close)
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(sig, close)
      input.setRawMode?.(false)
      input.pause()
      // An invite may be on the screen: cleared, and the alternate screen it was on leaves nothing to scroll back to.
      output.write(`${s.screen === 'result' ? '\u001b[2J\u001b[H' : ''}\u001b[?1049l\u001b[?25h\n`)
      resolve(0)
    }
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
      const next = reduceInfraTui(s, { name: key.name, str, ctrl: key.ctrl })
      s = next.state
      if (next.effect?.type === 'quit') return close()
      draw()
      if (!next.effect) return
      void perform(next.effect).then(
        (lines) => {
          s = { ...s, busy: false, ...(lines ? { lines } : {}) }
          draw()
        },
        (err: unknown) => {
          s = { ...s, screen: 'result', busy: false, lines: [plain(err instanceof Error ? err.message : String(err), 300)] }
          draw()
        },
      )
    }
    emitKeypressEvents(input)
    input.setRawMode?.(true)
    input.resume()
    input.on('keypress', onKey).on('end', close)
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, close)
    output.write('\u001b[?1049h\u001b[?25l')
    draw()
  })
}
