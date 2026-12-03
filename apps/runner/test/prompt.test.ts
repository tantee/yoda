import { describe, expect, it } from 'vitest'
import { buildPrompt } from '../src/prompt.js'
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
