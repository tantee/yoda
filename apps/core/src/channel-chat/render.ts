import type { IntakeSummary } from '@yoda/shared'

/**
 * Turning a secretary reply (markdown, system markers, action cards) into plain chat text for LINE / Telegram.
 * Pure functions: the service looks up what they need (proposal summaries, links).
 */

const FAILED: Record<string, { th: string; en: string }> = {
  budget_exceeded: {
    th: 'ผู้ช่วยตอบไม่ได้ในตอนนี้ เพราะงบประมาณ AI ของเดือนนี้หมดแล้ว กรุณาแจ้งผู้ดูแลระบบ',
    en: "The assistant can't answer right now: this month's AI budget has been used up. Please ask an administrator.",
  },
  no_ai: {
    th: 'ผู้ช่วยตอบในห้องนี้ไม่ได้ เพราะโครงการนี้ตั้งค่า "ไม่ส่งโครงการนี้ให้ AI"',
    en: 'The assistant can\'t answer here: this project is marked "do not send to AI".',
  },
  ai_unavailable: {
    th: 'ผู้ช่วยยังใช้งานไม่ได้ในตอนนี้ เพราะยังไม่ได้ตั้งค่า AI กรุณาแจ้งผู้ดูแลระบบ',
    en: "The assistant isn't available right now: AI is not set up. Please ask an administrator.",
  },
  ai_failed: {
    th: 'ผู้ช่วยตอบไม่สำเร็จในครั้งนี้ กรุณาลองใหม่อีกครั้ง',
    en: "The assistant couldn't answer this time. Please try again in a moment.",
  },
}
const MARKERS: Record<string, { th: string; en: string }> = {
  'secretary.not_ready': { th: 'ผู้ช่วยยังไม่พร้อมใช้งาน', en: 'The assistant is not available yet' },
  'secretary.stopped': { th: 'หยุดคำตอบของผู้ช่วยแล้ว', en: 'The assistant stopped answering' },
  'request.done': { th: 'คำขอของคุณเสร็จสมบูรณ์แล้ว', en: 'Your request is complete' },
  'intake.created': { th: 'สร้างงานจากสรุปที่ยืนยันแล้ว', en: 'The work item was created from your confirmed summary' },
  'intake.accepted': { th: 'รับเรื่องแล้ว งานเริ่มดำเนินการต่อได้ทันที', en: 'Your request was accepted and moves on right away' },
  'intake.sent': { th: 'ส่งคำขอถึงทีมแล้ว ทีมจะตรวจและยืนยัน', en: 'Your request was sent to the team; they will check and confirm it' },
}

/** A system message's marker (`[[secretary.failed:budget_exceeded]]`) in Thai, then English; null when it is not one. */
export function markerText(text: string): string | null {
  const m = text.trim().match(/^\[\[([a-z_.]+)(?::([a-z_]+))?\]\]$/)
  if (!m) return null
  const t = m[1] === 'secretary.failed' ? (FAILED[m[2] ?? ''] ?? FAILED.ai_failed!) : MARKERS[m[1]!]
  return t ? `${t.th}\n${t.en}` : null
}

/**
 * Markdown as plain text: emphasis and heading marks dropped, `[label](url)` as `label (url)`, list bullets as
 * `•`, code fences removed (their content kept). Relative links get the portal's address.
 */
export function plainText(md: string, portalUrl: string): string {
  const abs = (url: string) => (url.startsWith('/') && !url.startsWith('//') ? `${portalUrl}${url}` : url)
  return md
    .replace(/\r\n/g, '\n')
    .replace(/^```[^\n]*\n?/gm, '')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, alt: string, url: string) => (alt ? `${alt} (${abs(url)})` : abs(url)))
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_m, label: string, url: string) => (label === url ? abs(url) : `${label} (${abs(url)})`))
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^(\s*)[-*+]\s+/gm, '$1• ')
    .replace(/^>\s?/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** One action card as chat lines (Thai, then English labels), with a portal link where there is one. */
export type CardLine = { th: string; en: string; url?: string }

export function cardText(line: CardLine): string {
  return [`${line.th} / ${line.en}`, line.url].filter(Boolean).join('\n')
}

/** A summary card as chat text: title, type, project, the person's answers, urgency and files. */
export function summaryCardText(s: IntakeSummary, staff: boolean, th: boolean): string {
  const L = (l: { th: string; en: string }) => (th ? l.th : l.en)
  const lines = [th ? `สรุปคำขอ: ${s.title}` : `Request summary: ${s.title}`, `${th ? 'ประเภท' : 'Type'}: ${L(s.typeLabel)}`]
  if (s.projectName) lines.push(`${th ? 'ระบบ / โครงการ' : 'Project'}: ${s.projectName}`)
  if (s.description.trim()) lines.push('', s.description.trim())
  for (const f of s.fields) lines.push('', `${L(f.label)}:`, f.skipped ? (th ? '(ไม่ทราบ)' : '(not known)') : `“${f.value.trim()}”`)
  if (s.urgency) lines.push('', `${th ? 'ความเร่งด่วน' : 'Urgency'}: ${URGENCY[s.urgency][th ? 'th' : 'en']}`)
  if (s.attachments.length) lines.push(`${th ? 'ไฟล์แนบ' : 'Files'}: ${s.attachments.map((a) => a.fileName).join(', ')}`)
  if (staff && (s.confidence === 'low' || s.missing.length)) lines.push('', `${th ? 'AI ยังไม่มั่นใจ' : 'The AI is not sure'}${s.missing.length ? `: ${s.missing.join(', ')}` : ''}`)
  lines.push('', th ? 'ถูกต้องไหม กด "ยืนยันส่ง" หรือ "แก้ไข"' : 'Is this right? Press "Confirm and send" or "Edit".')
  return lines.join('\n')
}

const URGENCY: Record<IntakeSummary['urgency'] & string, { th: string; en: string }> = {
  low: { th: 'ไม่เร่ง', en: 'Low' },
  normal: { th: 'ปกติ', en: 'Normal' },
  high: { th: 'สูง', en: 'High' },
  urgent: { th: 'ด่วนมาก', en: 'Urgent' },
}

/** Text of the link-your-account and other fixed replies, Thai then English. */
export const fixedReplies = (portalUrl: string) => {
  const settings = `${portalUrl}/settings/notifications`
  return {
    link: `บัญชีนี้ยังไม่ได้เชื่อมกับ Yoda จึงคุยกับผู้ช่วยไม่ได้ ขอรหัสเชื่อมบัญชี (LINK-XXXXXXXX) ได้ที่ ${settings} แล้วส่งรหัสมาในแชตนี้\nThis account is not linked to Yoda, so it cannot chat with the assistant yet. Get a link code (LINK-XXXXXXXX) at ${settings} and send it in this chat.`,
    chatOff: `แชตนี้ใช้รับการแจ้งเตือนเท่านั้น คุยกับผู้ช่วยได้ที่ ${portalUrl}/chat\nThis chat only sends notifications. Talk to the assistant at ${portalUrl}/chat`,
    notAllowed: `บัญชีของคุณคุยกับผู้ช่วยทางช่องทางนี้ไม่ได้ ใช้หน้าแชตบนเว็บแทนได้ที่ ${portalUrl}/chat\nYour account cannot chat with the assistant here. Use the web chat at ${portalUrl}/chat`,
    rateLimited: 'ส่งข้อความเร็วเกินไป กรุณารอสักครู่แล้วส่งใหม่\nToo many messages. Please wait a moment and try again.',
    fileRefused: (name: string, why: 'type' | 'size' | 'failed') =>
      why === 'type'
        ? `ไม่ได้บันทึกไฟล์ "${name}" เพราะไม่รองรับไฟล์ชนิดนี้\nThe file "${name}" was not saved: this file type is not supported.`
        : why === 'size'
          ? `ไม่ได้บันทึกไฟล์ "${name}" เพราะใหญ่เกินกำหนด\nThe file "${name}" was not saved: it is too large.`
          : `บันทึกไฟล์ "${name}" ไม่สำเร็จ กรุณาส่งใหม่อีกครั้ง\nThe file "${name}" could not be saved. Please send it again.`,
    decided: (accepted: boolean) => (accepted ? 'ยืนยันแล้ว\nConfirmed.' : 'ยกเลิกแล้ว\nDismissed.'),
    decideOnWeb: `ทำรายการนี้ในแชตนี้ไม่ได้ กรุณาตัดสินใจบนเว็บที่ ${portalUrl}/todo\nThis cannot be decided here. Please decide on the web at ${portalUrl}/todo`,
    decisionGone: 'รายการนี้ถูกตัดสินใจไปแล้วหรือไม่มีอยู่แล้ว\nThis was already decided or no longer exists.',
    intakeGone: 'สรุปนี้ถูกแก้ไขหรือส่งไปแล้ว ใช้ข้อความล่าสุดในแชตแทน\nThis summary was changed or already sent. Use the latest message in the chat.',
  }
}
