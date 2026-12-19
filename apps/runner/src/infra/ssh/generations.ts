import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * The highest generation of each credential this runner has opened (security re-review 2 of #205, P2). Core names the
 * generation of a seal it hands out, so a core that kept an older seal (an earlier host list for a password, say)
 * could serve it again under its old number; the runner refuses anything older than what it has already used. The
 * mark is per runner and starts with the first value it opens: a runner set up later knows nothing older.
 */
export type GenerationStore = {
  /** The highest generation opened so far for this credential (0 when none). */
  seen: (credentialId: string) => number
  /** Records a generation that opened; keeps the highest. */
  record: (credentialId: string, generation: number) => void
}

export function memoryGenerations(initial: Record<string, number> = {}): GenerationStore {
  const marks = new Map(Object.entries(initial))
  return {
    seen: (id) => marks.get(id) ?? 0,
    record: (id, g) => {
      if (g > (marks.get(id) ?? 0)) marks.set(id, g)
    },
  }
}

type GenerationsFile = { version: 1; seen: Record<string, number> }

/** Kept in a 0600 file next to the sealing key (written whole, through a rename). */
export function fileGenerations(path: string): GenerationStore {
  let initial: Record<string, number> = {}
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as GenerationsFile
    if (raw.version !== 1 || typeof raw.seen !== 'object' || !raw.seen) throw new Error(`${path} is not a Yoda runner generations file`)
    initial = Object.fromEntries(Object.entries(raw.seen).filter(([, g]) => Number.isInteger(g) && g > 0))
  }
  const mem = memoryGenerations(initial)
  const marks = { ...initial }
  return {
    seen: mem.seen,
    record: (id, g) => {
      if (g <= mem.seen(id)) return
      mem.record(id, g)
      marks[id] = g
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = `${path}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify({ version: 1, seen: marks } satisfies GenerationsFile), { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, path)
    },
  }
}

/** `infra-ssh-<instance>.key.json` → `infra-ssh-<instance>.generations.json`, next to it. */
export const generationsPath = (keyFile: string) => `${keyFile.replace(/\.key\.json$|\.json$/, '')}.generations.json`
