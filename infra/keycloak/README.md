`yoda-realm.json` is a DEV ONLY realm import: its users (`somchai`, `nurse1`, password `dev`) are throwaway test accounts. Never use it in production.

`themes/yoda` is Yoda's Keycloak theme: `login` (every sign-in page), `account` (the account console's colours,
fonts and logo) and `email` (HTML and plain-text emails), Thai and English; design in
`docs/design/keycloak-theme.md`. The dev compose file mounts `themes/` at `/opt/keycloak/themes` and the dev realm
uses all three (Thai default, English). `start-dev` turns theme caching off, so edits show on reload. The realm
import only runs when the realm does not exist yet: on an older dev container, pick the themes in Realm settings →
Themes, or recreate the container. Installing it on a production Keycloak: `docs/operations.md` §2 "Yoda themes";
the built-in Keycloak gets it configured by core (section 4c).

`themes/yoda-plain` is the same theme without the fun touches (static mark, no starfield, no playful line); the
`yoda` theme also turns them off when Keycloak runs with `YODA_LOGIN_FUN_MODE=false`. See
`docs/design/jedi-touch.md`.
