import { DEFAULT_LANGUAGES, needsTranslation, splitOriginal, type LanguageSettings } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { applySystemPrompt } from '../src/agent-tasks/apply.js'
import { lightSystem } from '../src/agent-tasks/light.js'
import { AiGateway } from '../src/ai/gateway.js'
import { orgLanguages, projectLanguages, splitForTranslation, toTeamLanguage, withOriginalDetails } from '../src/ai/language.js'
import { draftSystemPrompt, SYSTEM_PROMPT, viewPrompt, weeklySummarySystem } from '../src/ai/prompts.js'
import { briefSystemPrompt } from '../src/discussions/brief.js'
import { aiCalls, aiTranslations, projects } from '../src/db/schema.js'
import { captureSystem } from '../src/knowledge/capture.js'
import { summarySystem } from '../src/secretary/events.js'
import { LiveBus } from '../src/live/bus.js'
import { textStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'

const TH: LanguageSettings = DEFAULT_LANGUAGES
const EN_TEAM: LanguageSettings = { working: 'en', team: 'en', commit: 'en' }

describe('prompt language selection (1.84.0)', () => {
  it('every core prompt works in English and writes what people read in the team language', () => {
    for (const make of [draftSystemPrompt, weeklySummarySystem, applySystemPrompt, lightSystem, briefSystemPrompt, captureSystem, summarySystem]) {
      const th = make(TH)
      expect(th, make.name).toContain('Working language: English.')
      expect(th, make.name).toMatch(/is written in Thai \(technical terms may stay in English\)/)
      // No prompt picks its language from the material any more.
      expect(th, make.name).not.toMatch(/language of the (work item|question|goal)|Thai if the/i)
      const en = make(EN_TEAM)
      expect(en, make.name).toMatch(/is written in English\./)
      expect(en, make.name).not.toMatch(/is written in Thai/)
    }
  })

  it('the default rendering is the department defaults', () => {
    expect(SYSTEM_PROMPT).toBe(draftSystemPrompt(DEFAULT_LANGUAGES))
    expect(viewPrompt('requirements', TH)).toContain('Write the field text in Thai')
    expect(viewPrompt('requirements', EN_TEAM)).toContain('Write the field text in English')
    expect(weeklySummarySystem(TH)).toContain('ความคืบหน้า, การตัดสินใจ, ความเสี่ยง, งานถัดไป')
    expect(weeklySummarySystem(EN_TEAM)).toContain('sections, in this order: Progress, Decisions, Risks, Next.')
  })
})

describe('per-project language override', () => {
  let projectId: string
  beforeEach(async () => {
    const db = await testDb()
    await resetDb(db)
    const [p] = await db.insert(projects).values({ name: 'Lab' }).returning()
    projectId = p!.id
  })

  it('a project follows the department until it sets its own', async () => {
    const db = await testDb()
    const config = testConfig()
    expect(orgLanguages(config)).toEqual(DEFAULT_LANGUAGES)
    expect(await projectLanguages(db, config, projectId)).toEqual(DEFAULT_LANGUAGES)
    const org = { ...config, aiTeamLanguage: 'en' as const, aiCommitLanguage: 'th' as const }
    expect(await projectLanguages(db, org, projectId)).toEqual({ working: 'en', team: 'en', commit: 'th' })
    await db.update(projects).set({ language: { team: 'th' } }).where(eq(projects.id, projectId))
    expect(await projectLanguages(db, org, projectId)).toEqual({ working: 'en', team: 'th', commit: 'th' })
    // Department work (no project) is the department's.
    expect(await projectLanguages(db, org, null)).toEqual({ working: 'en', team: 'en', commit: 'th' })
  })
})

describe('toTeamLanguage', () => {
  let projectId: string
  let calls: string[]
  let reply: string | Error

  const deps = async () => {
    const db = await testDb()
    const config = testConfig()
    const fast = new MockLanguageModelV4({
      modelId: 'claude-haiku-5-5',
      doStream: async ({ prompt }) => {
        const user = prompt.find((m) => m.role === 'user')
        calls.push(JSON.stringify(user?.content ?? ''))
        if (reply instanceof Error) throw reply
        return { stream: textStream(reply, 200, 150) }
      },
    })
    return { db, config, ai: new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast }), config }) }
  }

  beforeEach(async () => {
    const db = await testDb()
    await resetDb(db)
    const [p] = await db.insert(projects).values({ name: 'Lab' }).returning()
    projectId = p!.id
    calls = []
    reply = 'แก้หน้าย้ายหอผู้ป่วยให้ปฏิเสธเตียงที่มีผู้ป่วยอยู่แล้ว'
  })

  const english = 'Transfers into an occupied bed are now refused by TransferService before the update.'

  it('translates English for a Thai team once, keeps the original, caches it and bills the project', async () => {
    const d = await deps()
    const out = await toTeamLanguage(d, { projectId, text: english, feature: 'runner-result' })
    const s = splitOriginal(out)
    expect(s.text).toBe(reply)
    expect(s.original).toEqual({ lang: 'en', text: english })
    expect(needsTranslation(s.text, 'th')).toBe(false)
    expect(calls).toHaveLength(1)
    // Cached: the same text again costs nothing.
    expect(await toTeamLanguage(d, { projectId, text: english, feature: 'runner-result' })).toBe(out)
    expect(calls).toHaveLength(1)
    const billed = await d.db.select().from(aiCalls).where(and(eq(aiCalls.projectId, projectId), eq(aiCalls.feature, 'translate:runner-result')))
    expect(billed).toHaveLength(1)
    expect(billed[0]!.job).toBe('fast')
    expect(await d.db.select().from(aiTranslations)).toHaveLength(1)
  })

  it('leaves Thai text, code alone and empty text untouched, with no call', async () => {
    const d = await deps()
    for (const text of ['แก้แล้ว ดู `TransferService.java`', '```diff\n- a\n+ b\n```', '']) {
      expect(await toTeamLanguage(d, { projectId, text, feature: 'x' })).toBe(text)
    }
    expect(calls).toHaveLength(0)
  })

  it('an English team gets no translation of English, and a project override wins', async () => {
    const d = await deps()
    await d.db.update(projects).set({ language: { team: 'en' } }).where(eq(projects.id, projectId))
    expect(await toTeamLanguage(d, { projectId, text: english, feature: 'x' })).toBe(english)
    expect(calls).toHaveLength(0)
  })

  it('keeps machine notes out of the call and puts them back as they were', async () => {
    const d = await deps()
    const note = '<!--yoda-result {"summary": "Done", "confidence": "high"}-->'
    const out = await toTeamLanguage(d, { projectId, text: `${english}\n\n${note}`, feature: 'x', keepOriginal: false })
    expect(out).toBe(`${reply}\n\n${note}`)
    expect(calls[0]).not.toContain('yoda-result')
  })

  it('fits a length limit: the original goes first, then the text is cut', async () => {
    const d = await deps()
    const out = await toTeamLanguage(d, { projectId, text: english, feature: 'x', max: 60 })
    expect(splitOriginal(out).original).toBeNull()
    expect([...out].length).toBeLessThanOrEqual(60)
  })

  it('never throws: a failing model or no AI gives the original text', async () => {
    reply = new Error('provider down')
    const d = await deps()
    expect(await toTeamLanguage(d, { projectId, text: english, feature: 'x' })).toBe(english)
    expect(await toTeamLanguage({ ...d, ai: null }, { projectId, text: english, feature: 'x' })).toBe(english)
  })

  it('a reply not in the team language (an echo, "ok") is no translation: the original stays, nothing is cached', async () => {
    const d = await deps()
    for (const r of ['ok', english]) {
      reply = r
      expect(await toTeamLanguage(d, { projectId, text: english, feature: 'x' })).toBe(english)
    }
    expect(calls).toHaveLength(2)
    expect(await d.db.select().from(aiTranslations)).toHaveLength(0)
  })

  it('splits long texts at paragraphs, never inside a code fence', () => {
    const para = 'word '.repeat(40).trim()
    const fence = '```\n' + 'line\n\nline\n'.repeat(30) + '```'
    const parts = splitForTranslation([para, para, fence, para].join('\n\n'), 400)
    expect(parts.length).toBeGreaterThan(1)
    for (const p of parts) expect((p.match(/```/g) ?? []).length % 2).toBe(0)
  })

  it('a merge request keeps the original in a closed section', () => {
    expect(withOriginalDetails('แปล', 'Original words', 1000)).toBe('แปล\n\n<details><summary>Original</summary>\n\nOriginal words\n\n</details>')
    expect(withOriginalDetails('แปล', 'x'.repeat(2000), 100)).toBe('แปล')
  })
})
