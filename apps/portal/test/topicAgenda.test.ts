import type { KnowledgeEntry } from '@yoda/shared'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { entryHref, matchesFilters, sourceHref } from '../app/utils/knowledgeView'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'

const entry = (over: Partial<KnowledgeEntry>): KnowledgeEntry => ({ type: 'decision', status: 'confirmed', sources: [], sourceKind: 'person', decisionState: null, ...over }) as KnowledgeEntry

describe('decision records in the knowledge pages (1.58)', () => {
  it('filters decisions by standing; a decision recorded before 1.58 counts as active', () => {
    expect(matchesFilters(entry({ decisionState: null }), { decision: 'active' })).toBe(true)
    expect(matchesFilters(entry({ decisionState: 'superseded' }), { decision: 'active' })).toBe(false)
    expect(matchesFilters(entry({ decisionState: 'superseded' }), { decision: 'superseded' })).toBe(true)
    expect(matchesFilters(entry({ type: 'fact' }), { decision: 'active' })).toBe(false)
  })
  it('links a department entry to the shared space and a topic source to the topic', () => {
    expect(entryHref('p1', 'e1')).toBe('/projects/p1/knowledge/e1')
    expect(entryHref(null, 'e1')).toBe('/shared?tab=knowledge&entry=e1')
    expect(sourceHref({ discussionId: 'd1' }, [], 'p1')).toBe('/discussions/d1')
  })
})

describe('topic agenda, deck, actions and decision record texts (1.58)', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]))
  const src = files(join(__dirname, '../app')).filter(f => /\.(vue|ts)$/.test(f)).map(f => readFileSync(f, 'utf8')).join('\n')
  const keys = [...new Set([...src.matchAll(/t\('((?:topicAgenda|deck|topicActions|decisionRecords)\.[A-Za-z_.]+)'/g)].map(m => m[1]!))]
  const lookup = (l: unknown, k: string) => k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown>)?.[p], l)

  it('every key the pages use exists in Thai and English', () => {
    expect(keys.length).toBeGreaterThan(120)
    for (const l of [th, en]) for (const k of keys) expect(typeof lookup(l, k), k).toBe('string')
  })
  it('every state, kind and refusal the core sends has a label', () => {
    const sets: Record<string, string[]> = {
      'topicAgenda.outcome': ['decided', 'continued', 'deferred', 'dropped', 'none'],
      'deck.origin': ['ai', 'plain', 'person', 'restore'],
      'deck.reason': ['no_ai', 'sensitive', 'restricted', 'budget', 'unavailable', 'limit', 'failed', 'person'],
      'deck.refused': ['deck_pending', 'ai_withheld', 'ai_unavailable', 'budget_exceeded', 'deck_limit', 'version_conflict'],
      'topicActions.kind': ['work_item', 'task', 'topic', 'todo', 'knowledge'],
      'topicActions.state': ['proposed', 'open', 'done', 'cancelled', 'rejected'],
      'decisionRecords.state': ['active', 'open', 'superseded'],
      'decisionRecords.withheld': ['no_ai', 'sensitive', 'restricted', 'department'],
    }
    for (const l of [th, en]) for (const [base, vals] of Object.entries(sets)) for (const v of vals) expect(typeof lookup(l, `${base}.${v}`), `${base}.${v}`).toBe('string')
  })
})
