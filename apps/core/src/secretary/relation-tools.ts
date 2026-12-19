import type { Me } from '@yoda/shared'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import type { Db } from '../db/client.js'
import { listDirectory } from '../relations/service.js'

/**
 * Work across projects phase A (1.105.0, docs/design/2026-12-19-cross-project.md §8.2): `find_projects` looks a project
 * up in the project directory by name, alias, a package it publishes or a GraphQL type or operation in its contract
 * files. Directory cards only (what every staff member may see); unlisted projects only for their members, and
 * "do not send to AI" projects never. Staff, in threads no requester or outsider reads.
 */
export function relationTools(db: Db, me: Me): ToolSet {
  return {
    find_projects: tool({
      description:
        'Find which project builds or publishes something, in the project directory: by project name or alias, by a package it publishes (an npm name such as @ramathibodi/nuxt-commons, a Maven groupId:artifactId), or by a GraphQL type or operation in its API contracts (PatientAllergy, allergyAlerts). Returns directory cards (name, description, PMs and contacts, packages, API kinds, latest release, active relations): no project data beyond that. Use it when someone asks which team owns a library or API, or who to ask about it.',
      inputSchema: z.object({ query: z.string().trim().min(2).max(200) }),
      execute: async ({ query }) => {
        const cards = await listDirectory(db, me, query, { forAi: true, limit: 8 })
        return {
          projects: cards.map((c) => ({
            projectId: c.id,
            name: c.name,
            description: c.description.slice(0, 400),
            matched: c.matched,
            member: c.member,
            pms: c.pms.map((p) => p.name),
            contacts: c.contacts.map((p) => p.name),
            packages: c.packages.map((p) => p.name).slice(0, 10),
            apiKinds: c.apiKinds,
            latestVersion: c.latestVersion,
            relations: c.relations.map((r) => `${r.direction} ${r.project.name} (${r.kind})`).slice(0, 10),
          })),
          note: cards.length
            ? 'Directory cards only. The project page and its data stay with its members; anyone on staff may file a request in it. Its relations tab (ความเชื่อมโยง) is where a PM links projects.'
            : 'No project in the directory matches. Try another name, package or type; an unlisted project is found only by its members.',
        }
      },
    }),
  }
}
