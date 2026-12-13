import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { agentEnv, agentPath } from '../src/executors/types.js'
import { tempDir } from './helpers.js'

// Security re-review 2 of PR #161, R4: a bare name on the agent's PATH never finds a program in the run's folders.
describe('the agent\'s PATH', () => {
  const tmp = tempDir()
  afterAll(() => tmp.remove())

  it('keeps only absolute folders outside the run\'s folders', () => {
    const wt = join(tmp.dir, 'wt')
    mkdirSync(join(wt, 'node_modules', '.bin'), { recursive: true })
    mkdirSync(join(tmp.dir, 'evidence', 'bin'), { recursive: true })
    const path = ['.', '', 'bin', 'node_modules/.bin', '/usr/bin', join(wt, 'node_modules', '.bin'), wt, join(tmp.dir, 'evidence', 'bin'), '/bin'].join(':')
    expect(agentPath(path, [wt, join(tmp.dir, 'evidence')])).toBe('/usr/bin:/bin')
    // agentEnv itself drops relative and empty entries, whatever the run.
    expect(agentEnv({ PATH: `.::bin:/usr/bin:/bin` }).PATH).toBe('/usr/bin:/bin')
  })

  // Security re-review 3, S1: a folder that does not exist yet, under a linked prefix (macOS's /var → /private/var).
  it('compares real paths, even of a folder that does not exist yet', () => {
    mkdirSync(join(tmp.dir, 'real', 'wt'), { recursive: true })
    symlinkSync(join(tmp.dir, 'real'), join(tmp.dir, 'link'))
    const viaLink = join(tmp.dir, 'link', 'wt')
    const viaReal = join(tmp.dir, 'real', 'wt')
    for (const [wt, other] of [[viaLink, viaReal], [viaReal, viaLink]] as const) {
      const path = [join(other, 'node_modules', '.bin'), join(wt, 'node_modules', '.bin'), join(wt, '..', 'wt', 'x'), join(other, 'later', '..', 'bin'), other, '/usr/bin'].join(':')
      expect(agentPath(path, [wt])).toBe('/usr/bin')
    }
  })
})
