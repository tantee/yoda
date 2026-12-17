// A stand-in for Active Directory's bind names, for .github/scripts/keycloak-ldap-e2e.sh only (never a real
// directory): AD accepts a simple bind as the account's DN, its user principal name (yoda-bind@example.org) or its
// down-level logon name (EXAMPLE\yoda-bind); OpenLDAP only the DN. This TCP proxy sits in front of the throwaway
// OpenLDAP and rewrites the name of each simple BindRequest found in BIND_NAMES (name=DN pairs, ";"-separated, names
// matched case-insensitively) to its DN; every other byte passes through as it is. Plain LDAP only (no StartTLS).
import net from 'node:net'

const [upHost, upPort] = (process.env.UPSTREAM ?? 'ldap.test:389').split(':')
const names = new Map(
  (process.env.BIND_NAMES ?? '')
    .split(';')
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=')
      return [p.slice(0, i).toLowerCase(), p.slice(i + 1)]
    }),
)

/** One BER element at `at`: its tag, where its content starts, and where it ends; null when incomplete. */
function tlv(buf, at) {
  if (buf.length < at + 2) return null
  const tag = buf[at]
  let len = buf[at + 1]
  let start = at + 2
  if (len & 0x80) {
    const n = len & 0x7f
    if (buf.length < start + n) return null
    len = 0
    for (let i = 0; i < n; i++) len = len * 256 + buf[start + i]
    start += n
  }
  if (buf.length < start + len) return null
  return { tag, start, end: start + len }
}

function encLen(n) {
  if (n < 0x80) return Buffer.from([n])
  const bytes = []
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const el = (tag, content) => Buffer.concat([Buffer.from([tag]), encLen(content.length), content])

/** The LDAPMessage with its bind name replaced, when it is a simple bind as a name in the map. */
function rewrite(msg) {
  const outer = tlv(msg, 0)
  const id = tlv(msg, outer.start)
  const op = tlv(msg, id.end)
  if (!op || op.tag !== 0x60) return msg
  const version = tlv(msg, op.start)
  const name = tlv(msg, version.end)
  const dn = names.get(msg.subarray(name.start, name.end).toString('utf8').toLowerCase())
  if (!dn) return msg
  const bind = el(0x60, Buffer.concat([msg.subarray(op.start, version.end), el(0x04, Buffer.from(dn, 'utf8')), msg.subarray(name.end, op.end)]))
  return el(0x30, Buffer.concat([msg.subarray(outer.start, id.end), bind, msg.subarray(op.end, outer.end)]))
}

net
  .createServer((client) => {
    const up = net.connect(Number(upPort), upHost)
    let pending = Buffer.alloc(0)
    client.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk])
      for (;;) {
        const m = tlv(pending, 0)
        if (!m) break
        up.write(rewrite(pending.subarray(0, m.end)))
        pending = pending.subarray(m.end)
      }
    })
    up.pipe(client)
    const close = () => {
      client.destroy()
      up.destroy()
    }
    client.on('error', close).on('close', close)
    up.on('error', close).on('close', close)
  })
  .listen(389, () => console.log('bind-proxy: listening on 389'))
