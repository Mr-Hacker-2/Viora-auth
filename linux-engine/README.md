# Viora Linux Engine

A private, persistent Linux computer that only Viora's AI uses, in the background. There is no user-facing desktop, terminal or SSH access for users.
It is deployed on its **own host**, separate from the Render frontend and the Render auth backend, and has no code path to either.

```
browser ── Render: Viora-auth ──(HTTPS, HMAC-signed)──► Caddy ► Linux Engine (Ubuntu 24.04, bubblewrap sandboxes)
              │  auth, credits, AI loop, admin                    │ per-account home on disk
              └── never shows the engine address or secret        └── allowlist proxy ► package registries / GitHub only
```

* `src/server.js` – the signed HTTP API (`/v1/exec`, `/v1/files/*`, `/v1/history`, `/v1/status`, `/v1/admin/*`).
* `src/sandbox.js` – builds the bubblewrap sandbox, runs commands with timeout / output cap / memory watchdog, redacts secrets from output.
* `src/proxy.js`, `src/proxy-main.js` – HTTPS-only forward proxy with a host allowlist that refuses private, loopback and metadata addresses (checked after DNS, so rebinding does not help).
* `src/store.js` – execution history (one JSON line per call, daily files) and persistent state (suspended flag, totals).
* `sandbox/run.py` – runs one command inside the sandbox, applies rlimits, reports CPU time and peak memory.
* `deploy/` – Ubuntu 24.04 setup script, systemd units, nftables egress policy, AppArmor profile, Caddyfile example, `verify-host.sh`.

## How the requirements are met

| Requirement | How |
|---|---|
| Ubuntu Server 24.04 LTS | `deploy/setup-ubuntu-24.04.sh` refuses any other OS. |
| Own Linux user + persistent home | Inside every sandbox the account is `viora` (uid 1000) with `/home/viora`, backed by `/var/lib/viora-engine/workspaces/<sha256(email)>` on disk. Files, `pip --user` and `npm` installs survive restarts. |
| Terminal access via a secure backend service | `POST /v1/exec`, signed with HMAC-SHA256 over method, path, body hash, timestamp and a single-use nonce (±60 s). TLS via Caddy. The engine listens on 127.0.0.1 only. |
| Bash, Python, Node, Git, utilities | Installed from Ubuntu's repositories and mounted read-only into every sandbox. |
| Create / read / edit / organise files | `read_file`, `write_file`, `edit_file`, `list_dir` tools plus any shell command. File tools run *inside* the sandbox, so symlinks cannot lead out of the home folder. |
| Permitted packages | No root. `pip install --user`, `npm install`, `git clone`, through the proxy allowlist (`ENGINE_NET_ALLOW`). `apt` is intentionally unavailable. |
| Controlled internet | Network is off per command unless requested. When on, the only reachable destination is the allowlist proxy; nftables blocks everything else for the engine user. |
| Persistence | See above; also suspension state survives restarts. |
| Isolation, restricted permissions | bubblewrap: new user/pid/ipc/uts/cgroup/net namespaces, all capabilities dropped, read-only `/usr`, no host `/home`, `/var`, `/run`, `/etc/viora-engine`, cleared environment, `--die-with-parent`. |
| No secrets in prompts or frontend | The signing secret exists only in the engine's `/etc/viora-engine/env` and Render's `LINUX_ENGINE_SECRET`. Sandboxes start with an empty environment; output is scrubbed of the secret and private-key blocks; admin responses never include the engine address. |
| Timeouts, memory, CPU | Wall-clock timeout (default 30 s, max 300 s), a memory watchdog on the whole process tree (default 1 GB, checked every 100 ms), `RLIMIT_CPU`/`FSIZE`/`NPROC`, a disk quota per account, output cap, 2 concurrent commands, one per account. The systemd unit adds a hard cgroup cap (`MemoryMax`, `CPUQuota`, `TasksMax`) over the engine and everything it starts. |
| History, errors, resources | `/v1/history`: command, exit code, signal, timeout, duration, CPU ms, peak RSS, output bytes, error class, per account hash. |
| Auth + credits | Handled in Viora-auth (see that repo's README section). Accounts are identified by `sha256(lower-cased email)`. |
| Admin monitor / suspend / restart | `/v1/admin/suspend`, `/resume`, `/restart`, `/workspace/reset`, surfaced through `/api/admin/linux/*`. Suspend blocks new commands at once and persists. Restart kills running commands and exits so systemd starts a fresh engine. |
| No access to other users or the host | Per-account homes, namespaces as above, a dedicated service user with no sudo, firewall rules per uid. |

## Oracle Cloud Always Free (checked 2026-12-05)

* The Arm (Ampere A1) allowance in Oracle's documentation was **2 OCPUs and 12 GB** in total when checked. It was 4 OCPUs / 24 GB before, and third-party reports say the change is being enforced unevenly. The engine is sized for 2 OCPU / 12 GB (`MemoryMax=8G`, `CPUQuota=180%`, 2 concurrent commands). Confirm the real numbers in your own console under *Limits, Quotas and Usage* before provisioning; do not rely on this file.
* The two AMD micro instances (1/8 OCPU, 1 GB) are too small to host sandboxes.
* Oracle can **reclaim idle Always Free instances** (reported thresholds: CPU, network and memory all under 20% for 7 days). A lightly used engine may qualify, so keep a backup of `/var/lib/viora-engine` and consider the pay-as-you-go upgrade (it keeps Always Free resources free, but needs a card and you must watch usage yourself).
* Capacity for Arm shapes is often unavailable in a region; expect to retry or choose another availability domain.
* Free-tier accounts must not be used for anything that exceeds Oracle's acceptable use terms; running user-triggered code is a risk you accept. Outbound traffic has a monthly allowance; the proxy allowlist keeps it small.
* Nothing in this design needs a paid service. Caddy gets free Let's Encrypt certificates for a domain you point at the instance (a free subdomain works).
* Provisioning the instance requires your Oracle account, so it was **not done here**. `deploy/verify-host.sh` prints the CPU, memory and disk that are actually present and tests the sandbox and firewall on the real machine.

## Deploy

1. Create the Ubuntu 24.04 instance. In the VCN security list open only TCP 443 (and TCP 22 from your own address). Do not open 8787 or 8788.
2. Copy `linux-engine/` to the host and run `sudo bash deploy/setup-ubuntu-24.04.sh`. It prints that `ENGINE_SECRET` was generated.
3. Put `deploy/Caddyfile.example` (with your domain) at `/etc/caddy/Caddyfile` and `sudo systemctl restart caddy`.
4. Run `sudo bash deploy/verify-host.sh`. Every line must say PASS. Do not turn the feature on until it does.
5. In Render (Viora-auth) set `LINUX_ENGINE_URL=https://your-domain` and `LINUX_ENGINE_SECRET=<the generated secret>`. Optional: `LINUX_CREDITS_PER_WINDOW` (1000), `LINUX_WINDOW_HOURS` (5), `LINUX_MAX_STEPS` (8).
6. Open Admin → Linux Engine to confirm it is online.

## Known limits (read before relying on it)

* **Not tested on a real Ubuntu 24.04 / Oracle host.** The sandbox command line is unit-tested and everything else runs in tests against a development backend that has *no* isolation (`ENGINE_BACKEND=dev`, refused unless `ENGINE_ALLOW_UNSANDBOXED=1`). The bubblewrap path, the AppArmor profile, nftables rules and cgroup caps are only verified by `deploy/verify-host.sh` on the real host.
* No seccomp filter is applied beyond bubblewrap's defaults; a kernel exploit from inside a sandbox is out of scope for this design.
* Commands cannot leave processes running; each call is a fresh shell. Servers and long jobs are not supported.
* The memory watchdog polls every 100 ms; the systemd cgroup cap is the hard backstop.
* One engine host. There is no failover; if it is down, Viora answers without Linux.
