import { RUNNER_MINUTES_MAX, type RunnerMinutesUse } from '@yoda/shared'

/** What a person typed as runner minutes a month: whole minutes from 0 to the most allowed, else null. */
export function parseRunnerMinutes(raw: unknown): number | null {
  const text = String(raw ?? '').trim()
  if (!/^\d{1,6}$/.test(text)) return null
  const n = Number(text)
  return n <= RUNNER_MINUTES_MAX ? n : null
}

export type MinutesLine = { of: 'project' | 'department'; level: 'near' | 'used_up'; used: number; limit: number }

/** The limits that are nearly (80%) or fully used, the project's first; empty when neither is. */
export function minutesLines(u: RunnerMinutesUse): MinutesLine[] {
  const lines: MinutesLine[] = []
  if (u.level !== 'ok' && u.limit !== null) lines.push({ of: 'project', level: u.level, used: u.used, limit: u.limit })
  if (u.department && u.department.level !== 'ok' && u.department.limit !== null) lines.push({ of: 'department', level: u.department.level, used: u.department.used, limit: u.department.limit })
  return lines
}

/** Where an admin changes a limit. */
export const minutesSetting = (of: MinutesLine['of'], projectId: string): string => (of === 'project' ? `/projects/${projectId}?tab=ai` : '/admin/settings/ai')
