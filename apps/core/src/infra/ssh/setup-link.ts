import { SETUP_TOKEN_RE, WizardSudoMode, opsScript, setupScriptUrl, type OpsScriptInput } from '@yoda/shared'
import { and, eq, gt, lte, sql } from 'drizzle-orm'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentials, infraHostKeys, infraSetupLinks, infraSites, infraSshHosts } from '../../db/schema.js'
import { opsAudit } from './access.js'

/**
 * The short address of the key-only Add server script (1.123.0): public, no sign-in, and what it answers runs as root on
 * a server. So:
 *
 * - the token is 192 random bits, kept only as a hash and shown once, to the person who asked for the command;
 * - it belongs to one server and one key-only wait, and works no longer than that wait;
 * - it may be fetched again while it works (a run that failed is repeated, and a link preview or a scanner uses nothing
 *   up); it holds no secret, so a second reader learns only a public key and the runner addresses;
 * - it ends early (the row goes) when the login works, a new command is made, or the server is retired, restored, started
 *   again or deleted;
 * - whatever is wrong with a token, the answer is the same null.
 */

type Conn = Db | Tx

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** A new command's short address, in place of the server's one before; null when the public URL is not https. */
export async function newSetupLink(
  tx: Tx,
  publicUrl: string,
  p: { assetId: string; siteId: string; credentialId: string; script: string; mode: WizardSudoMode; expiresAt: Date },
): Promise<{ id: string; url: string } | null> {
  const token = randomBytes(24).toString('base64url')
  const url = setupScriptUrl(publicUrl, token)
  if (!url) {
    await endSetupLink(tx, p.assetId)
    return null
  }
  const id = randomUUID()
  const row = {
    id,
    tokenHash: sha256(token),
    siteId: p.siteId,
    credentialId: p.credentialId,
    sudoMode: p.mode,
    scriptHash: sha256(p.script),
    expiresAt: p.expiresAt,
    fetches: 0,
    lastFetchedAt: null,
    lastFetchedFrom: null,
    createdAt: sql`now()`,
  }
  await tx.insert(infraSetupLinks).values({ assetId: p.assetId, ...row }).onConflictDoUpdate({ target: infraSetupLinks.assetId, set: row })
  return { id, url }
}

/** The short address stops working now (with `madeBefore`, only one made by then). */
export async function endSetupLink(tx: Conn, assetId: string, madeBefore?: Date): Promise<void> {
  await tx.delete(infraSetupLinks).where(and(eq(infraSetupLinks.assetId, assetId), madeBefore ? lte(infraSetupLinks.createdAt, madeBefore) : undefined))
}

export async function setupLinkState(db: Conn, assetId: string): Promise<{ id: string; fetches: number; lastFetchedAt: string | null; lastFetchedFrom: string | null } | null> {
  const [l] = await db.select().from(infraSetupLinks).where(eq(infraSetupLinks.assetId, assetId))
  return l ? { id: l.id, fetches: l.fetches, lastFetchedAt: l.lastFetchedAt?.toISOString() ?? null, lastFetchedFrom: l.lastFetchedFrom } : null
}

/**
 * Says whether a token is one that has not expired. Anyone may ask, as fast as they like, and a limit before this would let wrong
 * tokens shut out a right one that comes from the same address. So all who ask share one small read (only the live links:
 * one row for a server that waits now): at most one at a time and `gapMs` apart, however many ask. Each answer comes from
 * a read that began after the question, so a token just made is found.
 */
export function setupTokenLookup(db: Db, gapMs = 50): (token: string) => Promise<boolean> {
  let next: Promise<Set<string>> | null = null
  let running: Promise<unknown> = Promise.resolve()
  const read = async (before: Promise<unknown>) => {
    await before.catch(() => undefined)
    await new Promise((r) => setTimeout(r, gapMs))
    next = null
    const rows = await db.select({ hash: infraSetupLinks.tokenHash }).from(infraSetupLinks).where(gt(infraSetupLinks.expiresAt, new Date()))
    return new Set(rows.map((r) => r.hash))
  }
  return async (token) => {
    if (!SETUP_TOKEN_RE.test(token)) return false
    if (!next) running = next = read(running)
    return (await next).has(sha256(token))
  }
}

/**
 * The script for a token, or null. The server must be as it was when the command was made: in use, at that site, with
 * that active key and a pinned host key; and the text must be the very one the page showed. Each fetch is written down.
 */
export async function fetchSetupScript(db: Db, token: string, from: string): Promise<string | null> {
  if (!SETUP_TOKEN_RE.test(token)) return null
  return db.transaction(async (tx) => {
    // The row lock makes a fetch and an end (or two fetches) take turns.
    const [link] = await tx.select().from(infraSetupLinks).where(and(eq(infraSetupLinks.tokenHash, sha256(token)), gt(infraSetupLinks.expiresAt, new Date()))).for('update')
    if (!link) return null
    const [r] = await tx
      .select({ name: infraAssets.name, publicKey: infraCredentials.publicKey, fromAddresses: infraSites.fromAddresses })
      .from(infraAssets)
      .innerJoin(infraSshHosts, and(eq(infraSshHosts.assetId, infraAssets.id), eq(infraSshHosts.siteId, link.siteId), eq(infraSshHosts.credentialId, link.credentialId)))
      .innerJoin(infraHostKeys, and(eq(infraHostKeys.assetId, infraAssets.id), eq(infraHostKeys.status, 'confirmed')))
      .innerJoin(infraCredentials, and(eq(infraCredentials.id, link.credentialId), eq(infraCredentials.status, 'active')))
      .innerJoin(infraSites, eq(infraSites.id, link.siteId))
      .where(and(eq(infraAssets.id, link.assetId), eq(infraAssets.state, 'active')))
    if (!r?.publicKey) return null
    const script = scriptOf({ mode: WizardSudoMode.parse(link.sudoMode), fromAddresses: r.fromAddresses, publicKey: r.publicKey })
    if (!script || sha256(script) !== link.scriptHash) return null
    // The database's clock, like the login checks it is compared with.
    await tx.update(infraSetupLinks).set({ fetches: link.fetches + 1, lastFetchedAt: sql`now()`, lastFetchedFrom: from }).where(eq(infraSetupLinks.assetId, link.assetId))
    await opsAudit(tx, {
      actorId: null,
      actorKind: 'system',
      action: 'infra.add_server.script_fetched',
      siteId: link.siteId,
      assetId: link.assetId,
      credentialId: link.credentialId,
      summary: `${r.name}: มีการดาวน์โหลดสคริปต์จากที่อยู่สั้น (จาก ${from})`,
      payload: { link: link.id, from, count: link.fetches + 1 },
    })
    return script
  })
}

/** Runner addresses or a key changed since to something the script does not take: the address has ended, not failed. */
function scriptOf(p: OpsScriptInput): string | null {
  try {
    return opsScript(p)
  } catch {
    return null
  }
}
