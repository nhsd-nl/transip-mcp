#!/usr/bin/env bash
# Deploy transip-mcp to nhsd.dev from this Mac, over SSH. Safe to run again: every step checks what
# is already there.
#
#   deploy/deploy.sh                          # build, ship, restart, check
#   deploy/deploy.sh --key login path/to.key  # also install the TransIP key pair, then deploy
#   deploy/deploy.sh --check                  # only the checks
#
# The server hosts other sites. This script never restarts nginx (nginx -t, then reload), never
# touches another server block or certificate, and only writes under /opt/transip-mcp, its unit
# file and its nginx site.
#
# Secrets stay on the server: /opt/transip-mcp/env (TransIP login and settings), transip.key (the
# private key) and token (the bearer token clients send), all mode 600 and owned by the service
# user. The bearer token is never printed; clients read it with ssh (see README).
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
  token=$(remote "cat $DIR/token")
  init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"deploy","version":"0"}}}'
  say "checks over https"
  printf 'health:                  '; curl -s -o /dev/null -w '%{http_code}\n' "https://$DOMAIN/health"
  printf 'mcp without the token:   '; curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d "$init" "https://$DOMAIN/mcp"
  printf 'mcp with a wrong token:  '; curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'authorization: Bearer nope' -H 'content-type: application/json' -d "$init" "https://$DOMAIN/mcp"
  printf 'anything else:           '; curl -s -o /dev/null -w '%{http_code}\n' "https://$DOMAIN/"
  printf 'initialize:              '
  curl -s -X POST -H "authorization: Bearer $token" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -d "$init" "https://$DOMAIN/mcp" |
    python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(r["serverInfo"]["name"], r["serverInfo"]["version"])'
  printf 'list_domains:            '
  curl -s -X POST -H "authorization: Bearer $token" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_domains","arguments":{}}}' "https://$DOMAIN/mcp" |
    python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; t=r["content"][0]["text"]; print("error: "+t if r.get("isError") else str(len(json.loads(t)))+" domains")'
}

if [ "${1:-}" = "--check" ]; then check; exit 0; fi

say "user and directories"
remote "id transip-mcp >/dev/null 2>&1 || useradd --system --home-dir $DIR --shell /usr/sbin/nologin transip-mcp;
  mkdir -p $DIR/app; chmod 750 $DIR; node --version"

if [ "${1:-}" = "--key" ]; then
  login="${2:?usage: deploy.sh --key <transip-login> <private-key-file>}"
  keyfile="${3:?usage: deploy.sh --key <transip-login> <private-key-file>}"
  say "TransIP key pair for $login"
  push --chmod=F600 "$keyfile" "$HOST:$DIR/transip.key"
  remote "touch $DIR/env; sed -i '/^TRANSIP_LOGIN=/d;/^TRANSIP_PRIVATE_KEY_FILE=/d;/^TRANSIP_DEMO=/d' $DIR/env;
    printf 'TRANSIP_LOGIN=%s\nTRANSIP_PRIVATE_KEY_FILE=$DIR/transip.key\n' '$login' >> $DIR/env"
fi

say "env and bearer token"
# Defaults for a first run: the public demo account until a key pair is installed, and no orders.
remote "[ -s $DIR/env ] || printf 'TRANSIP_DEMO=true\nTRANSIP_ALLOW_ORDERS=false\n' > $DIR/env;
  grep -q '^MCP_AUTH_TOKEN_FILE=' $DIR/env || echo 'MCP_AUTH_TOKEN_FILE=$DIR/token' >> $DIR/env;
  grep -q '^MCP_ALLOWED_HOSTS=' $DIR/env || echo 'MCP_ALLOWED_HOSTS=$DOMAIN' >> $DIR/env"
first_token=$(remote "if [ ! -s $DIR/token ]; then openssl rand -hex 32 > $DIR/token; cat $DIR/token; fi")

say "build and ship"
(cd "$ROOT" && npm ci --silent && npm run build --silent && npm test --silent >/dev/null)
push --delete "$ROOT/dist" "$ROOT/package.json" "$ROOT/package-lock.json" "$HOST:$DIR/app/"
remote "cd $DIR/app && npm ci --omit=dev --silent --no-audit --no-fund"
remote "chown -R root:transip-mcp $DIR; chmod -R g-w,o-rwx $DIR;
  chown transip-mcp:transip-mcp $DIR/env $DIR/token; chmod 600 $DIR/env $DIR/token;
  [ -f $DIR/transip.key ] && chown transip-mcp:transip-mcp $DIR/transip.key && chmod 600 $DIR/transip.key || true"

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
if [ -n "$first_token" ]; then
  echo
  echo "A new bearer token was created. It is not printed; read it on the server:"
  echo "  ssh $HOST cat $DIR/token"
fi
