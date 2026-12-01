import { describe, expect, it } from 'vitest'
import { chipToken, extensionLabel, insertToken, isImageType, removeAttachmentRef, segments } from '../app/utils/composer'
import { systemMarkerKey } from '../app/utils/chat'

describe('composer chips', () => {
  it('names attachments in the portal language', () => {
    expect(chipToken('image', 1, 'th')).toBe('[รูป #1]')
    expect(chipToken('file', 2, 'en')).toBe('[File #2]')
    expect(isImageType('image/png')).toBe(true)
    expect(isImageType('application/pdf')).toBe(false)
    expect(extensionLabel('รายงาน.xlsx')).toBe('XLSX')
    expect(extensionLabel('noext')).toBe('FILE')
  })

  it('inserts a chip at the caret, spaced from the words around it', () => {
    expect(insertToken('', 0, '[รูป #1]')).toEqual({ text: '[รูป #1] ', caret: 9 })
    expect(insertToken('ในหน้านี้ไม่แสดงคิว', 9, '[รูป #1]')).toEqual({ text: 'ในหน้านี้ [รูป #1] ไม่แสดงคิว', caret: 19 })
    expect(insertToken('ดู ', 3, '[Image #2]').text).toBe('ดู [Image #2] ')
  })

  it('removing an attachment drops its chips and renumbers the later ones', () => {
    const text = 'ดู [รูป #1] กับ [ไฟล์ #2] และ [รูป #3]'
    expect(removeAttachmentRef(text, 2)).toBe('ดู [รูป #1] กับ และ [รูป #2]')
    expect(removeAttachmentRef(text, 1)).toBe('ดู กับ [ไฟล์ #1] และ [รูป #2]')
    expect(removeAttachmentRef('[Image #1] broken', 1)).toBe('broken')
  })

  it('splits text into plain pieces and chips (the composer mirror and sent messages)', () => {
    expect(segments('หน้า [รูป #1] และ [File #2]')).toEqual([
      { text: 'หน้า ' },
      { chip: '[รูป #1]', kind: 'image', n: 1 },
      { text: ' และ ' },
      { chip: '[File #2]', kind: 'file', n: 2 },
    ])
    expect(segments('[ไม่ใช่ชิป #x]')).toEqual([{ text: '[ไม่ใช่ชิป #x]' }])
  })

  it('a stopped answer is localized', () => {
    expect(systemMarkerKey({ authorKind: 'system', text: '[[secretary.stopped]]' })).toBe('chat.marker.secretaryStopped')
  })
})
