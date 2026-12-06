import type { AgentArtifact } from '@yoda/shared'

export type MockupScreen = { key: string; title: string; images: AgentArtifact[] }

/**
 * A UI mockup's screenshots grouped per screen (`<key>-desktop.png`, `<key>-phone.png`), desktop first, in the order
 * the runner attached them; the title without its "(เดสก์ท็อป)" / "(มือถือ)" suffix. Other images stand alone.
 */
export function mockupScreens(images: AgentArtifact[]): MockupScreen[] {
  const out: MockupScreen[] = []
  const byKey = new Map<string, MockupScreen>()
  for (const a of images) {
    const m = /^(.+)-(desktop|phone)\.png$/.exec(a.fileName)
    const key = m ? m[1]! : a.fileName
    let s = byKey.get(key)
    if (!s) {
      s = { key, title: a.title.replace(/\s*\((เดสก์ท็อป|มือถือ|desktop|phone)\)\s*$/i, ''), images: [] }
      byKey.set(key, s)
      out.push(s)
    }
    s.images.push(a)
  }
  for (const s of out) s.images.sort((a, b) => Number(a.fileName.endsWith('-phone.png')) - Number(b.fileName.endsWith('-phone.png')))
  return out
}
