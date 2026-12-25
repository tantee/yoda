import { describe, expect, it } from 'vitest'
import { diskForMaskedAi, diskItems, diskSystemOnly, type DiskFacts } from '../src/index.js'

const facts = (over: Partial<DiskFacts> = {}): DiskFacts => ({
  asRoot: true, seconds: 5, networkMounts: 0,
  filesystems: [
    { target: '/', fstype: 'ext4', sizeMb: 100000, usedMb: 60000, usePercent: 60, state: 'ok', measuredMb: 50000 },
    { target: '/srv/pacs-somchai', fstype: 'xfs', sizeMb: 900000, usedMb: 800000, usePercent: 89, state: 'ok', measuredMb: 800000 },
  ],
  folders: [
    { path: '/', mb: 50000 }, { path: '/var', mb: 40000 }, { path: '/var/lib', mb: 31000 }, { path: '/var/lib/docker', mb: 30000 }, { path: '/var/lib/docker/overlay2', mb: 29000 },
    { path: '/var/log', mb: 6000 }, { path: '/var/log/journal', mb: 4000 }, { path: '/usr', mb: 5000 }, { path: '/usr/lib', mb: 3000 },
    { path: '/srv', mb: 2000 }, { path: '/srv/hosp-x', mb: 1900 }, { path: '/srv/pacs-somchai', mb: 800000 }, { path: '/srv/pacs-somchai/2025', mb: 700000 },
  ],
  docker: { state: 'ok', root: '/var/lib/docker', images: { count: 1, mb: 1, reclaimableMb: 0 }, containers: null, volumes: { count: 1, mb: 9, unusedMb: 0 }, buildCache: null, imageList: [{ id: 'sha256:1', name: 'hosp-x/app:1', mb: 1, containers: 0 }] },
  logs: { state: 'ok', journalMb: 4000, files: { count: 1, mb: 20 }, containers: { count: 1, mb: 3 } },
  apt: { state: 'ok', cacheMb: 5 },
  kernels: { state: 'none', running: 'x', list: [] },
  ...over,
})

describe('what takes the space', () => {
  it('counts nothing twice and adds up to what the file system uses', () => {
    const items = diskItems(facts(), '/')
    expect(items.map((i) => [i.kind, i.path, i.mb])).toEqual([
      ['docker', '/var/lib/docker', 30000],
      ['unread', '/', 10000],
      ['system', '/usr', 5000],
      ['journal', '/var/log/journal', 4000],
      ['rest', '/var', 3000],
      ['rest', '/', 3000],
      ['logs', '/var/log', 2000],
      ['folder', '/srv/hosp-x', 1900],
      ['rest', '/var/lib', 1000],
      ['rest', '/srv', 100],
    ])
    expect(items.reduce((a, i) => a + i.mb, 0)).toBe(60000)
  })

  it('without a total (time limit) shows the finished folders and the rest as not found', () => {
    const f = facts({ folders: [{ path: '/usr', mb: 5000 }] })
    expect(diskItems(f, '/').map((i) => [i.kind, i.mb])).toEqual([['unread', 55000], ['system', 5000]])
  })

  it('only the fixed system folders are named; totals are kept', () => {
    const f = diskSystemOnly(facts())
    expect(JSON.stringify({ ...f, filesystems: [], docker: { ...f.docker, imageList: [] } })).not.toMatch(/somchai|hosp-x/)
    expect(f).toMatchObject({ docker: { volumes: { mb: 9 } }, logs: { files: { count: 1, mb: 20 }, containers: { mb: 3 } } })
  })

  it('the AI on a masked server gets no mount, folder, volume, log or image name', () => {
    expect(JSON.stringify(diskForMaskedAi(facts()))).not.toMatch(/somchai|hosp-x|pacs/)
  })
})
