# Devdeck

A local control panel for your dev projects on Windows, macOS and Linux. Point it at the folder where you keep your code and every
`package.json` becomes a one-click terminal; MySQL and phpMyAdmin from XAMPP (or a MySQL/MariaDB on your PATH) show up as services.

- **Projects:** scripts as buttons, real terminals in the browser (your shell via a pty + xterm.js: PowerShell on Windows, `$SHELL` on macOS/Linux), tabs or side by side, Start all / Stop all.
- **Requirements:** per project checklist (Node version, installed dependencies, needed services, `.env` vs `.env.example`, database) with one-click fixes.
- **Usage:** CPU and memory charts for the whole PC and per project, uptime and a sparkline for every process.
- **Services:** MySQL / Apache (phpMyAdmin) / any command, with port health, uptime even when started elsewhere, log viewer, Docker containers. "Add service" has templates for PostgreSQL, Redis, MariaDB and MongoDB in Docker: a random password, a port published on 127.0.0.1 only and a named volume for the data (needs Docker running). The password is part of the start command stored in `config.json`, so these are for development databases.
- **Databases:** list, backup, restore (with an automatic safety copy), scheduled backups, backup before `git pull`.
- **Git:** changes with diffs, commit selected files, history, fetch / pull / push.
- **Deploy:** one button (or a push webhook) pulls, backs up the database, reinstalls when dependencies changed (also for code pulled since the last good deploy), runs an optional build script and restarts what was running, then checks it: the deploy fails if a restarted script crashes, cannot start, or announces a port that does not answer within a minute (one without a port must survive 10 seconds; nothing is rolled back for you). A running deploy can be cancelled: its install or build is killed, a git step or database backup finishes first. Lockfiles the install rewrites or creates are put back. Every deploy keeps its log and can be rolled back, on the same branch and only when that branch has an upstream and no unpushed commits. A webhook from GitHub deploys on `push` events only. "Clone from a git address" adds a repository under `data/apps`. A Slack or Discord URL gets a message when a deploy ends.
- **Access:** sign-in on every device, optional TOTP two-factor, open from another PC on your network.
- **API tokens and activity log:** a token (Settings, API and activity) lets a script or CI start, list, cancel or roll back deploys with `curl -H "Authorization: Bearer ddt_..."`; it works on those deploy routes only. The activity log keeps who changed what, sign-ins and failed attempts (last 2000 entries, newest 200 shown).

## Run

Needs Node.js 24+ (TypeScript runs natively, no build step).

| | Windows | macOS | Linux |
|---|---|---|---|
| Terminals | PowerShell | `$SHELL` (login shell), else bash | `$SHELL`, else bash |
| Port and CPU/RAM stats | built in | `lsof`, `ps` (preinstalled) | `ss` (iproute2) or `lsof`, `ps` |
| Folder picker ("Browse") | built in | built in (`osascript`) | `zenity` or `kdialog` |
| Open folder / VS Code / terminal | Explorer / `code` / Windows Terminal | `open` / `code` / Terminal.app | `xdg-open` / `code` / `x-terminal-emulator`, gnome-terminal, konsole or xterm |
| MySQL, phpMyAdmin | XAMPP | XAMPP, or `mysqld` on PATH | XAMPP (`/opt/lampp`), or `mysqld`/`mariadbd` on PATH |
| Start at login | Startup folder | LaunchAgent | `~/.config/autostart` |
| Start at boot | `npm run boot-task` | see below | see below |

The native `node-pty` build ships prebuilt binaries for all three; on Linux without one you need `make`, `g++` and Python.

```sh
npm install
npm start          # http://localhost:4321
```

The first visit on the host PC creates your account. Settings has "Start at login" and a desktop shortcut (`.lnk`, `.command` or `.desktop`); both keep `PORT`, `HOST` and `DEVDECK_DATA_DIR` as they are set when you turn them on.

A project whose folder is temporarily unreachable, or whose `package.json` does not parse, stays listed as missing with its settings. Remove it if you deleted it on purpose.

### Start at boot, before anyone signs in

- **Windows:** `npm run boot-task` (Task Scheduler, asks for admin once). `PORT`, `HOST` and `DEVDECK_DATA_DIR` set in that shell are kept in the task.
- **Linux:** a systemd user unit, e.g. `~/.config/systemd/user/devdeck.service`, then `systemctl --user enable --now devdeck` and `loginctl enable-linger $USER` so it runs without a login:
  ```ini
  [Unit]
  Description=Devdeck
  [Service]
  WorkingDirectory=/path/to/devdeck
  ExecStart=/path/to/node --disable-warning=ExperimentalWarning server.ts
  Restart=on-failure
  [Install]
  WantedBy=default.target
  ```
- **macOS:** the login toggle installs `~/Library/LaunchAgents/com.devdeck.app.plist`; macOS has no per-user start before login without a LaunchDaemon (`/Library/LaunchDaemons`, needs root).

MySQL from XAMPP on macOS/Linux is usually owned by root; Devdeck starts `mysqld`/`httpd` as you, so either fix the ownership of that folder or start those services yourself (Devdeck still shows them, backs up and stops them).

| Script | What it does |
|---|---|
| `npm run dev` | restart on file changes (stops the terminals Devdeck runs) |
| `npm test` | self-tests of every server module |
| `npm run typecheck` | `tsc` for the server and the browser code |
| `npm run reset -- <user> <new password>` | locked out: new password, MFA off, signed out everywhere, API tokens deleted |

Everything Devdeck stores (config, accounts, backups) lives in `data/`, which is not part of the repository. On macOS/Linux `devdeck.db` and `config.json` are created with owner-only (0600) permissions.

## HTTPS on your own network

**Nothing to install:** stop Devdeck, run `npm run cert -- 192.168.0.10` (your own address; without arguments it uses every address of this PC), start Devdeck again and open `https://192.168.0.10:4321`. It makes a self-signed certificate (`data/tls`), sets `tls` in `config.json` and prints its SHA-256 fingerprint. Traffic is encrypted, but every browser warns once because nobody it knows signed the certificate: compare the fingerprint it shows with the printed one, then continue. For no warning at all use mkcert below (a root certificate installed on each device) or a real domain.

With [mkcert](https://github.com/FiloSottile/mkcert), for a PC with a fixed IP:

```sh
mkcert -install
mkcert -cert-file devdeck.pem -key-file devdeck-key.pem 192.168.0.10 localhost
```

Then add the paths to `data/config.json` (use your own IP, and put every address you open Devdeck by in the certificate) and restart:

```json
"tls": { "cert": "C:/certs/devdeck.pem", "key": "C:/certs/devdeck-key.pem" }
```

Devdeck then serves `https://192.168.0.10:4321` only; a path it cannot read stops the start instead of falling back to HTTP. Each other device has to trust the mkcert root once: copy `rootCA.pem` (folder from `mkcert -CAROOT`) and install it as a trusted certificate (macOS Keychain, Windows "Trusted Root", iPhone: install the profile, then Settings, General, About, Certificate Trust Settings; Android: Install CA certificate). Keep `rootCA-key.pem` private. GitHub cannot call a webhook signed by your own CA: use a tunnel or Tailscale for those, or a public certificate.

## Security notes

The server can run commands on your PC, so every request needs a session; it checks the Host and Origin headers,
rate-limits sign-in and keeps only hashes of passwords and session tokens. Traffic is plain HTTP unless you turn on HTTPS (below): use network access only on a network you trust, or serve it over HTTPS (the session cookie then gets the Secure flag). Shells, service commands and phpMyAdmin are refused from other devices unless the host PC sets `allowRemoteShell` to true in config.json.

API tokens are stored as hashes and shown once. They carry the permissions of the account that made them, limited to starting, listing, cancelling and rolling back deploys (which run `git pull`, `npm install` and your build script), so treat one like a password and delete it from Settings when it leaks.

The MySQL password, webhook secrets, the notification URL and two-factor seeds are encrypted in `data/` with a key in `data/.key`. That protects a copied `config.json` or `devdeck.db`, not a copy of the whole `data/` folder: keep `data/` out of cloud sync and backups you share. If `.key` is lost those values read as empty and have to be entered again.
