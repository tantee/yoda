#!/usr/bin/env python3
"""The setup wizard's built-in Keycloak path, through its API, for .github/scripts/keycloak-install-e2e.sh.
Standard library only; placeholder names and generated passwords only.

  python3 -I keycloak-setup-e2e.py setup --base https://<server address> --cacert root.crt --token <setup token> \
      --domain portal.example.org --admin somchai --admin-password-file pw.txt
  python3 -I keycloak-setup-e2e.py claims --token-file token.json --issuer https://portal.example.org/auth/realms/yoda \
      --group /yoda-staff
  python3 -I keycloak-setup-e2e.py api --url https://portal.example.org/api/me --token-file token.json --cacert root.crt \
      --resolve portal.example.org:127.0.0.1 [--expect-admin] [--apply-domain portal2.example.org]

`setup` does what a person does in the wizard: the setup session (the token), the organisation, the public name
(Network/HTTPS, internal CA), the break-glass admin with TOTP, "Built-in Keycloak" at the sign-in step and its first
administrator, the recovery kit, and Finish. `claims` checks a token's claims (groups with full paths, auth_time,
issuer, client, type). `api` calls the Yoda API with the token, and optionally applies a new public name as that
administrator (a fresh sign-in is the re-authentication it needs).
"""

import argparse
import base64
import hashlib
import hmac
import http.cookiejar
import json
import socket
import ssl
import struct
import sys
import time
import urllib.error
import urllib.request

UA = "keycloak-install-e2e"


def fail(msg):
    print(f"keycloak-setup: FAILED: {msg}", file=sys.stderr)
    sys.exit(1)


def ok(msg):
    print(f"ok: {msg}")


def pin(resolves):
    pins = dict(r.split(":", 1) for r in resolves)
    if not pins:
        return
    real = socket.getaddrinfo

    def pinned(host, *a, **kw):
        return real(pins.get(host, host), *a, **kw)

    socket.getaddrinfo = pinned


class Client:
    def __init__(self, base, cacert):
        self.base = base.rstrip("/")
        self.csrf = None
        ctx = ssl.create_default_context(cafile=cacert)
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=ctx), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def call(self, method, path, body=None, expect=200, bearer=None):
        headers = {"user-agent": UA, "accept": "application/json"}
        if body is not None:
            headers["content-type"] = "application/json"
        if self.csrf and method != "GET":
            headers["x-yoda-csrf"] = self.csrf
        if bearer:
            headers["authorization"] = f"Bearer {bearer}"
        req = urllib.request.Request(
            f"{self.base}{path}", method=method, headers=headers, data=None if body is None else json.dumps(body).encode()
        )
        try:
            with self.opener.open(req, timeout=60) as res:
                status, text = res.status, res.read().decode()
        except urllib.error.HTTPError as e:
            status, text = e.code, e.read().decode("utf-8", "replace")
        if status != expect:
            fail(f"{method} {path} answered {status}, not {expect}: {text[:400]}")
        return json.loads(text) if text else None


def totp(secret_b32, at=None):
    key = base64.b32decode(secret_b32.upper() + "=" * (-len(secret_b32) % 8))
    counter = int((at or time.time()) // 30)
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = digest[-1] & 0x0F
    return f"{(struct.unpack('>I', digest[o:o + 4])[0] & 0x7FFFFFFF) % 1000000:06d}"


def setup(a):
    c = Client(a.base, a.cacert)
    with open(a.admin_password_file, encoding="utf-8") as f:
        admin_password = f.read().strip()
    s = c.call("POST", "/api/setup/session", {"token": a.token})
    c.csrf = s["csrf"]
    ok("setup session with the token")
    c.call("PUT", "/api/setup/settings/general", {"changes": {"org.name": "Example Hospital"}})
    applied = c.call("POST", "/api/setup/proxy/apply", {"domain": a.domain, "certMode": "internal"})
    if not applied.get("ok"):
        fail(f"the public name {a.domain} was not applied: {applied}")
    ok(f"public name {a.domain} applied (internal CA)")
    status = c.call("GET", "/api/setup/keycloak")
    if not status.get("available") or status.get("active"):
        fail(f"GET /api/setup/keycloak: {status}")
    ok("the wizard offers the built-in Keycloak")
    # The break-glass admin, with TOTP (the public URL is not this machine, D3).
    enrol = c.call("POST", "/api/setup/totp")
    r = c.call(
        "POST",
        "/api/setup/admin",
        {"username": "breakglass", "password": f"bg-{admin_password}-local", "totpCode": totp(enrol["secret"])},
    )
    c.csrf = r["session"]["csrf"]
    ok("break-glass admin with TOTP")
    if a.stop_at_signin:
        return
    used = c.call("POST", "/api/setup/keycloak/use", {})
    if not used.get("ok"):
        fail(f"POST /api/setup/keycloak/use: {used}")
    ok("sign-in points at the built-in Keycloak, realm configured, issuer checked: " + ", ".join(ch["id"] for ch in used["checks"]))
    status = c.call("GET", "/api/setup/keycloak")
    port = "" if a.port in ("", "443") else f":{a.port}"
    want_issuer = f"https://{a.domain}{port}/auth/realms/yoda"
    if status.get("issuer") != want_issuer or not status.get("active"):
        fail(f"the built-in Keycloak is not in use with issuer {want_issuer}: {status}")
    # The realm's policy (notEmail): the email as the password, long enough for Yoda's own check.
    email = f"{a.admin}@example.org"
    weak = c.call("POST", "/api/setup/keycloak/admin", {"username": a.admin, "password": email, "email": email}, expect=422)
    if weak.get("error") != "weak_password" or weak.get("reason") != "keycloak_policy":
        fail(f"a password equal to the email was not refused by Keycloak's policy: {weak}")
    ok("Keycloak's password policy refuses a weak password")
    claimed = c.call(
        "POST",
        "/api/setup/keycloak/admin",
        {"username": a.admin, "password": admin_password, "email": email, "firstName": "Somchai", "lastName": "Example"},
    )
    if not claimed.get("ok") or claimed.get("username") != a.admin:
        fail(f"the first administrator was not created: {claimed}")
    progress = c.call("GET", "/api/setup/progress")
    if progress["steps"].get("signin") != "done" or progress["steps"].get("claim") != "done":
        fail(f"the sign-in and claim steps are not done: {progress['steps']}")
    ok(f"first administrator {a.admin} created in Keycloak and claimed")
    c.call("POST", "/api/setup/recovery-kit")
    done = c.call("POST", "/api/setup/complete")
    if done != {"done": True}:
        fail(f"setup did not complete: {done}")
    ok("setup completed")


def b64json(part):
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def claims(a):
    with open(a.token_file, encoding="utf-8") as f:
        token = json.load(f)["access_token"]
    c = b64json(token.split(".")[1])
    shown = {k: c.get(k) for k in ("iss", "azp", "typ", "preferred_username", "groups", "auth_time")}
    print(json.dumps(shown))
    if c.get("iss") != a.issuer:
        fail(f"iss is {c.get('iss')}, not {a.issuer}")
    if c.get("azp") != "yoda-portal" or c.get("typ") != "Bearer":
        fail("not an access token of yoda-portal")
    if a.group not in (c.get("groups") or []):
        fail(f"groups {c.get('groups')} does not hold {a.group} (full path)")
    if not isinstance(c.get("auth_time"), int) or abs(time.time() - c["auth_time"]) > 600:
        fail(f"auth_time is missing or not recent: {c.get('auth_time')}")
    ok(f"token of {c.get('preferred_username')}: issuer, client, groups ({a.group}) and auth_time")


def api(a):
    with open(a.token_file, encoding="utf-8") as f:
        token = json.load(f)["access_token"]
    base, path = a.url.split("/api/", 1)
    c = Client(base, a.cacert)
    me = c.call("GET", f"/api/{path}", bearer=token)
    print(json.dumps(me))
    if not me.get("isStaff"):
        fail(f"{me.get('username')} is not staff in Yoda (the default group)")
    if a.expect_admin and not me.get("isAdmin"):
        fail(f"{me.get('username')} is not a Yoda admin")
    ok(f"the Yoda API accepts the token: {me.get('username')}, staff{', admin' if me.get('isAdmin') else ''}")
    if a.apply_domain:
        r = c.call("POST", "/api/admin/proxy/apply", {"domain": a.apply_domain, "certMode": "internal"}, bearer=token)
        if not r.get("ok"):
            fail(f"the new public name {a.apply_domain} was not applied: {r}")
        ok(f"new public name {a.apply_domain} applied by the administrator")


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("setup")
    s.add_argument("--base", required=True)
    s.add_argument("--cacert", required=True)
    s.add_argument("--token", required=True)
    s.add_argument("--domain", required=True)
    s.add_argument("--admin", required=True)
    s.add_argument("--admin-password-file", required=True)
    s.add_argument("--stop-at-signin", action="store_true", help="stop before the sign-in step (screenshots)")
    s.add_argument("--port", default="443", help="the proxy's HTTPS port (in the public URL when not 443)")
    c = sub.add_parser("claims")
    c.add_argument("--token-file", required=True)
    c.add_argument("--issuer", required=True)
    c.add_argument("--group", required=True)
    m = sub.add_parser("api")
    m.add_argument("--url", required=True)
    m.add_argument("--token-file", required=True)
    m.add_argument("--cacert", required=True)
    m.add_argument("--resolve", action="append", default=[])
    m.add_argument("--expect-admin", action="store_true")
    m.add_argument("--apply-domain")
    a = p.parse_args()
    if a.cmd == "setup":
        setup(a)
    elif a.cmd == "claims":
        claims(a)
    else:
        pin(a.resolve)
        api(a)


if __name__ == "__main__":
    main()
