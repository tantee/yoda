import { mkdirSync } from 'node:fs'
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
})
