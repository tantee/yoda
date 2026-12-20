import { describe, expect, it } from 'vitest'
import type { OrgUnitOption } from '@yoda/shared'
import { storedUnitFilter, unitFilterKey, unitLabel, unitOptions } from '../app/utils/ownerUnits'

const u = (id: string, code: string, parentId: string | null = null, closed = false): OrgUnitOption => ({ id, code, parentId, closed, nameTh: `หน่วย ${code}`, nameEn: code === 'LAB' ? '' : `Unit ${code}` })
const units = [u('lab', 'LAB'), u('it', 'IT'), u('dev', 'IT-DEV', 'it'), u('old', 'IT-OLD', 'it', true)]

describe('owning unit helpers (1.108.0)', () => {
  it('keys the remembered filter per page and person, and drops a unit that no longer exists', () => {
    expect(unitFilterKey('todo', 'p1')).toBe('yoda.unitFilter.todo.p1')
    expect(unitFilterKey('todo', 'p1')).not.toBe(unitFilterKey('todo', 'p2'))
    expect(storedUnitFilter('dev', units)).toBe('dev')
    expect(storedUnitFilter('gone', units)).toBeNull()
    expect(storedUnitFilter(null, units)).toBeNull()
  })

  it('lists units in tree order with depth; the picker leaves closed units out but the current one', () => {
    expect(unitOptions(units, 'th').map(o => `${o.code}:${o.depth}`)).toEqual(['IT:0', 'IT-DEV:1', 'IT-OLD:1', 'LAB:0'])
    expect(unitOptions(units, 'th', { openOnly: true }).map(o => o.code)).toEqual(['IT', 'IT-DEV', 'LAB'])
    expect(unitOptions(units, 'th', { openOnly: true, keep: 'old' }).map(o => o.code)).toEqual(['IT', 'IT-DEV', 'IT-OLD', 'LAB'])
  })

  it('names the unit in the language (English falls back to Thai) and marks a closed one', () => {
    expect(unitLabel(units[2]!, 'en', 'closed')).toBe('Unit IT-DEV')
    expect(unitLabel(units[0]!, 'en', 'closed')).toBe('หน่วย LAB')
    expect(unitLabel(units[3]!, 'th', 'ปิดแล้ว')).toBe('หน่วย IT-OLD (ปิดแล้ว)')
  })
})
