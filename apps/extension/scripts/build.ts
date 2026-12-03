// Builds the extension: `release` into dist/ (with --zip, release/yoda-tester-<version>.zip for self-hosting and
// managed installs, and release-store/yoda-tester-<version>-store.zip, the same files with the store manifest:
// no `key`, no `update_url`, for the Chrome Web Store and Edge Add-ons), or `e2e` into
// dist-e2e/ (the e2e-only host permission and ?tab= target). The manifest `key` comes from keys/yoda-reporter.pub,
// or YODA_EXTENSION_PUBLIC_KEY_FILE (tests); never a private key.
// fflate stamps zip entries in local time: build in UTC so every machine writes the same bytes.
process.env.TZ = 'UTC'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync, type Zippable } from 'fflate'
import { build } from 'vite'
import { EXTENSION_CONTENT_FILE, extensionContentHash } from '@yoda/shared'
import { buildManifest, storeManifest, type BuildTarget } from '../src/manifest'

const root = fileURLToPath(new URL('..', import.meta.url))
const target = (process.argv[2] ?? 'release') as BuildTarget
if (target !== 'release' && target !== 'e2e') throw new Error(`unknown target ${target}`)
const zip = process.argv.includes('--zip')
const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version
const outDir = join(root, target === 'e2e' ? 'dist-e2e' : 'dist')

function publicKey(): string | null {
  const file = process.env.YODA_EXTENSION_PUBLIC_KEY_FILE ?? join(root, '../../keys/yoda-reporter.pub')
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || null : null
}

await build({ root, configFile: join(root, 'vite.config.ts'), mode: target, logLevel: 'warn' })
for (const name of ['isolated', 'main']) {
  await build({
    root,
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    define: { 'import.meta.env.VITE_TARGET': JSON.stringify(target) },
    build: {
      outDir: join(outDir, 'injected'),
      emptyOutDir: false,
      target: 'chrome116',
      minify: true,
      lib: { entry: join(root, `src/injected/${name}.ts`), formats: ['iife'], name: `yodaReporter_${name}`, fileName: () => `${name}.js` },
    },
  })
}
const manifest = buildManifest({ yodaVersion: version, publicKey: publicKey(), target })
const manifestJson = (m: chrome.runtime.ManifestV3) => `${JSON.stringify(m, null, 2)}\n`
writeFileSync(join(outDir, 'manifest.json'), manifestJson(manifest))

const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]))
const rel = (f: string) => relative(outDir, f).split('\\').join('/')
// The package's own content hash (@yoda/shared extension-content.ts), for the popup's update check: the same for
// the self-hosted and the store package, and for every Yoda version that leaves the extension as it was.
const contentHash = await extensionContentHash(Object.fromEntries(walk(outDir).map((f) => [rel(f), new Uint8Array(readFileSync(f))])))
writeFileSync(join(outDir, EXTENSION_CONTENT_FILE), `${JSON.stringify({ contentHash })}\n`)
console.log(`content ${contentHash}`)

if (zip) {
  if (target !== 'release') throw new Error('only the release build is zipped')
  // Reproducible: sorted entries, every mtime SOURCE_DATE_EPOCH (or 1980-01-01, the zip epoch).
  const epoch = process.env.SOURCE_DATE_EPOCH ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000) : new Date('1980-01-01T00:00:00Z')
  const files: Zippable = {}
  for (const f of walk(outDir).sort()) files[rel(f)] = [readFileSync(f), { mtime: epoch, level: 9 }]
  const release = join(root, 'release')
  rmSync(release, { recursive: true, force: true })
  mkdirSync(release, { recursive: true })
  writeFileSync(join(release, `yoda-tester-${version}.zip`), zipSync(files))
  console.log(`release/yoda-tester-${version}.zip`)
  // The store package: its own directory, so core (which serves release/) never offers it for download.
  const store = join(root, 'release-store')
  rmSync(store, { recursive: true, force: true })
  mkdirSync(store, { recursive: true })
  files['manifest.json'] = [Buffer.from(manifestJson(storeManifest(manifest))), { mtime: epoch, level: 9 }]
  writeFileSync(join(store, `yoda-tester-${version}-store.zip`), zipSync(files))
  console.log(`release-store/yoda-tester-${version}-store.zip`)
}
console.log(`built ${target} into ${relative(root, outDir)}`)
