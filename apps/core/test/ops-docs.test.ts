import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SETTING_KEYS, byEnvName, manifestVersion, settingDef } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { envSchema, loadConfig } from '../src/config.js'
import { prodComposeCoreEnv, prodComposeCoreRaw } from './prod-compose-env.js'

// docs/operations.md's environment table stays in sync with what the code and the prod compose read.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const read = (path: string) => readFileSync(`${root}${path}`, 'utf8')

const runbook = read('docs/operations.md')
const envExample = read('.env.example')

/** The one-line install: the only download ever piped into a shell, always the latest release's install.sh. */
const ONE_LINER = 'curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh'
/** Every `curl ... | sh` in a text that is not the one-liner (with or without `-s -- <options>` after it). */
const otherPipes = (text: string) =>
  text.split('\n').filter((l) => /curl[^\n`]*\|\s*(ba)?sh\b/.test(l) && !l.trim().startsWith(ONE_LINER)).filter((l) => !/^\s*curl -fsSL https:\/\/github\.com\/tantee\/yoda\/releases\/latest\/download\/install\.sh \|$/.test(l))
    // The runner's one-liner (install-runner.sh, signature-checked like install.sh).
    .filter((l) => !/^\s*curl -fsSL https:\/\/github\.com\/tantee\/yoda\/releases\/latest\/download\/install-runner\.sh \| sh( -s -- .*)?$/.test(l))

/** The names in the first column of the runbook's environment tables (`| \`NAME\` | ...`). */
const tableNames = new Set([...runbook.matchAll(/^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/gm)].map((m) => m[1]!))

const coreKeys = Object.keys(envSchema.shape)

/** Portal runtime config: `public.fooBar` is NUXT_PUBLIC_FOO_BAR, server-only `coreUrl` is NUXT_CORE_URL. */
function portalKeys() {
  const src = read('apps/portal/nuxt.config.ts')
  const block = /public:\s*\{([\s\S]*?)\n\s*\},/.exec(src)?.[1] ?? ''
  const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
  const pub = [...block.matchAll(/^\s*(\w+):/gm)].map((m) => `NUXT_PUBLIC_${snake(m[1]!)}`)
  return ['NUXT_CORE_URL', ...pub]
}

/** Every variable the prod overlay interpolates (`${NAME}`, `${NAME:-x}`, `${NAME:?x}`), skipping `$${...}`. */
function composeKeys() {
  const src = read('docker-compose.prod.yml')
  return [...src.matchAll(/(?<!\$)\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!)
}

describe('docs/operations.md environment table', () => {
  it('reads a non-trivial table', () => {
    expect(coreKeys.length).toBeGreaterThan(30)
    expect(tableNames.size).toBeGreaterThan(30)
  })

  it('lists every core config key', () => {
    expect(coreKeys.filter((k) => !tableNames.has(k))).toEqual([])
  })

  it('lists every portal runtime key', () => {
    const keys = portalKeys()
    expect(keys).toContain('NUXT_PUBLIC_KEYCLOAK_URL')
    expect(keys.filter((k) => !tableNames.has(k))).toEqual([])
  })

  it('lists every variable the prod compose reads', () => {
    expect(composeKeys().filter((k) => !tableNames.has(k))).toEqual([])
  })

  it('passes every portal runtime key to the prod portal service', () => {
    const src = read('docker-compose.prod.yml')
    const service = /^  portal:\n([\s\S]*?)(?=^  \S|(?![\s\S]))/m.exec(src)?.[1] ?? ''
    const env = new Set([...service.matchAll(/^\s+([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]!))
    expect(env).toContain('NUXT_CORE_URL')
    expect(portalKeys().filter((k) => !env.has(k))).toEqual([])
  })

  it('lists nothing the code or compose does not read', () => {
    const known = new Set([...coreKeys, ...portalKeys(), ...composeKeys()])
    expect([...tableNames].filter((k) => !known.has(k))).toEqual([])
  })
})

describe('settings registry (installer proposal §5.1, §9)', () => {
  const defs = SETTING_KEYS.map(settingDef)
  const envOf = (pred: (d: (typeof defs)[number]) => boolean) =>
    defs.filter((d) => d.envName && pred(d)).map((d) => d.envName!).sort()
  /** §9 rows the runbook does not list: one lives on the Keycloak server, one is compose's own variable. */
  const NOT_IN_RUNBOOK = ['YODA_LOGIN_FUN_MODE', 'COMPOSE_PROFILES']
  /** The server runner's variables stay outside the registry (§9.4). */
  const runnerOnly = (k: string) => k.startsWith('YODA_RUNNER_') || k.startsWith('YODA_GIT_')
  /** Node's own outbound proxy variables, which compose passes to core: read by Node's fetch, not a setting. */
  const nodeProxy = (k: string) => ['HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'].includes(k)

  it('has a core row for exactly the envSchema keys', () => {
    expect(envOf((d) => d.scope === 'core')).toEqual([...coreKeys].sort())
  })

  it('has a portal row for exactly the portal runtime keys', () => {
    const rows = envOf((d) => d.scope === 'portal')
    expect(portalKeys().filter((k) => !rows.includes(k))).toEqual([])
    expect(rows.filter((k) => !portalKeys().includes(k))).toEqual([])
  })

  it('lists every registry env var in the runbook table', () => {
    expect(envOf(() => true).filter((k) => !tableNames.has(k) && !NOT_IN_RUNBOOK.includes(k))).toEqual([])
  })

  it('passes every UI-editable core setting as ${NAME:-}, so an unset variable never locks it', () => {
    const raw = prodComposeCoreRaw()
    expect(Object.keys(raw).length).toBeGreaterThan(40)
    // Always set (a default, required, or fixed value): only bootstrap-only settings or non-settings may be.
    const always = Object.entries(raw).filter(([name, value]) => value !== `\${${name}:-}`).map(([name]) => name)
    const editable = always.filter((name) => {
      const d = byEnvName(name)
      return d && !d.bootstrapOnly
    })
    expect(editable).toEqual([])
    // With an empty .env, nothing that maps to an editable setting reaches core non-empty.
    const env = prodComposeCoreEnv()
    expect(Object.entries(env).filter(([k, v]) => v !== '' && byEnvName(k) && !byEnvName(k)!.bootstrapOnly)).toEqual([])
  })

  it('trusts two proxy hops when deploy.sh pinned the built-in proxy, unless .env sets them', () => {
    expect(prodComposeCoreEnv().YODA_TRUSTED_PROXY_HOPS).toBe('')
    expect(prodComposeCoreEnv({ YODA_PROXY_ENABLED: 'true' }).YODA_TRUSTED_PROXY_HOPS).toBe('2')
    expect(prodComposeCoreEnv({ YODA_PROXY_ENABLED: 'true', YODA_TRUSTED_PROXY_HOPS: '3' }).YODA_TRUSTED_PROXY_HOPS).toBe('3')
    // deploy.sh pins it empty without the proxy (release.env, read after .env): no hops from a stray value.
    expect(prodComposeCoreEnv({ YODA_PROXY_ENABLED: '' }).YODA_TRUSTED_PROXY_HOPS).toBe('')
    const env = { ...prodComposeCoreEnv({ YODA_PROXY_ENABLED: 'true', YODA_PROXY_ADDRESS: '192.0.2.10', YODA_HOST_NAMES: 'yoda-01' }), DATABASE_URL: 'postgres://yoda:x@postgres:5432/yoda', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' }
    expect(loadConfig(env)).toMatchObject({
      trustedProxyHops: 2,
      proxy: { address: '192.0.2.10', hostNames: ['yoda-01'], httpsPort: 443, httpPort: 80, stateDir: '/var/lib/yoda-proxy', adminSocket: '/run/yoda-proxy/admin.sock', invalid: [] },
    })
  })

  it('never fails to start on odd proxy values: it ignores them and names them for the card', () => {
    const base = { DATABASE_URL: 'postgres://yoda:x@postgres:5432/yoda', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' }
    const c = (env: Record<string, string>) => loadConfig({ ...prodComposeCoreEnv({ YODA_PROXY_ENABLED: 'true', ...env }), ...base }).proxy
    // Nothing pinned yet: the address is 127.0.0.1, as compose's proxy service has it.
    expect(c({})).toMatchObject({ address: '127.0.0.1', hostNames: [], httpsPort: 443, httpPort: 80, invalid: [] })
    expect(c({ YODA_PROXY_ADDRESS: 'https://x/', YODA_HOST_NAMES: '*.example.org', YODA_PROXY_HTTPS_PORT: '99999' })).toMatchObject({
      address: '127.0.0.1',
      hostNames: [],
      httpsPort: 443,
      invalid: ['YODA_PROXY_HTTPS_PORT', 'YODA_PROXY_ADDRESS', 'YODA_HOST_NAMES'],
    })
    expect(c({ YODA_PROXY_HTTPS_PORT: 'https' })?.invalid).toEqual(['YODA_PROXY_HTTPS_PORT'])
    expect(c({ YODA_PROXY_ADDRESS: '10.0.0.5', YODA_PROXY_HTTPS_PORT: '8443' })).toMatchObject({ address: '10.0.0.5', httpsPort: 8443, invalid: [] })
    // Anything but `true` is off (a stray value never stops core).
    for (const v of ['false', 'yes', '1']) expect(loadConfig({ ...prodComposeCoreEnv({ YODA_PROXY_ENABLED: v }), ...base }).proxy, v).toBeUndefined()
  })

  it('core starts on the prod compose env with an empty .env (empty values take the defaults)', () => {
    const env = { ...prodComposeCoreEnv(), DATABASE_URL: 'postgres://yoda:x@postgres:5432/yoda', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' }
    const c = loadConfig(env)
    expect(c).toMatchObject({ oidcClientId: 'yoda-portal', staffGroup: '/it-dev', aiModelDraft: 'anthropic:claude-opus-5-5', aiWorkers: 2, dailyTaskCap: 8, runnerLeaseSeconds: 600, mcpEnabled: true, smtpPort: 587, smtpSecure: false, migrateOnStart: false })
  })

  it('has a row for every runbook variable but the server runner ones', () => {
    const rows = new Set(envOf(() => true))
    expect([...tableNames].filter((k) => !rows.has(k) && !runnerOnly(k) && !nodeProxy(k))).toEqual([])
  })
})

describe('.env.example', () => {
  it('has every core config key', () => {
    const missing = coreKeys.filter((k) => !new RegExp(`^${k}=`, 'm').test(envExample))
    expect(missing).toEqual([])
  })

  it('has the release variables of the prod compose', () => {
    for (const k of ['YODA_IMAGE_PREFIX', 'YODA_VERSION']) expect(envExample).toMatch(new RegExp(`^#? ?${k}=`, 'm'))
  })
})

describe('docs/operations.md commands', () => {
  const DC = 'docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml'

  it('defines dc with the host .env and the pinned release.env', () => {
    expect(runbook).toContain(`alias dc='${DC}'`)
  })

  it('runs every host compose command through dc (only the local try-out names the files)', () => {
    const raw = [...runbook.matchAll(/^.*docker compose -f docker-compose\.yml.*$/gm)].map((m) => m[0])
    expect(raw.length).toBe(1)
    expect(raw[0]).toContain('YODA_VERSION=latest docker compose -f docker-compose.yml -f docker-compose.prod.yml up --build -d')
    expect(runbook).not.toMatch(/docker compose \.\.\./)
  })

  it('never builds on the host: every `dc up` has --no-build', () => {
    const ups = [...runbook.matchAll(/\bdc (?:--profile \w+ )?up -d\b[^`]*/g)].map((m) => m[0])
    expect(ups.length).toBeGreaterThan(5)
    expect(ups.filter((u) => !u.includes('--no-build'))).toEqual([])
    expect(runbook).toContain('dc run --rm backup --now')
    expect(runbook).toContain('dc run --rm -e RESTORE_CONFIRM=yes --entrypoint restore.sh backup')
  })

  it('does not copy the dev init.sql to the host', () => {
    expect(runbook).not.toContain('init.sql')
  })
})

describe('docs/operations.md installer (installer proposal §3.4, §13.2)', () => {
  it('gives the one-line install, and the pinned download that checks install.sh before running it', () => {
    expect(runbook).toContain(`   ${ONE_LINER}\n`)
    expect(runbook).toContain(`${ONE_LINER} -s -- --version 1.128.5 --dir /srv/yoda`)
    expect(runbook).toContain("Piping trusts GitHub's TLS for `install.sh` itself; everything it downloads is signature-checked")
    expect(runbook).toContain('curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.128.5/install.sh')
    expect(runbook).toContain('sh install.sh --version 1.128.5 --dir /srv/yoda')
    expect(runbook).toMatch(/minisign -Vm SHA256SUMS/)
    // No other download is ever piped into a shell.
    expect(otherPipes(runbook)).toEqual([])
  })

  it('covers the setup token, the recovery kit, the master key and the troubleshooting entries', () => {
    for (const s of [
      'dc exec core yoda-admin setup-token',
      'Store the recovery kit',
      '## 4a. Bootstrap volume and master key',
      '**Setup token lost or expired.**',
      '**Locked out of Keycloak**',
      '**Wrong or missing master key**',
      '"Set by environment" and cannot be edited',
      'YODA_TRUSTED_PROXY_HOPS=2',
      'YODA_RELEASE_SIGNING_KEY',
      'YODA_RELEASE_UPLOAD_URL',
    ]) expect(runbook, s).toContain(s)
  })
})

describe('release docs (GitHub Releases + GHCR, D1)', () => {
  const readme = read('README.md')
  const guide = read('docs/guides/install.md')
  const releasing = read('docs/releasing.md')
  const installSh = read('ops/install/install.sh')
  const embedded = /^RELEASE_PUBKEY_EMBEDDED='([^']+)'$/m.exec(installSh)?.[1]

  it('installs with the one-liner first, the verified long form in a <details> block, in the README and the install guide', () => {
    for (const [name, text] of [['README', readme], ['install guide', guide]] as const) {
      // The one-liner (the latest release), then options after `sh -s --` with a pinned version.
      const one = text.indexOf(`\n${ONE_LINER}\n`)
      expect(one, name).toBeGreaterThan(-1)
      expect(text, name).toContain(`${ONE_LINER.replace(/ sh$/, '')}\n  sh -s -- --version 1.128.5 --dir /srv/yoda\n`)
      // The proxy is on by default: no install-time domain or certificate (they are set in the wizard).
      expect(text, name).not.toMatch(/(sh -s --|sh install\.sh)[^\n]*--(with-proxy|domain|cert-mode)/)
      // The long form, collapsed, after it.
      const details = text.indexOf('<details>\n<summary>Prefer to verify install.sh itself?</summary>')
      expect(details, name).toBeGreaterThan(one)
      const block = text.slice(details, text.indexOf('</details>', details))
      for (const f of ['install.sh', 'SHA256SUMS', 'SHA256SUMS.minisig']) {
        expect(block, `${name} ${f}`).toContain(`curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.128.5/${f}\n`)
      }
      expect(block, name).toContain('sh install.sh --version 1.128.5 --dir /srv/yoda')
      expect(text, name).toMatch(/latest release/)
      expect(text, name).toContain('--image-prefix')
      // The requirements, which install.sh checks and offers to install.
      expect(text, name).toContain('**Requirements.**')
      for (const r of ['Docker Engine 24+', 'v2.24+', '`curl`', '`tar`', '`sha256sum`', '`minisign`', '80 and 443', '10 GB']) expect(text, `${name}: ${r}`).toContain(r)
      expect(text, name).toMatch(/checks them[^.]*offers to install/)
      // What piping trusts.
      expect(text, name).toContain("Piping trusts GitHub's TLS for `install.sh` itself")
      expect(text, name).toMatch(/Everything it downloads after that is\s+signature-checked/)
      expect(otherPipes(text), name).toEqual([])
    }
    // The mirror is the only place for the placeholder file server.
    expect(readme).not.toContain('files.example.org')
  })

  it('shows the same release public key as install.sh embeds and keys/yoda-release.pub holds', () => {
    expect(embedded).toBeTruthy()
    expect(read('keys/yoda-release.pub').split('\n')[1]).toBe(embedded)
    for (const [name, text] of [['README', readme], ['install guide', guide], ['runbook', runbook], ['releasing', releasing]] as const) {
      const keys = [...text.matchAll(/minisign -Vm SHA256SUMS -P ([A-Za-z0-9+/=]+)/g)].map((m) => m[1])
      expect(keys.length, name).toBeGreaterThan(0)
      expect(new Set(keys), name).toEqual(new Set([embedded]))
    }
  })

  it('verifies before running anything: every snippet keeps the minisign status, checks the trusted comment and the checksum, then chains on', () => {
    for (const [name, text] of [['README', readme], ['install guide', guide], ['runbook', runbook], ['releasing', releasing]] as const) {
      const lines = text.split('\n')
      const at = lines.flatMap((l, i) => (/minisign -Vm SHA256SUMS -P /.test(l) ? [i] : []))
      expect(at.length, name).toBeGreaterThan(0)
      for (const i of at) {
        // out=$(minisign ...) && keeps minisign's exit status (a pipe into grep would drop it).
        expect(lines[i], name).toMatch(/^\s*out=\$\(minisign -Vm SHA256SUMS -P [A-Za-z0-9+/=]+\) &&$/)
        const m = /^\s*printf '%s\\n' "\$out" \| grep -Fx 'Trusted comment: yoda release (\d+\.\d+\.\d+)' &&$/.exec(lines[i + 1]!)
        expect(m, `${name}: ${lines[i + 1]}`).toBeTruthy()
        // The rest of the block: the checksum, then every command chained with && (the last one ends it).
        const rest: string[] = []
        for (let j = i + 2; j < lines.length && !/^\s*```/.test(lines[j]!); j++) rest.push(lines[j]!.replace(/\s+#.*$/, ''))
        expect(rest[0]!.trim(), name).toMatch(/^sha256sum --check --ignore-missing SHA256SUMS( &&)?$/)
        for (const r of rest.slice(0, -1)) expect(r, `${name}: ${r}`).toMatch(/ &&$/)
        expect(rest.at(-1)!, name).not.toMatch(/&&$/)
        // The same version in the grep as in the command it guards.
        for (const r of rest) for (const v of r.matchAll(/(?:--version |YODA_VERSION=|yoda-)(\d+\.\d+\.\d+)/g)) expect(v[1], `${name}: ${r}`).toBe(m![1])
      }
      expect(text, name).not.toMatch(/minisign -Vm SHA256SUMS -P \S+ \|/)
    }
    // The rollback puts back the upgrade's copy of the files, or unpacks the target release's bundle (its compose
    // files and digest pins), before deploying it.
    const rollback = runbook.slice(runbook.indexOf('**Rollback.**'))
    expect(rollback.slice(0, 600)).toContain('cp -Rp .upgrade-backup/1.3.0-20261130T101500Z/. . && YODA_VERSION=1.3.0 sh ops/deploy/deploy.sh')
    expect(rollback.slice(0, 2400)).toMatch(/tar -xzf yoda-1\.1\.0\.tar\.gz --no-same-owner &&\n[\s\S]*YODA_VERSION=1\.1\.0 sh ops\/deploy\/deploy\.sh/)
  })

  it('documents the digest pins: mirrors keep them, the opt-out, and never deleting untagged versions', () => {
    for (const text of [runbook, releasing]) expect(text).toContain('YODA_IGNORE_BUNDLE_DIGESTS=1')
    expect(releasing).toContain('**Never delete untagged versions of the ghcr.io packages**')
    expect(releasing).not.toMatch(/delete them in the package settings/)
  })

  it('documents the owner steps for the signing key, secrets, packages and the tag', () => {
    for (const s of [
      'minisign -G -p yoda.pub -s yoda.key',
      'RELEASE_PUBKEY_EMBEDDED',
      // The secrets live in the `release` environment, which only v* tags may use.
      'gh secret set --env release MINISIGN_SECRET_KEY < yoda.key',
      'gh secret set --env release MINISIGN_PASSWORD',
      'gh secret delete MINISIGN_SECRET_KEY',
      'gh secret delete MINISIGN_PASSWORD',
      'type **Tag**, pattern `v*`',
      '**Restrict creations**',
      'Re-run failed jobs',
      '## Pinned build inputs',
      'docker buildx imagetools inspect',
      '## <version> — unreleased',
      'Change visibility → Public',
      'git tag -s v1.128.5',
      'git push origin v1.128.5',
      '## Verifying releases',
      'C73EF0AF404BAE84',
      'keys/yoda-release.pub',
      "--base-url 'https://files.example.org/yoda/releases/{version}/'",
    ]) expect(releasing, s).toContain(s)
    for (const text of [readme, guide]) expect(text).toContain('C73EF0AF404BAE84')
    // 1.1.0, the first public release, is dated; the release workflow refuses an undated heading. 1.0.0 was never
    // published: it has no section of its own, only a line in 1.1.0's.
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.1\.0 — 2026-11-28$/m)
    // 1.2.0, the one-line installer, 1.3.0, Yoda Reporter, 1.4.0, the built-in proxy by default, 1.4.1, the
    // upgrade that fetches the release's files, 1.5.0, the AI provider presets, and 1.6.0, the built-in Keycloak,
    // stay dated, as do 1.7.0, the Yoda Keycloak theme, 1.7.1, the CPU check for the built-in Keycloak, and 1.7.2, the
    // AI model list of large catalogs, and 1.8.0, chat with the secretary from LINE and Telegram and the AI provider
    // list, 1.8.1, one AI provider for several roles, 1.8.2, the GitLab outbound rules and fork MRs, 1.9.0, several
    // GitLab instances (code hosts), 1.10.0, the easy runner install, 1.11.0, request intake by the AI secretary, and
    // 1.12.0, the chat composer, 1.13.0, Yoda Reporter in the stores, 1.14.0, GitHub (code hosts phase 2), and 1.15.0,
    // the rename to Yoda Tester with its own menu, 1.15.1, a store review in progress as a warning and the Stores
    // workflow, 1.16.0, the project context for the AI, 1.16.1, the runner's project_context tool, 1.17.0, Telegram
    // long polling, 1.18.0, agent tasks (phase 1), 1.19.0, test environments (phase 1); 1.20.0, web lookup for the AI; 1.21.0, agent tasks phase 2 (knowledge refresh); 1.21.1, runners through the portal's /api again; 1.21.2, the runner upgrading in place; 1.22.0, agent tasks phase 3 (presets, light runs, the assistant, workflow steps); 1.23.0, the agent session on the task page; 1.24.0, agent tasks phase 4 (files: meetings, decks, reports); 1.24.1, a finished run no longer reported failed; 1.25.0, runs wait for their runner and resume; 1.26.0, sharing runner results with the requester (D9); 1.27.0, agent tasks phase 5 (write access); 1.27.1, the runner's credentialed git isolated from repo and global config; 1.28.0, infrastructure assets phases A and B; 1.28.1, the runner keeping the git config Apple's and other gits read besides the system and global files; 1.29.0, infrastructure changes (phase C); 1.30.0, real files for every runner step and the file template library; 1.31.0, several chat conversations, read-only repository tools and project resolution; 1.31.1, the Yoda Tester update notice comparing package content; 1.32.1, production changes as code (phase D); 1.33.0, Keycloak links on Admin → People; 1.34.0, the workflow library (phase A); 1.35.0, Yoda Tester standalone mode, video trim and crop; 1.36.0, the workflow editor (phase B); 1.37.0, adaptive steps, learning and the workflow overview (phase C); 1.37.1, the adaptive-step follow-ups; 1.38.0, several screenshots and videos per Yoda Tester report; 1.39.0, the knowledge reader; 1.40.0, the AI error log and the runner queue; 1.41.0, the assistant's agentic loop (plans, multi-step work, reasoning, visible progress); 1.41.1, editing a runner's capabilities; 1.42.0, send back and the runner's checks and evidence; 1.43.0, the shared space (งานส่วนกลาง); 1.44.0, runner continuity (follow-ups resume the agent session, review comments, pipeline auto-fix); 1.45.0, streams and release management (stream leads, stream branches, branch health, the release view); 1.46.0, assisted conflict resolution and release trains; 1.47.0, importing a branch or merge request made outside Yoda; 1.47.1, chat answers instead of failing on long requests (reasoning models, history by relevance, machine notes stripped); 1.47.2, a step task shows the runner working on it; 1.48.0, what each step reads (task inputs across steps, test cases as the acceptance checklist); 1.49.0, knowledge captured during work; 1.50.0, applying a runner's result to its work item; 1.50.1, the task page and chat proposal cards loading with runner evidence; 1.51.0, task views phase A (a page per kind of task, drafts); 1.52.0, UI mockups from a runner; 1.53.0, development in phases; 1.54.0, task views phase B (the AI task brief and Ask AI); 1.54.1, AI meeting-topic summaries and other structured AI output read leniently; 1.55.0, task views phase C (the remaining task pages and the task page section of the workflow editor); 1.56.0, task views phase D (well done, my progress, badges and learning tips); 1.57.0, the AI coordinator phase A (watching phased work); 1.58.0, topics on meeting agendas (AI slides with PPTX export, follow-up actions and decision knowledge); 1.59.0, the AI coordinator phase B (act and ask); 1.60.0, the AI coordinator phase C (the independent review); 1.61.0, the AI coordinator phase D (re-plan, merge order and release); 1.61.1, the end-to-end review fixes (a send-back's rework, the MR head from GitLab, the chat reply shown once); 1.62.0, the end-to-end review follow-up (requests waiting for the team, people's options kept in an AI brief); 1.63.0, agentic steps wave 1 (task drafts and briefs prepared step by step); 1.64.0, agentic steps wave 2 (the phase plan, agenda slides and Ask AI prepared step by step); 1.65.0, agentic steps wave 3 (the coordinator re-plan step by step); 1.66.0, the timesheet (บันทึกงาน, work log phase 1); 1.67.0, work across repositories (planned per repository in order, codegen on the upstream change, never done with a repository untouched); 1.68.0, meetings in a calendar (work log phase 2); 1.69.0, planning (recurring meetings, free time, away and holidays, calendar feeds; work log phase 3); 1.69.1, checkbox rows keep the label beside the box; 1.70.0, work across repositories for in-flight items (repositories decided before every code run, the plan editable at the code step, code runs that can build and commit); 1.71.0, the personal calendar (นัดหมายส่วนตัว) with the AI assistant; 1.72.0, project bots (a bot per project on the web, in LINE and Telegram groups and on its own LINE OA or Telegram bot); 1.73.0, the staff directory (staff and competency phase 1); 1.74.0, competencies, skills and assessment cycles (staff and competency phase 2); 1.75.0, planning, IDPs and certification (staff and competency phase 3); 1.76.0, portfolios and evidence (staff and competency phase 4); 1.77.0, assessment, exams and results (staff and competency phase 5); 1.78.0, the Yoda Tester update check; 1.79.0, repository order and the merge request watch (later repositories wait for ready merge requests, bounded pipeline fixes, real commits, yoda-check); 1.79.1, the 1.79.0 review lows (a "go on" for a repository with several open merge requests, the default branch read at the remote commit, the check cleanup ending only the run's own process groups); 1.79.2, the order of work across repositories reads the head pipeline (a pipeline Yoda never read is never ready; core reads it from the host and backfills open merge requests at start); 1.80.0, runner coding rounds work (agents isolated from the host user's Claude settings, supervised approvals of agent commands by a written policy, Yoda's AI or a person on the task page, the check image chosen per stack and pinned, a later round works every repository in order), 1.81.0, the token saver (rtk) for runner agents and why a runner gave a round back (its cause on the task page, retries with backoff, notices when it needs a person), 1.81.1, inner padding for a person's topic summary, 1.82.0, the bar a person sees in runner approvals (version probes, small scripts, the agent's own task output and builds in the sandbox decided without a person) and never a dead end after a timeout (late answers, await_approval, the question and its buttons on the task page); 1.83.0, a central agent setup (baseline) for every runner, with shared memory, 1.84.0, language settings (the AI works in English, people read the team language, translated where it is not), 1.84.1, reads with globs, the agent polling its own background task and sed -i in the worktree decided without a person, 1.87.0, a .env file read masked and a command the rules cannot read judged by Yoda's AI; 1.87.1, the provider test completing with a model the server lists; 1.88.0, AD or LDAP from System settings on the built-in Keycloak; 1.89.0, the requirements workspace (BA chat, story map, diagrams, versions, SRS); 1.90.0, the request inbox (request triage phase A); 1.90.1, inner padding for the task page's "work outside Yoda" card; 1.90.2, the Directory card's Save, AD bind names (UPN, DOMAIN\\name) and clearer bind failures; 1.90.3, the task page with an earlier form's fields as input, the workspace from the AI draft and for items started before 1.89.0; 1.91.0, the deep AI model role (heavy one-shot generation, a per-project override); 1.91.1, importing directory people at their first sign-in only; 1.92.0, the design workspace (SA chat, component and sequence diagrams, traceability, review pins, send-back); 1.93.0, the requirements workspace phase 2 (screens, pins, data and lifecycles, alternatives, the requester's plain view); 1.94.0, the BA step as one workspace (the AI's first draft when it starts, the requester asked and answering from the workspace); 1.94.1, readable story map and workspace colours (blue, dark blue and gray, quiet change marks); 1.95.0, the story map arranged by hand (drag and drop, keyboard moves, undo); 1.95.1, workspace documents with their diagrams drawn, the design workspace for items started before 1.92.0 and the #189 security review fixes; 1.95.2, the runner's supervisor: cd into the round's other checkouts and rm in the worktree without a person, interpreter heredocs to a person; 1.96.0, the hand editor of the mock screens; 1.97.0, the diagram canvas (flows, use cases, data and lifecycles edited by hand); 1.97.1, builtins that store code (trap, alias, enable -f, …), interpreters among any command's words and program-picking variables sent to a person; 1.98.0, teammates in a workspace (co-editors, presence, one shared chat); 1.98.1, the teammates re-review fixes (queued edits, stream cache, nightly sweep, stopping a starting turn, event hooks); 1.99.0, runner tool tags detected and opted in to (sandboxed), a Linux browser runner, and why a queued agent task waits on its card; 1.99.1, the tool tags re-review lows (no office --host, a cap on a task's out/, no sandboxed tags on Codex runners, the runner's own gate on yoda-check run lines); 1.99.2, the workspace page showing only its team bar; 1.99.3, the office sandbox image (LibreOffice, pandoc and Thai fonts, built and pinned by the release); 1.99.4, the office image re-review lows (the weekly check reads the signed digest, a warning for root runners, linked-file checks, dist-upgrade); 1.100.0, the design's API kinds (GraphQL, REST, gRPC, events, WebSocket as readable cards), a chat that fits its panel and replies in the team language; 1.100.1, the UI mockup viewer (full resolution, zoom and pan, the screens one after another, the clickable prototype); and 1.100.2, copied example code without the hidden space and --!> broken in workspace documents; 1.100.3, the prototype re-review 2 lows (one page build per person, a time limit on reading the zip, refusals kept apart); 1.101.0, server operations over SSH phase 1 (a credential vault sealed to infra runners, host key pinning, read-only fact runs and server profiles); 1.101.1, its third security re-review lows (a different value under the same generation refused, a manager-pinned host moved by a manager only); 1.102.0, where a to-do task comes from (project mark, stream and phase, the work item first, grouping) and earlier steps read beside the task (the stepper and the step review panel); 1.103.0, server operations over SSH phase 2 (AI plans of typed steps, dry runs, approvals bound to the plan, runs in batches with per-host logs); 1.103.1, server operations security fixes (a tokenizer-based web server config filter on files as the steps leave them, more lock-out units, a hidden dry-run row stops its run, an edit leaves the file root's); 1.103.2, the dry run's private apt lists named in lowercase hex so the simulated upgrade command is never hidden as a secret; 1.104.0, work across projects phase A (relations between projects suggested from the repositories, what a project publishes, the project directory); 1.105.0, adding people from Admin → People without the Keycloak admin console (accounts off and on, temporary passwords); 1.106.0, teammates on any task (one list with its workspace, "working with others" on the to-do); 1.107.0, server operations phase 3 (maintenance windows, two approvers and the urgent path, compose upgrades with a dump and a snapshot first, storage, the sshd and firewall lock-out guard, dcm4chee, the runner-side 30-day log, maxFailPercent); 1.107.1, the phase 3 re-review lows (a guard cancel that waits for a running revert, a pause kept while waiting for the window, old backups removed after 14 days); 1.108.0, the unit that owns each project (a chip, a sub-unit filter, the backfill); 1.108.1, stacked form fields that keep a gap (no label on the field above, no stray browser suggestions); 1.109.0, work across projects phase B (requests to another project, waits on its delivery with holds and resume, the delivered card, reminders and the cycle check); 1.110.0, cancelling a work item cleans up its code host (open merge requests Yoda opened closed, the branches Yoda made deleted while nobody pushed on top); 1.111.0, request triage phase B (labels, impact × urgency, AI suggestions, possible duplicates, me-too); 1.112.0, work across projects phase C (cross talk: the published surface for people and the AI, questions to another project, shared knowledge, the contract checkout for runners); 1.112.1, the phase C re-review lows (another project's shared knowledge marked for every AI path with web reads narrowed after it, a member's new text of a shared entry kept in the project until a PM shares it again, IP address lists no longer taken for ID numbers, a random value in the repository fence, the contract-file read limit taken atomically); 1.113.0, request triage phase C (merge and undo, split, co-requesters, many requests into work or phases, the board, bulk actions, the cross-project inbox, issue import, saved views); 1.113.1, a cancelled item's kept branch says when the runner that pushed it is older than 1.110.0; 1.113.2, request triage phase C re-review lows (split parts' shared files copied, Thai national IDs refused or masked, GitHub issues recorded as github, withdraw and unmerge lock in one order); 1.113.3, the CI test job split into four parallel shards; 1.113.4, the project list shows each project's owning unit (or none, with set) and why no unit shows, the filter stays, fill from PMs; 1.113.5, fields in one row share one height; 1.113.6, set a project's owning unit from the project even with no unit yet (admins and HR admins add one in the picker); 1.114.0, server operations over SSH set up in a few clicks phase 1 (pairing confirms the infra runner's sealing key, a site from its network, one code for a task and an infra runner, the installer's abilities and the yoda-infra user); 1.115.0, phase 2: the Add server wizard (the host key trusted in the page, a one-time sealed password or a snippet creating yoda-ops with the site key, sudo none or full, the first fact run); 1.116.0, phase 3: the peer invite (a second SSH runner of a site trusted with a one-time invite made on a runner already there, peers in their own file, removal told by core); 1.116.1, the peer invite after its re-review (a key back in the site taken again from a peer that vouched for it after the drop, polled messages kept, --peer-invite - with no terminal refused); 1.116.2, the requirements workspace read only on a finished or cancelled item (core refuses, the page says why) and the story map drop fixed (a reactive model applyOps could not clone); 1.116.3, an infra runner without an AI (no account type; the installer asks core what the code is for first and installs no coding agent or Node.js of the user for server operations only); 1.117.0, Codex and OpenCode as runner agents at parity with Claude Code (the runner's gate for their tool calls, their own settings, the baseline, sessions and usage, setup, doctor, installer and image); 1.117.1, the SRS and the next step carry the agreed workspace mockups; 1.117.2, a confirmed request waits in the inbox whoever confirms it, several requests per chat and questions above their buttons; 1.117.3, switching the coding agent without hand-editing the config (`yoda-runner agent` and a terminal UI, and setup/pair reruns offering the switch); 1.117.4, queued prompts in the workspace chat (พรอมป์ที่รอส่ง); 1.117.5, the task page's รับงานนี้ assigns a marked task to a planner too and the result field (วางผลงาน) shows once it is theirs; 1.120.0, Add server on one page (first-contact trust, a retry on the same page, the key-only way, restore and delete for retired servers); 1.121.0, slides for a meeting from a workspace or a review task; 1.121.1, the Add server follow-ups (every scan checked, a key-only drop alerts, the next checked address, NAT64); 1.121.2, disabled buttons that say what is missing and buttons as tall as the field beside them; 1.122.0, project files screened by the AI; 1.122.1, retired assets listed again and copy buttons on scripts and commands; 1.122.2, the AI's draft of a code review reads the merge request; 1.122.3, the runner minutes default as a setting; 1.123.0, the short command of the key-only Add server way; 1.123.1, no warning for the checks Yoda clears from an outside result; 1.124.0, the infra runner's own menu and automatic updates; 1.124.1, the next step of the key-only Add server way; 1.125.0, a change to any server asked for from its page; 1.125.1, a workspace document that says when it is older than its screens; 1.126.0, one admin approving a server plan alone; 1.127.0, the AI looking at servers; 1.128.0, plans after a look; 1.128.1, a sent-back task that can go to a runner again; 1.128.2, what a phase waits for; 1.128.3, a chip and its buttons on one line; 1.128.4, the text of a decision optional with an option chosen; 1.128.5, a merge no webhook reported, is the newest section (not "Unreleased").
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.2\.0 — 2026-11-28$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.3\.0 — 2026-11-29$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.4\.0 — 2026-11-30$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.4\.1 — 2026-11-30$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.5\.0 — 2026-11-30$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.6\.0 — 2026-11-30$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.7\.0 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.7\.1 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.7\.2 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.8\.0 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.8\.1 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.8\.2 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.10\.0 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.11\.0 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.12\.0 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.13\.0 — 2026-12-01$/m)
    expect(read('CHANGELOG.md')).toMatch(/^## 1\.23\.0 — 2026-12-02$/m)
    expect(read('CHANGELOG.md')).not.toMatch(/^## 1\.0\.0\b/m)
    expect(read('CHANGELOG.md')).toContain('Version 1.0.0\nwas tagged but never published')
    for (const f of ['package.json', 'apps/core/package.json', 'apps/portal/package.json', 'apps/runner/package.json', 'packages/shared/package.json', 'apps/extension/package.json'])
      expect(JSON.parse(read(f)).version, f).toBe('1.128.5')
    expect(read('apps/core/src/mcp/server.ts')).toContain("{ name: 'yoda-core', version: '1.128.5' }")
    // The extension's manifest version follows Yoda's: the final release is <x.y.z>.1000.
    expect(manifestVersion(JSON.parse(read('apps/extension/package.json')).version)).toEqual({ version: '1.128.5.1000', versionName: '1.128.5' })
    // Work in progress sits under "## Unreleased", above the released sections; it is never a release's notes.
    const changelog = read('CHANGELOG.md')
    const headings = [...changelog.matchAll(/^## (.+)$/gm)].map((m) => m[1]!)
    expect(headings.filter((h) => h === 'Unreleased').length).toBeLessThanOrEqual(1)
    if (headings.includes('Unreleased')) expect(headings.indexOf('Unreleased')).toBe(0)
    expect(releasing).toContain('an `## Unreleased` section is never published')
    expect(read('docs/design/installer-proposal.md')).toMatch(/^\| D1 \|.*Decided 2026-11-27 \(owner\): \(b\) GitHub Releases \+ GHCR/m)
  })

  it('documents the extension CRX key: the secret, the public-half check, rotation and a release without it', () => {
    for (const s of [
      'openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out yoda-reporter.pem',
      // Where the minisign secrets live today (the repository), and the environment variant.
      'gh secret set EXTENSION_CRX_KEY < yoda-reporter.pem',
      'gh secret set --env release EXTENSION_CRX_KEY < yoda-reporter.pem',
      `[ "$(openssl pkey -in yoda-reporter.pem -pubout -outform DER | openssl base64 -A)" = "$(tr -d '[:space:]' < keys/yoda-reporter.pub)" ] && echo match`,
      '## Rotating the extension key',
      '**re-push the policy**',
      '## A release without the CRX',
      'This release has no signed extension package (CRX); managed Chrome and Edge installs keep their current version.',
      '`/api/extension/updates.xml` answers 404',
    ]) expect(releasing, s).toContain(s)
    for (const a of ['#rotating-the-extension-key', '#a-release-without-the-crx']) expect(releasing).toContain(`](${a})`)
    // The notes line is the one release-notes.sh --no-crx prints.
    expect(read('ops/install/release-notes.sh')).toContain('This release has no signed extension package (CRX); managed Chrome and Edge installs keep their current version.')
  })
})

describe('the built-in HTTPS proxy docs (docs/operations.md, section 4b)', () => {
  const guide = read('docs/guides/install.md')
  const releasing = read('docs/releasing.md')

  it('documents it on by default, Network/HTTPS in the app, the three certificate modes, trusting the internal root and keeping its data', () => {
    for (const s of [
      '## 4b. Built-in HTTPS proxy',
      'From release 1.4.0 Yoda runs its own HTTPS proxy by default',
      '`https://<server address>/setup` with no SSH tunnel',
      '**System settings → Network / HTTPS**',
      '**How a change applies.**',
      'puts the previous file back and loads it again',
      '**An install deployed before without it turns it on when\n  ports 80 and 443 are free on the host**',
      'it **stays off** and says why',
      '**Turn it off** (your own reverse proxy). Set `YODA_PROXY_ENABLED=false`',
      '**Upgrading an install made with `install.sh --with-proxy` (1.1.0 to 1.3.x).**',
      'refuses (exit 2, before pulling) ports 80 and 443',
      '### Certificate modes',
      'certutil -addstore -f Root root.crt',
      'sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain root.crt',
      'update-ca-certificates',
      'update-ca-trust',
      'Certificates → View Certificates → Authorities → Import',
      'caddy reload --config /etc/caddy/yoda/Caddyfile',
      'yoda-proxy-data.tgz',
      'proxy/root.crt',
      '/api/proxy/root.crt',
      'YODA_TRUSTED_PROXY_HOPS=2',
      'sudo ufw allow 80,443/tcp',
    ]) expect(runbook, s).toContain(s)
    expect(runbook).not.toContain('## 4b. Built-in HTTPS proxy (optional)')
    expect(runbook).toContain('- **Built-in HTTPS proxy** (section 4b).')
    expect(guide).toContain('--no-proxy')
    expect(guide).toContain('../images/setup-organisation-https.webp')
    expect(guide).toContain('../images/setup-proxy.webp')
    expect(releasing).toMatch(/\| Caddy .*\| `docker-compose\.prod\.yml`, service `proxy`/)
    // The entry itself: 1.1.0 brought it, behind --with-proxy; the next release turns it on by default.
    const changelog = read('CHANGELOG.md')
    const entry = changelog.indexOf('### Built-in HTTPS proxy (optional)')
    expect(entry).toBeGreaterThan(changelog.indexOf('\n## 1.1.0 — '))
    expect(changelog.slice(entry, changelog.indexOf('\n### ', entry + 1))).toContain('install.sh --with-proxy')
    const now = changelog.indexOf('### Built-in HTTPS proxy by default')
    expect(now).toBeGreaterThan(changelog.indexOf('\n## 1.4.0 — '))
    expect(now).toBeLessThan(changelog.indexOf('\n## 1.3.0 — '))
  })

  it('says how an install from before 1.4.0 upgrades: kept off without it, its --with-proxy settings imported', () => {
    // Never an install example with the options install.sh refuses now.
    expect(guide).not.toMatch(/sh install\.sh[^\n]*--(domain|cert-mode|acme-email)/)
    expect(runbook).not.toMatch(/sh install\.sh[^\n]*--(domain|cert-mode|acme-email)/)
    expect(runbook).toContain('turns it on at the\n  upgrade when ports 80 and 443 are free on the host')
    expect(runbook).toContain('imported into Network / HTTPS')
    // Firefox on Linux needs its own import, in the guide as in the runbook.
    expect(guide).not.toContain('Firefox on Linux imports it itself')
    expect(guide).toContain('Firefox on Linux does not read the system store and needs its')
  })

  it('states the internal CA risk, the reload, client addresses, the rollback below 1.1.0 and the owner decisions', () => {
    for (const s of [
      'that root has **no name constraints**',
      'Prefer files mode where the organisation has its own CA',
      'keep exactly one encrypted copy offline',
      '`Yoda <name> internal CA root`',
      'name constraints to the portal\'s domain',
      'gpg --symmetric --cipher-algo AES256 yoda-proxy-data.tgz',
      '- [ ] **Built-in proxy data**',
      'dc exec proxy caddy reload\n--config /etc/caddy/yoda/Caddyfile --force',
      'core\'s `/mcp` for the staff runners is\nnot reachable until you add it',
      '**Client addresses.**',
      'userland proxy',
      'rootless Docker',
      '**Rolling back below 1.1.0 with the built-in proxy on**',
      '(`up --remove-orphans`)',
      'It sends no `Strict-Transport-Security` (HSTS) header',
      'refuses a `CORE_BIND`\n  beyond loopback while the proxy is on',
      'never falls back to another CA',
      '`YODA_PROXY_ACME_CA`',
      'no request counts as coming from this machine',
    ]) expect(runbook, s).toContain(s)
  })

  it.skipIf(process.platform === 'win32')('gives 1.1.0 one set of notes, the proxy included; an Unreleased section never is', () => {
    const notes = spawnSync('sh', ['ops/install/release-notes.sh', '1.1.0'], { cwd: root, encoding: 'utf8' })
    expect(notes.status, notes.stderr).toBe(0)
    expect(notes.stdout).toMatch(/^The first public release/)
    expect(notes.stdout).toContain('### Built-in HTTPS proxy (optional)')
    expect(notes.stdout).toContain('### Releases on GitHub')
    expect(notes.stdout).toContain('### Status and release (plan 8)')
    expect(spawnSync('sh', ['ops/install/release-notes.sh', '1.0.0'], { cwd: root }).status).not.toBe(0)
    // A tag never matches it: it is not a version (the release workflow then refuses the tag).
    expect(spawnSync('sh', ['ops/install/release-notes.sh', 'Unreleased'], { cwd: root }).status).not.toBe(0)
    // The dry run's "newest released section" skips it too (the same sed as release.yml).
    const latest = spawnSync('sh', ['-c', "sed -n 's/^## \\([0-9][0-9A-Za-z.-]*\\).*$/\\1/p' CHANGELOG.md | head -n 1"], { cwd: root, encoding: 'utf8' })
    expect(latest.stdout.trim()).toBe('1.128.5')
    expect(read('.github/workflows/release.yml')).toContain("latest=$(sed -n 's/^## \\([0-9][0-9A-Za-z.-]*\\).*$/\\1/p' CHANGELOG.md | head -n 1)")
  })

  it.skipIf(process.platform === 'win32')('gives 1.2.0 its notes: the one-line installer with its dependency and sudo handling', () => {
    const notes = spawnSync('sh', ['ops/install/release-notes.sh', '1.2.0'], { cwd: root, encoding: 'utf8' })
    expect(notes.status, notes.stderr).toBe(0)
    expect(notes.stdout).toMatch(/^A one-line installer/)
    expect(notes.stdout).toContain('### One-line install')
    expect(notes.stdout).toContain('### Dependencies, sudo and the docker group')
    expect(notes.stdout).toContain('curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh')
    // The proxy stays a 1.1.0 entry.
    expect(notes.stdout).not.toContain('### Built-in HTTPS proxy (optional)')
  })

  it.skipIf(process.platform === 'win32')('gives 1.3.0 its notes: Yoda Reporter, the extension and its server side', () => {
    const notes = spawnSync('sh', ['ops/install/release-notes.sh', '1.3.0'], { cwd: root, encoding: 'utf8' })
    expect(notes.status, notes.stderr).toBe(0)
    expect(notes.stdout).toMatch(/^Yoda Reporter: a Chrome and Edge extension/)
    for (const s of [
      '### Yoda Reporter extension (Chrome and Edge)',
      '### Server side: extension API, defect template and Help page',
      '### Upgrade notes',
      '**30-second replay buffer**',
      '**Signed CRX in releases**',
      '**Managed install for Chrome and Edge**',
      '**several Yoda instances**',
    ]) expect(notes.stdout, s).toContain(s)
    // The one-line installer stays a 1.2.0 entry.
    expect(notes.stdout).not.toContain('### One-line install')
  })

  it.skipIf(process.platform === 'win32')('gives 1.4.0 its notes: the built-in proxy by default, Network/HTTPS and the upgrade', () => {
    const notes = spawnSync('sh', ['ops/install/release-notes.sh', '1.4.0'], { cwd: root, encoding: 'utf8' })
    expect(notes.status, notes.stderr).toBe(0)
    expect(notes.stdout).toMatch(/^The built-in HTTPS proxy is on by default/)
    for (const s of ['### Built-in HTTPS proxy by default', '**Network / HTTPS in the app.**', '### Upgrade notes', '**when ports 80 and 443 are free**', '### Fixes']) expect(notes.stdout, s).toContain(s)
    expect(notes.stdout).not.toContain('### Yoda Reporter extension (Chrome and Edge)')
  })

  it('points the README at the Yoda Tester guides (formerly Yoda Reporter)', () => {
    const readme = read('README.md')
    expect(readme).toContain('## Yoda Tester')
    for (const link of ['docs/guides/extension-admin.md', 'docs/guides/staff.md#reporting-a-defect-with-yoda-tester', 'docs/guides/admin.md#yoda-tester-browser-extension', 'docs/operations.md#7a-yoda-tester-browser-extension'])
      expect(readme, link).toContain(`(${link})`)
    expect(readme).toContain('version-1.128.5-1F5FBF')
  })

  it('names only example.org hosts in the proxy files', () => {
    for (const f of ['ops/proxy/Caddyfile', 'docs/operations.md', 'ops/install/install.sh', 'ops/deploy/deploy.sh']) {
      const hosts = [...read(f).matchAll(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:org|com|net|io|local|internal|lan))\b/gi)].map((m) => m[1]!.toLowerCase())
      // mcr.microsoft.com: the runner's default UI mockup image (Playwright). containerd.io and docker.io are package names (Docker's and the distribution's), not hosts.
      const odd = hosts.filter((h) => !/(^|\.)example\.(org|com)$|^(github\.com|ghcr\.io|caddyserver\.com|www\.keycloak\.org|jedisct1\.github\.io|acme-v02\.api\.letsencrypt\.org|acme-staging-v02\.api\.letsencrypt\.org|api\.line\.me|api\.telegram\.org|semver\.org|t\.me|api\.github\.com|download\.docker\.com|docs\.docker\.com|mcr\.microsoft\.com)$/.test(h) && !/^(containerd|docker)\.io$/.test(h))
      expect(odd, f).toEqual([])
    }
  })
})

describe('core image', () => {
  it('leaves the dev-only scripts (demo seed) out of the build context, while typecheck covers them', () => {
    expect(read('.dockerignore').split('\n')).toContain('apps/core/scripts')
    expect(JSON.parse(read('apps/core/tsconfig.json')).include).toContain('scripts')
  })
})

describe('docs consistency', () => {
  it('shows 8-character link codes everywhere', () => {
    for (const [name, text] of [['runbook', runbook], ['.env.example', envExample], ['README', read('README.md')]] as const) {
      const codes = [...text.matchAll(/LINK-(X+)\b/g)].map((m) => m[1]!.length)
      expect(codes.filter((n) => n !== 8), name).toEqual([])
    }
    expect(runbook).toContain('LINK-XXXXXXXX')
  })

  it('.env.example points the webhooks at the same URLs as the runbook', () => {
    for (const path of ['/api/webhooks/line', '/api/webhooks/telegram']) {
      const url = `https://portal.example.org${path}`
      expect(runbook).toContain(url)
      expect(envExample).toContain(url)
    }
    expect(envExample).not.toMatch(/<core>\/webhooks/)
  })

  it('.env.example says secrets live in the host .env, as the runbook does', () => {
    expect(envExample).not.toMatch(/secrets come from the deploy environment/i)
    expect(envExample).toMatch(/Secrets live only in that \.env and in CI\/CD variables, never in the repository/)
    expect(runbook).toMatch(/Secrets live only in the deploy host's `\.env`/)
  })
})
