#!/usr/bin/env bash
#
# Sets up or updates a transfer server: the part of Cloud Copy that carries the
# files. It has no web address, no sign-in and no database of its own. It takes
# its work from the database of the app and needs outgoing connections only.
#
#   sudo NAME=production BRANCH=main SERVER=google bash transfer-server.sh
#
# The first time, give the two secrets of the app on standard input, one per line
# (DATABASE_URL=... and CREDENTIALS_KEY=...), so they are not in the command line
# or its history. If the app has its Google keys in variables and not in Settings,
# give those too (GOOGLE_CLIENT_ID=..., GOOGLE_CLIENT_SECRET=...). Later runs keep them and only update the program.

set -euo pipefail

NAME="${NAME:?staging or production}"
BRANCH="${BRANCH:?main or orbitq}"
SERVER="${SERVER:?google or oracle}"
REPO_URL="${REPO_URL:-https://github.com/ganganarayan/cloudcopy.git}"
APP_USER="cloudcopy"
APP_DIR="/opt/cloudcopy-$NAME"
ENV_FILE="/etc/cloudcopy/$NAME.env"

log() { printf '\n==> %s\n' "$1"; }
[[ "$(id -u)" -eq 0 ]] || { echo "Run as root (use sudo)." >&2; exit 1; }

if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]]; then
  log "Installing Node 20"
  apt-get update -y
  apt-get install -y curl ca-certificates git
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
id "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$APP_USER"

if [[ ! -f "$ENV_FILE" ]]; then
  log "Writing $ENV_FILE"
  SECRETS="$(grep -E '^(DATABASE_URL|CREDENTIALS_KEY|GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET)=.+' || true)"
  [[ "$(grep -cE '^(DATABASE_URL|CREDENTIALS_KEY)=' <<<"$SECRETS")" -eq 2 ]] || { echo "DATABASE_URL and CREDENTIALS_KEY are needed on standard input." >&2; exit 1; }
  # The database is reached over the internet, so only with encryption.
  if ! grep -q 'sslmode=' <<<"$SECRETS"; then
    SECRETS="$(sed -E '/^DATABASE_URL=.*\?/ s/$/\&sslmode=no-verify/; /^DATABASE_URL=[^?]*$/ s/$/?sslmode=no-verify/' <<<"$SECRETS")"
  fi
  # One file needs about 64 MB, and the list of a large MEGA account needs room too.
  MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
  if [[ "$MEM_MB" -lt 1500 ]]; then FILES=3 BUDGET=256; else FILES=8 BUDGET=640; fi
  install -d -m 700 /etc/cloudcopy
  (
    umask 077
    cat > "$ENV_FILE" <<CONF
NODE_ENV=production
LOG_LEVEL=info
TRANSFER_SERVER=$SERVER
ENGINE_MAX_FILES=$FILES
ENGINE_MEMORY_BUDGET_MB=$BUDGET
$SECRETS
CONF
  )
fi

log "Getting the program ($BRANCH)"
if [[ ! -d "$APP_DIR/.git" ]]; then
  install -d -o "$APP_USER" -g "$APP_USER" "$APP_DIR"
  sudo -u "$APP_USER" git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$APP_DIR"
else
  sudo -u "$APP_USER" git -C "$APP_DIR" fetch --depth 1 origin "$BRANCH"
  sudo -u "$APP_USER" git -C "$APP_DIR" checkout -f -B "$BRANCH" FETCH_HEAD
fi

log "Building"
sudo -u "$APP_USER" bash -lc "cd '$APP_DIR' && npm ci && npm run build -w @cloudcopy/server"

log "Starting"
cp "$APP_DIR/deploy/transfer-server.service" /etc/systemd/system/cloudcopy@.service
systemctl daemon-reload
systemctl enable "cloudcopy@$NAME"
systemctl restart "cloudcopy@$NAME"

# A Google Cloud machine is paid by the hour, so it may turn itself off when idle. It only
# does once /etc/cloudcopy/autosleep exists: create that after the app can turn it on again
# (Settings > Google Cloud machine). Oracle's machine is free and stays on.
if [[ "$SERVER" == "google" ]]; then
  command -v psql >/dev/null 2>&1 || apt-get install -y postgresql-client
  install -m 755 "$APP_DIR/deploy/autosleep.sh" /usr/local/bin/cloudcopy-autosleep
  cp "$APP_DIR/deploy/cloudcopy-autosleep.service" "$APP_DIR/deploy/cloudcopy-autosleep.timer" /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable --now cloudcopy-autosleep.timer
fi
sleep 5
systemctl --no-pager --lines=0 status "cloudcopy@$NAME" | head -4
