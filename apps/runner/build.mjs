// Bundles the runner CLI.
//
//   node build.mjs               dist/cli.js: third-party deps stay external (installed with the package, as in the
//                                runner image); @yoda/shared ships TypeScript source, so it is inlined.
//   node build.mjs --standalone  dist/yoda-runner.mjs: everything inlined, one file that needs only Node 22+ (the
//                                release asset install-runner.sh installs).
//   OFFICE_IMAGE=<image>@sha256:…  the default office sandbox image (src/office-image.ts; the release sets it).
//   --outdir <dir>               another directory than dist (test/bundle.test.ts builds into a temp directory).
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const standalone = process.argv.includes('--standalone')
const outAt = process.argv.indexOf('--outdir')
const outdir = outAt > 0 && process.argv[outAt + 1] ? process.argv[outAt + 1] : 'dist'
// OFFICE_IMAGE (the release workflow): the office sandbox image it built, by digest (src/office-image.ts).
const officeImage = process.env.OFFICE_IMAGE || ''
if (officeImage && !/^[a-z0-9][a-z0-9.-]*(:[0-9]+)?(\/[a-z0-9._-]+)*\/office@sha256:[0-9a-f]{64}$/.test(officeImage)) {
  throw new Error(`OFFICE_IMAGE is not <registry>/…/office@sha256:<digest>: ${officeImage}`)
}
const external = standalone ? [] : Object.keys(pkg.dependencies).filter((d) => d !== '@yoda/shared')

await build({
  entryPoints: { [standalone ? 'yoda-runner' : 'cli']: 'src/cli.ts' },
  outdir,
  outExtension: standalone ? { '.js': '.mjs' } : undefined,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: !standalone,
  minify: false,
  legalComments: standalone ? 'eof' : 'none',
  // Some bundled CommonJS dependencies call require(): give the ES module one.
  banner: {
    js: standalone
      ? "#!/usr/bin/env node\nimport { createRequire as __yodaCreateRequire } from 'node:module';\nconst require = __yodaCreateRequire(import.meta.url);"
      : '#!/usr/bin/env node',
  },
  // RUNNER_VERSION: a release dry run stamps its placeholder version (0.0.0-dryrun.<n>).
  define: { __RUNNER_VERSION__: JSON.stringify(process.env.RUNNER_VERSION || pkg.version), __OFFICE_IMAGE__: JSON.stringify(officeImage) },
  external,
})
