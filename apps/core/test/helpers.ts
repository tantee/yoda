import { MockLanguageModelV4 } from 'ai/test'
import { NO_TRUNCATE } from '../src/db/append-only.js'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { createDb, type Db } from '../src/db/client.js'
import { seedTemplates } from '../src/workflow/seed.js'
import { runMigrations } from '../src/db/migrate.js'
import type { AppDeps } from '../src/app.js'
import { CHAT_DEFAULTS } from '../src/config.js'
import { createS3Storage, type Storage } from '../src/storage/s3.js'
import { createMemoryStorage } from '../src/storage/memory.js'
import { AiGateway } from '../src/ai/gateway.js'
import type { ModelSet } from '../src/ai/models.js'
import { LiveBus } from '../src/live/bus.js'
import { registerJobHandlers } from '../src/jobs/handlers.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { textStream } from './ai-mocks.js'
import { localJwks, TEST_CLIENT_ID, TEST_ISSUER } from './jwt.js'
import { STEP_KIND_DEFAULTS } from '@yoda/shared'
import { attachments, departmentSettings, taskDrafts, tasks } from '../src/db/schema.js'

// DEV ONLY: local docker-compose Postgres credentials
const DEFAULT_TEST_URL = 'postgres://yoda:yoda@localhost:5432/yoda_test'

let dbPromise: Promise<Db> | undefined

export function testDb(): Promise<Db> {
  dbPromise ??= (async () => {
    const db = createDb(process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_URL)
    await runMigrations(db)
    return db
  })()
  return dbPromise
}

/** Postgres reported a deadlock (40P01), possibly wrapped by drizzle. */
const isDeadlock = (err: unknown): boolean => {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) if (e.code === '40P01') return true
  return false
}

export async function resetDb(db: Db): Promise<void> {
  // A previous test's jobs (sent after commit, run on the next tick) may still be writing: let them finish first, or
  // their row locks and this TRUNCATE's table locks deadlock (CI, discussions.test.ts).
  await InlineJobQueue.drainAll()
  for (let attempt = 1; ; attempt++) {
    try {
      await truncateAll(db)
      break
    } catch (err) {
      // Work no queue tracks (a fire-and-forget write of a closed app) can still race the TRUNCATE; Postgres picks
      // one side of a deadlock to abort, so try again once that side is gone.
      if (!isDeadlock(err) || attempt >= 5) throw err
      await new Promise((r) => setTimeout(r, 50 * attempt))
    }
  }
  await reseed(db)
}

/** Tables whose triggers refuse TRUNCATE (0086, 0087). */

async function truncateAll(db: Db): Promise<void> {
  // hr_audit and the append-only HR tables refuse TRUNCATE: the owner (this test role) disables their triggers for
  // this transaction.
  await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('client_min_messages', 'warning', true)`)
    for (const t of NO_TRUNCATE) await tx.execute(sql.raw(`ALTER TABLE ${t} DISABLE TRIGGER USER`))
    await tx.execute(sql`TRUNCATE ai_translations, ai_originals, ai_translation_log, setup_scans, agent_baseline_revisions, agent_baseline_scopes, agent_baseline_items, agent_baseline_blobs, skill_releases, hr_cycle_phases, hr_cycles, skill_decisions, skill_revisions, skills, cert_policies, rubric_thresholds, rubric_criteria, track_requirements, rubric_versions, career_tracks, competencies, hr_audit, hr_grants, reporting_lines, staff_profiles, org_units, infra_ops_audit, infra_ssh_jobs, infra_credential_seals, infra_credentials, infra_ssh_hosts, infra_host_keys, infra_host_facts, infra_host_notes, infra_runner_keys, infra_sites, infra_audit, infra_patient_marks_lifted, infra_links, infra_asset_projects, infra_assets, infra_sources, project_test_environments, work_item_test_status, telegram_poll_state, telegram_updates_seen, intake_sessions, channel_chat_batches, channel_chat_prefs, deploy_environments, project_app_urls, defect_reports, extension_refresh_tokens, extension_auth_codes, extension_grants, local_sessions, local_recovery_codes, local_admins, settings_audit, settings, setup_state, channel_link_attempts, notification_deliveries, notification_prefs, channel_links, channel_link_codes, notification_channel_settings, runner_settings, agent_runs, runners, gitlab_settings, gitlab_deliveries, merge_requests, work_item_repos, project_repos, code_host_installations, code_host_connections, department_settings, topic_actions, agenda_deck_versions, agenda_items, discussion_responses, discussions, agendas, notifications, proposals, conversation_reads, messages, conversations, ai_calls, knowledge_chunks, knowledge_entries, attachments, people, projects, project_members, knowledge_onboardings, events, task_drafts, tasks, work_items, workflow_drafts, workflow_registry, step_suggestions, workflow_templates CASCADE`)
    for (const t of NO_TRUNCATE) await tx.execute(sql.raw(`ALTER TABLE ${t} ENABLE TRIGGER USER`))
    await tx.execute(sql`ALTER SEQUENCE skill_code_seq RESTART`)
  })
}

// The migration seeds the single-row settings tables; TRUNCATE (cascading from people) removes them.
async function reseed(db: Db): Promise<void> {
  await db.execute(sql`INSERT INTO department_settings (id) VALUES (1) ON CONFLICT DO NOTHING`)
  await db.execute(sql`INSERT INTO gitlab_settings (id) VALUES (1) ON CONFLICT DO NOTHING`)
  await db.execute(sql`INSERT INTO runner_settings (id) VALUES (1) ON CONFLICT DO NOTHING`)
  await db.execute(sql`INSERT INTO notification_channel_settings (id) VALUES (1) ON CONFLICT DO NOTHING`)
  await db.execute(sql`INSERT INTO setup_state (id) VALUES (1) ON CONFLICT DO NOTHING`)
  await seedTemplates(db)
}

/**
 * The New feature and Software change workflows as they were in 1.93 (the BA step with its AI draft and questions
 * tasks), installed as their newest versions: items made afterwards use them, as items started before 1.94.0 keep
 * theirs. For tests of that flow (the engine still runs it); call after `resetDb`.
 */
export async function seedWorkflow193(db: Db): Promise<void> {
  await seedTemplates(db, new URL('./fixtures/workflow-1.93', import.meta.url).pathname)
}

// Unique key prefix per test process so runs never collide on the shared dev RustFS.
const TEST_PREFIX = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}/`
let storagePromise: Promise<Storage> | undefined
function testStorage(config: AppDeps['config']): Promise<Storage> {
  const useMemory = !process.env.S3_ENDPOINT || process.env.TEST_STORAGE === 'memory'
  storagePromise ??= useMemory ? Promise.resolve(createMemoryStorage()) : createS3Storage(config, { prefix: TEST_PREFIX })
  return storagePromise
}

/** Mock models: no network. Override `models` to inject specific mocks. */
export function mockModels(overrides: Partial<ModelSet> = {}): ModelSet {
  const lm = (modelId: string) =>
    new MockLanguageModelV4({
      modelId,
      doStream: async () => ({ stream: textStream('ok') }),
    })
  return {
    draft: lm('claude-opus-5-5'),
    fast: lm('claude-haiku-5-5'),
    embed: null,
    ids: { draft: 'anthropic:claude-opus-5-5', fast: 'anthropic:claude-haiku-5-5', embed: null },
    ...overrides,
  }
}

/** The test Config: no SMTP, LINE or Telegram, so no outside channel is configured unless a test sets one. */
export function testConfig(): AppDeps['config'] {
  return {
      port: 0,
      databaseUrl: process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_URL,
      oidcIssuer: TEST_ISSUER,
      oidcClientId: TEST_CLIENT_ID,
      migrateOnStart: false,
      staffGroup: '/it-dev',
      bootstrapAdmins: [],
      aiModelDraft: 'anthropic:claude-opus-5-5',
      aiModelFast: 'anthropic:claude-haiku-5-5',
      // Real S3 is used only when S3_ENDPOINT is set (and TEST_STORAGE != memory); see testStorage.
      s3Endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
      s3Region: 'us-east-1',
      s3Bucket: 'yoda',
      s3AccessKey: process.env.S3_ACCESS_KEY ?? 'yoda', // DEV ONLY (docker-compose RustFS)
      s3SecretKey: process.env.S3_SECRET_KEY ?? 'yoda-dev-rustfs', // DEV ONLY
      aiWorkers: 2,
      dailyTaskCap: 8,
      portalUrl: 'http://localhost:3000',
      runnerLeaseSeconds: 600,
      // No hold by default, so a passed lease expires the run (tests of the hold set it).
      runnerHoldHours: 0,
      mcpEnabled: true,
      // No SMTP, LINE or Telegram credentials: those channels are not configured unless a test sets them.
      smtpPort: 587,
      smtpSecure: false,
      lineApiUrl: 'http://127.0.0.1:9',
      telegramApiUrl: 'http://127.0.0.1:9',
      telegramDeliveryMode: 'webhook',
      // Chat from LINE / Telegram is off, as on a new install.
      ...CHAT_DEFAULTS,
      // Most suites test a set-up install; setup-mode tests turn this off (with a store that has no setup done).
      devSkipSetup: true,
  }
}

export async function testDeps(overrides: Partial<AppDeps> = {}): Promise<AppDeps> {
  const config = testConfig()
  const db = await testDb()
  const bus = new LiveBus()
  const deps: AppDeps = {
    config,
    db,
    jwks: localJwks,
    bus,
    ai: new AiGateway({ db, bus, models: mockModels(), config }),
    storage: await testStorage(config),
    // Most tests drive AI tasks by hand, so drafting, secretary, discussion-brief and GitLab issue-sync / MR-effect / MR-reconcile jobs
    // are dropped by default; tests that assert on them pass their own queue.
    jobs: new InlineJobQueue({
      onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
      ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile'],
    }),
    gitlab: null,
    ...overrides,
  }
  // Handlers see the final deps (overrides included). Tests await `(deps.jobs as InlineJobQueue).drain()`.
  await registerJobHandlers(deps)
  return deps
}

/**
 * Agentic steps (1.63.0) off for `kinds` at the department: a suite that tests the one-call path (the loop's fallback)
 * keeps its exact calls and prompts. The loop itself is tested in agentic-steps.test.ts.
 */
export async function oneCallSteps(db: Db, kinds: readonly ('draft' | 'brief')[] = ['draft', 'brief']): Promise<void> {
  const off = Object.fromEntries(kinds.map((k) => [k, { ...STEP_KIND_DEFAULTS[k], enabled: false }]))
  await db
    .insert(departmentSettings)
    .values({ id: 1, stepAgent: off })
    .onConflictDoUpdate({ target: departmentSettings.id, set: { stepAgent: off } })
}

/**
 * Links an HR admin's own record in a test fixture. Yoda refuses that link to the admin (self_link, M1-ter): in
 * production another HR admin, or the directory claim on a record someone else recorded, makes it.
 */
export async function linkOwnRecord(staffId: string, personId: string): Promise<void> {
  const { staffProfiles } = await import('../src/db/schema.js')
  const { linkSet } = await import('../src/staff/service.js')
  const { eq } = await import('drizzle-orm')
  await (await testDb()).update(staffProfiles).set(linkSet(personId, 'hr')).where(eq(staffProfiles.id, staffId))
}

/**
 * Puts a work item on its template as it was before the design workspace (1.92.0): `draft-design` an AI draft that
 * produces the design itself, no `design-system` task and no workspace in the SA step. For the tests of the agentic
 * draft machinery (tools, `ask_runner`, waits) and of the steps after the design, which use `draft-design` as their
 * staff-facing AI draft. The item gets its own copy of the template (the shared one is left as it is).
 */
export async function classicDesignStep(itemId: string): Promise<void> {
  const { workItems, workflowTemplates } = await import('../src/db/schema.js')
  const { eq } = await import('drizzle-orm')
  const db = await testDb()
  const [item] = await db.select().from(workItems).where(eq(workItems.id, itemId))
  const [tpl] = await db.select().from(workflowTemplates).where(eq(workflowTemplates.id, item!.templateId))
  const def = structuredClone(tpl!.definition) as { key: string; steps: { tasks: Record<string, unknown>[] }[] }
  const swap = (list: unknown) => (Array.isArray(list) ? [...new Set(list.map((k) => (k === 'design-system' ? 'draft-design' : k)))] : list)
  for (const step of def.steps) {
    step.tasks = step.tasks.filter((t) => t.key !== 'design-system')
    for (const t of step.tasks) {
      if (t.workspace === 'design') delete t.workspace
      if (t.key === 'draft-design') t.produces = 'design'
      if (t.dependsOn) t.dependsOn = swap(t.dependsOn)
      if (t.inputs) t.inputs = swap(t.inputs)
    }
  }
  const [copy] = await db
    .insert(workflowTemplates)
    .values({ key: `${def.key}~classic-${itemId.slice(0, 8)}`, version: tpl!.version, definition: def })
    .returning()
  await db.update(workItems).set({ templateId: copy!.id }).where(eq(workItems.id, itemId))
}

/** A file in a person's unsent draft of a task (as the วางผลงาน drop box leaves it), written straight to the tables. */
export async function addDraftFile(db: Db, taskId: string, personId: string, fileName: string): Promise<string> {
  const [t] = await db.select({ projectId: tasks.projectId, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, taskId))
  const [a] = await db
    .insert(attachments)
    .values({ ...t!, taskId, draft: true, uploadedBy: personId, storageKey: `projects/${t!.projectId}/${randomUUID()}`, fileName, contentType: 'text/plain', sizeBytes: 3 })
    .returning({ id: attachments.id })
  await db
    .insert(taskDrafts)
    .values({ taskId, personId, attachmentIds: [a!.id] })
    .onConflictDoUpdate({ target: [taskDrafts.taskId, taskDrafts.personId], set: { attachmentIds: sql`${taskDrafts.attachmentIds} || ${a!.id}::uuid` } })
  return a!.id
}
