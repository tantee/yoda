import { adminConsoleBase, defaultAdminConsole, type KeycloakConsole } from '@yoda/shared'
import { keycloakFromIssuer } from '../routes/public-config.js'
import { REALM } from './admin.js'

/**
 * The Keycloak admin console Admin → People links to (add a user, edit one), and the realm Yoda signs in with.
 *
 * - The realm: `yoda` with the built-in Keycloak, otherwise the issuer's (`<url>/realms/<realm>`).
 * - The console, first found: the admin's `oidc.adminConsoleUrl`; the built-in Keycloak's
 *   (`<public origin>/auth/admin/master/console/`, where its master-realm admins sign in); the issuer's Keycloak with
 *   the master realm. An issuer that is not Keycloak's form and no setting: unknown (null), and the page says so.
 *
 * Nothing secret: the URL is where an admin's own browser goes, and Keycloak asks them to sign in there.
 */
export function keycloakConsole(opts: {
  issuer: string | undefined
  setting: string | null | undefined
  builtin: { active: boolean; adminConsole: string | null } | null | undefined
}): KeycloakConsole {
  const builtin = !!opts.builtin?.active
  const realm = builtin ? REALM : (keycloakFromIssuer(opts.issuer)?.realm ?? null)
  const fromSetting = adminConsoleBase(opts.setting)
  if (!realm) return { url: null, realm: null, builtin, source: null }
  if (fromSetting) return { url: fromSetting, realm, builtin, source: 'setting' }
  if (builtin && opts.builtin?.adminConsole) {
    // `<public origin>/auth/admin/`: the console of the master realm, where yoda-admin and its successors sign in.
    return { url: defaultAdminConsole(opts.builtin.adminConsole.replace(/\/admin\/*$/, '')), realm, builtin, source: 'builtin' }
  }
  const kc = keycloakFromIssuer(opts.issuer)
  return kc ? { url: defaultAdminConsole(kc.url), realm, builtin, source: 'issuer' } : { url: null, realm, builtin, source: null }
}
