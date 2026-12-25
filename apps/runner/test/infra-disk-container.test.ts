import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { diskScript, parseDisk } from '../src/infra/ssh/disk.js'

/**
 * The `disk` script in a throwaway Debian container (no network, no Docker inside: that part has a fixture made from a
 * real one). Runs only with YODA_SSHD_TEST=1 and docker.
 */
const enabled = process.env.YODA_SSHD_TEST === '1'
const NAME = `yoda-disk-test-${process.pid}`
const sh = (script: string) => execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

describe.skipIf(!enabled)('the disk script on Debian', () => {
  beforeAll(() => {
    execFileSync('docker', ['run', '-d', '--name', NAME, '--network', 'none', 'debian:12-slim', 'sleep', '600'], { stdio: 'pipe' })
    sh(`mkdir -p /srv/somchai/scans /var/log/app
dd if=/dev/zero of=/srv/somchai/scans/f bs=1M count=70 2>/dev/null
dd if=/dev/zero of=/var/log/app/somchai.log bs=1M count=12 2>/dev/null
D=$(printf '/srv/a\\n@@end@@\\n999999999\\t/etc'); mkdir -p "$D"; dd if=/dev/zero of="$D/f" bs=1M count=55 2>/dev/null`)
  }, 120_000)
  afterAll(() => {
    execFileSync('docker', ['rm', '-f', '-v', NAME], { stdio: 'pipe' })
  })

  it('on a system without the GNU tools says so instead of showing nothing', () => {
    const out = execFileSync('docker', ['run', '--rm', '-i', '--network', 'none', 'alpine:3.20', 'sh'], { input: diskScript(), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    expect(parseDisk(out)).toMatchObject({ filesystems: [], folders: [], logs: { state: 'failed' }, apt: { state: 'not_supported' }, kernels: { state: 'not_supported' } })
  }, 60_000)

  it('no name below the system folders leaves the server', () => {
    const out = sh(diskScript())
    expect(out).not.toMatch(/somchai|scans/)
    const f = parseDisk(out)
    expect(f.folders.map((x) => x.path)).toContain('/srv')
    expect(f.logs.files).toMatchObject({ count: 1, mb: 12 })
    // A folder named to look like the script's own output forges nothing.
    expect(out.match(/^@@end@@$/gm)).toHaveLength(1)
    expect(f).toMatchObject({ asRoot: true, docker: { state: 'none' }, kernels: { state: 'none' }, logs: { state: 'ok' } })
    expect(f.folders.find((x) => x.path === '/etc')).toBeUndefined()
  }, 60_000)
})
