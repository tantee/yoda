import { describe, expect, it } from 'vitest'
import { moveRow, removeRow, splitRow } from '../app/utils/phases'

const rows = () => [
  { t: 'data', dependsOn: [] as number[] },
  { t: 'api', dependsOn: [0] },
  { t: 'screen', dependsOn: [1] },
]
const shape = (r: { t: string; dependsOn: number[] }[]) => r.map(x => `${x.t}:${x.dependsOn.join(',')}`)

describe('phase plan editor', () => {
  it('moving a phase keeps its dependencies on the same phases and drops ones that would point ahead', () => {
    expect(shape(moveRow(rows(), 2, -1))).toEqual(['data:', 'screen:', 'api:0'])
    expect(shape(moveRow(rows(), 0, 1))).toEqual(['api:', 'data:', 'screen:0'])
    expect(moveRow(rows(), 0, -1)).toHaveLength(3)
  })
  it('removing a phase drops dependencies on it', () => {
    expect(shape(removeRow(rows(), 1))).toEqual(['data:', 'screen:'])
  })
  it('a split part comes right after and waits for the phase it came from', () => {
    expect(shape(splitRow(rows(), 1, { t: 'api2', dependsOn: [] }))).toEqual(['data:', 'api:0', 'api2:1', 'screen:1'])
  })
})
