import { describe, expect, it } from 'vitest'
import { HIDDEN_LINE, LookReader, PatientNumberForm, lookText, lowerLookMode, maskLook, personalData } from '../src/index.js'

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
