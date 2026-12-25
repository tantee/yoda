import { describe, expect, it } from 'vitest'
import { HIDDEN_LINE, LookReader, PatientNumberForm, lookText, digitsOnlyForm, hidePersonal, lowerLookMode, maskLook, personalData, personalInOutput } from '../src/index.js'

describe('maskLook (the second layer)', () => {
  it('hides lines that name or look like a secret, and the line after a bare name', () => {
    expect(maskLook('a\npassword = hunter2\nb').text).toBe(`a\n${HIDDEN_LINE}\nb`)
    expect(maskLook('POSTGRES_PASSWORD:\n  hunter2\nnext').text).not.toContain('hunter2')
    expect(maskLook('api_key: |\n\n  abcdef\nnext')).toMatchObject({ text: expect.stringContaining('next') })
    expect(maskLook('api_key: |\n\n  abcdef\nnext').text).not.toContain('abcdef')
  })
  it('hides a whole key, also one that was cut off', () => {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz\naC1rZXk=\n-----END OPENSSH PRIVATE KEY-----' // gitleaks:allow (not a key)
    expect(maskLook(`x\n${key}\ny`).text).toBe(`x\n${HIDDEN_LINE}\ny`)
    expect(maskLook(`x\n${key.slice(0, 50)}`).text).toBe(`x\n${HIDDEN_LINE}`)
  })
  it('takes out characters that hide text before it looks, so they cannot split a word', () => {
    expect(maskLook('pass\u200bword=hunter2').text).toBe(HIDDEN_LINE)
    expect(maskLook('\u001b[31mred\u001b[0m \u202eabc\ttab').text).toBe('red abc\ttab')
  })
  it('drops the partial last line of a cut output', () => {
    expect(maskLook('one\ntwo\nPASSWO', true).text).toBe('one\ntwo')
    expect(maskLook('onelongline', true).text).toBe('')
  })
})

describe('personalData', () => {
  it('finds a Thai ID with a valid check digit, written either way, and nothing else of 13 digits', () => {
    expect(personalData('id 1101700230708 seen')).toBe('thai_id')
    expect(personalData('1-1017-00230-70-8')).toBe('thai_id')
    expect(personalData('id 1101700230709 seen')).toBeNull()
    expect(personalData('x11017002307081')).toBeNull()
  })
  it('takes only the two ways a Thai ID is written: 13 digits in a row, or as on the card with one kind of separator', () => {
    for (const t of ['1101700230708', '1-1017-00230-70-8', '1 1017 00230 70 8', 'id:1-1017-00230-70-8,']) expect(personalData(t), t).toBe('thai_id')
    for (const t of ['1101 7002 3070 8', '1-1017 00230-70 8', '1-1-0-1-7-0-0-2-3-0-7-0-8', '110170 0230708', '11-1017-00230-70-8', '1-1017-00230-70-81', '1101700230708\t'.replace('08', '0 8')]) expect(personalData(t), t).toBeNull()
  })
  it('does not join the numbers of columns that stand side by side', () => {
    // Rows as `df -Pi` prints them. The first is from a real server.
    expect(personalData('/dev/sda1      6553600 100003 6453597    2% /')).toBeNull()
    for (const total of [3276800, 6553600, 4194304]) for (let used = 100_000; used < 102_000; used++) expect(personalData(`/dev/sda1      ${total} ${used} ${total - used}    2% /`)).toBeNull()
    // `ls -l` with full dates: size and date stand side by side.
    const list = Array.from({ length: 5000 }, (_, i) => `-rw-r--r-- 1 root root ${10_000 + i * 17} 2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')} 15:54:35.000000000 +0000 file-${i}.conf`)
    expect(personalData(list.join('\n'))).toBeNull()
  })
  it('does not take a time in milliseconds for one', () => {
    for (let i = 0, now = Date.now(); i < 2000; i++) expect(personalData(`t=${now + i} ok`)).toBeNull()
  })
  it('finds a patient number in the form an admin set', () => {
    expect(personalData('GET /patient/HN123456', 'HN######')).toBe('patient_number')
    expect(personalData('GET /patient/hn123456/x', 'HN######')).toBe('patient_number')
    expect(personalData('HN12345', 'HN######')).toBeNull()
    expect(personalData('HN1234567', 'HN######')).toBeNull()
    expect(personalData('12-34-5678', '##-##-####')).toBe('patient_number')
    expect(personalData('HN123456')).toBeNull()
    expect(PatientNumberForm.safeParse('HN.*').success).toBe(false)
    expect(PatientNumberForm.safeParse('').success).toBe(true)
  })

  const N = '#######'
  // As the readers print them; every number column holds one of seven digits.
  const PRINTED: [string, string][] = [
    ['disks', 'Local file systems (size, used and free in MB):\nFilesystem     Type 1048576-blocks    Used Available Capacity Mounted on\n/dev/sda1      ext4        6553600 1000030   5453597      16% /\n\nFiles they can still hold:\nFilesystem      Inodes   IUsed   IFree IUse% Mounted on\n/dev/sda1      6553600 1000030 5553570   16% /\n/dev/sdb1            -       -       -     - /boot/efi\n'],
    ['folders /var 2', `Folder sizes in MB, on this file system only. A folder includes the ones below it.\n1234567\t/var\n1234567\t[name hidden]\n1234567\t/var/lib/docker/overlay2/1234567${'ab1'.repeat(19)}\n(1234567 smaller ones not listed)\n(1234567 folders of apps, homes and data disks counted in their parents, names not shown)\n`],
    ['files /', 'The largest files (over 1 MB) on this file system: MB, last changed, owner, path.\n1234567\t2026-12-25\troot\t/var/log/big.log\n(1234567 more not listed)\n(1234567 files, 1234567 MB of apps, homes and data disks, names not shown)\n'],
    ['docker sizes', 'TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE\nImages          1234567   8         18.4GB    11.17GB (60%)\nLocal Volumes   1234567   1234567   1234567B  629.9MB (10%)\nBuild Cache     1234567   0         0B        0B\n'],
    ['processes cpu', '    PID USER                     %CPU %MEM   RSS     ELAPSED COMMAND\n1234567 root                      0.0  0.0 1234567 12-10:20:30 java\n'],
  ]
  it('does not hold a digits-only form against the number columns of Yoda\'s own readers', () => {
    for (const [reader, out] of PRINTED) {
      expect(personalInOutput(out, N, reader), reader).toBeNull()
      // A command that prints the very same, and any other reader's text: held against it.
      expect(personalInOutput(out, N, null), reader).toBe('patient_number')
      expect(personalInOutput(out, N, 'service app.service 50'), reader).toBe('patient_number')
      // The Thai ID counts everywhere, also in a number column.
      expect(personalInOutput(out.replace('1234567', '1101700230708').replace('6553600', '1101700230708'), N, reader), reader).toBe('thai_id')
    }
    expect(personalInOutput(PRINTED[0]![1], '####-##-##', 'disks')).toBeNull()
    expect(personalInOutput(PRINTED[2]![1], '####-##-##', 'files /')).toBeNull()
  })
  it('holds it against names and paths there, and a line that is not as the reader prints it', () => {
    for (const [reader, line] of [
      ['disks', '/dev/sda1      ext4        500 100   400      16% /srv/7654321'], ['disks', '/srv/7654321      ext4        500 100   400      16% /'], ['disks', 'df: 7654321 not found'],
      ['folders /srv 2', '12\t/srv/7654321'], ['folders /srv 2', '12\t/srv/scan 7654321/x'], ['files /srv', '12\t2026-12-25\troot\t/srv/7654321.pdf'], ['files /srv', '12\t2026-12-25\t7654321\t/srv/a'],
      ['docker sizes', 'Images 7654321 what'], ['processes cpu', '12 root 0.0 0.0 12 00:01 job-7654321'], ['processes cpu', '12 7654321 0.0 0.0 12 00:01 job'],
    ] as const) expect(personalInOutput(line, N, reader), line).toBe('patient_number')
  })
  it('holds a form with letters against everything, as before', () => {
    expect([N, '##-####', '### ###'].map(digitsOnlyForm)).toEqual([true, true, true])
    expect(['', 'HN######', 'ผป#####'].map(digitsOnlyForm)).toEqual([false, false, false])
    expect(personalInOutput('12\t/srv/HN123456', 'HN######', 'folders /srv 2')).toBe('patient_number')
    for (const [reader, out] of PRINTED) expect(personalInOutput(out, 'HN######', reader)).toBeNull()
  })
  it('of what the AI wrote, hides only the number for a digits-only form, and the whole text otherwise', () => {
    expect(hidePersonal('6553600 inodes, 16% used', N)).toBe('[hidden] inodes, 16% used')
    expect(hidePersonal('seen HN123456 twice', 'HN######')).toBe('[hidden]')
    expect(hidePersonal('Somchai 1101700230708', N)).toBe('[hidden]')
    expect(hidePersonal('16% used', N)).toBe('16% used')
  })
})

describe('readers and modes', () => {
  it('takes only defined readers and arguments: no wildcard, no relative path, no kernel folders, no unknown field', () => {
    for (const bad of [
      { reader: 'folders', path: '../etc' }, { reader: 'folders', path: '/var/../etc' }, { reader: 'folders', path: '/proc/1' }, { reader: 'files', path: '/sys' }, { reader: 'folders', path: '/var/$(id)' },
      { reader: 'folders', path: '/var', depth: 9 }, { reader: 'service', unit: '*.service' }, { reader: 'service', unit: '-x' }, { reader: 'container', id: 'web' }, { reader: 'container_log', id: 'abcdefabcdef', lines: 9999 }, { reader: 'disks', extra: 1 }, { reader: 'cat', path: '/etc/shadow' },
    ]) expect(LookReader.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    expect(lookText(LookReader.parse({ reader: 'folders', path: '/var' }))).toBe('folders /var 2')
  })
  it('the lower of two switches counts', () => {
    expect(lowerLookMode('commands', 'readers')).toBe('readers')
    expect(lowerLookMode('off', 'commands')).toBe('off')
  })
})
