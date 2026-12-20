import { z } from 'zod'

export const Me = z.object({
  id: z.string().uuid(),
  username: z.string(),
  displayName: z.string(),
  email: z.string().nullable(),
  isStaff: z.boolean(),
  isAdmin: z.boolean(),
})
export type Me = z.infer<typeof Me>

export const Person = Me.extend({
  skills: z.array(z.string()),
  staffOverride: z.boolean().nullable(),
  /** A department infra operator (1.101.0): manages server credentials and host keys. Absent from older cores. */
  isInfraOperator: z.boolean().optional(),
  /** The Keycloak user id (the token's `sub`, stored at sign-in); only admins get it (the console links). */
  keycloakId: z.string().optional(),
  /**
   * Signed in to Yoda at least once. False for a person an admin added with a Yoda record before their first sign-in
   * (Admin → People → เพิ่มบุคลากร, 1.105.0).
   */
  signedIn: z.boolean().default(true),
})
export type Person = z.infer<typeof Person>

export const PersonPatch = z.object({
  skills: z.array(z.string().min(1)).optional(),
  staffOverride: z.boolean().nullable().optional(),
  isAdmin: z.boolean().optional(),
  /** 1.101.0: set or clear the infra operator flag (admins only). */
  isInfraOperator: z.boolean().optional(),
})
export type PersonPatch = z.infer<typeof PersonPatch>

/**
 * Where an admin manages accounts: the Keycloak admin console (GET /admin/keycloak/console; Admin → People links
 * there to add and edit users). `url` is `<Keycloak>/admin/<admin realm>/console/`, null when Yoda cannot tell
 * (an issuer that is not Keycloak's form and no `oidc.adminConsoleUrl`). `realm` is the realm Yoda signs in with.
 */
export const KeycloakConsole = z.object({
  url: z.string().nullable(),
  realm: z.string().nullable(),
  /** Sign-in uses the built-in Keycloak (its console opens from the local network; master realm, `yoda-admin`). */
  builtin: z.boolean(),
  /** Where `url` came from: the admin's setting, the built-in Keycloak, or Yoda's guess from the issuer. */
  source: z.enum(['setting', 'builtin', 'issuer']).nullable(),
})
export type KeycloakConsole = z.infer<typeof KeycloakConsole>

/** `<Keycloak>/admin/<admin realm>/console/`, the form `oidc.adminConsoleUrl` takes (a `#...` route is dropped). */
export const ADMIN_CONSOLE_RE = /^(https?:\/\/[^?#]+?)\/admin\/([^/?#]+)\/console\/*(?:#.*)?$/

/** The console URL in its one form (ending in `/console/`), or null when it is not one. */
export function adminConsoleBase(url: string | null | undefined): string | null {
  const m = url ? ADMIN_CONSOLE_RE.exec(url.trim()) : null
  return m ? `${m[1]}/admin/${m[2]}/console/` : null
}

/** The console's default for a Keycloak at `kcUrl` (`https://kc.example.org` or `.../auth`): the master realm. */
export const defaultAdminConsole = (kcUrl: string) => `${kcUrl.replace(/\/+$/, '')}/admin/master/console/`

/** A Keycloak user id as the console routes take it (a UUID, or a federation id such as `f:<provider>:<name>`). */
const KEYCLOAK_ID_RE = /^[A-Za-z0-9._:@-]{1,255}$/

/** The console's "Add user" page for Yoda's realm, or null when the console is unknown. */
export function keycloakAddUserUrl(c: KeycloakConsole | null | undefined): string | null {
  return c?.url && c.realm ? `${c.url}#/${encodeURIComponent(c.realm)}/users/add-user` : null
}

/**
 * The console page of one user (`#/<realm>/users/<id>/settings`) from the Keycloak id Yoda stored at sign-in (the
 * token's `sub`); without a usable id, the realm's user list (search there by username). Null: console unknown.
 */
export function keycloakUserUrl(c: KeycloakConsole | null | undefined, keycloakId: string | null | undefined): string | null {
  if (!c?.url || !c.realm) return null
  const realm = encodeURIComponent(c.realm)
  return keycloakId && KEYCLOAK_ID_RE.test(keycloakId)
    ? `${c.url}#/${realm}/users/${encodeURIComponent(keycloakId)}/settings`
    : `${c.url}#/${realm}/users`
}
