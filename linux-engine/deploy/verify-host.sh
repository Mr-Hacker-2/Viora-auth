#!/usr/bin/env bash
# Checks the real host before you trust it: resources, sandbox isolation, resource limits and the egress firewall.
# Run as root after setup. Every line prints PASS or FAIL; the script exits non-zero if anything failed.
FAILS=0
ok()   { echo "PASS  $1"; }
bad()  { echo "FAIL  $1"; FAILS=$((FAILS+1)); }
check(){ if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }

echo "== Resources actually present on this host (compare with what you intended to provision) =="
echo "arch: $(uname -m)   cpus: $(nproc)   memory: $(free -m | awk '/Mem:/ {print $2}') MB   disk free on /var/lib: $(df -h /var/lib | awk 'NR==2 {print $4}')"
. /etc/os-release; echo "os: $PRETTY_NAME"
check "Ubuntu 24.04 LTS" '[ "$VERSION_ID" = "24.04" ]'
check "bubblewrap installed" 'command -v bwrap'
check "engine service running" 'systemctl is-active --quiet viora-engine'
check "proxy service running" 'systemctl is-active --quiet viora-engine-proxy'

ENV_FILE=/etc/viora-engine/env
DATA=$(grep ^ENGINE_DATA_DIR= $ENV_FILE | cut -d= -f2); DATA=${DATA:-/var/lib/viora-engine}
H1=$(printf 'a%.0s' $(seq 64)); H2=$(printf 'b%.0s' $(seq 64))
install -d -o vioraengine -g vioraengine -m 0700 "$DATA/workspaces/$H1" "$DATA/workspaces/$H2"
echo "secret-of-account-b" > "$DATA/workspaces/$H2/private.txt"; chown vioraengine "$DATA/workspaces/$H2/private.txt"
mkdir -p "$DATA/identity"; printf 'viora:x:1000:1000::/home/viora:/bin/bash\n' > "$DATA/identity/passwd"; printf 'viora:x:1000:\n' > "$DATA/identity/group"; chown -R vioraengine "$DATA/identity"

sbx() { # run a command in the same sandbox the engine builds, as the engine user
  sudo -u vioraengine env -i PATH=/usr/bin:/bin node --input-type=module -e '
    import { bwrapArgs, sandboxEnv } from "/opt/viora-engine/src/sandbox.js";
    import { loadConfig } from "/opt/viora-engine/src/config.js";
    import { spawnSync } from "node:child_process"; import fs from "node:fs";
    const cfg = loadConfig({ ENGINE_SECRET: "x".repeat(40), ENGINE_DATA_DIR: process.argv[1] });
    const meta = fs.mkdtempSync("/tmp/vv-");
    const args = bwrapArgs(cfg, { workspace: process.argv[1] + "/workspaces/" + process.argv[2], metaDir: meta, identity: { passwd: process.argv[1] + "/identity/passwd", group: process.argv[1] + "/identity/group" }, network: false, env: sandboxEnv(cfg, { network: false }), program: ["bash", "-c", process.argv[3]] });
    const r = spawnSync("bwrap", args, { encoding: "utf8", timeout: 20000 });
    process.stdout.write((r.stdout || "") + (r.stderr || "")); process.exit(r.status ?? 1);
  ' "$DATA" "$1" "$2"
}
echo "== Sandbox =="
check "sandbox starts and the user is viora with home /home/viora" '[ "$(sbx $H1 "echo \$HOME; id -un" | tr "\n" " ")" = "/home/viora viora " ]'
check "another account's files are invisible" '! sbx $H1 "ls /var/lib /home; cat /var/lib/viora-engine/workspaces/*/private.txt; cat ../*/private.txt" | grep -q secret-of-account-b'
check "engine secrets are unreadable" '! sbx $H1 "cat /etc/viora-engine/env" | grep -q ENGINE_SECRET'
check "environment has no secrets" '! sbx $H1 "env" | grep -Eqi "secret|token|key"'
check "host root filesystem is not writable" '! sbx $H1 "touch /usr/x /etc/x /opt/x" '
check "no network by default" '! sbx $H1 "python3 -c \"import socket;socket.create_connection((\\\"1.1.1.1\\\",443),3)\""'
check "cloud metadata endpoint unreachable" '! sbx $H1 "python3 -c \"import socket;socket.create_connection((\\\"169.254.169.254\\\",80),3)\""'
check "files persist in the account home" 'sbx $H1 "echo ok > ~/persist.txt" && [ -f "$DATA/workspaces/$H1/persist.txt" ]'
echo "== Egress firewall (as the engine user, the same uid sandboxed commands run as) =="
check "metadata address blocked" '! sudo -u vioraengine timeout 5 curl -s -m 3 http://169.254.169.254/ '
check "direct HTTPS that skips the proxy is blocked" '! sudo -u vioraengine timeout 8 curl -s -m 5 -o /dev/null https://example.com/ '
check "private ranges blocked" '! sudo -u vioraengine timeout 5 curl -s -m 3 http://10.0.0.1/ '
check "an allowlisted host works through the proxy" 'sudo -u vioraengine timeout 15 curl -s -m 10 -o /dev/null -x http://127.0.0.1:8788 https://pypi.org/simple/'
check "a host outside the allowlist is refused by the proxy" '! sudo -u vioraengine timeout 15 curl -s -m 10 -o /dev/null -x http://127.0.0.1:8788 https://example.com/'
echo "== Limits =="
check "memory watchdog and timeout are configured" 'grep -q ENGINE_MEMORY_MB $ENV_FILE && grep -q ENGINE_TIMEOUT_SEC $ENV_FILE'
check "service cgroup has a hard memory cap" 'systemctl show viora-engine -p MemoryMax | grep -qv infinity'
rm -rf "$DATA/workspaces/$H1" "$DATA/workspaces/$H2"
echo; [ $FAILS = 0 ] && echo "All checks passed." || { echo "$FAILS check(s) failed. Do not enable Viora Linux until they pass."; exit 1; }
