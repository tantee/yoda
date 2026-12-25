# Adding a server (1.120.0)

[Admin guide](admin.md) · [ภาษาไทย](infra-add-server.th.md)

**Infrastructure → Add server** is for admins and infra operators. You fill in one short form. A runner of the
server's site does the rest: it creates the `yoda-ops` login with a key that only the site's runners can use, checks
its own work and shows you the result. You do not run `ssh-keygen` and you do not compare fingerprints by hand.

## What you need

- A site with at least one online infra runner and its runner addresses. The addresses go into `from=`, so the new
  key works only from those runners. See [setting up an infra runner](admin.md).
- An account on the server that can use `sudo`, and its password. A temporary account is best: you can delete it as
  soon as Yoda is done. If the server takes keys only, see [servers that take keys only](#servers-that-take-keys-only).

## The form

| Field | |
| --- | --- |
| Site | Chosen for you when there is only one. |
| Address and port | A host name or IP, and the SSH port (22). Private addresses are fine; this computer (`127.x`, `localhost`, in any form) and link-local addresses (`169.254.x`, `fe80::`) are refused. The site's runner also checks what a name resolves to and connects only to the address it checked. |
| Account and its password | The account Yoda uses once to create `yoda-ops`. It cannot be `yoda-ops` itself. |
| Owner project | The project the server belongs to. |
| **More options** | The rights of `yoda-ops` (full sudo, or none), the name in Yoda, the environment, the importance, *this server holds patient data*, *no AI*, *the server takes keys only or I run the commands myself*, and *sudo asks for another password*. |

The line beside the button names anything still missing. The password goes out only after you press the button for
it: editing the address, port, account or password takes the press back.

The first time your browser sends a password to a site, the form shows **one tick** with the site's runner names and
key fingerprints: only those runners will be able to open the password. Compare each fingerprint with the one in that
runner's own log on its machine (`yoda-runner` prints it at start), not with a page in Yoda. It asks again only when the site gains a runner
key your browser has not seen; later servers of the site ask nothing. A runner key that changed always stops the form.

Press **Add server** and the page shows the progress:

1. **Reading the server's key and how it takes logins.** The runner connects and reads the host key. It also asks
   which login methods the server offers the account. No password is sent at this step.
2. **Trusting the server's key.** The key is trusted as it first answered (see below) and **pinned before any password
   is used**. On a patient-data server the page waits for one click.
3. **Creating `yoda-ops` with the site key.** The password is sealed in your browser and used once by a runner.
4. **Checking everything.** Yoda checks the result itself and shows the list below.

### The result

- the server's key is pinned (and how: on first contact, or by your click);
- the `yoda-ops` account is there;
- `sudo` works for `yoda-ops` as chosen (or is not given);
- its only key is the site key, limited to the site's runners (`from=` and `restrict`);
- Yoda logs in with the new key;
- the first fact run worked;
- the password was discarded.

The page also shows the host key, and the runner keys the password was sealed to. If the account was a temporary one,
you can delete it now: Yoda no longer needs it.

## When something fails

Every failure has a plain reason and **Try again** on the same page. Everything you typed is kept except the password.
The address, port and account can be changed. A new address or port drops the old pin and reads the key again.

| Reason | What to do |
| --- | --- |
| Wrong password | Check the password. After two wrong passwords for an account in an hour the page warns you: many servers lock an account after 3 to 5. After **5 in an hour** for that account at that address, Yoda stops and says when the next try is allowed (deleting and adding the server again does not reset it). |
| Passwords are off for this account | The server does not take passwords. Use **the key-only way**. |
| The login asked another question | A keyboard-interactive login asked something other than one plain password question (a code, a new password). The page shows the question. Answer it on the server first, or use the key-only way. |
| No sudo | The account cannot use `sudo` (or needs another password: tick *sudo asks for another password*). |
| Refused, unreachable, timeout | Check the address, the port and the firewall from the site's runners. |
| `yoda-ops` already there | A `yoda-ops` that Yoda did not create stops the setup. Remove or rename it first. One that Yoda created on an earlier run is used again. |

Trying again is safe: the setup only adds what is missing. You can leave the page. Opening
`/infra/add-server?asset=…` again (the address the page shows) resumes where it was.

## Servers that take keys only

When the server does not take passwords for the account, the page says so and does not use the password. It shows
**one command** to run as root on the server. Choose one of three ways; each runs the same script:

| Way | Use it when |
| --- | --- |
| **Short command** (since 1.123.0) | The server can reach Yoda. One line: `curl -fsS https://<yoda>/api/s/<code> \| sudo sh`. |
| **Long command** | The server cannot reach Yoda (a closed network), does not trust Yoda's certificate, or has neither `curl` nor GNU `wget` (Alpine without `curl`, for example). The command carries the whole script. |
| **From your computer** | You have no session open on the server. It uses your own SSH key to copy the script, then runs it with `sudo`; `sudo` may ask for your password in your own terminal. |

**To get the command yourself:** open **More options**, tick *This server takes SSH keys only, or I will run the command
myself*, and press **Add server and get the command**. No password is needed. A runner of the site reads the server's
host key first; the page says so while you wait, then scrolls to the command. Before that there is nothing to run: the
script under **More options** is only for reading and has no **Copy** button (since 1.124.1).

If no command appears, the page says why: no runner of the site is online (the command comes by itself when one is back),
or the host key could not be read (fix the address, port or firewall, then press **Try again and get the command**).

Each command has a **Copy** button. If the browser does not allow copying, the page selects the text for you to copy by hand.

The script holds no secret: only the site's public key and the runner addresses, never the server's name or its project.
It is safe to run twice. It creates `yoda-ops` with the same limits as the automatic way.

### The short command

![The key-only way: the short command, and when the script was downloaded](../images/infra-add-server-short.webp)

- **It works only while Yoda waits for the login (15 minutes).** It stops earlier when the login works, when a new
  command is made (reloading the page makes one), or when the server is retired, deleted, restored or started again.
  Then `curl` prints an error and nothing runs.
- **You can run it again** within that time, for example after a mistyped `sudo` password. A link preview or a scanner
  that opens the address does not use it up.
- **Already root?** Tick *I am root already* and the command leaves out `sudo`. **No `curl`?** Open the `wget` form.
  It is for GNU `wget` (Debian, Ubuntu, Red Hat and others). On **Alpine**, and wherever `wget` is BusyBox, it stops with an
  error about `--max-redirect` and runs nothing, because that `wget` may not check the certificate: install `curl` there,
  or use the long command.
- **The certificate is not trusted.** This is usual when Yoda uses its internal CA and the server does not know it.
  Use the long command, or add the CA's root to the server first. **Never add `-k`**: without the check, someone
  in between could send another script, and it would run as root.
- **Not offered?** Yoda's public address (System settings → General) is not `https`. The page says so, also before
  you press the button, and shows the other two ways.
- **Read it first.** The page shows the whole script. Or save it, read it, then run the same file:

  ```sh
  curl -fsS https://<yoda>/api/s/<code> -o ~/yoda-setup.sh && less ~/yoda-setup.sh
  sudo sh ~/yoda-setup.sh
  ```

  `curl` without `sh`, or a browser, only shows the text. A download cut off half way runs nothing.
- **The page shows each download**, with its time and address, and the audit history keeps them. A download you do not
  recognise gave away no secret and no access to anything. Pass the command on only to the person who will run it.

### Checking the login

Yoda checks the new login by itself for 15 minutes: about 20 seconds after the script is downloaded; else the first time
a minute after the command is shown, then every 2½ minutes. It never checks more than 4 times in any 10 minutes, so a
ban tool on the server (fail2ban) does not block the runner. The page shows when it checks next. Ran it already? Press
**I ran it, check now** (it counts in the same 4). When the time is up, the page offers **Get a new
command**. The host key is pinned before this first login too.

Yoda never asks for a private key and has no way to upload or paste one.

## What first-contact trust does not protect against

Yoda trusts the key that answers first at the address and port, then pins it. Every later connection must show the same
key. A different key always stops everything before any password is sent, and a person decides. This is the same
model as `ssh` asking *are you sure you want to continue connecting* once.

It does **not** protect against a machine that answers in the server's place **on that first contact**. Examples are
a wrong address or DNS name, a spoofed address on the runner's network, or a machine already in the middle. That
machine would be pinned and would receive the password. So:

- use a **temporary account** with a password used nowhere else, and delete it when Yoda is done;
- give the address you would trust for a manual `ssh` from the runner's network;
- for a server that matters, compare the key shown in the result with the server's own
  `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. On a patient-data server the page asks for one click, *trust
  this server*, with the key shown and an optional way to compare. The click is recorded as an **acknowledgement**
  that you accept this key. It is not a check that the key is right.

The password is sealed in your browser to the site's runner keys. The portal gets those keys from Yoda's core. Core can
never open a sealed password, and your browser keeps it that way: it remembers the runner keys it sealed to for each
site, and asks one tick for any key it has not seen (the first time for the site, and then only for a new key),
however core says the key was confirmed. A key it saw before with another fingerprint stops the setup, and the page
offers to pair that runner again. Your browser also remembers the site key and the runner addresses (`from=`) it used
last; when either changed, the page shows it and asks one tick before the password goes out. The password is sealed
for the address and port you typed, not for what core answers. See
[the runbook, section 8l](../operations.md#8l-server-operations-over-ssh-11010).

## Retired servers

To find a retired server again (since 1.122.1), open **Infrastructure** and set **Show** to **Retired**. The list has only
retired servers and other assets, with when each was retired; search, environment and kind narrow it. A project's
**Infrastructure** tab has the same choice. You see the retired servers of your projects; admins see all of them. After
you retire a server, its page links to this list.

On a retired server's page:

- **Restore** brings it back as it was, under its name (the name must be free).
- **Delete for good** needs the server's name typed in, and the same rights as retiring it. The audit history stays.

When you add the address of a retired server, the page offers **Restore** or **Start again**, and a link to
that server's page if you may open it. *Start again* deletes the
old record for good (its audit history stays) and adds the server fresh.

**Retire** and **Delete for good** can also **remove `yoda-ops` and its key** from the server. Only admins and infra
operators can run this step, because it uses root on the server. Anyone else who may retire the server still can; the
page then says `yoda-ops` is still there and names the people who can remove it.

A runner logs in as `yoda-ops`, removes its sudo rule and its key, stops what still runs as `yoda-ops`, and removes the
account a few seconds later (the page says *being removed*). Yoda does not check afterwards that the account is gone,
because it no longer has a login there: run `id yoda-ops` on the server to be sure. A `yoda-ops` that Yoda did not create keeps its account
and home folder: only Yoda's sudo file and the site key line are removed.

The removal waits at most **one hour** for a runner of the site. If none takes it in that time (for example the runner
is offline), it ends: the page says `yoda-ops` is still on the server and offers **Try again**. The same happens when the
server could not be reached or its key changed. Admins and infra operators get a security alert too. Restoring the
server, or adding its address again, cancels a removal that is still waiting. Retire and delete wait while Yoda is
still using a one-time password on the server. Restore and adding the address again wait while a runner is removing
`yoda-ops`.

A server deleted for good and added again later is a new record: set *patient data* and *no AI* again then (*Start
again* from the form keeps them).

## Infra runners and versions

Upgrade the site's infra runners to **1.120.0** for:

- the login-method check;
- keyboard-interactive logins;
- the self-check lines in the result;
- removing `yoda-ops`.

From **1.124.0** an infra runner updates itself; to update it now, run `sudo yoda-runner-infra update` from an admin account that
runs no AI agent. One installed before needs the
installer once on its machine, from an admin account that runs no AI agent (it asks for sudo, and whether to update automatically),
when no server operation runs: `curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh`. Do not
use the old `yoda-runner upgrade` for this one run: it is less safe. The Runners page
shows each runner's version, its automatic updates and the command for a runner that is behind.

The runner's sealing key opens the site's servers. Install and upgrade it from an admin account where no AI agent (such as a
task runner) works: an agent with your account could put a false `sudo` in your `PATH` and catch your password.
`sudo yoda-runner-infra update` uses only root's files.

An older runner (1.115.0 or newer) still creates `yoda-ops` with a password. The page cannot tell which login methods the
server offers, so it offers both ways. A keyboard-interactive run is not given to an older runner (`runner_old`). The
result has no self-check lines, and removing `yoda-ops` is refused with `runner_old`: upgrade the runner or remove it
by hand.
