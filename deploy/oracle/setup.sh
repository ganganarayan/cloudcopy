#!/usr/bin/env bash
#
# Cloud Copy, one-command setup for an Oracle Cloud (OCI) VM.
# Installs Node 20, PostgreSQL and Caddy, builds the app, creates the database,
# installs the systemd service, and opens the VM firewall for 80 and 443.
#
# Run as root on a fresh Always Free VM (Oracle Linux 8/9 or Ubuntu 22.04):
#   sudo REPO_URL=https://github.com/ganganarayan/cloudcopy.git BRANCH=main \
#        DOMAIN=cloudcopy.example.com bash setup.sh
#
# DOMAIN is optional. If set, Caddy is configured and started for HTTPS. If not,
# the app still starts on loopback 8080 and you add the domain later.
# Re-running is safe: every step checks before it acts.

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/ganganarayan/cloudcopy.git}"
BRANCH="${BRANCH:-main}"
DOMAIN="${DOMAIN:-}"
APP_USER="cloudcopy"
APP_DIR="/opt/cloudcopy"

log() { printf '\n==> %s\n' "$1"; }

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root (use sudo)." >&2
  exit 1
fi

# --- package manager -------------------------------------------------------
if command -v apt-get >/dev/null 2>&1; then
  PKG="apt"
elif command -v dnf >/dev/null 2>&1; then
  PKG="dnf"
else
  echo "No supported package manager (need apt or dnf)." >&2
  exit 1
fi
log "Package manager: $PKG"

# --- base tools ------------------------------------------------------------
log "Installing base tools"
if [[ "$PKG" == "apt" ]]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y curl ca-certificates gnupg git openssl
else
  dnf install -y curl ca-certificates git openssl
fi

# --- Node 20 ---------------------------------------------------------------
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]]; then
  log "Installing Node 20"
  if [[ "$PKG" == "apt" ]]; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  else
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  fi
else
  log "Node already present: $(node -v)"
fi

# --- PostgreSQL ------------------------------------------------------------
log "Installing PostgreSQL"
if [[ "$PKG" == "apt" ]]; then
  apt-get install -y postgresql
else
  dnf install -y postgresql-server postgresql
  if [[ ! -f /var/lib/pgsql/data/PG_VERSION ]]; then
    postgresql-setup --initdb
  fi
fi
systemctl enable --now postgresql

# --- Caddy -----------------------------------------------------------------
if ! command -v caddy >/dev/null 2>&1; then
  log "Installing Caddy"
  if [[ "$PKG" == "apt" ]]; then
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    apt-get install -y caddy
  else
    dnf install -y 'dnf-command(copr)'
    dnf copr enable -y @caddy/caddy || true
    dnf install -y caddy
  fi
else
  log "Caddy already present"
fi

# --- app user + checkout ---------------------------------------------------
if ! id "$APP_USER" >/dev/null 2>&1; then
  log "Creating service user $APP_USER"
  useradd --system --create-home --shell /usr/sbin/nologin "$APP_USER" 2>/dev/null \
    || useradd --system --create-home --shell /sbin/nologin "$APP_USER"
fi
mkdir -p "$APP_DIR"
chown "$APP_USER":"$APP_USER" "$APP_DIR"

if [[ -d "$APP_DIR/.git" ]]; then
  log "Updating checkout ($BRANCH)"
  sudo -u "$APP_USER" git -C "$APP_DIR" fetch --depth 1 origin "$BRANCH"
  sudo -u "$APP_USER" git -C "$APP_DIR" checkout -f "$BRANCH"
  sudo -u "$APP_USER" git -C "$APP_DIR" reset --hard "origin/$BRANCH"
else
  log "Cloning $REPO_URL ($BRANCH)"
  sudo -u "$APP_USER" git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$APP_DIR"
fi

# --- build -----------------------------------------------------------------
log "Installing dependencies and building (this runs on the VM, not your laptop)"
sudo -u "$APP_USER" bash -lc "cd '$APP_DIR' && npm ci && npm run build"
# tsup bundles the server but does not copy the SQL migrations. The app looks for
# them next to the built entry, so mirror them there (same as the Docker image).
# The old copy goes first: cp into a folder that exists would nest it one level down.
sudo -u "$APP_USER" bash -lc "rm -rf '$APP_DIR/apps/server/dist/migrations' && cp -r '$APP_DIR/apps/server/src/db/migrations' '$APP_DIR/apps/server/dist/migrations'"

# --- database role + db ----------------------------------------------------
log "Configuring database"
DB_PW_FILE="$APP_DIR/.db_password"
if [[ ! -f "$DB_PW_FILE" ]]; then
  openssl rand -hex 24 > "$DB_PW_FILE"
  chmod 600 "$DB_PW_FILE"
  chown "$APP_USER":"$APP_USER" "$DB_PW_FILE"
fi
DB_PW="$(cat "$DB_PW_FILE")"
sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='cloudcopy'" | grep -q 1 \
  || sudo -u postgres psql -c "CREATE ROLE cloudcopy LOGIN PASSWORD '${DB_PW}';"
sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='cloudcopy'" | grep -q 1 \
  || sudo -u postgres createdb -O cloudcopy cloudcopy
# Allow password login on loopback for the cloudcopy role.
PG_HBA="$(sudo -u postgres psql -tAc 'SHOW hba_file')"
if ! grep -q "cloudcopy" "$PG_HBA" 2>/dev/null; then
  echo "host    cloudcopy    cloudcopy    127.0.0.1/32    scram-sha-256" >> "$PG_HBA"
  echo "host    cloudcopy    cloudcopy    ::1/128         scram-sha-256" >> "$PG_HBA"
  systemctl reload postgresql
fi

# --- .env ------------------------------------------------------------------
ENV_FILE="$APP_DIR/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  log "Writing starter .env (fill PUBLIC_URL and the Google keys before using Drive)"
  CRED_KEY="$(openssl rand -base64 32)"
  sed \
    -e "s#postgres://cloudcopy:REPLACED_BY_SETUP@localhost:5432/cloudcopy#postgres://cloudcopy:${DB_PW}@localhost:5432/cloudcopy#" \
    -e "s#^CREDENTIALS_KEY=.*#CREDENTIALS_KEY=${CRED_KEY}#" \
    "$APP_DIR/deploy/oracle/env.example" > "$ENV_FILE"
  if [[ -n "$DOMAIN" ]]; then
    sed -i "s#^PUBLIC_URL=.*#PUBLIC_URL=https://${DOMAIN}#" "$ENV_FILE"
  fi
  chmod 600 "$ENV_FILE"
  chown "$APP_USER":"$APP_USER" "$ENV_FILE"
else
  log ".env already exists, leaving it untouched"
fi

# --- systemd service -------------------------------------------------------
log "Installing systemd service"
cp "$APP_DIR/deploy/oracle/cloudcopy.service" /etc/systemd/system/cloudcopy.service
systemctl daemon-reload
systemctl enable cloudcopy
systemctl restart cloudcopy

# --- Caddy (only if a domain was given) ------------------------------------
if [[ -n "$DOMAIN" ]]; then
  log "Configuring Caddy for https://$DOMAIN"
  sed "s/cloudcopy.example.com/${DOMAIN}/" "$APP_DIR/deploy/oracle/Caddyfile" > /etc/caddy/Caddyfile
  systemctl enable caddy
  systemctl restart caddy
else
  log "No DOMAIN set. Skipping Caddy. Set a domain later, then re-run with DOMAIN=..."
fi

# --- VM firewall (80, 443) -------------------------------------------------
log "Opening the VM firewall for 80 and 443"
if systemctl is-active --quiet firewalld 2>/dev/null; then
  firewall-cmd --permanent --add-service=http
  firewall-cmd --permanent --add-service=https
  firewall-cmd --reload
elif command -v iptables >/dev/null 2>&1; then
  iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport 80 -j ACCEPT
  iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport 443 -j ACCEPT
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save || true
  else
    mkdir -p /etc/iptables && iptables-save > /etc/iptables/rules.v4 || true
  fi
fi

cat <<DONE

==========================================================================
Cloud Copy is installed.

  Service:   systemctl status cloudcopy
  Logs:      journalctl -u cloudcopy -f
  Local app: http://127.0.0.1:8080/healthz

Still to do (only you can do these):

  1. OCI Security List / NSG: in the Oracle console, add ingress rules allowing
     TCP 80 and 443 from 0.0.0.0/0 to this VM's subnet. The VM firewall above is
     only half the story on OCI; the cloud Security List is the other half.

  2. Point a hostname at this VM's public IP (a real domain or a free DuckDNS
     subdomain), then re-run this script with DOMAIN=that-host to enable HTTPS.
     No DNS handy? Use <dash-separated-public-ip>.nip.io as a quick start.

  3. Put PUBLIC_URL (https://your-host) and GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
     into $ENV_FILE, then: systemctl restart cloudcopy

  4. In Google Cloud Console, add this redirect URI to your OAuth client:
     https://your-host/api/v1/accounts/gdrive/callback
==========================================================================
DONE
