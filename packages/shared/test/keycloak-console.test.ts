import { describe, expect, it } from 'vitest'
import { adminConsoleBase, keycloakAddUserUrl, keycloakUserUrl, SETTINGS, type KeycloakConsole } from '../src/index.js'

const c: KeycloakConsole = { url: 'https://kc.example.org/admin/master/console/', realm: 'โรงพยาบาล', builtin: false, source: 'issuer' }
const realm = encodeURIComponent('โรงพยาบาล')

describe('Keycloak console links', () => {
  it('normalises the console URL and refuses anything else', () => {
    expect(adminConsoleBase('https://kc.example.org/admin/master/console')).toBe('https://kc.example.org/admin/master/console/')
    expect(adminConsoleBase('https://kc.example.org/auth/admin/it/console/#/it/users')).toBe('https://kc.example.org/auth/admin/it/console/')
    expect(adminConsoleBase('https://kc.example.org/realms/it')).toBeNull()
    expect(adminConsoleBase('javascript:alert(1)//admin/x/console/')).toBeNull()
    expect(adminConsoleBase(null)).toBeNull()
  })

  it("links to Add user in Yoda's realm", () => {
    expect(keycloakAddUserUrl(c)).toBe(`https://kc.example.org/admin/master/console/#/${realm}/users/add-user`)
    expect(keycloakAddUserUrl({ ...c, url: null })).toBeNull()
    expect(keycloakAddUserUrl(null)).toBeNull()
  })

  it("links to a user's settings by Keycloak id, else to the user list", () => {
    const id = '6f1c2d3e-0000-4000-8000-0123456789ab'
    expect(keycloakUserUrl(c, id)).toBe(`https://kc.example.org/admin/master/console/#/${realm}/users/${id}/settings`)
    expect(keycloakUserUrl(c, 'f:ldap-1:nurse1')).toBe(`https://kc.example.org/admin/master/console/#/${realm}/users/f%3Aldap-1%3Anurse1/settings`)
    expect(keycloakUserUrl(c, undefined)).toBe(`https://kc.example.org/admin/master/console/#/${realm}/users`)
    expect(keycloakUserUrl(c, '../../x y')).toBe(`https://kc.example.org/admin/master/console/#/${realm}/users`)
    expect(keycloakUserUrl({ ...c, realm: null }, id)).toBeNull()
  })

  it('the setting takes only a console URL', () => {
    const schema = SETTINGS['oidc.adminConsoleUrl'].schema
    expect(schema.safeParse('https://kc.example.org/admin/master/console/').success).toBe(true)
    expect(schema.safeParse('https://kc.example.org/').success).toBe(false)
  })
})
