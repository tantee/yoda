import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { and, eq, isNotNull, ne } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { codeHostConnections, projectBots, localAdmins, localRecoveryCodes, localSessions, settings, setupState } from '../db/schema.js'
import { codeHostAad } from '../code-hosts/connections.js'
import { projectBotAad } from '../project-bots/service.js'
import { checkCanary, encodeMasterKey, makeCanary, rewrapBlob, rewrapEnvelope, SecretDecryptError, type MasterKey } from '../settings/crypto.js'
import type { SettingsStore } from '../settings/store.js'
import { MasterKeyUnavailable, RECOVERY_CODE_COUNT, totpAad, type AdminRow } from './break-glass.js'
import { newRecoveryCode, recoveryCodeHash } from './codes.js'
import { recoveryKitText, type KitBootstrap } from './setup-progress.js'

/**
 * Master key rotation and the lost-key reset (installer proposal §3.5, §7.4), for `yoda-admin`. Host access is the
 * root of trust: these run in the core container, never from an HTTP route.
 *
 * Rotation, in one transaction under the `setup_state` row lock: every settings data key is unwrapped with the
 * current key (or the previous one, a rotation not finished) and wrapped again under the new key (the ciphertext
 * stays); every break-glass TOTP seed likewise; the recovery codes are replaced (they are HMACs keyed by the master
 * key, so they cannot be carried over: the new kit has the new codes); the setup and recovery sessions end (their
 * pending TOTP seeds are sealed with the old key); the canary is written with the new key; `master_key.rotated`
 * is audited (key ids and counts only). Anything the current keys cannot open stops the rotation, so nothing is
 * carried over unreadable. Audit fingerprints are keyed by the master key too: after a rotation the same value has
 * another fingerprint, so old and new audit rows cannot be compared.
 */

export type ActorLike = { personId?: string | null; label: string; source: string; ip?: string | null; requestId?: string | null }

export class RotationRefused extends Error {
  constructor(
    readonly code: 'key_unavailable' | 'setup_required' | 'key_changed' | 'unreadable' | 'no_previous' | 'not_mismatch' | 'stale_key_file' | 'next_exists',
    /** Setting keys or `local_admin:<username>` that could not be opened (never a value). */
    readonly items: string[] = [],
  ) {
    super(`master key rotation refused: ${code}${items.length ? ` (${items.join(', ')})` : ''}`)
    this.name = 'RotationRefused'
  }
}

export type RotationResult = {
  oldKeyId: string
  newKeyId: string
  secrets: number
  totpSeeds: number
  sessionsEnded: number
  /** The break-glass admin and its new recovery codes (the kit); null without an admin. */
  admin: { username: string; codes: string[] } | null
  dryRun: boolean
}

/** Rolls the dry run back after doing every step. */
class DryRun extends Error {
  constructor(readonly result: RotationResult) {
    super('dry run')
  }
}

async function newCodes(tx: Tx, mk: MasterKey, adminId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => newRecoveryCode())
  await tx.delete(localRecoveryCodes).where(eq(localRecoveryCodes.adminId, adminId))
  await tx.insert(localRecoveryCodes).values(codes.map((c) => ({ adminId, codeHash: recoveryCodeHash(mk, c) })))
  return codes
}

/**
 * What must hold before a rotation touches any file: a usable key, setup done, the key file current. `setupDone`
 * is the caller's `setupState()` (an env-based install counts as done without the wizard); the default reads the
 * store the same way, without the dev skip.
 */
export function rotationPreflight(store: SettingsStore, setupDone: boolean = store.setupDone || store.fromEnv('oidc.issuer')): void {
  if (!store.withKeyring(() => true)) throw new RotationRefused('key_unavailable')
  if (!setupDone) throw new RotationRefused('setup_required')
  if (store.runsOnPreviousKey) throw new RotationRefused('stale_key_file')
}


type HostBlobs = { id: string; slug: string; tokenBlob: Buffer | null; tokenKeyId: string | null; webhookSecretBlob: Buffer | null; webhookSecretKeyId: string | null }
type HostSet = { id: string; tokenBlob?: Buffer; tokenKeyId?: string; webhookSecretBlob?: Buffer; webhookSecretKeyId?: string }

/**
 * Re-wraps the code host connections' sealed token and webhook secret (code-hosts/connections.ts) under `to`; with
 * `onlyNot`, only blobs not already under that key id (`--finish`). Unreadable ones are named in `unreadable`.
 */
function rewrapHosts(rows: HostBlobs[], all: MasterKey[], to: MasterKey, unreadable: string[], onlyNot?: string): HostSet[] {
  const out: HostSet[] = []
  for (const h of rows) {
    const set: HostSet = { id: h.id }
    for (const [field, blob, keyId] of [
      ['token', h.tokenBlob, h.tokenKeyId],
      ['webhook_secret', h.webhookSecretBlob, h.webhookSecretKeyId],
    ] as const) {
      if (!blob || !keyId || (onlyNot && keyId === onlyNot)) continue
      try {
        const r = rewrapBlob(all, to, codeHostAad(h.id, field), blob, keyId)
        if (field === 'token') Object.assign(set, { tokenBlob: r.blob, tokenKeyId: r.keyId })
        else Object.assign(set, { webhookSecretBlob: r.blob, webhookSecretKeyId: r.keyId })
      } catch (err) {
        if (!(err instanceof SecretDecryptError)) throw err
        unreadable.push(`code_host:${h.slug}:${field}`)
      }
    }
    if (Object.keys(set).length > 1) out.push(set)
  }
  return out
}

const hostBlobs = (tx: Tx) =>
  tx
    .select({
      id: codeHostConnections.id,
      slug: codeHostConnections.slug,
      tokenBlob: codeHostConnections.tokenBlob,
      tokenKeyId: codeHostConnections.tokenKeyId,
      webhookSecretBlob: codeHostConnections.webhookSecretBlob,
      webhookSecretKeyId: codeHostConnections.webhookSecretKeyId,
    })
    .from(codeHostConnections)
    .for('update')

async function writeHosts(tx: Tx, sets: HostSet[]): Promise<void> {
  for (const { id, ...set } of sets) await tx.update(codeHostConnections).set(set).where(eq(codeHostConnections.id, id))
}

/** A bot row's re-wrapped fields (blob and key id columns, as `BOT_FIELDS` names them). */
type BotSet = { projectId: string; [column: string]: Buffer | string }

/** The project bots' sealed fields (1.72.0): the LINE OA's secret and token, the own Telegram bot's token and webhook secret. */
const BOT_FIELDS = [
  ['secret', 'oaSecretBlob', 'oaSecretKeyId'],
  ['token', 'oaTokenBlob', 'oaTokenKeyId'],
  ['tg_token', 'tgTokenBlob', 'tgTokenKeyId'],
  ['tg_secret', 'tgSecretBlob', 'tgSecretKeyId'],
] as const

const botBlobs = (tx: Tx) =>
  tx
    .select({
      projectId: projectBots.projectId,
      oaSecretBlob: projectBots.oaSecretBlob,
      oaSecretKeyId: projectBots.oaSecretKeyId,
      oaTokenBlob: projectBots.oaTokenBlob,
      oaTokenKeyId: projectBots.oaTokenKeyId,
      tgTokenBlob: projectBots.tgTokenBlob,
      tgTokenKeyId: projectBots.tgTokenKeyId,
      tgSecretBlob: projectBots.tgSecretBlob,
      tgSecretKeyId: projectBots.tgSecretKeyId,
    })
    .from(projectBots)
    .for('update')

/** Re-wraps the project bots' sealed fields under `to`, as `rewrapHosts` does. */
function rewrapBots(rows: Awaited<ReturnType<typeof botBlobs>>, all: MasterKey[], to: MasterKey, unreadable: string[], onlyNot?: string): BotSet[] {
  const out: BotSet[] = []
  for (const b of rows) {
    const set: BotSet = { projectId: b.projectId }
    for (const [field, blobCol, keyCol] of BOT_FIELDS) {
      const blob = b[blobCol]
      const keyId = b[keyCol]
      if (!blob || !keyId || (onlyNot && keyId === onlyNot)) continue
      try {
        const r = rewrapBlob(all, to, projectBotAad(b.projectId, field), blob, keyId)
        Object.assign(set, { [blobCol]: r.blob, [keyCol]: r.keyId })
      } catch (err) {
        if (!(err instanceof SecretDecryptError)) throw err
        unreadable.push(`project_bot:${b.projectId}:${field}`)
      }
    }
    if (Object.keys(set).length > 1) out.push(set)
  }
  return out
}

async function writeBots(tx: Tx, sets: BotSet[]): Promise<void> {
  for (const { projectId, ...set } of sets) await tx.update(projectBots).set(set as never).where(eq(projectBots.projectId, projectId))
}

/** Re-wraps everything under `to` (see the module comment). `dryRun` does every step, then rolls back. */
export async function rotateMasterKey(
  deps: { db: Db; settings: SettingsStore },
  opts: { to: MasterKey; dryRun?: boolean; actor: ActorLike; setupDone?: boolean },
): Promise<RotationResult> {
  const store = deps.settings
  rotationPreflight(store, opts.setupDone)
  const { current, all } = store.withKeyring((current, all) => ({ current, all }))!
  const to = opts.to
  try {
    return await deps.db.transaction(async (tx) => {
      const [st] = await tx.select().from(setupState).where(eq(setupState.id, 1)).for('update')
      // Another rotation (or a reset) since this process loaded its key.
      if (!st?.keyCanary || !checkCanary(current, st.keyCanary)) throw new RotationRefused('key_changed')
      const unreadable: string[] = []

      const rows = await tx.select().from(settings).where(isNotNull(settings.ciphertext)).for('update')
      const rewrapped: { key: string; keyId: string; wrappedDek: Buffer; dekNonce: Buffer }[] = []
      for (const r of rows) {
        try {
          const e = rewrapEnvelope(all, to, r.key, { keyId: r.keyId ?? '', wrappedDek: r.wrappedDek!, dekNonce: r.dekNonce!, nonce: r.nonce!, ciphertext: r.ciphertext! })
          rewrapped.push({ key: r.key, keyId: e.keyId, wrappedDek: e.wrappedDek, dekNonce: e.dekNonce })
        } catch (err) {
          if (!(err instanceof SecretDecryptError) && !(err instanceof TypeError)) throw err
          unreadable.push(r.key)
        }
      }

      const admins = await tx.select().from(localAdmins).orderBy(localAdmins.createdAt).for('update')
      const seeds: { id: string; blob: Buffer; keyId: string }[] = []
      for (const a of admins) {
        if (!a.totpSecret || !a.totpKeyId) continue
        try {
          seeds.push({ id: a.id, ...rewrapBlob(all, to, totpAad(a.id), a.totpSecret, a.totpKeyId) })
        } catch (err) {
          if (!(err instanceof SecretDecryptError)) throw err
          unreadable.push(`local_admin:${a.username}`)
        }
      }
      const hosts = rewrapHosts(await hostBlobs(tx), all, to, unreadable)
      const bots = rewrapBots(await botBlobs(tx), all, to, unreadable)
      if (unreadable.length) throw new RotationRefused('unreadable', unreadable)

      await writeHosts(tx, hosts)
      await writeBots(tx, bots)
      for (const r of rewrapped) {
        await tx.update(settings).set({ keyId: r.keyId, wrappedDek: r.wrappedDek, dekNonce: r.dekNonce }).where(eq(settings.key, r.key))
      }
      for (const s of seeds) await tx.update(localAdmins).set({ totpSecret: s.blob, totpKeyId: s.keyId }).where(eq(localAdmins.id, s.id))
      const first: AdminRow | undefined = admins[0]
      let admin: RotationResult['admin'] = null
      for (const a of admins) {
        const codes = await newCodes(tx, to, a.id)
        if (a === first) admin = { username: a.username, codes }
      }
      const ended = await tx.delete(localSessions).returning({ id: localSessions.idHash })
      const canary = makeCanary(to)
      await tx.update(setupState).set({ keyCanary: canary.blob, keyCanaryKeyId: canary.keyId }).where(eq(setupState.id, 1))
      const result: RotationResult = {
        oldKeyId: current.id,
        newKeyId: to.id,
        secrets: rewrapped.length,
        totpSeeds: seeds.length,
        sessionsEnded: ended.length,
        admin,
        dryRun: !!opts.dryRun,
      }
      if (opts.dryRun) throw new DryRun(result)
      await store.audit(
        {
          action: 'master_key.rotated',
          actor: opts.actor,
          newValue: { oldKeyId: current.id, newKeyId: to.id, secrets: rewrapped.length, totpSeeds: seeds.length, recoveryCodesReplaced: !!admin },
          result: 'ok',
        },
        tx,
      )
      return result
    })
  } catch (err) {
    if (err instanceof DryRun) return { ...err.result, admin: err.result.admin ? { username: err.result.admin.username, codes: [] } : null }
    throw err
  }
}

/**
 * `rotate-master-key --finish`: re-wraps what is still under the previous key (a value a core wrote with the old
 * key during the rotation), then the caller deletes `<key file>.prev`. Returns how many rows it moved.
 */
export async function finishRotation(deps: { db: Db; settings: SettingsStore }, actor: ActorLike): Promise<{ previousKeyId: string; moved: number }> {
  const keys = deps.settings.withKeyring((current, all) => ({ current, all }))
  if (!keys) throw new RotationRefused('key_unavailable')
  const prev = keys.all.find((k) => k.id !== keys.current.id)
  if (!prev) throw new RotationRefused('no_previous')
  // The key file is stale and core runs on `.prev`: deleting `.prev` would delete the only copy of the key.
  if (deps.settings.runsOnPreviousKey) throw new RotationRefused('stale_key_file')
  return deps.db.transaction(async (tx) => {
    let moved = 0
    const unreadable: string[] = []
    const rows = await tx.select().from(settings).where(and(isNotNull(settings.ciphertext), ne(settings.keyId, keys.current.id))).for('update')
    for (const r of rows) {
      try {
        const e = rewrapEnvelope(keys.all, keys.current, r.key, { keyId: r.keyId ?? '', wrappedDek: r.wrappedDek!, dekNonce: r.dekNonce!, nonce: r.nonce!, ciphertext: r.ciphertext! })
        await tx.update(settings).set({ keyId: e.keyId, wrappedDek: e.wrappedDek, dekNonce: e.dekNonce }).where(eq(settings.key, r.key))
        moved++
      } catch (err) {
        if (!(err instanceof SecretDecryptError) && !(err instanceof TypeError)) throw err
        unreadable.push(r.key)
      }
    }
    const admins = await tx.select().from(localAdmins).where(and(isNotNull(localAdmins.totpSecret), ne(localAdmins.totpKeyId, keys.current.id))).for('update')
    for (const a of admins) {
      try {
        const s = rewrapBlob(keys.all, keys.current, totpAad(a.id), a.totpSecret!, a.totpKeyId!)
        await tx.update(localAdmins).set({ totpSecret: s.blob, totpKeyId: s.keyId }).where(eq(localAdmins.id, a.id))
        moved++
      } catch (err) {
        if (!(err instanceof SecretDecryptError)) throw err
        unreadable.push(`local_admin:${a.username}`)
      }
    }
    const hosts = rewrapHosts(await hostBlobs(tx), keys.all, keys.current, unreadable, keys.current.id)
    const bots = rewrapBots(await botBlobs(tx), keys.all, keys.current, unreadable, keys.current.id)
    if (unreadable.length) throw new RotationRefused('unreadable', unreadable)
    await writeHosts(tx, hosts)
    await writeBots(tx, bots)
    moved += hosts.length + bots.length
    await deps.settings.audit({ action: 'master_key.rotation_finished', actor, newValue: { previousKeyId: prev.id, moved }, result: 'ok' }, tx)
    return { previousKeyId: prev.id, moved }
  })
}

/**
 * The master key was lost (§3.5 "Losing it"; T7): core has a key (init generated or the operator set one) that does
 * not open the canary. This accepts that key as the master key: every stored secret, TOTP seed and recovery code
 * the old key sealed is dropped (they cannot be opened by anyone), the sessions end, and the canary is written with
 * the loaded key. The dropped setting keys are returned (names only) so the admin knows what to enter again.
 */
export async function resetLostMasterKey(
  deps: { db: Db; settings: SettingsStore },
  opts: { key: MasterKey; actor: ActorLike },
): Promise<{ keyId: string; dropped: string[]; totpRemoved: number }> {
  if (deps.settings.keyStatus !== 'mismatch') throw new RotationRefused('not_mismatch')
  const mk = opts.key
  return deps.db.transaction(async (tx) => {
    const [st] = await tx.select().from(setupState).where(eq(setupState.id, 1)).for('update')
    if (st?.keyCanary && checkCanary(mk, st.keyCanary)) throw new RotationRefused('not_mismatch')
    const rows = await tx.select({ key: settings.key, keyId: settings.keyId }).from(settings).where(isNotNull(settings.ciphertext)).for('update')
    const dropped = rows.filter((r) => r.keyId !== mk.id).map((r) => r.key).sort()
    for (const key of dropped) await tx.delete(settings).where(eq(settings.key, key))
    // Code host secrets sealed with the lost key: cleared (the connection shows "token not set" until re-entered).
    for (const h of await hostBlobs(tx)) {
      const clear: Partial<HostSet> = {}
      if (h.tokenKeyId && h.tokenKeyId !== mk.id) Object.assign(clear, { tokenBlob: null, tokenKeyId: null })
      if (h.webhookSecretKeyId && h.webhookSecretKeyId !== mk.id) Object.assign(clear, { webhookSecretBlob: null, webhookSecretKeyId: null })
      if (!Object.keys(clear).length) continue
      await tx.update(codeHostConnections).set(clear as never).where(eq(codeHostConnections.id, h.id))
      if ('tokenBlob' in clear) dropped.push(`code_host:${h.slug}:token`)
      if ('webhookSecretBlob' in clear) dropped.push(`code_host:${h.slug}:webhook_secret`)
    }
    // Project bots' LINE OA and Telegram credentials sealed with the lost key: cleared (the bot settings ask for them again).
    for (const b of await botBlobs(tx)) {
      const clear: Record<string, null> = {}
      for (const [field, blobCol, keyCol] of BOT_FIELDS) {
        const keyId = b[keyCol]
        if (!keyId || keyId === mk.id) continue
        Object.assign(clear, { [blobCol]: null, [keyCol]: null })
        dropped.push(`project_bot:${b.projectId}:${field}`)
      }
      if (!Object.keys(clear).length) continue
      // A Telegram bot without its token is no longer the project's: its id is freed (another project, or the main
      // bot, may then use it; PR #152 review), with what getMe said about it.
      if ('tgTokenBlob' in clear || 'tgSecretBlob' in clear) Object.assign(clear, { tgBotId: null, tgUsername: null, tgName: null, tgCheckedAt: null, tgCheckResult: null })
      await tx.update(projectBots).set(clear as never).where(eq(projectBots.projectId, b.projectId))
    }
    const totp = await tx
      .update(localAdmins)
      .set({ totpSecret: null, totpKeyId: null, totpEnabled: false, totpLastStep: null })
      .where(and(isNotNull(localAdmins.totpSecret), ne(localAdmins.totpKeyId, mk.id)))
      .returning({ id: localAdmins.id })
    // Whoever reset the key had host access only: the next /recovery sign-in sets a new password and a new TOTP
    // (the status-only session before the reset may have been opened with the password alone).
    await tx.update(localAdmins).set({ mustChangePassword: true, failedAttempts: 0, lockedUntil: null })
    await tx.delete(localRecoveryCodes)
    await tx.delete(localSessions)
    const canary = makeCanary(mk)
    await tx.update(setupState).set({ keyCanary: canary.blob, keyCanaryKeyId: canary.keyId }).where(eq(setupState.id, 1))
    await deps.settings.audit({ action: 'master_key.reset', actor: opts.actor, newValue: { keyId: mk.id, dropped, totpRemoved: totp.length }, result: 'ok' }, tx)
    return { keyId: mk.id, dropped, totpRemoved: totp.length }
  })
}

/**
 * A new recovery kit (D7): the current master key and new recovery codes for the break-glass admin (the old codes
 * stop working). Audited by the caller; the kit text is the only place the key appears.
 */
export async function issueRecoveryKit(
  deps: { db: Db; settings: SettingsStore },
  opts: { admin: AdminRow; publicUrl: string; at: Date; codes?: string[]; key?: MasterKey; bootstrap?: KitBootstrap; audit?: (tx: Tx, keyId: string) => Promise<void> },
): Promise<{ text: string; keyId: string; codes: string[] }> {
  const mk = opts.key ?? deps.settings.withKey((k) => k)
  if (!mk) throw new MasterKeyUnavailable()
  // The new codes and their audit row commit together.
  const codes =
    opts.codes ??
    (await deps.db.transaction(async (tx) => {
      const c = await newCodes(tx, mk, opts.admin.id)
      await opts.audit?.(tx, mk.id)
      return c
    }))
  const text = recoveryKitText({
    installId: deps.settings.installId,
    publicUrl: opts.publicUrl,
    keyId: mk.id,
    masterKey: encodeMasterKey(mk),
    username: opts.admin.username,
    codes,
    at: opts.at,
    bootstrap: opts.bootstrap,
  })
  return { text, keyId: mk.id, codes }
}

// ── Key files (the bootstrap volume, init's layout: core/master-key 0600 and core/master-key.prev) ─────────────

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // Not every platform can fsync a directory.
  }
}

/**
 * Step 1: the new key goes to `<file>.next` first, so it is on disk before the database names it. Created
 * exclusively: an existing `.next` is a rotation whose file move did not finish, and holds the only copy of the
 * key the database may already use, so it is never overwritten (`RotationRefused('next_exists')`).
 */
export function writeNextKey(file: string, mk: MasterKey): void {
  let fd: number
  try {
    fd = openSync(`${file}.next`, 'wx', 0o600)
  } catch (err) {
    if ((err as { code?: string }).code === 'EEXIST') throw new RotationRefused('next_exists')
    throw err
  }
  try {
    writeSync(fd, `${encodeMasterKey(mk)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  fsyncDir(dirname(file))
}

/** Step 3 (after the commit): `<file>` becomes `<file>.prev`, `<file>.next` becomes `<file>`. */
export function promoteNextKey(file: string): void {
  renameSync(file, `${file}.prev`)
  renameSync(`${file}.next`, file)
  fsyncDir(dirname(file))
}

/** A rotation that did not commit (a dry run, a refusal): the `.next` file goes. */
export function dropNextKey(file: string): void {
  rmSync(`${file}.next`, { force: true })
}

export function dropPreviousKey(file: string): void {
  rmSync(`${file}.prev`, { force: true })
  fsyncDir(dirname(file))
}
