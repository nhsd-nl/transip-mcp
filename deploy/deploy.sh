#!/usr/bin/env bash
# Deploy transip-mcp to nhsd.dev from this Mac, over SSH. Safe to run again: every step checks what
# is already there.
#
#   deploy/deploy.sh          # build, test, ship, restart, check
#   deploy/deploy.sh --check  # only the checks
#
# The server hosts other sites. This script never restarts nginx (nginx -t, then reload), never
# touches another server block or certificate, and only writes under /opt/transip-mcp, its unit
# file and its nginx site.
#
# The server holds no TransIP credentials. Users bring their own through OAuth; they are sealed into
# the tokens with /opt/transip-mcp/seal.key (mode 600, never printed). Replacing that key logs every
# client out.
set -euo pipefail

HOST="${TRANSIP_MCP_HOST:-root@nhsd.dev}"
DOMAIN="${TRANSIP_MCP_DOMAIN:-transip-mcp.nhsd.dev}"
DIR=/opt/transip-mcp
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

say() { printf '\n== %s\n' "$*"; }
# One SSH connection for the whole run: the box drops bursts of new connections.
SOCK="$(mktemp -u /tmp/transip-mcp-ssh.XXXXXX)"
for attempt in 1 2 3 4 5; do
  ssh -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=yes -o ControlPath="$SOCK" -o ControlPersist=300 -fN "$HOST" && break
  [ "$attempt" = 5 ] && { echo "no SSH connection to $HOST" >&2; exit 1; }
  sleep 5
done
trap 'ssh -o ControlPath="$SOCK" -O exit "$HOST" 2>/dev/null || true' EXIT
remote() { ssh -o BatchMode=yes -o ControlPath="$SOCK" "$HOST" "$@"; }
push() { rsync -a -e "ssh -o ControlPath=$SOCK" "$@"; }

check() {
  say "checks over https"
  printf 'health:                   '; curl -s -o /dev/null -w '%{http_code}\n' "https://$DOMAIN/health"
  printf 'mcp without a token:      '; curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{}' "https://$DOMAIN/mcp"
  printf 'mcp with a forged token:  '; curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'authorization: Bearer tmcp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' -H 'content-type: application/json' -d '{}' "https://$DOMAIN/mcp"
  printf 'anything else:            '; curl -s -o /dev/null -w '%{http_code}\n' "https://$DOMAIN/"
  printf 'oauth metadata:           '; curl -s "https://$DOMAIN/.well-known/oauth-authorization-server" | python3 -c 'import json,sys; m=json.load(sys.stdin); print(m["issuer"], m["authorization_endpoint"])'
  printf 'resource metadata:        '; curl -s "https://$DOMAIN/.well-known/oauth-protected-resource/mcp" | python3 -c 'import json,sys; m=json.load(sys.stdin); print(m["resource"])'
  printf 'register evil redirect:   '; curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{"redirect_uris":["https://evil.example/cb"],"token_endpoint_auth_method":"none"}' "https://$DOMAIN/register"
  printf 'register claude.ai:       '; curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{"client_name":"deploy-check","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none"}' "https://$DOMAIN/register"
}

if [ "${1:-}" = "--check" ]; then check; exit 0; fi

say "user and directories"
remote "id transip-mcp >/dev/null 2>&1 || useradd --system --home-dir $DIR --shell /usr/sbin/nologin transip-mcp;
  mkdir -p $DIR/app; chmod 750 $DIR; node --version"


say "env and seal key"
# The env file only carries server settings; the old single-account settings are removed.
remote "touch $DIR/env; sed -i '/^TRANSIP_/d;/^MCP_AUTH_TOKEN/d;/^MCP_ALLOWED_HOSTS=/d;/^MCP_BASE_URL=/d;/^MCP_SEAL_KEY_FILE=/d' $DIR/env;
  printf 'MCP_BASE_URL=https://$DOMAIN\nMCP_SEAL_KEY_FILE=$DIR/seal.key\n' >> $DIR/env;
  rm -f $DIR/token $DIR/transip.key;
  [ -s $DIR/seal.key ] || (umask 077; openssl rand -hex 32 > $DIR/seal.key)"

say "build and ship"
(cd "$ROOT" && npm ci --silent && npm run build --silent && npm test --silent >/dev/null)
push --delete "$ROOT/dist" "$ROOT/package.json" "$ROOT/package-lock.json" "$HOST:$DIR/app/"
remote "cd $DIR/app && npm ci --omit=dev --silent --no-audit --no-fund"
remote "chown -R root:transip-mcp $DIR; chmod -R g-w,o-rwx $DIR;
  chown transip-mcp:transip-mcp $DIR/env $DIR/seal.key; chmod 600 $DIR/env $DIR/seal.key"

say "service"
push "$HERE/transip-mcp.service" "$HOST:/etc/systemd/system/transip-mcp.service"
remote 'systemctl daemon-reload; systemctl enable --quiet transip-mcp; systemctl restart transip-mcp; sleep 2;
  systemctl is-active transip-mcp; journalctl -u transip-mcp -n 3 --no-pager -o cat'

say "nginx and the certificate"
push "$HERE/nginx-transip-mcp.conf" "$HOST:/etc/nginx/sites-available/transip-mcp.new"
# set -e: without a certificate the TLS block must not be installed, or the next reload fails.
remote "set -e; if [ ! -d /etc/letsencrypt/live/$DOMAIN ]; then
    printf 'server {\n    listen 80;\n    server_name $DOMAIN;\n    location / { return 404; }\n}\n' > /etc/nginx/sites-available/transip-mcp;
    ln -sfn /etc/nginx/sites-available/transip-mcp /etc/nginx/sites-enabled/transip-mcp;
    nginx -t && systemctl reload nginx;
    certbot certonly --nginx -d $DOMAIN --non-interactive --deploy-hook 'systemctl reload nginx';
  fi;
  mv /etc/nginx/sites-available/transip-mcp.new /etc/nginx/sites-available/transip-mcp;
  ln -sfn /etc/nginx/sites-available/transip-mcp /etc/nginx/sites-enabled/transip-mcp;
  nginx -t && systemctl reload nginx"

check
