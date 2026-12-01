import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

/** Questions on a terminal (or, in tests, scripted lines). Every question has a default; Enter takes it. */
export interface Prompter {
  readonly interactive: boolean
  ask(question: string, def?: string): Promise<string>
  confirm(question: string, def: boolean): Promise<boolean>
  close(): void
}

/** Asks on `input` / `output` (a terminal, or any line stream). At the end of the input every answer is the default. */
export function linePrompter(input: Readable, output: Writable, interactive = true): Prompter {
  const rl = createInterface({ input, terminal: false })
  const lines = rl[Symbol.asyncIterator]()
  let ended = false
  const next = async (): Promise<string | undefined> => {
    if (ended) return undefined
    const r = await lines.next()
    if (r.done) {
      ended = true
      return undefined
    }
    return r.value
  }
  return {
    interactive,
    async ask(question, def) {
      output.write(`${question}${def ? ` [${def}]` : ''}: `)
      const line = await next()
      if (line === undefined) output.write('\n')
      const a = (line ?? '').trim()
      return a || def || ''
    },
    async confirm(question, def) {
      output.write(`${question} [${def ? 'Y/n' : 'y/N'}]: `)
      const line = await next()
      if (line === undefined) output.write('\n')
      const a = (line ?? '').trim().toLowerCase()
      if (!a) return def
      return a === 'y' || a === 'yes'
    },
    close: () => rl.close(),
  }
}

/** Never asks: every answer is the default (no terminal, or `--yes`). */
export const defaultsPrompter = (): Prompter => ({
  interactive: false,
  ask: async (_q, def) => def ?? '',
  confirm: async (_q, def) => def,
  close: () => undefined,
})
