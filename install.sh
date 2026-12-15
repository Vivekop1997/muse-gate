#!/usr/bin/env bash
# Installs Muse Gate on an Ubuntu/Debian cloud computer: Node, HTTPS, auto-start.
#   sudo bash install.sh                  -> https://<your-ip>.sslip.io
#   sudo bash install.sh muse.example.com -> your own domain (point its DNS here first)
# Safe to run again: it updates the app and keeps your settings and data.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo bash install.sh"; exit 1; }
command -v apt-get >/dev/null && [ -d /run/systemd/system ] || { echo "This needs Ubuntu or Debian with systemd."; exit 1; }
SRC=$(cd "$(dirname "$0")" && pwd); APP=/opt/muse-gate; CONF=/etc/muse-gate.env
export DEBIAN_FRONTEND=noninteractive

apt-get update -q
apt-get install -yq curl ca-certificates caddy
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null; then
  curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource.sh
  bash /tmp/nodesource.sh; rm -f /tmp/nodesource.sh
  apt-get install -yq nodejs
fi

if [ ! -f "$CONF" ]; then
  read -rsp "Paste the bot token from BotFather (it stays hidden), then press Enter: " TOKEN; echo
  read -rp "Your Telegram ID for /stats and /export (Enter to skip for now): " ADMIN
  (umask 077; printf 'BOT_TOKEN=%s\nADMIN_IDS=%s\n' "$TOKEN" "$ADMIN" > "$CONF")
fi

id musegate >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin musegate
mkdir -p "$APP"
cp -r "$SRC/server.js" "$SRC/index.html" "$SRC/config.json" "$SRC/assets" "$APP/"
chmod -R a+rX "$APP"

cat > /etc/systemd/system/muse-gate.service <<U
[Unit]
Description=Muse Gate website and Telegram bot
After=network-online.target
Wants=network-online.target
[Service]
User=musegate
EnvironmentFile=$CONF
Environment=HOST=127.0.0.1 PORT=3081 GATE_DB=/var/lib/muse-gate/gate.db
StateDirectory=muse-gate
StateDirectoryMode=0700
ExecStart=$(command -v node) $APP/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
U

if [ -n "${1:-}" ]; then SITE=$1
elif [ -f /etc/caddy/muse-gate.caddy ]; then SITE=$(head -1 /etc/caddy/muse-gate.caddy | cut -d' ' -f1)
else IP=$(curl -4fsS https://api.ipify.org); SITE="${IP//./-}.sslip.io"; fi
printf '%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:3081\n}\n' "$SITE" > /etc/caddy/muse-gate.caddy
touch /etc/caddy/Caddyfile
if grep -q '/usr/share/caddy' /etc/caddy/Caddyfile; then # stock welcome page, not somebody's site
  mv /etc/caddy/Caddyfile /etc/caddy/Caddyfile.original; : > /etc/caddy/Caddyfile
fi
grep -q muse-gate.caddy /etc/caddy/Caddyfile || printf '\nimport /etc/caddy/muse-gate.caddy\n' >> /etc/caddy/Caddyfile
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow 80/tcp; ufw allow 443/tcp; fi

systemctl daemon-reload
systemctl enable -q muse-gate caddy
systemctl restart muse-gate
systemctl reload-or-restart caddy
sleep 5
curl -fsS http://127.0.0.1:3081/healthz >/dev/null && echo "App: running" || echo "App: NOT running"
journalctl -u muse-gate -n 6 --no-pager -o cat
echo
echo "Your site: https://$SITE  (the first load can take a minute)"
echo "If it doesn't open, allow ports 80 and 443 in your cloud provider's firewall."
echo "Logs: journalctl -u muse-gate -f    Settings: $CONF, then: systemctl restart muse-gate"
