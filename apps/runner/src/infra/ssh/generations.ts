import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * The highest generation of each credential this runner has opened, and a digest of the value it held then (security
 * re-reviews of #205, P2 and Q1). Core names the generation of a seal it hands out, and also the generation the
 * browser seals with, so a core that kept an older seal (an earlier, wider host list for a password, say) could serve
 * it again under its old number, or arrange for a newer value to get the same number. The runner refuses a generation
 * older than its mark, and a different value under the same generation. A re-seal keeps the value, so it passes. The
 * mark is per runner and starts with the first value it opens: a runner set up later knows nothing older.
 */
export type GenerationMark = { generation: number; digest: string | null }

export type GenerationStore = {
  /** The highest generation opened so far for this credential (generation 0 when none). */
  seen: (credentialId: string) => GenerationMark
  /** Records a generation that opened, with the digest of its value; keeps the highest. */
  record: (credentialId: string, generation: number, digest: string) => void
  /**
   * Keys this runner made itself (re-review of #233, R2): the fingerprint of each generated key's public half, by
   * credential and generation. Add server installs only a key found here, so core cannot hand in a key of its own.
   */
  made: (credentialId: string) => KeyMade | null
  recordMade: (credentialId: string, generation: number, fingerprint: string) => void
}

export type KeyMade = { generation: number; fingerprint: string }

const NONE: GenerationMark = { generation: 0, digest: null }

export function memoryGenerations(initial: Record<string, GenerationMark | number> = {}, initialMade: Record<string, KeyMade> = {}): GenerationStore {
  const marks = new Map<string, GenerationMark>(Object.entries(initial).map(([id, m]) => [id, typeof m === 'number' ? { generation: m, digest: null } : m]))
  const made = new Map<string, KeyMade>(Object.entries(initialMade))
  return {
    made: (id) => made.get(id) ?? null,
    recordMade: (id, generation, fingerprint) => {
      const cur = made.get(id)
      if (!cur || generation >= cur.generation) made.set(id, { generation, fingerprint })
    },
    seen: (id) => marks.get(id) ?? NONE,
    record: (id, g, digest) => {
      const cur = marks.get(id) ?? NONE
      if (g > cur.generation || (g === cur.generation && cur.digest === null)) marks.set(id, { generation: g, digest })
    },
  }
}

type GenerationsFile = { version: 1; seen: Record<string, number> } | { version: 2; seen: Record<string, GenerationMark>; made?: Record<string, KeyMade> }

/** Kept in a 0600 file next to the sealing key (written whole, through a rename). A 1.101.0 file (numbers only) is read too. */
export function fileGenerations(path: string): GenerationStore {
  let initial: Record<string, GenerationMark> = {}
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as GenerationsFile
    if ((raw.version !== 1 && raw.version !== 2) || typeof raw.seen !== 'object' || !raw.seen) throw new Error(`${path} is not a Yoda runner generations file`)
    for (const [id, m] of Object.entries(raw.seen as Record<string, unknown>)) {
      if (typeof m === 'number' && Number.isInteger(m) && m > 0) initial[id] = { generation: m, digest: null }
      else if (m && typeof m === 'object') {
        const { generation, digest } = m as Partial<GenerationMark>
        if (Number.isInteger(generation) && generation! > 0) initial[id] = { generation: generation!, digest: typeof digest === 'string' ? digest : null }
      }
    }
  }
  const initialMade: Record<string, KeyMade> = {}
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { made?: Record<string, unknown> }
    for (const [id, m] of Object.entries(raw.made ?? {})) {
      const { generation, fingerprint } = (m ?? {}) as Partial<KeyMade>
      if (Number.isInteger(generation) && generation! > 0 && typeof fingerprint === 'string') initialMade[id] = { generation: generation!, fingerprint }
    }
  }
  const mem = memoryGenerations(initial, initialMade)
  const marks: Record<string, GenerationMark> = { ...initial }
  const made: Record<string, KeyMade> = { ...initialMade }
  const write = () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ version: 2, seen: marks, made } satisfies GenerationsFile), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  }
  return {
    seen: mem.seen,
    made: mem.made,
    recordMade: (id, generation, fingerprint) => {
      mem.recordMade(id, generation, fingerprint)
      made[id] = mem.made(id)!
      write()
    },
    record: (id, g, digest) => {
      const before = mem.seen(id)
      mem.record(id, g, digest)
      const after = mem.seen(id)
      if (after.generation === before.generation && after.digest === before.digest) return
      marks[id] = after
      write()
    },
  }
}

/** `infra-ssh-<instance>.key.json` → `infra-ssh-<instance>.generations.json`, next to it. */
export const generationsPath = (keyFile: string) => `${keyFile.replace(/\.key\.json$|\.json$/, '')}.generations.json`
