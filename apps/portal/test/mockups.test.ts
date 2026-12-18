import type { AgentArtifact } from '@yoda/shared'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mockupScreens } from '../app/utils/mockups'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'

const file = (fileName: string, title: string, format: AgentArtifact['format'] = 'png'): AgentArtifact => ({
  id: `00000000-0000-4000-8000-${String(Math.abs([...fileName].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % 1e12).padStart(12, '0')}`,
  title,
  fileName,
  format,
  contentType: 'image/png',
  sizeBytes: 10,
  draft: true,
  previewId: null,
  createdAt: '2026-12-06T00:00:00.000Z',
})

describe('UI mockup gallery (1.52)', () => {
  it('groups the screenshots per screen, desktop before phone, titled without the width', () => {
    const screens = mockupScreens([
      file('list-phone.png', 'รายการคำขอ (มือถือ)'),
      file('list-desktop.png', 'รายการคำขอ (เดสก์ท็อป)'),
      file('form-desktop.png', 'แบบฟอร์ม (เดสก์ท็อป)'),
      file('diagram.svg', 'แผนภาพ', 'svg'),
    ])
    expect(screens.map((s) => [s.key, s.title, s.images.map((i) => i.fileName)])).toEqual([
      ['list', 'รายการคำขอ', ['list-desktop.png', 'list-phone.png']],
      ['form', 'แบบฟอร์ม', ['form-desktop.png']],
      ['diagram.svg', 'แผนภาพ', ['diagram.svg']],
    ])
  })

  it('every mockup text the gallery and dialogs use exists in Thai and English', () => {
    const dir = join(__dirname, '../app/components/agent')
    const src = ['MockupGallery.vue', 'MockupViewer.vue', 'TaskPanel.vue', 'TaskDialog.vue', 'TaskCard.vue'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n')
    const page = readFileSync(join(__dirname, '../app/pages/agent-tasks/[id]/prototype.vue'), 'utf8')
    const keys = [...new Set([...(src + page).matchAll(/'(agentTasks\.mockup\.[A-Za-z.]+)'/g)].map((m) => m[1]!))]
    expect(keys.length).toBeGreaterThan(10)
    for (const locale of [en, th] as Record<string, unknown>[]) {
      for (const k of keys) expect(k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown>)?.[p], locale), k).toBeTypeOf('string')
      const at = (locale as { agentTasks: { presets: Record<string, string>; format: Record<string, string> } }).agentTasks
      expect(at.presets['ui-mockup']).toBeTruthy()
      for (const f of ['png', 'zip', 'webm']) expect(at.format[f]).toBeTruthy()
    }
  })
})
