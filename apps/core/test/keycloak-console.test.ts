import { describe, expect, it } from 'vitest'
import { keycloakConsole } from '../src/keycloak/console.js'

describe('keycloakConsole (Admin → People links)', () => {
  it("guesses the master realm's console on the issuer's Keycloak", () => {
    expect(keycloakConsole({ issuer: 'https://kc.example.org/realms/hospital', setting: null, builtin: null })).toEqual({
      url: 'https://kc.example.org/admin/master/console/',
      realm: 'hospital',
      builtin: false,
      source: 'issuer',
    })
    // A Keycloak under /auth (before 17, or a relative path) keeps it.
    expect(keycloakConsole({ issuer: 'https://sso.example.org/auth/realms/it', setting: null, builtin: null }).url).toBe('https://sso.example.org/auth/admin/master/console/')
  })

  it("prefers the admin's setting (another admin realm or address)", () => {
    expect(keycloakConsole({ issuer: 'https://kc.example.org/realms/hospital', setting: 'https://kc-admin.example.org/admin/hospital/console', builtin: null })).toEqual({
      url: 'https://kc-admin.example.org/admin/hospital/console/',
      realm: 'hospital',
      builtin: false,
      source: 'setting',
    })
  })

  it("uses the built-in Keycloak's master-realm console and the yoda realm", () => {
    const builtin = { active: true, adminConsole: 'https://yoda.example.org/auth/admin/' }
    expect(keycloakConsole({ issuer: 'https://yoda.example.org/auth/realms/yoda', setting: null, builtin })).toEqual({
      url: 'https://yoda.example.org/auth/admin/master/console/',
      realm: 'yoda',
      builtin: true,
      source: 'builtin',
    })
    // Installed but not used for sign-in: the issuer decides.
    expect(keycloakConsole({ issuer: 'https://kc.example.org/realms/h', setting: null, builtin: { ...builtin, active: false } })).toMatchObject({ realm: 'h', builtin: false, source: 'issuer' })
  })

  it('is unknown for an issuer that is not Keycloak and no setting, or no issuer at all', () => {
    expect(keycloakConsole({ issuer: 'https://login.example.org/oidc', setting: null, builtin: null })).toEqual({ url: null, realm: null, builtin: false, source: null })
    expect(keycloakConsole({ issuer: undefined, setting: 'https://kc.example.org/admin/master/console/', builtin: null }).url).toBeNull()
  })
})
