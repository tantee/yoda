import { describe, expect, it } from 'vitest'
import { publicUrlHint, webhookHint } from '../src/settings/tests.js'

describe('webhookHint', () => {
  it.each([
    ['Wrong response from the webhook: 401 Unauthorized', 'secret_mismatch'],
    ['Wrong response from the webhook: 403 Forbidden', 'secret_mismatch'],
    ['SSL error {error:14090086:SSL routines:ssl3_get_server_certificate:certificate verify failed}', 'cert_untrusted'],
    ['COULD_NOT_CONNECT javax.net.ssl.SSLHandshakeException: PKIX path building failed', 'cert_untrusted'],
    ['Bad Request: bad webhook: An HTTPS URL must be provided for webhook', 'https_required'],
    ['Bad Request: bad webhook: IP address 192.168.1.10 is reserved', 'unreachable'],
    ['Bad Request: bad webhook: Failed to resolve host: Name or service not known', 'unreachable'],
    ['Connection timed out', 'unreachable'],
    ['Connection refused', 'unreachable'],
    ['REQUEST_TIMEOUT ', 'unreachable'],
    ['Wrong response from the webhook: 500 Internal Server Error', null],
    ['', null],
  ])('%s → %s', (message, hint) => {
    expect(webhookHint(message)).toBe(hint)
  })
  it('reads the status our endpoint answered', () => {
    expect(webhookHint('ERROR_STATUS_CODE', 401)).toBe('secret_mismatch')
    expect(webhookHint('ERROR_STATUS_CODE', 403)).toBe('secret_mismatch')
    expect(webhookHint(null, 502)).toBeNull()
  })
})

describe('publicUrlHint', () => {
  it.each([
    ['https://10.20.0.5', 'unreachable'],
    ['https://192.168.1.10:8443', 'unreachable'],
    ['http://[fd00::1]', 'unreachable'],
    ['https://yoda.hospital.local', 'unreachable'],
    ['https://yoda', 'unreachable'],
    ['https://portal.example.org', null],
    ['https://203.0.113.7', null],
    ['not a url', null],
  ])('%s → %s', (url, hint) => {
    expect(publicUrlHint(url)).toBe(hint)
  })
})
