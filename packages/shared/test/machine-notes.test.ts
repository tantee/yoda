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
