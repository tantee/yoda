#!/usr/bin/env python3
"""A scripted browser sign-in through Keycloak (authorization code + PKCE, the portal's public client), for the
built-in Keycloak's end-to-end test (.github/scripts/keycloak-install-e2e.sh). Standard library only.

  python3 -I oidc-login.py --issuer https://portal.example.org/auth/realms/yoda --client-id yoda-portal \
      --redirect-uri https://portal.example.org/ --username nurse1 --password-file pw.txt \
      [--cacert root.crt] [--resolve portal.example.org:127.0.0.1] [--port 443]

It opens the authorization endpoint as a browser would, submits the sign-in form with the cookies Keycloak set,
takes the code from the redirect to the portal (never followed), and redeems it with the code verifier. Prints the
token response as JSON on stdout (the access token in it); the password is read from a file, never an argument.
Exit 1 with a reason on stderr when any step fails.
"""

import argparse
import base64
import hashlib
import html
import http.cookiejar
import json
import os
import re
import secrets
import socket
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request


def fail(msg):
    print(f"oidc-login: {msg}", file=sys.stderr)
    sys.exit(1)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--issuer", required=True)
    p.add_argument("--client-id", required=True)
    p.add_argument("--redirect-uri", required=True)
    p.add_argument("--username", required=True)
    p.add_argument("--password-file", required=True)
    p.add_argument("--cacert")
    p.add_argument("--resolve", action="append", default=[], help="host:address (like curl --resolve, any port)")
    a = p.parse_args()

    with open(a.password_file, encoding="utf-8") as f:
        password = f.read().strip()

    # --resolve: the name keeps its TLS name check and SNI, only the address changes.
    pins = dict(r.split(":", 1) for r in a.resolve)
    if pins:
        real = socket.getaddrinfo

        def pinned(host, *args, **kw):
            return real(pins.get(host, host), *args, **kw)

        socket.getaddrinfo = pinned

    ctx = ssl.create_default_context(cafile=a.cacert) if a.cacert else ssl.create_default_context()
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=ctx), urllib.request.HTTPCookieProcessor(jar), NoRedirect()
    )

    def go(req):
        try:
            return opener.open(req, timeout=30)
        except urllib.error.HTTPError as e:
            # 3xx is not an error here: the caller reads Location.
            if 300 <= e.code < 400:
                return e
            body = e.read(2000).decode("utf-8", "replace")
            fail(f"{req.get_method()} {req.full_url.split('?')[0]} answered {e.code}: {body[:300]}")

    disc = json.load(go(urllib.request.Request(f"{a.issuer}/.well-known/openid-configuration")))
    if disc.get("issuer") != a.issuer:
        fail(f"the discovery document names issuer {disc.get('issuer')!r}, not {a.issuer!r}")

    verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(16)
    q = urllib.parse.urlencode(
        {
            "client_id": a.client_id,
            "redirect_uri": a.redirect_uri,
            "response_type": "code",
            "scope": "openid",
            "state": state,
            "nonce": secrets.token_urlsafe(16),
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    page = go(urllib.request.Request(f"{disc['authorization_endpoint']}?{q}"))
    if page.status != 200:
        fail(f"the authorization endpoint answered {page.status} (client or redirect URI refused?)")
    body = page.read().decode("utf-8", "replace")
    m = re.search(r'<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"', body) or re.search(
        r'<form[^>]*action="([^"]+)"[^>]*id="kc-form-login"', body
    )
    if not m:
        fail("no sign-in form on the authorization page")
    action = html.unescape(m.group(1))
    form = urllib.parse.urlencode({"username": a.username, "password": password, "credentialId": ""}).encode()
    res = go(urllib.request.Request(action, data=form, headers={"content-type": "application/x-www-form-urlencoded"}))
    location = res.headers.get("Location") or ""
    back = urllib.parse.urlsplit(location)
    want = urllib.parse.urlsplit(a.redirect_uri)
    if (back.scheme, back.netloc, back.path) != (want.scheme, want.netloc, want.path):
        text = res.read(4000).decode("utf-8", "replace") if res.status == 200 else ""
        err = re.search(r'id="input-error[^"]*"[^>]*>\s*([^<]+)', text) or re.search(r'class="[^"]*alert[^"]*"[^>]*>(.*?)</', text, re.S)
        fail(f"the sign-in did not return to the portal (status {res.status}, to {back.path}){': ' + html.unescape(err.group(1)).strip() if err else ''}")
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(location).query)
    if params.get("state", [""])[0] != state:
        fail(f"the state came back changed: {location[:200]}")
    code = params.get("code", [""])[0]
    if not code:
        fail(f"no code in the redirect: {params.get('error', ['?'])[0]}")

    token = go(
        urllib.request.Request(
            disc["token_endpoint"],
            data=urllib.parse.urlencode(
                {
                    "grant_type": "authorization_code",
                    "client_id": a.client_id,
                    "redirect_uri": a.redirect_uri,
                    "code": code,
                    "code_verifier": verifier,
                }
            ).encode(),
            headers={"content-type": "application/x-www-form-urlencoded"},
        )
    )
    out = json.load(token)
    if "access_token" not in out:
        fail("the token response has no access token")
    json.dump(out, sys.stdout)
    print()


if __name__ == "__main__":
    main()
