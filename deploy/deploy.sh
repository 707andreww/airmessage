#!/usr/bin/env bash
# Installs or updates AirMessage on this server. Safe to run again.
#   SETUP_PIN=12345678 ./deploy/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }

if ! command -v docker >/dev/null; then
  say "Installing Docker"
  curl -fsSL https://get.docker.com | as_root sh
fi
docker() { if [ -w /var/run/docker.sock ]; then command docker "$@"; else sudo docker "$@"; fi; }
docker compose version >/dev/null

touch .env && chmod 600 .env
setting() { sed -n "s/^$1=//p" .env | tail -1; }
save() { sed -i "/^$1=/d" .env; echo "$1=$2" >> .env; }
free_port() { local p=8787; while ss -ltnH "sport = :$p" | grep -q .; do p=$((p + 1)); done; echo "$p"; }

[ -n "${DOMAIN:-}" ] && save DOMAIN "$DOMAIN"
[ -n "$(setting DOMAIN)" ] || save DOMAIN am.707andreww.site
[ -n "${SETUP_PIN:-}" ] && save SETUP_PIN "$SETUP_PIN"
[ -n "$(setting SETUP_PIN)" ] || save SETUP_PIN "$(tr -dc 0-9 </dev/urandom | head -c 8 || true)"
[ -n "$(setting PORT)" ] || save PORT "$(free_port)"
domain=$(setting DOMAIN) port=$(setting PORT)

say "Building and starting AirMessage"
docker compose up -d --build --wait app

say "Setting up HTTPS for $domain"
owner=$(as_root ss -ltnpH 'sport = :443' || true)
if docker compose --profile caddy ps -q caddy 2>/dev/null | grep -q .; then
  echo "Already handled by AirMessage's own Caddy."
elif [ -z "$owner" ] && pgrep -x cloudflared >/dev/null; then
  echo "This server uses a Cloudflare Tunnel. In the tunnel's public hostnames, add $domain with the service http://localhost:$port"
elif [ -z "$owner" ]; then
  docker compose --profile caddy up -d caddy
  echo "Started Caddy, which gets its own certificate. Ports 80 and 443 must be open in Oracle's security list and this server's firewall."
elif grep -q '"nginx"' <<<"$owner"; then
  site=/etc/nginx/conf.d/airmessage.conf
  if as_root grep -rqs "server_name.*$domain" /etc/nginx/; then
    echo "nginx already has a site for $domain, so I left it alone."
  else
    sed -e "s/DOMAIN/$domain/" -e "s/PORT/$port/" deploy/nginx.conf | as_root tee "$site" >/dev/null
    if ! as_root nginx -t; then
      as_root rm "$site"
      echo "nginx rejected the new site, so I removed it. Nothing else changed."; exit 1
    fi
    as_root nginx -s reload
    if command -v certbot >/dev/null; then
      as_root certbot --nginx -d "$domain" --non-interactive --agree-tos --register-unsafely-without-email --redirect ||
        echo "certbot couldn't get a certificate. Check that $domain points here, then run: sudo certbot --nginx -d $domain"
    else
      echo "Added an nginx site on port 80. Install certbot, then run: sudo certbot --nginx -d $domain"
    fi
  fi
elif grep -q '"caddy"' <<<"$owner" && [ -f /etc/caddy/Caddyfile ]; then
  if as_root grep -q "$domain" /etc/caddy/Caddyfile; then
    echo "Caddy already has a site for $domain, so I left it alone."
  else
    as_root cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-airmessage
    printf '\n%s {\n\treverse_proxy 127.0.0.1:%s\n}\n' "$domain" "$port" | as_root tee -a /etc/caddy/Caddyfile >/dev/null
    if ! as_root caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
      as_root cp /etc/caddy/Caddyfile.before-airmessage /etc/caddy/Caddyfile
      echo "Caddy rejected the new site, so I put the old file back."; exit 1
    fi
    as_root systemctl reload caddy
    echo "Added $domain to Caddy."
  fi
else
  echo "Something I don't recognize is using port 443:"
  echo "$owner"
  echo "Point $domain at http://127.0.0.1:$port in it, with WebSockets on and uploads up to 100 MB."
fi

say "Done"
echo "Open https://$domain and enter setup PIN $(setting SETUP_PIN)"
ip=$(curl -4fsS -m 5 https://ifconfig.me || true)
[ -z "$ip" ] || echo "In MongoDB Atlas, open Network Access and allow this server's IP address: $ip"
echo "(If you've already finished setup, the PIN does nothing.)"
