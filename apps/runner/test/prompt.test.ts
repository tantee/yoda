import { describe, expect, it } from 'vitest'
import { buildAgentPrompt, buildPrompt } from '../src/prompt.js'
import { TOKEN } from './helpers.js'

const RUN_ID = '00000000-0000-4000-8000-000000000001'
const pack = {
  text: '# Task\n\n**Fix the login button**\n',
  code: {
    branch: 'yoda/abcd1234-fix-login',
    repos: [
      {
        repoId: '00000000-0000-4000-8000-0000000000aa',
        path: 'group/demo',
        webUrl: 'https://gitlab.example.invalid/group/demo',
        defaultBranch: 'main',
        issueIid: 3,
        issueUrl: null,
      },
    ],
  },
}

describe('buildPrompt', () => {
  const prompt = buildPrompt(pack, RUN_ID)

  it('contains the run id, the branch and the pack text', () => {
    expect(prompt).toContain(RUN_ID)
    expect(prompt).toContain('yoda/abcd1234-fix-login')
    expect(prompt).toContain(pack.text)
  })

  it('gives the fixed instructions', () => {
    expect(prompt).toMatch(/only in the current directory/i)
    expect(prompt).toMatch(/commit/i)
    expect(prompt).toMatch(/never push/i)
    expect(prompt).toContain('post_progress')
    expect(prompt).toContain('ask_human')
    expect(prompt).toMatch(/project_context[^\n]*before asking/)
    expect(prompt).toMatch(/summary/i)
  })

  it('never contains the token', () => {
    expect(prompt).not.toContain(TOKEN)
    expect(prompt).not.toContain('yoda_rt_')
  })
})

describe('buildPrompt with step files', () => {
  const prompt = buildPrompt(pack, RUN_ID, {
    files: [
      { id: '00000000-0000-4000-8000-0000000000f1', path: 'shot.png', kind: 'defect_media', label: 'Screenshot of the defect (Yoda Tester)', contentType: 'image/png', sizeBytes: 2048 },
      { id: '00000000-0000-4000-8000-0000000000f2', path: 'templates/report.docx', kind: 'template', label: 'Template to fill: Test report', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: 4096 },
    ],
    leftOut: [{ fileName: 'huge.mp4', why: 'too_large' }],
    inPrefix: '../in/',
    outPrefix: '../out/',
  })

  it('lists each file by its path beside the worktree and asks to look at images', () => {
    expect(prompt).toContain('Screenshot of the defect (Yoda Tester): `../in/shot.png`')
    expect(prompt).toContain('../in/templates/report.docx')
    expect(prompt).toMatch(/look at every image/i)
    expect(prompt).toContain('../out/')
    expect(prompt).toContain('huge.mp4')
  })

  it('keeps the files out of the repository', () => {
    expect(prompt).toMatch(/never (copy|commit)[^\n]*(in|files)/i)
  })

  it('has no files section without files', () => {
    expect(buildPrompt(pack, RUN_ID)).not.toContain('Files for this step')
  })
})

describe('language rules (core 1.84+)', () => {
  const language = { working: 'en', team: 'th', commit: 'en' } as const

  it('a code run works in English, writes for people in Thai, commits in English, and its summary is English', () => {
    const p = buildPrompt({ ...pack, language }, RUN_ID)
    expect(p).toContain('Your working language is English')
    expect(p).toContain('What people read is written in Thai (technical terms may stay in English): post_progress notes, ask_human questions')
    expect(p).toContain('Commit messages are in English.')
    expect(p).toContain('Your final summary is in English: Yoda translates it for the team')
    expect(p).toMatch(/posted as the task result \(write it in English: Yoda translates it for the team\)/)
    // The rules come before the pack (stored text from people never comes first).
    expect(p.indexOf('Language:')).toBeLessThan(p.indexOf(pack.text))
  })

  it('a project that commits in Thai and reads English', () => {
    const p = buildPrompt({ ...pack, language: { working: 'en', team: 'en', commit: 'th' } }, RUN_ID)
    expect(p).toContain('What people read is written in English:')
    expect(p).toContain('Commit messages are in Thai.')
  })

  it('an agent task writes its report and summary in the team language', () => {
    const p = buildAgentPrompt({ ...pack, language }, RUN_ID, { exec: false, withPatch: false, repoDirs: [], files: 'docx' })
    expect(p).toContain('Your final message is the report people read, in Markdown, in Thai (technical terms may stay in English), and so is the summary of the result line.')
    expect(p).toContain('and your report and its summary')
    expect(p).toContain('"title": "<short Thai title>"')
    expect(p).not.toContain('Commit messages are in')
  })

  it('an older core sends no language: the prompt follows the goal, as before', () => {
    const p = buildPrompt(pack, RUN_ID)
    expect(p).not.toContain('Language:')
    const a = buildAgentPrompt(pack, RUN_ID, { exec: false, withPatch: false, repoDirs: [] })
    expect(a).toContain('in the language of the goal (Thai or English)')
    expect(a).not.toContain('Your working language')
  })
})
