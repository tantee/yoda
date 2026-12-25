import { execFileSync, spawnSync } from 'node:child_process'
import { setupScriptCommands } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The short Add server commands exactly as the page shows them, against the wget and curl of real systems, in throwaway
 * local containers (security review of #286, M1). BusyBox wget may check no certificate, so its form must stop before it
 * asks; GNU wget must not follow a redirect. Runs only with YODA_SSHD_TEST=1 and docker.
 */
const enabled = process.env.YODA_SSHD_TEST === '1'
const SERVER = `yoda-short-command-test-${process.pid}`
const GNU = `${SERVER}-gnu`
const TOKEN = 'Ab-_'.repeat(8)
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe' })

/** The page's command for root, against the test server: port 80 answers the script, 81 redirects to it. */
const command = (way: 'curl' | 'wget', port: 80 | 81) => setupScriptCommands(`https://yoda.example.org/api/s/${TOKEN}`, true)[way].replace('https://yoda.example.org', `http://127.0.0.1:${port}`)
const inside = (args: string[], cmd: string) => {
  const r = spawnSync('docker', [...args, 'sh', '-c', cmd], { encoding: 'utf8', timeout: 60_000 })
  return { out: r.stdout, err: r.stderr }
}
const oneShot = (image: string) => ['run', '--rm', '--network', `container:${SERVER}`, image]

describe.skipIf(!enabled)('the short Add server command on real systems', () => {
  beforeAll(() => {
    docker('run', '-d', '--name', SERVER, 'busybox:1.36', 'sh', '-c', `mkdir -p /w/api/s; echo 'echo RAN' > /w/api/s/${TOKEN}; httpd -p 80 -h /w
printf 'HTTP/1.0 302 Found\\r\\nLocation: http://127.0.0.1/api/s/${TOKEN}\\r\\nContent-Length: 0\\r\\n\\r\\n' > /r
while :; do nc -l -p 81 < /r; done`)
    docker('run', '-d', '--name', GNU, '--network', `container:${SERVER}`, 'debian:12-slim', 'sleep', '600')
    docker('exec', GNU, 'sh', '-c', 'apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y --no-install-recommends wget curl >/dev/null 2>&1')
  }, 180_000)
  afterAll(() => {
    spawnSync('docker', ['rm', '-f', GNU, SERVER])
  })

  it.each(['busybox:1.36', 'alpine:3.20'])('BusyBox wget (%s) stops at the option and runs nothing', (image) => {
    const r = inside(oneShot(image), command('wget', 80))
    expect(r.out).toBe('')
    expect(r.err).toMatch(/max-redirect/)
    // The same wget does fetch and run it without the option: what stops it is the option.
    expect(inside(oneShot(image), command('wget', 80).replace('--max-redirect=0 ', '')).out).toBe('RAN\n')
  }, 60_000)

  it('GNU wget and curl run the script and do not follow a redirect', () => {
    const gnu = ['exec', GNU]
    for (const way of ['wget', 'curl'] as const) {
      expect(inside(gnu, command(way, 80)).out, way).toBe('RAN\n')
      expect(inside(gnu, command(way, 81)).out, way).toBe('')
    }
    expect(inside(gnu, command('wget', 81).replace('--max-redirect=0 ', '')).out).toBe('RAN\n')
  }, 60_000)
})
