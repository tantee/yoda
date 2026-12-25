import { readFileSync } from 'node:fs'
import { DISK_SYSTEM_FOLDERS, DISK_TIME_LIMIT_SECONDS, DiskFacts } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { byRelease, diskScript, dockerMb, parseDisk } from '../src/infra/ssh/disk.js'
import { factCommand } from '../src/infra/ssh/jobs.js'

/** The `disk` fact set (1.127.0). The fixture is the script's own output on Debian 12 with Docker inside. */
const OUT = readFileSync(new URL('./fixtures/disk-debian.txt', import.meta.url), 'utf8')

describe('what fills a disk', () => {
  it('reads folders, Docker, logs, the apt cache and kernels from the real output', () => {
    const f = parseDisk(OUT)
    expect(DiskFacts.safeParse(f).success).toBe(true)
    expect(f).toMatchObject({ asRoot: true, networkMounts: 0 })
    expect(f.filesystems.map((x) => [x.target, x.state])).toEqual([['/', 'ok'], ['/var/lib/docker', 'ok']])
    expect(f.folders).toContainEqual({ path: '/srv/patients/somchai', mb: 120 })
    expect(f.docker).toMatchObject({ state: 'ok', root: '/var/lib/docker', images: { count: 3 }, volumes: { count: 1, mb: 30, unusedMb: 0 } })
    expect(f.docker.imageList.map((x) => [x.name, x.containers])).toEqual([['app:1', 0], ['alpine:3.20', 1], ['busybox:1.36', 0]])
    expect(f.logs).toMatchObject({ state: 'ok', files: { count: 1, mb: 15 }, containers: { count: 1 } })
    expect(f.apt).toEqual({ state: 'ok', cacheMb: 0 })
  })

  it('knows the running and the newest kernel by number, and leaves meta packages out', () => {
    const k = parseDisk(OUT).kernels
    expect(k.list.map((x) => [x.release, x.running, x.newest])).toEqual([
      ['6.1.0-59-cloud-arm64', false, true],
      ['6.1.0-57-cloud-arm64', true, false],
      ['6.1.0-9-cloud-arm64', false, false],
    ])
    expect(k.list[2]!.packages).toEqual(['linux-image-6.1.0-9-cloud-arm64', 'linux-headers-6.1.0-9-cloud-arm64'])
    expect(byRelease('6.8.0-100-generic', '6.8.0-45-generic')).toBeGreaterThan(0)
  })

  it('a folder name with line breaks forges no section, size or exit code', () => {
    const f = parseDisk(OUT)
    expect(f.folders.filter((x) => x.path.includes('99999999'))).toEqual([{ path: '/srv/99999999?99999999999999?@rc 0', mb: 60 }])
    expect(f.kernels.state).toBe('ok')
  })

  it('says so when the time limit came first, and keeps the folders that were finished', () => {
    const cut = OUT.replace('@m /\n99999999999999\t@rc 0\n1015508\t/\n', '@m /\n99999999999999\t@rc 124\n').replace('@rc 0\n@@dockerlist', '@rc 124\n@@dockerlist')
    const f = parseDisk(cut)
    expect(f.filesystems[0]).toMatchObject({ target: '/', state: 'timed_out', measuredMb: null })
    expect(f.folders.some((x) => x.path === '/usr')).toBe(true)
    expect(f.docker.state).toBe('timed_out')
  })

  it('without Docker, dpkg or a journal says none or not supported', () => {
    const f = parseDisk('@@os@@\nID="rocky"\nID_LIKE="rhel centos fedora"\n@@uid@@\n1000\n@@df@@\n/dev/sda1 xfs 1000000 900000 100000 90% /\n@@net@@\n2\n@@running@@\n5.14\n@@logs@@\n99999999999999\t@rc 1\n@@docker@@\nnone\n@@folders@@\n@m /\n99999999999999\t@rc 1\n890000\t/\n@@seconds@@\n3\n@@end@@')
    expect(f).toMatchObject({ asRoot: false, networkMounts: 2, docker: { state: 'none' }, apt: { state: 'not_supported' }, kernels: { state: 'not_supported' }, logs: { journalMb: null } })
  })

  it('reads the sizes Docker prints', () => {
    expect(dockerMb('1.074GB')).toBe(1024.2)
    expect(dockerMb('25.08MB (73%)')).toBe(23.9)
    expect(dockerMb('0B')).toBe(0)
    expect(dockerMb('N/A')).toBe(0)
  })
})

describe('the script', () => {
  it('only reads, at low priority, each long command with a time limit', () => {
    {
      const s = diskScript()
      expect(s).toContain('renice -n 19')
      expect(s).toContain('ionice -c 3')
      expect(s).not.toMatch(/\b(rm|vacuum|purge|clean|truncate|mv|tee|inspect)\b|docker [a-z ]*prune|-delete|-exec\b/)
      expect(s.replace(/2?>\/dev\/null|2>&1|>=/g, '')).not.toMatch(/>\s*[/"$]/)
      for (const m of s.matchAll(/(.{0,60})\b(du -|docker (info|system|ps)|find \/var|find "\$R)/g)) expect(m[1]).toMatch(/timeout -k \d/)
      expect(s).toContain(`l=$((${DISK_TIME_LIMIT_SECONDS} -`)
    }
  })

  it('the server itself keeps every folder below the system ones to itself', () => {
    const { command } = factCommand('disk', 'nopasswd', false)!
    expect(command).toMatch(/^sudo -n \/bin\/sh -c /)
    expect(command).toContain(DISK_SYSTEM_FOLDERS.join(' '))
    expect(command).not.toContain('docker ps')
  })
})
