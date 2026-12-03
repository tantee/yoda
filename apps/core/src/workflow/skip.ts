import type { LocalizedText, SkipRule } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { Tx } from '../db/client.js'
import { workItemRepos, type workItems } from '../db/schema.js'
import { getTestEnvironment } from '../test-env/service.js'

/**
 * Skip rules (workflow customization §8.1): optional steps and tasks are skipped when one of their rules holds over
 * facts Yoda knows about the item. Code decides, never the AI; the timeline records which rule held.
 */

export type SkipFacts = {
  requestType: string | null
  priority: string
  hasRepository: boolean
  hasTestEnvironment: boolean
  intakeConfirmed: boolean
}

export async function skipFacts(tx: Tx, item: typeof workItems.$inferSelect): Promise<SkipFacts> {
  const [repo] = await tx.select({ id: workItemRepos.repoId }).from(workItemRepos).where(eq(workItemRepos.workItemId, item.id)).limit(1)
  return {
    requestType: item.requestType,
    priority: item.priority,
    hasRepository: !!repo,
    hasTestEnvironment: !!(await getTestEnvironment(tx, item.projectId)),
    intakeConfirmed: !!item.intake,
  }
}

export function ruleHolds(rule: SkipRule, f: SkipFacts): boolean {
  switch (rule.fact) {
    case 'request-type':
      return !!f.requestType && rule.in.includes(f.requestType)
    case 'priority':
      return (rule.in as string[]).includes(f.priority)
    case 'no-repository':
      return !f.hasRepository
    case 'no-test-environment':
      return !f.hasTestEnvironment
    case 'intake-confirmed':
      return f.intakeConfirmed
  }
}

/** The first of `rules` that holds, or null (no rules: never skipped). */
export function holdingRule(rules: readonly SkipRule[] | undefined, f: SkipFacts): SkipRule | null {
  return rules?.find((r) => ruleHolds(r, f)) ?? null
}

/** The rule in words, for the note on a skipped task. */
export function skipRuleText(rule: SkipRule): LocalizedText {
  switch (rule.fact) {
    case 'request-type':
      return { th: `ประเภทคำขอเป็น ${rule.in.join(', ')}`, en: `the request type is ${rule.in.join(', ')}` }
    case 'priority':
      return { th: `ความสำคัญเป็น ${rule.in.join(', ')}`, en: `the priority is ${rule.in.join(', ')}` }
    case 'no-repository':
      return { th: 'งานนี้ไม่มีคลังโค้ดที่เชื่อมไว้', en: 'the work item has no linked repository' }
    case 'no-test-environment':
      return { th: 'โครงการไม่มีระบบทดสอบ', en: 'the project has no test environment' }
    case 'intake-confirmed':
      return { th: 'ผู้ขอยืนยันสรุปคำขอในแชตแล้ว', en: 'the requester confirmed a chat summary' }
  }
}
