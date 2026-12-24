import type { BaselineItem, ScanItem } from '@yoda/shared'
import { pluginPartOf } from '@yoda/shared'

/**
 * 1.83.0: helpers of the agent baseline pages (ชุดตั้งค่าเอเจนต์). Pure, so they are tested without a browser.
 */

/** Where an item comes from, short: `github onmax/nuxt-skills @1a2b3c4d`, `อัปโหลด`, `นำเข้าจาก runner`. */
export function sourceLabel(item: Pick<BaselineItem, 'source'>, t: (k: string) => string): string {
  const s = item.source
  if (s.type === 'git') return `${s.marketplace ? `${s.marketplace} → ` : ''}${s.repo}${s.path ? `/${s.path}` : ''} @${s.commit.slice(0, 8)}`
  return t(s.type === 'runner' ? 'baseline.source.runner' : 'baseline.source.upload')
}

/** A plugin's parts (skills, agents, commands) from its file list, with whether each is switched off. */
export function pluginParts(item: Pick<BaselineItem, 'files' | 'disabledParts'>): { part: string; off: boolean }[] {
  const parts = [...new Set(item.files.map((f) => pluginPartOf(f.path)).filter((p): p is string => !!p))].sort()
  const off = new Set(item.disabledParts)
  return parts.map((part) => ({ part, off: off.has(part) }))
}

/** The parts switched off after one part is turned on or off. */
export function toggledParts(disabled: string[], part: string, on: boolean): string[] {
  const s = new Set(disabled)
  if (on) s.delete(part)
  else s.add(part)
  return [...s].sort()
}

export const KIND_ICON: Record<BaselineItem['kind'], string> = {
  instructions: 'mdi-text-box-outline',
  skill: 'mdi-school-outline',
  agent: 'mdi-robot-outline',
  plugin: 'mdi-puzzle-outline',
}

/** Bytes, short (`12 KB`). */
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** Scan items grouped by kind in a fixed order, the ones advised first. Items that need a credential cannot be picked. */
export function scanGroups(items: ScanItem[]): { kind: ScanItem['kind']; items: ScanItem[] }[] {
  const order: ScanItem['kind'][] = ['instructions', 'skill', 'plugin', 'agent', 'memory', 'mcp', 'hook', 'marketplace', 'setting']
  const rank = { include: 0, exclude: 1, credential: 2 } as const
  return order
    .map((kind) => ({ kind, items: items.filter((i) => i.kind === kind).sort((a, b) => rank[a.advice] - rank[b.advice] || a.name.localeCompare(b.name)) }))
    .filter((g) => g.items.length)
}

/** Whether a scan item can be imported: text to upload or a public source, and no credential needed. */
export const pickable = (i: ScanItem) => i.advice !== 'credential' && (i.uploadable || (!!i.git && (i.kind === 'skill' || i.kind === 'plugin' || i.kind === 'agent')))

/** The advised picks of a scan (what the design proposes), to start the admin's selection from. */
export const advisedPicks = (items: ScanItem[]) => items.filter((i) => i.advice === 'include' && pickable(i)).map((i) => i.key)

/**
 * How a runner's owner lets an admin list that machine's Claude Code setup (`allowSetupScan`, off by default): the
 * command, the terminal menu, or by hand on a runner older than the command.
 */
export const SCAN_ALLOW = {
  command: 'yoda-runner baseline allow on',
  menu: 'yoda-runner tui',
  since: '1.117.33',
  setting: '"allowSetupScan": true',
  configFile: '~/.config/yoda-runner/config.json',
  restart: 'yoda-runner service restart',
} as const
