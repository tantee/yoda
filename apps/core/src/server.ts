// First: drops empty AI base URLs before the AI SDK is imported (env-preload.ts).
import { ensureLegacyConnection } from './code-hosts/connections.js'
import { reorderAdaptedItems } from './workflow/reorder.js'
import './env-preload.js'
import { readFileSync } from 'node:fs'
import { buildApp } from './app.js'
import { applyBootstrapFile, loadConfig } from './config.js'
import { createDb, pgClient } from './db/client.js'
import { runMigrations } from './db/migrations.js'
import { createS3Storage } from './storage/s3.js'
import { AiGateway } from './ai/gateway.js'
import { LiveBus } from './live/bus.js'
import { registerJobHandlers } from './jobs/handlers.js'
import { createPgBossQueue } from './jobs/queue.js'
import { seedTemplates } from './workflow/seed.js'
import { ensureSharedSpace, syncSharedSpace } from './projects/shared-space.js'
import { takeMasterKeySetup } from './settings/crypto.js'
import { LiveSettings } from './settings/live.js'
import { SettingsStore } from './settings/store.js'
import { composeProject, internalAddresses, internalNames, projectNames, refreshInternal } from './settings/outbound.js'
import { keycloakMismatch } from './routes/public-config.js'
import { issueSetupToken, setupTokenFile } from './local/setup-token.js'
import { caddyAdmin } from './proxy/caddy.js'
import { ProxyManager } from './proxy/manager.js'
import { tlsProbe } from './proxy-status.js'
import { setupState } from './setup-state.js'
import { KeycloakSync } from './keycloak/sync.js'
import { funMode } from './routes/admin.js'
import { TelegramPoller } from './channel-chat/telegram-poller.js'

// The bundled stack's DATABASE_URL and S3 keys come from the bootstrap volume (the `init` service) when env leaves
// them empty; env always wins.
applyBootstrapFile(process.env)

// Read the master key first and drop YODA_MASTER_KEY from process.env, so it does not linger there.
const key = takeMasterKeySetup(process.env)
const config = loadConfig(process.env)
const db = createDb(config.databaseUrl)
// Dev and a plain `docker run` migrate here; production compose sets MIGRATE_ON_START=false and runs the
// one-shot `migrate` service first, so only one container ever migrates.
if (config.migrateOnStart) {
  await runMigrations(db)
  console.log('migrations applied')
}
await seedTemplates(db)
// The department's shared space (งานส่วนกลาง, 1.43.0): created on a new install, its staff members kept.
await ensureSharedSpace(db)
// Imports env into the settings table (D4) and checks the master key; a missing or wrong key is a recovery
// state shown on /health, not a crash.
const settings = await SettingsStore.open({ db, env: process.env, masterKey: key.masterKey, previousKey: key.previousKey, keyLoader: key.keyLoader })
// §12 T14: which values env forces (names only), so nobody wonders why the UI shows them locked.
if (settings.envLockedNames.length) console.log(`settings: set by environment (locked in System settings): ${settings.envLockedNames.join(', ')}`)
// On a stale key file (runsOnPreviousKey) the store has already said to fix .env; --finish would refuse then.
if (settings.previousKeyId && !settings.runsOnPreviousKey) console.warn(`settings: the previous master key ${settings.previousKeyId} is still loaded; finish the rotation with yoda-admin rotate-master-key --finish`)
if (settings.recovery) console.warn(`settings: recovery state (master key ${settings.keyStatus}); stored secrets unavailable`)
// Live apply (§5.3): `deps.config` and the clients built from settings (JWKS, AI models, GitLab, SMTP) follow
// every change, here or on another instance (NOTIFY), without a restart. Bootstrap-only values stay from env.
// Settings tests and the live GitLab client reach loopback only with YODA_OUTBOUND_ALLOW_LOOPBACK=true (dev: the
// fakes on 127.0.0.1), and never core's own addresses or the compose services' (looked up once, best effort).
// The container names of this install's services are refused by name too (only these: not any `*-proxy-1`): from
// the compose project (read from core's own volume mounts, no DNS needed; `yoda`, the usual one, as well) and from
// Docker's reverse DNS where it answers. Both lists are looked up again every few minutes, so a service that
// started after core is covered.
const project = (() => {
  try {
    return composeProject(readFileSync('/proc/self/mountinfo', 'utf8'))
  } catch {
    return undefined
  }
})()
const [blockedAddresses, ptrNames] = await Promise.all([internalAddresses(), internalNames()])
const blockedNames = new Set([...projectNames('yoda'), ...projectNames(project), ...ptrNames])
if (!project && !ptrNames.size && blockedAddresses.size > 2) {
  console.warn('outbound: the compose project was not found and reverse DNS gives no names: container names other than yoda-<service>-N are refused by address only')
}
const outbound = { allowLoopback: settings.get('security.outboundAllowLoopback') === true, blockedAddresses, blockedNames }
refreshInternal(outbound)
const live = new LiveSettings({ store: settings, base: config, client: pgClient(db), outbound })
await live.listen()
// §6.4: the portal still prefers NUXT_PUBLIC_KEYCLOAK_* when set; if they disagree with the issuer core checks
// tokens against, every sign-in loops. Say so loudly (URLs and names only; nothing here is secret).
const mismatch = keycloakMismatch(process.env, live.config)
if (mismatch.length) {
  console.error(
    `config: ${mismatch.join(', ')} disagree with OIDC_ISSUER / OIDC_CLIENT_ID (${live.config.oidcIssuer}, ${live.config.oidcClientId}). ` +
      'The portal signs in with the NUXT_PUBLIC_* values and core rejects the tokens: remove them (the portal reads /public-config) or fix them.',
  )
}
const storage = await createS3Storage(config)
const bus = new LiveBus()
// Restart-mode: the worker count is read once, here (the store flags a later change as restart-required).
const jobs = await createPgBossQueue(config.databaseUrl, live.config.aiWorkers)
const ai = new AiGateway({
  db,
  bus,
  jobs,
  get models() {
    return live.models
  },
  get config() {
    return live.config
  },
})
// 1.91.0: projects' own deep models without a price (their calls cost null in the usage totals).
void ai
  .unpricedProjectModels()
  .then((specs) => {
    if (specs.length) console.warn(`ai: projects' own deep models without a price in prices.json: ${specs.join(', ')}: calls are logged with cost_usd null and refused for projects that have an AI budget`)
  })
  .catch(() => {})
// Setup mode (§4.1, §8.2): a new setup token on every start until setup is done, in the log and the 0600 file.
const tokenFile = setupTokenFile(process.env)
if (setupState(live.config, settings) === 'required') await issueSetupToken(db, { file: tokenFile, now: new Date() })
// The built-in proxy (section 4b): core writes its site file from the Network/HTTPS settings and applies it once the
// proxy answers (it starts after core), in the background.
const proxy = live.config.proxy
const proxyManager = proxy ? new ProxyManager({ proxy, admin: caddyAdmin(proxy.adminSocket ?? ''), probe: tlsProbe }) : null
if (proxyManager?.canApply) void proxyManager.sync(settings)
else if (proxy) console.warn('proxy: the proxy-state or proxy-admin volume is not mounted (YODA_PROXY_STATE_DIR, YODA_PROXY_ADMIN_SOCKET): Network/HTTPS changes cannot be applied')
// The built-in Keycloak (docs/operations.md, section 4c): its realm follows the public URL while sign-in uses it.
const keycloak = KeycloakSync.create(config, settings, { config: () => live.config, funMode: () => funMode(db) })
keycloak?.start()
const deps = live.attach({ db, bus, storage, ai, jobs, settings, outbound, setupTokenFile: tokenFile, proxyManager, keycloak })
// 1.9.0: the single GitLab of 1.8.x becomes the legacy code host connection, and repos linked before get it.
await ensureLegacyConnection(deps)
const app = await buildApp(deps)
// 1.117.26: items whose added steps were placed out of order go on in the right order, before anything works on them.
await reorderAdaptedItems(app.deps)
  .then((n) => n && app.log.info(`steps put in order on ${n} work item(s)`))
  .catch((err) => app.log.warn({ err }, 'added steps order'))
await registerJobHandlers(app.deps)
// 1.79.2: open merge requests whose head pipeline Yoda never read (the order of work across repositories waits for it).
await jobs.send('code-mr-pipeline-sweep', { id: 'start' }).catch((err) => app.log.warn({ err }, 'merge request pipeline backfill'))
// The shared space keeps only staff, and coordinators who are administrators unless made one by hand.
await syncSharedSpace(app.deps).catch((err) => app.log.warn({ err }, 'shared space membership sync'))
// Telegram long polling (System settings → Telegram): idle unless the mode is polling; one instance polls at a time.
const telegramPoller = new TelegramPoller(app.deps)
telegramPoller.start()

let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  app.log.info({ signal }, 'shutting down')
  try {
    await telegramPoller.stop()
    await app.close()
    keycloak?.stop()
    await live.close()
    await jobs.stop()
    await pgClient(db).end()
    process.exit(0)
  } catch (err) {
    app.log.error(err, 'error during shutdown')
    process.exit(1)
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

await app.listen({ port: config.port, host: '0.0.0.0' })
