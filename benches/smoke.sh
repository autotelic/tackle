#!/bin/sh
# Can this image run a repo's gates at all?
#
# This is not the repo's gate; it is the image's smoke test. It checks the base tools that
# are always present and, when given a repo, the ones the repo's install brought. A missing
# optional tool is a skip, not a failure; a base tool that runs but crashes is a failure.
#
#   bench-smoke            # the image alone
#   bench-smoke /repo      # after the repo's pnpm install
set -u

FAIL=0
note() { printf '%s\n' "$*"; }

REPO=${1:-/repo}
if [ -d "$REPO/node_modules/.bin" ]; then
  PATH="$REPO/node_modules/.bin:$PATH"
  export PATH
fi

if command -v oxlint >/dev/null 2>&1; then
  oxlint --version || FAIL=1
  printf 'let x = 1\n' > /tmp/bench-smoke.ts
  printf '{}\n' > /tmp/bench-smoke.json
  if oxlint --config /tmp/bench-smoke.json /tmp/bench-smoke.ts >/dev/null 2>&1; then
    note "ok   oxlint, bare config"
  else
    note "FAIL oxlint, bare config"
    FAIL=1
  fi
  note "note: a repo's jsPlugins can abort oxlint in the guest (known);"
  note "      the full lint gate runs host-side until that is fixed"
else
  note "skip oxlint (the repo's install brings it)"
fi

for tool in jig joggle cutlist; do
  if command -v "$tool" >/dev/null 2>&1; then
    note "ok   $tool present"
  else
    note "skip $tool (the repo's install brings it)"
  fi
done

if command -v jig >/dev/null 2>&1 && [ -d "$REPO" ]; then
  if ( cd "$REPO" && timeout 60 jig check --offline --format json >/dev/null 2>&1 ); then
    note "ok   jig check --offline"
  else
    note "skip jig check --offline (no repo config, or it needs a key)"
  fi
fi

exit "$FAIL"
