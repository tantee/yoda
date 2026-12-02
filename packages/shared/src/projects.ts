import { z } from 'zod'
import { WebDomainList } from './web.js'

export const ProjectRole = z.enum(['PM', 'BA', 'SA', 'DEV', 'QC'])
export type ProjectRole = z.infer<typeof ProjectRole>

export const Project = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string(),
  status: z.enum(['active', 'archived']),
  noAi: z.boolean(),
  autonomy: z.enum(['propose', 'auto-assign']),
  aiBudgetUsd: z.number().nullable(),
  /**
   * May the AI complete the intake step from a summary the requester confirmed in the chat? null follows the
   * default: on for `auto-assign` projects. `propose` projects never skip intake (the PM confirms it).
   */
  aiIntake: z.boolean().nullable().default(null),
  /** May the project's AI (secretary, agent tasks) search the web and read pages (D6)? On by default. */
  webEnabled: z.boolean().default(true),
  /** Domains never fetched for this project, on top of the department's list. */
  webBlockedDomains: z.array(z.string()).default([]),
  /** When set, only these domains are fetched for this project (and search results outside them dropped). */
  webAllowedDomains: z.array(z.string()).default([]),
  createdAt: z.string(),
})
export type Project = z.infer<typeof Project>

/** Whether the AI may complete intake in this project: `auto-assign` only, on unless turned off. */
export function aiIntakeOn(p: { autonomy: string; aiIntake: boolean | null }): boolean {
  return p.autonomy === 'auto-assign' && p.aiIntake !== false
}

/** `GET /projects` row: the project plus what the projects list shows (PM names, member count, last event). */
export const ProjectListItem = Project.extend({
  pmNames: z.array(z.string()),
  memberCount: z.number().int(),
  /** Time of the project's newest event; null when it has none. */
  lastActivityAt: z.string().nullable(),
})
export type ProjectListItem = z.infer<typeof ProjectListItem>

export const ProjectCreate = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
})
export type ProjectCreate = z.infer<typeof ProjectCreate>

export const ProjectMember = z.object({
  personId: z.string().uuid(),
  displayName: z.string(),
  roles: z.array(ProjectRole).min(1),
  /**
   * `GET /projects/:id` only: the member's outstanding staff tasks across all projects (assigned open or in
   * progress, plus proposed to them), for the assign picker. Absent in other responses.
   */
  openTasks: z.number().int().optional(),
})
export type ProjectMember = z.infer<typeof ProjectMember>

export const ProjectDetail = Project.extend({ members: z.array(ProjectMember) })
export type ProjectDetail = z.infer<typeof ProjectDetail>

export const MemberRolesPut = z.object({ roles: z.array(ProjectRole).min(1) })
export type MemberRolesPut = z.infer<typeof MemberRolesPut>

/** An AI budget in USD: fits numeric(12,2) exactly (whole cents, at most 9 999 999 999.99). */
export const AiBudgetUsd = z.number().min(0).max(9_999_999_999.99).multipleOf(0.01)

export const ProjectPatch = z
  .object({
    autonomy: z.enum(['propose', 'auto-assign']),
    noAi: z.boolean(),
    aiBudgetUsd: AiBudgetUsd.nullable(),
    aiIntake: z.boolean().nullable(),
    webEnabled: z.boolean(),
    webBlockedDomains: WebDomainList,
    webAllowedDomains: WebDomainList,
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type ProjectPatch = z.infer<typeof ProjectPatch>
