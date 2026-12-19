import { describe, expect, it } from 'vitest'
import { OpsStep, ServerPlanInput, blockEdit, configDirectiveProblem, configStatements, newConfigDirectiveProblem, planProblems, unitProblem } from '../src/index.js'

const N = '/etc/nginx/conf.d/x.conf'
const C = '/etc/caddy/Caddyfile'
const A = '/etc/apache2/sites-available/x.conf'
const R = '/etc/httpd/conf/httpd.conf'
const H = '/etc/haproxy/haproxy.cfg'
const ID = '00000000-0000-4000-8000-000000000001'
const step = (id: string, kind: string, params: Record<string, unknown>) => OpsStep.parse({ id, kind, params, title: id, titleTh: id })
const reasons = (...steps: ReturnType<typeof step>[]) => planProblems(ServerPlanInput.parse({ goal: 'g', goalTh: 'g', targets: [ID], steps })).map((p) => p.reason)

describe('re-review 2 of #210: the web server config filter reads config as the server does (R1, R2)', () => {
  it('tokenizes like nginx: quotes, # only at the start of a word, ; { } anywhere', () => {
    expect(configStatements('set $a b#; access_log "/x y" c;', 'nginx')).toEqual([['set', '$a', 'b#'], ['access_log', '/x y', 'c']])
    expect(configStatements('# all comment ; user root;\nuser www-data;', 'nginx')).toEqual([['user', 'www-data']])
    expect(configStatements("log_format m 'pid $pid;\nroot /x';", 'nginx')).toEqual([['log_format', 'm', 'pid $pid;\nroot /x']])
    expect(configStatements('set $x "${host}a"; set $y ${host}b;', 'nginx')).toEqual([['set', '$x', '${host}a'], ['set', '$y', '${host}b']])
    expect(configStatements('a {\n  "output" file /x # c\n}', 'caddy')).toEqual([['a'], ['output', 'file', '/x']])
    expect(configStatements('ErrorLog /x # not a comment here\n  # a comment\n', 'apache')).toEqual([['ErrorLog', '/x', '#', 'not', 'a', 'comment', 'here']])
  })

  it('refuses each bypass from the re-review', () => {
    for (const [text, path] of [
      // 1. cache paths (the master chowns the folder to the worker user)
      ['proxy_cache_path /etc keys_zone=z:1m;', N],
      ['fastcgi_cache_path /etc/cron.d keys_zone=z:1m;', N],
      ['uwsgi_cache_path /etc/sudoers.d keys_zone=z:1m;', N],
      ['scgi_cache_path /root keys_zone=z:1m;', N],
      ['proxy_store /etc/cron.d;', N],
      // 2. /run is narrowed to the server's own folder
      ['access_log /run/systemd/system/y.service u;', N],
      ['pid /var/run/systemd/system/x.service;', N],
      // 3. # inside a word is not a comment
      ['set $a b#; access_log /etc/cron.d/x c;', N],
      // 4. quoted directive names
      ['"access_log" /etc/cron.d/x c;', N],
      ["'user' root;", N],
      ['log {\n  "output" file /etc/cron.d/x\n}', C],
      // 6. include normalised and relative
      ['include /etc/nginx/../shadow;', N],
      ['include ../shadow;', N],
      ['include conf.d/../../shadow;', N],
      ['import ../shadow', C],
      ['IncludeOptional ../../shadow', A],
      // 7. every argument of user
      ['user www-data root;', N],
      ['user www-data shadow;', N],
      // 8. Apache case and continuations; HAProxy pidfile, stats socket, lua
      ['errorlog "|/bin/sh -c id"', A],
      ['customlog /etc/cron.d/x combined', A],
      ['Error\\\nLog /etc/cron.d/x', A],
      ['INCLUDE /tmp/x.conf', A],
      ['user root', A],
      ['ServerRoot /', R],
      ['SSLPassPhraseDialog exec:/tmp/x', A],
      ['pidfile /etc/cron.d/x', H],
      ['stats socket /etc/x.sock mode 600', H],
      ['stats socket unix@/etc/cron.d/x', H],
      ['lua-load /etc/haproxy/x.lua', H],
      // R2: Caddy root takes a matcher
      ['root * /etc', C],
      ['root * /var/www /etc', C],
      ['tls /etc/shadow /etc/caddy/k.pem', C],
      ['{$X} /etc/cron.d/x', C],
    ]) {
      expect(configDirectiveProblem(text!, path), text).not.toBeNull()
      expect(reasons(step('w', 'file.write', { path, content: text, owner: 'root', group: 'root', mode: '0644' })), text).toEqual(['config_directive_not_allowed'])
    }
  })

  it('lets packaged and ordinary configs through', () => {
    for (const [text, path] of [
      ['root * /var/www/site\nfile_server', C],
      ['example.com {\n  root * /srv/site\n  root /api/* /srv/api\n  root @static /srv/site/static\n  log {\n    output file /var/log/caddy/a.log\n  }\n  tls /etc/caddy/c.pem /etc/caddy/k.pem\n  import common\n  import /etc/caddy/sites/*.caddy\n}', C],
      ["log_format main '$remote_addr pid $pid root /x user root';\naccess_log /var/log/nginx/a.log main;\npid /run/nginx.pid;\nproxy_cache_path /var/cache/nginx/p keys_zone=z:1m;\nclient_body_temp_path /var/lib/nginx/body;\ninclude /etc/nginx/conf.d/*.conf;\ninclude mime.types;\ninclude /usr/share/nginx/modules/*.conf;\nuser www-data;\nset $x \"${host}a\";\nproxy_store on;", N],
      ['<VirtualHost *:80>\n  DocumentRoot /var/www/html\n  ErrorLog /var/log/apache2/e.log\n  CustomLog /var/log/apache2/a.log combined\n  ErrorLog syslog:local1\n  # ErrorLog /etc/x\n  IncludeOptional conf-enabled/*.conf\n  Alias /icons/ "/usr/share/apache2/icons/"\n  SSLCertificateFile /etc/ssl/certs/ssl-cert-snakeoil.pem\n</VirtualHost>', A],
      ['ServerRoot "/etc/httpd"\nInclude conf.modules.d/*.conf\nUser apache\nErrorLog "logs/error_log"\nSSLCertificateKeyFile /etc/pki/tls/private/localhost.key', R],
      ['global\n  user haproxy\n  group haproxy\n  chroot /var/lib/haproxy\n  pidfile /run/haproxy.pid\n  stats socket /run/haproxy/admin.sock mode 660 level admin\n  stats socket ipv4@127.0.0.1:9999 level admin', H],
    ]) {
      expect(configDirectiveProblem(text!, path), text).toBeNull()
    }
  })

  it('checks the file as the steps leave it: a directive split across a write and an edit (5)', () => {
    const write = step('w', 'file.write', { path: N, content: 'access_log\n# BEGIN YODA m\n# END YODA m\n', owner: 'root', group: 'root', mode: '0644' })
    const edit = step('e', 'file.edit', { path: N, marker: 'm', block: '/etc/cron.d/x c;' })
    expect(reasons(write, edit)).toEqual(['config_directive_not_allowed'])
    expect(planProblems(ServerPlanInput.parse({ goal: 'g', goalTh: 'g', targets: [ID], steps: [write, edit] }))[0]).toMatchObject({ stepId: 'e' })
    // An edit of another file, or of the same file with a harmless block, is fine.
    expect(reasons(write, step('e', 'file.edit', { path: N, marker: 'm', block: '/var/log/nginx/a.log;' }))).toEqual([])
    expect(reasons(write, step('e', 'file.edit', { path: '/etc/nginx/conf.d/y.conf', marker: 'm', block: '/etc/cron.d/x c;' }))).toEqual([])
    // A quote opened by an edit exposes nothing new only when nothing behind it is refused.
    const before = "log_format x 'access_log /etc/cron.d/x c;';\n"
    expect(newConfigDirectiveProblem(before, `${before}`, N)).toBeNull()
    expect(newConfigDirectiveProblem(before, before.replace("log_format x '", "log_format x;\n"), N)).not.toBeNull()
    // Lines already in the file are not the step's: a packaged line the filter refuses stays editable around.
    const pkg = 'ErrorLog ${APACHE_LOG_DIR}/error.log\n'
    expect(newConfigDirectiveProblem(pkg, blockEdit(pkg, 'm', 'ServerName a', 'present', '#'), A)).toBeNull()
    expect(newConfigDirectiveProblem(pkg, blockEdit(pkg, 'm', pkg, 'present', '#'), A)).not.toBeNull()
  })

  it('refuses Caddy JSON config (R2)', () => {
    expect(reasons(step('w', 'file.write', { path: '/etc/caddy/caddy.json', content: '{"apps":{}}', owner: 'root', group: 'root', mode: '0644' }))).toEqual(['config_directive_not_allowed'])
    expect(reasons(step('w', 'file.write', { path: '/etc/caddy/sites/a.caddy', content: 'root * /srv/a', owner: 'root', group: 'root', mode: '0644' }))).toEqual([])
  })
})

describe('re-review 2 of #210: more lock-out units (R3)', () => {
  it('refuses network templates, VPNs and storage services', () => {
    for (const bad of ['ifup@eth0.service', 'ifupdown-pre', 'wg-quick@wg0', 'openvpn@site', 'openvpn-client@x.service', 'openvpn-server@x', 'tailscaled', 'zerotier-one', 'strongswan', 'strongswan-starter', 'ipsec', 'networkd-dispatcher', 'iscsid', 'open-iscsi', 'iscsi', 'multipathd'])
      expect(unitProblem(bad), bad).not.toBeNull()
    for (const ok of ['nginx', 'caddy', 'haproxy', 'app@1'])
      expect(unitProblem(ok), ok).toBeNull()
  })
})
