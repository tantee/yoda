import { z } from 'zod'
import { PipelineStatus } from './gitlab.js'

const uuid = z.string().uuid()

/**
 * Test environments (docs/design/test-environments-proposal.md, phase 1). A project declares one shared test
 * environment by URL; its CI deploys there and reports a GitLab environment or GitHub deployment with that URL.
 */

/** A web address testers can open: http(s), a host, no user or password in it. */
export const TestEnvironmentUrl = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((u) => {
    try {
      const p = new URL(u)
      return (p.protocol === 'https:' || p.protocol === 'http:') && !p.username && !p.password && !!p.hostname
    } catch {
      return false
    }
  }, 'an http(s) address without a user name or password')

export const ProjectTestEnvironment = z.object({
  url: z.string(),
  updatedAt: z.string(),
})
export type ProjectTestEnvironment = z.infer<typeof ProjectTestEnvironment>

/** PUT /projects/:id/test-environment: null removes it. */
export const TestEnvironmentPut = z.object({ url: TestEnvironmentUrl.nullable() })
export type TestEnvironmentPut = z.infer<typeof TestEnvironmentPut>

/**
 * Where a work item stands on its project's test environment:
 * - `waiting`: a deployment to the test URL is tracked, but it does not contain the item's change yet;
 * - `ready`: every tracked repo's deployment contains the item's merged change;
 * - `untracked`: no deployment of the item's repos reports the test URL (deployed by hand, or not yet set up);
 * - `unconfirmed`: a deployment exists but the code host could not say whether it contains the change.
 */
export const TestState = z.enum(['waiting', 'ready', 'untracked', 'unconfirmed'])
export type TestState = z.infer<typeof TestState>

/** One merged MR of the work item against the test environment's deployment of its repo. */
export const TestStatusDetail = z.object({
  repo: z.string(),
  mrIid: z.number().int(),
  /** The change's commit on the target branch (merge/squash commit, else the MR head). */
  commit: z.string().nullable(),
  environment: z.string().nullable(),
  deployedSha: z.string().nullable(),
  deployedAt: z.string().nullable(),
  /** true: deployed; false: not yet; null: no deployment tracked, or the host could not say. */
  contained: z.boolean().nullable(),
})
export type TestStatusDetail = z.infer<typeof TestStatusDetail>

/** A defect found while testing the work item (D9). */
export const FoundDefect = z.object({
  workItemId: uuid,
  title: z.string(),
  severity: z.string(),
  blocksRelease: z.boolean(),
  /** Blocks the release: still active, and blocker / critical or marked by the tester. */
  blocking: z.boolean(),
  state: z.string(),
  createdAt: z.string(),
})
export type FoundDefect = z.infer<typeof FoundDefect>

/** GET /work-items/:id/test-environment (staff). */
export const WorkItemTestEnvironment = z.object({
  /** The project's test environment URL; null when the project has none. */
  url: z.string().nullable(),
  /** Null until the item reached its "ready for test" gate. */
  state: TestState.nullable(),
  details: z.array(TestStatusDetail),
  checkedAt: z.string().nullable(),
  readyAt: z.string().nullable(),
  /** The item's merge requests' pipeline status (worst first), `none` without any. */
  pipeline: PipelineStatus,
  defects: z.array(FoundDefect),
})
export type WorkItemTestEnvironment = z.infer<typeof WorkItemTestEnvironment>

/** Severities that block the tested item's release whatever the tester marked (D9). */
export const BLOCKING_SEVERITIES = ['blocker', 'critical'] as const
