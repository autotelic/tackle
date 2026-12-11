#!/bin/sh
# Install the preview DNS resolver as a LaunchDaemon.
#
# Port 53 on the tailnet address is the one privileged piece of split DNS: Tailscale's admin
# console takes a nameserver address without a port, so an unprivileged 5354 cannot be used.
# This script only installs and starts the resolver; the split-DNS entry itself is still an
# admin-console action (see docs/preview-dns.md).
#
# Usage:
#   scripts/preview-dns-install.sh [domain] [tailnet-ip]
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DOMAIN=${1:-shaktitrees.localhost}
TS=${TAILSCALE_BIN:-/Applications/Tailscale.app/Contents/MacOS/Tailscale}
if [ "${2:-}" != "" ]; then
  ADDRESS=$2
elif [ -x "$TS" ]; then
  ADDRESS=$("$TS" ip -4 | head -1)
else
  ADDRESS=$(tailscale ip -4 | head -1)
fi
if [ -z "$ADDRESS" ]; then
  echo "preview-dns-install: no tailnet address; pass one as the second argument" >&2
  exit 1
fi

pnpm --dir "$ROOT" --filter @autotelic/stack build >/dev/null

PLIST=/Library/LaunchDaemons/dev.factory.preview-dns.plist
TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
node "$ROOT/packages/stack/dist/cli.js" dns plist \
  --domain "$DOMAIN" \
  --address "$ADDRESS" \
  --node "$(command -v node)" \
  --program "$ROOT/packages/stack/bin/stack.js" >"$TMP"

sudo install -m 644 "$TMP" "$PLIST"
sudo launchctl bootout "system/dev.factory.preview-dns" 2>/dev/null || true
sudo launchctl bootstrap system "$PLIST"

# macOS answers a domain from a resolver file without touching the Tailscale admin entry. It is
# also the per-Mac half of a split DNS the admin console cannot make: the same file works on a
# second Mac, with the first Mac's tailnet address as its nameserver.
printf 'nameserver %s\n' "$ADDRESS" | sudo tee "/etc/resolver/$DOMAIN" >/dev/null

echo "preview-dns-install: $DOMAIN -> $ADDRESS:53 (resolver and /etc/resolver/$DOMAIN)"
dig +short @"$ADDRESS" "app.$DOMAIN" A
dscacheutil -q host -a name "app.$DOMAIN" | grep ip_address || true
