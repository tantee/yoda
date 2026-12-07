import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { UiMockupScreens } from '@yoda/shared'
import { devFakeRun, testCaseIds } from '../src/executors/fake.js'
import { readScreens } from '../src/mockup.js'

const input = async (extra: object) => ({ dir: await mkdtemp(join(tmpdir(), 'fake-')), prompt: '', mcpConfigPath: '', timeoutMs: 1000, ...extra })

describe('dev fake executor', () => {
  it('a UI mockup writes screens the runner can render, and a design note', async () => {
    const i = await input({ agent: { exec: false, files: true, mockup: true } })
    const r = await devFakeRun(i)
    expect(r.ok).toBe(true)
    expect(UiMockupScreens.safeParse(JSON.parse(await readFile(join(i.dir, 'mock', 'screens.json'), 'utf8'))).success).toBe(true)
    expect((await readScreens(join(i.dir, 'mock'))).screens?.screens.map((s) => s.key)).toEqual(['list', 'detail'])
    expect(r.summary).toMatch(/<!--yoda-result \{.*\}-->/)
  })
  it('an independent review hands back a verdict with findings', async () => {
    const r = await devFakeRun(await input({ prompt: 'Independent review of phase 1', agent: { exec: false } }))
    const meta = JSON.parse(/<!--yoda-result (\{.*\})-->/.exec(r.summary)![1]!)
    expect(meta).toMatchObject({ verdict: 'clean', findings: [{ severity: 'note' }] })
  })
  it('reads the TC ids of the prompt once each', () => {
    expect(testCaseIds('TC-1: a\nTC-2 [UAT]: b\nsee TC-1')).toEqual(['TC-1', 'TC-2'])
  })
})
