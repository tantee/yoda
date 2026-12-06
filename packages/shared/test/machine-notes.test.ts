import { describe, expect, it } from 'vitest'
import { machineNotes, splitAgentResult, stripMachineNotes } from '../src/index.js'

const META = '<!--meta {"confidence":"high","missing":["เลข MR ของงานรวมบิลหลายผู้จ่ายครั้งก่อน"]}-->'

describe('machine notes (1.47.1)', () => {
  it('strips a note wherever the model put it: at the end, before more text, twice, in a code fence, cut off', () => {
    expect(stripMachineNotes(`## คำถามที่ยังเปิดอยู่\n- ข้อ 1\n${META}`)).toBe('## คำถามที่ยังเปิดอยู่\n- ข้อ 1')
    expect(stripMachineNotes(`# A\n${META}\nมีต่อ`)).toBe('# A\n\nมีต่อ')
    expect(stripMachineNotes(`# A\n${META}\nbody\n${META}`)).toBe('# A\n\nbody')
    expect(stripMachineNotes(`# A\n\n\`\`\`html\n${META}\n\`\`\`\n`)).toBe('# A')
    expect(stripMachineNotes('# A\n<!--meta {"confidence":"high","missing":["ตัดกลา')).toBe('# A')
    expect(stripMachineNotes('# A\n<!-- yoda-result {"summary":"x"} -->')).toBe('# A')
    expect(stripMachineNotes('# A\n<!--meta not json-->')).toBe('# A')
  })

  it('leaves other text alone: prose that mentions the note, other comments, text without notes', () => {
    expect(stripMachineNotes('use `<!--meta` notes')).toBe('use `<!--meta` notes')
    expect(stripMachineNotes('use `<!--meta` notes\nmore\n<!--meta {"confidence":"low"}-->')).toBe('use `<!--meta` notes\nmore')
    expect(stripMachineNotes('<!-- yoda:begin -->x')).toBe('<!-- yoda:begin -->x')
    expect(stripMachineNotes('plain')).toBe('plain')
  })

  it('reads the notes of a name in order; malformed ones are skipped', () => {
    expect(machineNotes(`${META}\n<!--meta nope-->\n<!--yoda-result {"summary":"s"}-->`, 'meta')).toEqual([{ confidence: 'high', missing: ['เลข MR ของงานรวมบิลหลายผู้จ่ายครั้งก่อน'] }])
  })

  it("an agent's report never keeps a note, of either kind", () => {
    const r = splitAgentResult(`รายงาน\n${META}\n<!--yoda-result {"summary":"สรุป","confidence":"low"}-->`)
    expect(r).toMatchObject({ summary: 'สรุป', confidence: 'low', report: 'รายงาน' })
    expect(r.report).not.toContain('<!--')
  })
})

describe('isReasoningHeavyModel (settings hint, 1.47.1)', () => {
  it('knows the models that think at length, aliases included', async () => {
    const { isReasoningHeavyModel } = await import('../src/index.js')
    for (const m of ['~deepseek/deepseek-pro-latest', 'deepseek/deepseek-r1', 'deepseek-reasoner', 'qwen/qwq-32b', 'claude-3-7-sonnet-thinking', 'o3-mini', 'o4']) expect(isReasoningHeavyModel(m), m).toBe(true)
    for (const m of ['deepseek/deepseek-v4.1-flash', 'claude-haiku-5-5', 'gpt-6-luna', 'qwen3:8b', 'llama3.1:8b', '']) expect(isReasoningHeavyModel(m), m).toBe(false)
  })
})

describe('machine notes with "-->" inside their JSON (1.56)', () => {
  const VIEW = '<!--yoda-view {"view":"requirements","stories":[{"id":"US-1","want":"Menu --> Settings แล้วเปิด {การแจ้งเตือน}"}]}-->'
  it('ends a note after its JSON, not at a "-->" inside a string, for every note name', () => {
    const text = `# ร่าง\nไปที่ Menu --> Settings\n${VIEW}\n<!--meta {"confidence":"high","missing":["a --> b"]}-->`
    expect(stripMachineNotes(text)).toBe('# ร่าง\nไปที่ Menu --> Settings')
    expect(machineNotes(text, 'yoda-view')).toEqual([{ view: 'requirements', stories: [{ id: 'US-1', want: 'Menu --> Settings แล้วเปิด {การแจ้งเตือน}' }] }])
    expect(machineNotes(text, 'meta')).toEqual([{ confidence: 'high', missing: ['a --> b'] }])
    const agent = splitAgentResult('รายงาน\n<!--yoda-result {"summary":"Menu --> Settings ใช้ได้","confidence":"high"}-->')
    expect(agent).toMatchObject({ summary: 'Menu --> Settings ใช้ได้', report: 'รายงาน' })
  })
  it('reads the escaped form the models are asked for, and quotes and escapes inside strings', () => {
    expect(machineNotes('<!--meta {"missing":["Menu --\\u003e Settings","say \\"}\\" -->"]}-->', 'meta')).toEqual([{ missing: ['Menu --> Settings', 'say "}" -->'] }])
  })
  it('still strips a fenced note, a cut-off note, and a broken string up to the next "-->"', () => {
    expect(stripMachineNotes(`# A\n\n\`\`\`html\n${VIEW}\n\`\`\`\n`)).toBe('# A')
    expect(stripMachineNotes('# A\n<!--yoda-view {"view":"requirements","stories":[{"want":"Menu --> Sett')).toBe('# A')
    expect(stripMachineNotes('# A\n<!--meta {"missing":["x}-->\nต่อ')).toBe('# A\n\nต่อ')
    expect(stripMachineNotes('# A\n<!--meta {"a":1} trailing-->\nต่อ')).toBe('# A\n\nต่อ')
  })
})
