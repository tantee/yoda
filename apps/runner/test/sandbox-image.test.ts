import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ensureImage, explainEngineError, firstError } from '../src/sandbox-image.js'
import { tempDir } from './helpers.js'

describe('the check image (1.80.0)', () => {
  const tmp = tempDir()
  afterAll(() => tmp.remove())

  /** A stand-in docker: the image is missing; a pull fails on the credential helper unless DOCKER_CONFIG is the runner's own. */
  function engine(behaviour: 'creds' | 'ok' | 'present' | 'denied') {
    const bin = join(tmp.dir, `bin-${behaviour}`)
    mkdirSync(bin, { recursive: true })
    const calls = join(bin, 'calls')
    writeFileSync(
      join(bin, 'docker'),
      `#!/bin/sh
echo "$* DOCKER_CONFIG=\${DOCKER_CONFIG:-}" >> "${calls}"
if [ -n "\${DOCKER_CONFIG:-}" ]; then cat "$DOCKER_CONFIG/config.json" >> "${calls}"; echo >> "${calls}"; fi
case "$1" in
  image) [ "${behaviour}" = present ] && { echo sha256:1; exit 0; }; echo "Error: No such image" >&2; exit 1 ;;
  pull)
    case "${behaviour}" in
      ok) exit 0 ;;
      denied) echo "Error response from daemon: pull access denied for x, repository does not exist" >&2; exit 1 ;;
      creds) case "\${DOCKER_CONFIG:-}" in *yoda-runner-docker-*) exit 0 ;; esac
        echo 'error getting credentials - err: exec: "docker-credential-osxkeychain": executable file not found in $PATH, out: \`\`' >&2; exit 1 ;;
    esac ;;
esac
`,
    )
    chmodSync(join(bin, 'docker'), 0o755)
    // The owner's docker config: a credential store whose helper is missing, and a context (OrbStack).
    const home = join(tmp.dir, `home-${behaviour}`)
    mkdirSync(join(home, '.docker', 'contexts'), { recursive: true })
    writeFileSync(join(home, '.docker', 'config.json'), JSON.stringify({ credsStore: 'osxkeychain', currentContext: 'orbstack', auths: { 'registry.example': { auth: 'c2VjcmV0' } } }))
    return { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home }, calls }
  }

  it('pulls again without credentials when the credential helper fails, keeping the engine\'s context', async () => {
    const e = engine('creds')
    const r = await ensureImage('docker', 'eclipse-temurin:21-jdk@sha256:a23d', e.env)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.pulled).toBe(true)
    expect(r.env.DOCKER_CONFIG).toMatch(/yoda-runner-docker-/)
    const calls = readFileSync(e.calls, 'utf8')
    // The runner's config names the context only: no credential store, no saved logins.
    expect(calls).toContain('{"currentContext":"orbstack"}')
    expect(calls).not.toContain('osxkeychain"}')
    expect(calls).not.toContain('c2VjcmV0')
    await r.cleanup()
  })

  it('uses an image that is already here, pulls one that is not, and says why a pull failed', async () => {
    expect(await ensureImage('docker', 'img', engine('present').env)).toMatchObject({ ok: true, pulled: false })
    expect(await ensureImage('docker', 'img', engine('ok').env)).toMatchObject({ ok: true, pulled: true, env: {} })
    const denied = await ensureImage('docker', 'registry.example/private:1', engine('denied').env)
    expect(denied).toEqual({ ok: false, why: 'docker could not pull registry.example/private:1: the registry has no such image (registry.example/private:1), or it needs a login' })
    expect(await ensureImage('docker', 'img', { PATH: '/nonexistent' })).toMatchObject({ ok: false, why: expect.stringContaining("is it on the runner's PATH") })
  })

  it('explains the engine\'s failures', () => {
    expect(explainEngineError('error getting credentials - err: exec: "docker-credential-desktop": executable file not found', 'img')).toContain('docker-credential-desktop')
    expect(explainEngineError('Cannot connect to the Docker daemon at unix:///var/run/docker.sock', 'img')).toContain('not running')
    expect(explainEngineError('something else', 'img')).toBeNull()
  })

  it('masks credentials in an engine\'s error line, in every form (security review L8)', () => {
    const line = firstError('Error response from daemon: Get "https://bob:hunter2@registry.example/v2/": unauthorized; Authorization: Basic Ym9iOmh1bnRlcjI= token=abc123 password=p')
    expect(line).not.toMatch(/hunter2|Ym9iOmh1bnRlcjI|abc123|password=p/)
    expect(line).toContain('https://…@registry.example')
    expect(firstError('failed: Bearer eyJhbGciOiJIUzI1NiJ9.x.y')).not.toContain('eyJhbGci')
  })
})
