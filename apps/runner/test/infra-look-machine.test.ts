import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { shQuote } from '../src/infra/ssh/exec.js'
import { trySandbox } from '../src/infra/ssh/look.js'
import { readerBody } from '../src/infra/ssh/look-readers.js'
import { cleanupScript, commandProperties, commandScript, readCommandOutput, readerScript, unitName } from '../src/infra/ssh/look-sandbox.js'

/**
 * 1.127.0: the looking sandbox on a whole machine. Containers have fewer mounts than a server (/dev/hugepages was missing),
 * so CI runs this on its own throwaway VM, with sudo. Never on a machine someone uses: YODA_LOOK_MACHINE=1 in CI only.
 */
const enabled = process.env.YODA_LOOK_MACHINE === '1' && process.env.GITHUB_ACTIONS === 'true'

describe.skipIf(!enabled)('the looking sandbox on this machine', { timeout: 120_000 }, () => {
  const root = (script: string, o: { stdin?: string } = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      const p = spawn('sudo', ['-n', '/bin/sh', '-c', script], { stdio: 'pipe' })
      let stdout = ''
      let stderr = ''
      p.stdout.setEncoding('utf8').on('data', (c: string) => void (stdout += c))
      p.stderr.setEncoding('utf8').on('data', (c: string) => void (stderr += c))
      p.stdin.on('error', () => undefined)
      p.stdin.end(o.stdin ?? '')
      p.on('close', (code) => resolve({ code: code ?? 255, stdout, stderr, timedOut: false }))
    })

  it('passes its check, runs a command that sees nothing of the machine, and the readers read', async () => {
    const id = randomUUID()
    const canary = `canary${randomBytes(6).toString('hex')}`
    try {
      const sandbox = await trySandbox(root, id)
      const mounts = sandbox.state === 'ok' ? '' : (await root(`systemd-run --quiet --pipe --wait --collect ${commandProperties(id).map((p) => `-p ${shQuote(p)}`).join(' ')} -- /bin/cat /proc/self/mountinfo 2>&1`)).stdout
      expect(sandbox.failed, mounts).toEqual([])
      expect(sandbox.state).toBe('ok')
      await root(`mkdir -p /etc/yoda-look-test && printf 'colour = green\\npassword = ${canary}\\n' >/etc/yoda-look-test/a.conf && echo ${canary} >/tmp/yoda-look-canary && echo ${canary} >/dev/shm/yoda-look-canary && chmod 644 /dev/shm/yoda-look-canary && mkdir -p /usr/lib/cgi-bin && echo ${canary} >/usr/lib/cgi-bin/yoda-look-canary`)
      const nonce = randomBytes(16).toString('hex')
      const out = await root(commandScript(id, unitName(id, 1), nonce), { stdin: 'ls /home /tmp /srv /opt /mnt /run; cat /etc/yoda-look-test/a.conf /tmp/yoda-look-canary /dev/shm/* /usr/lib/cgi-bin/*; ls -A /dev/shm | wc -l; cat /proc/[0-9]*/cmdline | tr "\\0" " "; ls /etc | head -n 3; echo end' })
      const read = readCommandOutput(out.stdout, nonce)
      expect(read).toMatchObject({ ok: true, output: expect.stringMatching(/end\n$/) })
      expect(out.stdout).not.toContain(canary)
      const names = { appLogs: false, names: false }
      const disks = await root(readerScript(unitName(id, 2), readerBody({ reader: 'disks' }, names)))
      expect(disks.stdout).toMatch(/\d+% +\/\n/)
      const folders = await root(readerScript(unitName(id, 3), readerBody({ reader: 'folders', path: '/etc', depth: 1 }, names)))
      expect(folders).toMatchObject({ code: 0, stdout: expect.stringMatching(/\/etc\n/) })
      const services = await root(readerScript(unitName(id, 4), readerBody({ reader: 'services' }, names)))
      expect(services.stdout).toMatch(/Running:[\s\S]+\.service/)
    } finally {
      await root(cleanupScript(id))
      await root('rm -rf /etc/yoda-look-test /tmp/yoda-look-canary /dev/shm/yoda-look-canary /usr/lib/cgi-bin/yoda-look-canary')
    }
  })
})
