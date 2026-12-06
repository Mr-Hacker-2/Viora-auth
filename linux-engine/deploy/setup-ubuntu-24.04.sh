#!/usr/bin/env bash
# Provisions a fresh Ubuntu Server 24.04 LTS host for the Viora Linux Engine. Run as root from a checkout of linux-engine/:
#   sudo bash deploy/setup-ubuntu-24.04.sh
# Everything installed comes from Ubuntu's own free repositories. Nothing here creates a paid service.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 1; }
. /etc/os-release
[ "$ID" = ubuntu ] && [ "$VERSION_ID" = "24.04" ] || { echo "This script is for Ubuntu 24.04 LTS (found $PRETTY_NAME)."; exit 1; }
HERE="$(cd "$(dirname "$0")/.." && pwd)"

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends bubblewrap nftables nodejs npm python3 python3-pip python3-venv git build-essential curl ca-certificates jq unzip zip tar procps util-linux debian-keyring caddy 2>&1 | tail -3

id vioraengine >/dev/null 2>&1 || useradd --system --home-dir /var/lib/viora-engine --shell /usr/sbin/nologin vioraengine
id vioraproxy >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin vioraproxy
install -d -o vioraengine -g vioraengine -m 0750 /var/lib/viora-engine
install -d -o root -g vioraengine -m 0750 /etc/viora-engine
rm -rf /opt/viora-engine && install -d -m 0755 /opt/viora-engine
cp -r "$HERE/src" "$HERE/sandbox" "$HERE/package.json" /opt/viora-engine/
chmod -R go-w /opt/viora-engine

if [ ! -f /etc/viora-engine/env ]; then
  umask 077
  cat > /etc/viora-engine/env <<ENVEOF
# Secrets and limits for the Viora Linux Engine. Readable only by root and the engine's service account.
ENGINE_SECRET=$(head -c 48 /dev/urandom | base64 | tr -d '/+=\n' | head -c 64)
ENGINE_HOST=127.0.0.1
ENGINE_PORT=8787
ENGINE_DATA_DIR=/var/lib/viora-engine
ENGINE_BACKEND=bwrap
ENGINE_TIMEOUT_SEC=30
ENGINE_MEMORY_MB=1024
ENGINE_DISK_QUOTA_MB=2048
ENGINE_MAX_CONCURRENT=2
# The proxy is a separate service under its own user (see nftables-viora.conf), so the engine must not start its own.
ENGINE_PROXY_EMBEDDED=0
ENVEOF
  chown root:vioraengine /etc/viora-engine/env; chmod 0640 /etc/viora-engine/env
  echo "Generated ENGINE_SECRET in /etc/viora-engine/env. Copy it to Render as LINUX_ENGINE_SECRET. Never paste it anywhere else."
fi

install -m 0644 "$HERE/deploy/apparmor-bwrap" /etc/apparmor.d/bwrap
apparmor_parser -r /etc/apparmor.d/bwrap 2>/dev/null || echo "NOTE: could not load the AppArmor profile; verify-host.sh will tell you if sandboxes cannot start."
install -m 0644 "$HERE/deploy/nftables-viora.conf" /etc/nftables.d-viora.conf
nft -f /etc/nftables.d-viora.conf
grep -q 'nftables.d-viora.conf' /etc/nftables.conf || echo 'include "/etc/nftables.d-viora.conf"' >> /etc/nftables.conf
systemctl enable nftables >/dev/null 2>&1 || true
install -m 0644 "$HERE/deploy/viora-engine.service" /etc/systemd/system/viora-engine.service
install -m 0644 "$HERE/deploy/viora-engine-proxy.service" /etc/systemd/system/viora-engine-proxy.service
[ -f /etc/viora-engine/proxy.env ] || { echo '# Optional: ENGINE_NET_ALLOW=pypi.org,files.pythonhosted.org,...  (comma-separated; a leading dot means the name and everything below it)' > /etc/viora-engine/proxy.env; chmod 0644 /etc/viora-engine/proxy.env; }
systemctl daemon-reload
systemctl enable --now viora-engine-proxy viora-engine
echo "Done. Next: configure Caddy (deploy/Caddyfile.example), then run: sudo bash deploy/verify-host.sh"
