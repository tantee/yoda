import { MOCK_RUNTIME, mockCsp, mockFrameDocument, type AgentArtifact, type AgentTask, type ArtifactComment } from '@yoda/shared'

/**
 * Sample data for the UI mockup viewer screenshots (1.100.1): a mockup task with three screens at desktop and phone
 * widths, comments, and the prototype. The screenshots are drawn here (an SVG page painted to a canvas, saved as PNG)
 * at the runner's sizes: desktop 1440 px wide, phone 390 px at 2×. Made-up content only.
 */

export const TASK_ID = '7a1c0000-0000-4000-8000-000000000001'
const id = (n: number) => `7a1c0000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`

type Screen = { key: string; title: string; heading: string; kind: 'form' | 'list' | 'detail' }
const SCREENS: Screen[] = [
  { key: 'allergy-form', title: 'ฟอร์มแพ้ยา: validation (ไม่เลือก ingredient / ไฟล์เกิน 5 MB)', heading: 'บันทึก / แก้ไขข้อมูลการแพ้ยา', kind: 'form' },
  { key: 'allergy-list', title: 'ประวัติแพ้ยา: ส่วนประกอบ รูปยา ป้ายยืนยันโดยเภสัชกร', heading: 'ประวัติการแพ้ยา', kind: 'list' },
  { key: 'pharmacy-check', title: 'ตรวจแพ้ยาซ้ำที่ห้องยา: เภสัชกร override เอง', heading: 'ตรวจสอบการแพ้ยาก่อนจ่ายยา', kind: 'detail' },
]

const art = (n: number, s: Screen, device: 'desktop' | 'phone'): AgentArtifact =>
  ({
    id: id(n),
    title: `${s.title} (${device === 'desktop' ? 'เดสก์ท็อป' : 'มือถือ'})`,
    fileName: `${s.key}-${device}.png`,
    format: 'png',
    contentType: 'image/png',
    sizeBytes: 200_000,
    draft: true,
    previewId: null,
    createdAt: '2026-12-17T03:00:00.000Z',
  }) as AgentArtifact

export const ARTIFACTS: AgentArtifact[] = [
  ...SCREENS.flatMap((s, i) => [art(i * 2 + 1, s, 'desktop'), art(i * 2 + 2, s, 'phone')]),
  { ...art(90, SCREENS[0]!, 'desktop'), id: id(90), title: 'ต้นแบบหน้าจอ (prototype)', fileName: 'prototype.zip', format: 'zip', contentType: 'application/zip' } as AgentArtifact,
]

export const TASK = {
  id: TASK_ID,
  state: 'submitted',
  revisionInProgress: false,
  commentCount: 3,
  artifacts: ARTIFACTS,
} as unknown as AgentTask

export const ME_ID = '7a1c0000-0000-4000-8000-000000000201'
export const COMMENTS: ArtifactComment[] = [
  { id: id(50), agentTaskId: TASK_ID, attachmentId: id(1), authorId: '7a1c0000-0000-4000-8000-000000000202', authorName: 'ภก.วิภา สุขใจ', body: 'ข้อความ error ใต้ช่อง ingredient ควรบอกว่าต้องเลือกอย่างน้อย 1 รายการ และเลื่อนไปที่ช่องนั้นให้อัตโนมัติ', addressedBy: null, createdAt: '2026-12-17T04:10:00.000Z' },
  { id: id(51), agentTaskId: TASK_ID, attachmentId: id(1), authorId: ME_ID, authorName: 'สมหญิง ใจดี', body: 'ไฟล์เกิน 5 MB: แสดงขนาดไฟล์จริงด้วย เช่น 7.8 MB', addressedBy: null, createdAt: '2026-12-17T05:02:00.000Z' },
  { id: id(52), agentTaskId: TASK_ID, attachmentId: id(4), authorId: ME_ID, authorName: 'สมหญิง ใจดี', body: 'มือถือ: ป้าย "ยืนยันโดยเภสัชกร" ตกบรรทัด', addressedBy: null, createdAt: '2026-12-17T05:05:00.000Z' },
]

// --- Drawing the sample screenshots -------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
const FONT = `font-family="'IBM Plex Sans Thai','Thonburi','Noto Sans Thai',sans-serif"`

function field(x: number, y: number, w: number, label: string, value: string, error = ''): string {
  return `<text x="${x}" y="${y}" font-size="12" fill="#4A5568" ${FONT}>${esc(label)}</text>
<rect x="${x}" y="${y + 6}" width="${w}" height="34" rx="6" fill="#fff" stroke="${error ? '#C62828' : '#CBD2DC'}"/>
<text x="${x + 10}" y="${y + 28}" font-size="13" fill="#1A2433" ${FONT}>${esc(value)}</text>
${error ? `<text x="${x}" y="${y + 56}" font-size="11.5" fill="#C62828" ${FONT}>${esc(error)}</text>` : ''}`
}

function page(s: Screen, w: number): { svg: string; h: number } {
  const phone = w < 600
  const pad = phone ? 14 : 32
  const cw = w - pad * 2 - (phone ? 0 : 220)
  const x0 = phone ? pad : 220 + pad
  let y = 96
  const parts: string[] = []
  parts.push(`<rect width="${w}" height="56" fill="#0B2545"/><text x="${pad}" y="35" font-size="17" font-weight="600" fill="#fff" ${FONT}>T-HIS</text><text x="${pad + 64}" y="35" font-size="13" fill="#C9D6EA" ${FONT}>${esc(phone ? 'ห้องยา' : 'Pharmacy › Allergy › ' + s.heading)}</text>`)
  if (!phone) {
    parts.push(`<rect y="56" width="220" height="100%" fill="#F1F4F8"/>`)
    ;['หน้าหลัก', 'ผู้ป่วยนอก', 'ห้องยา', 'ประวัติแพ้ยา', 'รายงาน', 'ตั้งค่า'].forEach((m, i) =>
      parts.push(`<rect x="12" y="${76 + i * 40}" width="196" height="32" rx="6" fill="${i === 3 ? '#DCE7F7' : 'none'}"/><text x="28" y="${97 + i * 40}" font-size="13.5" fill="${i === 3 ? '#1F5FBF' : '#2D3748'}" ${FONT}>${m}</text>`),
    )
  }
  parts.push(`<text x="${x0}" y="${y}" font-size="${phone ? 18 : 22}" font-weight="600" fill="#0B2545" ${FONT}>${esc(s.heading)}</text>`)
  parts.push(`<text x="${x0}" y="${y + 24}" font-size="12.5" fill="#4A5568" ${FONT}>HN 00-0XXXX · นายตัวอย่าง ทดสอบ · อายุ 54 ปี · สิทธิ์ข้าราชการ</text>`)
  y += 48
  if (s.kind === 'form') {
    parts.push(`<rect x="${x0}" y="${y}" width="${cw}" height="58" rx="8" fill="#FDECEA" stroke="#F5B7B1"/><text x="${x0 + 14}" y="${y + 24}" font-size="13.5" font-weight="600" fill="#B71C1C" ${FONT}>บันทึกไม่ได้: กรุณาแก้ไข 2 จุด</text><text x="${x0 + 14}" y="${y + 44}" font-size="12" fill="#B71C1C" ${FONT}>Allergy #1: ยังไม่ได้เลือกส่วนประกอบ (ingredient) · ไฟล์ "skin-photo.png" ขนาด 7.8 MB เกิน 5 MB</text>`)
    y += 80
    for (let b = 0; b < 2; b++) {
      const bh = phone ? 520 : 330
      parts.push(`<rect x="${x0}" y="${y}" width="${cw}" height="${bh}" rx="8" fill="#fff" stroke="#DCE1E8"/><text x="${x0 + 16}" y="${y + 28}" font-size="14" font-weight="600" fill="#0B2545" ${FONT}>Allergy #${b + 1} ${b ? '· รอยืนยัน (Pending review)' : '· Trade name → Generic'}</text>`)
      const col = phone ? cw - 32 : (cw - 48) / 2
      const fx = (i: number) => (phone ? x0 + 16 : x0 + 16 + (i % 2) * (col + 16))
      const fy = (i: number) => (phone ? y + 48 + i * 74 : y + 48 + Math.floor(i / 2) * 74)
      const rows: [string, string, string?][] = [
        ['ประเภทยา / Allergy type *', 'Trade name'],
        ['ชื่อการค้า (Trade name) *', b ? 'Augmentin 1 g' : 'Bactrim'],
        ['ส่วนประกอบ (ingredient) *', b ? 'Amoxicillin + Clavulanate' : 'ยังไม่ได้เลือก', b ? undefined : 'ต้องเลือกส่วนประกอบอย่างน้อย 1 รายการ'],
        ['อาการที่พบ (manifestation) *', b ? 'ผื่นลมพิษ (urticaria)' : 'Stevens-Johnson syndrome'],
        ['ความรุนแรง / Severity', b ? 'Moderate' : 'Severe'],
        ['แหล่งข้อมูล / Source', 'ผู้ป่วยแจ้งเอง (Patient reported)'],
      ]
      rows.forEach(([l, v, e], i) => parts.push(field(fx(i), fy(i), col, l, v, e)))
      y += bh + 16
    }
    parts.push(`<rect x="${x0}" y="${y}" width="${cw}" height="64" rx="8" fill="#fff" stroke="#DCE1E8"/><text x="${x0 + 16}" y="${y + 26}" font-size="13" fill="#0B2545" ${FONT}>รูปผื่น / เอกสารแนบ (jpg, png ไม่เกิน 5 MB ต่อไฟล์)</text><text x="${x0 + 16}" y="${y + 48}" font-size="12" fill="#C62828" ${FONT}>skin-photo.png · 7.8 MB · เกินขนาดที่รับได้</text>`)
    y += 84
    parts.push(`<rect x="${x0 + cw - 220}" y="${y}" width="100" height="36" rx="6" fill="#fff" stroke="#1F5FBF"/><text x="${x0 + cw - 196}" y="${y + 23}" font-size="13" fill="#1F5FBF" ${FONT}>ยกเลิก</text><rect x="${x0 + cw - 108}" y="${y}" width="108" height="36" rx="6" fill="#1F5FBF"/><text x="${x0 + cw - 84}" y="${y + 23}" font-size="13" fill="#fff" ${FONT}>บันทึก</text>`)
    y += 60
  } else {
    const n = s.kind === 'list' ? 9 : 6
    parts.push(`<rect x="${x0}" y="${y}" width="${cw}" height="${48 + n * (phone ? 92 : 52)}" rx="8" fill="#fff" stroke="#DCE1E8"/>`)
    if (!phone) parts.push(`<rect x="${x0}" y="${y}" width="${cw}" height="40" rx="8" fill="#F1F4F8"/>` + ['ยา / ส่วนประกอบ', 'อาการ', 'ความรุนแรง', 'สถานะ', 'บันทึกเมื่อ'].map((h, i) => `<text x="${x0 + 16 + i * (cw / 5)}" y="${y + 25}" font-size="12.5" font-weight="600" fill="#2D3748" ${FONT}>${h}</text>`).join(''))
    const drugs = ['Amoxicillin', 'Co-trimoxazole', 'Ibuprofen', 'Ceftriaxone', 'Allopurinol', 'Carbamazepine', 'Phenytoin', 'Aspirin', 'Metformin']
    for (let i = 0; i < n; i++) {
      const ry = y + 48 + i * (phone ? 92 : 52)
      const cells = [drugs[i]!, i % 3 ? 'ผื่นคัน' : 'หายใจลำบาก', ['Mild', 'Moderate', 'Severe'][i % 3]!, i % 2 ? 'ยืนยันโดยเภสัชกร' : 'รอยืนยัน', `${10 + i} ธ.ค. 2569`]
      if (phone) parts.push(`<text x="${x0 + 14}" y="${ry + 20}" font-size="14" font-weight="600" fill="#0B2545" ${FONT}>${cells[0]}</text><text x="${x0 + 14}" y="${ry + 42}" font-size="12.5" fill="#4A5568" ${FONT}>${cells[1]} · ${cells[2]} · ${cells[4]}</text><rect x="${x0 + 14}" y="${ry + 52}" width="132" height="22" rx="11" fill="${i % 2 ? '#E3F2E8' : '#FFF4E0'}"/><text x="${x0 + 24}" y="${ry + 67}" font-size="11.5" fill="${i % 2 ? '#1E7B3A' : '#9A5B00'}" ${FONT}>${cells[3]}</text>`)
      else parts.push(cells.map((c, j) => `<text x="${x0 + 16 + j * (cw / 5)}" y="${ry + 20}" font-size="13" fill="${j === 3 ? (i % 2 ? '#1E7B3A' : '#9A5B00') : '#1A2433'}" ${FONT}>${c}</text>`).join('') + `<line x1="${x0}" x2="${x0 + cw}" y1="${ry + 36}" y2="${ry + 36}" stroke="#EDF0F4"/>`)
    }
    y += 64 + n * (phone ? 92 : 52)
    if (s.kind === 'detail') {
      parts.push(`<rect x="${x0}" y="${y}" width="${cw}" height="120" rx="8" fill="#FFF8E1" stroke="#F3D27A"/><text x="${x0 + 16}" y="${y + 28}" font-size="14" font-weight="600" fill="#7A4F00" ${FONT}>พบประวัติแพ้ยาที่ตรงกับใบสั่งยา: Amoxicillin</text><text x="${x0 + 16}" y="${y + 52}" font-size="12.5" fill="#7A4F00" ${FONT}>เภสัชกรยืนยันจ่ายได้เมื่อระบุเหตุผล (override) ระบบบันทึกชื่อผู้ยืนยันและเวลา</text>`)
      y += 140
    }
  }
  const h = Math.max(phone ? 844 : 900, y + 40)
  return { h, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#F7F9FC"/>${parts.join('')}</svg>` }
}

async function png(s: Screen, device: 'desktop' | 'phone'): Promise<Blob> {
  const w = device === 'desktop' ? 1440 : 390
  const scale = device === 'desktop' ? 1 : 2
  const { svg, h } = page(s, w)
  const img = new Image()
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = w * scale
  canvas.height = h * scale
  const g = canvas.getContext('2d')!
  g.scale(scale, scale)
  g.drawImage(img, 0, 0)
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b!), 'image/png'))
}

const blobs = new Map<string, Promise<Blob>>()

async function prototypeDoc(key: string): Promise<string> {
  const hash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(MOCK_RUNTIME)))))
  const i = Math.max(0, SCREENS.findIndex((s) => s.key === key))
  const s = SCREENS[i]!
  const nav = SCREENS.map((x, j) => `<a data-goto="S-${j + 1}" class="tab${j === i ? ' on' : ''}">${esc(x.heading)}</a>`).join('')
  const head = `<style>.bar{background:#0B2545;color:#fff;padding:14px 24px;font-weight:600}.tabs{display:flex;gap:8px;padding:12px 24px;flex-wrap:wrap}.tab{padding:6px 12px;border-radius:6px;border:1px solid #CBD2DC;color:#1F5FBF}.tab.on{background:#1F5FBF;color:#fff}.card{margin:12px 24px;padding:16px;border:1px solid #DCE1E8;border-radius:8px;background:#fff}label{display:block;font-size:12px;color:#4A5568;margin-top:10px}.in{border:1px solid #CBD2DC;border-radius:6px;padding:8px 10px}.err{border-color:#C62828}.msg{color:#C62828;font-size:12px}.btn{display:inline-block;margin-top:14px;padding:8px 16px;border-radius:6px;background:#1F5FBF;color:#fff}body{background:#F7F9FC}</style>`
  const body = `<div class="bar">T-HIS · ห้องยา</div><div class="tabs">${nav}</div><div class="card"><h2 style="margin:0 0 6px;color:#0B2545">${esc(s.heading)}</h2><div style="font-size:13px;color:#4A5568">HN 00-0XXXX · นายตัวอย่าง ทดสอบ</div><label>ส่วนประกอบ (ingredient) *</label><div class="in err">ยังไม่ได้เลือก</div><div class="msg">ต้องเลือกส่วนประกอบอย่างน้อย 1 รายการ</div><label>อาการที่พบ</label><div class="in">ผื่นลมพิษ (urticaria)</div><a class="btn" data-goto="S-${(i + 1) % SCREENS.length + 1}">ถัดไป: ${esc(SCREENS[(i + 1) % SCREENS.length]!.heading)}</a></div>`
  return mockFrameDocument({ head, body }, { csp: mockCsp(`sha256-${hash}`), lang: 'th' })
}

/** The API calls the gallery, the viewer and the prototype page make. */
export async function mockApi(path: string, opts: { method?: string; query?: Record<string, string> } = {}): Promise<unknown> {
  const clean = path.split('?')[0]!
  const dl = /^\/attachments\/([^/]+)\/download$/.exec(clean)
  if (dl) {
    const a = ARTIFACTS.find((x) => x.id === dl[1])
    const s = a && SCREENS.find((x) => a.fileName.startsWith(`${x.key}-`))
    if (!a || !s) throw Object.assign(new Error('not found'), { statusCode: 404 })
    const device = a.fileName.endsWith('-phone.png') ? 'phone' : 'desktop'
    if (!blobs.has(a.id)) blobs.set(a.id, png(s, device))
    return blobs.get(a.id)
  }
  if (clean === `/agent-tasks/${TASK_ID}/artifact-comments`) return opts.method === 'POST' ? COMMENTS[0] : structuredClone(COMMENTS)
  if (/^\/agent-tasks\/[^/]+\/prototype$/.test(clean)) {
    const key = opts.query?.screen ?? SCREENS[0]!.key
    return { screens: SCREENS.map((s) => ({ key: s.key, title: s.title })), key, doc: await prototypeDoc(key) }
  }
  return {}
}
