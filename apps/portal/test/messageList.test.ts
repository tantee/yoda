import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'vue/compiler-sfc'

type Node = { type: number; tag?: string; props?: { type: number; name: string; value?: { content: string }; exp?: { content: string } }[]; children?: Node[] }

/** Every element of the template, depth first. */
function elements(node: Node, out: Node[] = []): Node[] {
  if (node.type === 1) out.push(node)
  for (const c of node.children ?? []) elements(c, out)
  return out
}
const classOf = (n: Node) => n.props?.find((p) => p.type === 6 && p.name === 'class')?.value?.content ?? ''
const directive = (n: Node, name: string) => n.props?.find((p) => p.type === 7 && p.name === name)

describe('chat MessageList', () => {
  const sfc = parse(readFileSync(new URL('../app/components/chat/MessageList.vue', import.meta.url), 'utf8'))
  const all = elements(sfc.descriptor.template!.ast as unknown as Node)

  it("renders an AI message's text once: as markdown, never also as plain text", () => {
    // 1.47.1 put the "start a new conversation" hint between the AI markdown and its v-else, so the plain text
    // became the hint's else and every AI reply showed twice.
    const plain = all.find((n) => classOf(n) === 'message-text')!
    expect(plain).toBeTruthy()
    expect(directive(plain, 'else')).toBeUndefined()
    expect(directive(plain, 'if')?.exp?.content.replace(/\s+/g, '')).toBe("m.authorKind!=='ai'")
    const markdown = all.find((n) => n.tag === 'MarkdownView' && directive(n, 'if')?.exp?.content.includes("m.authorKind === 'ai'"))
    expect(markdown).toBeTruthy()
  })
})
