#!/usr/bin/env bash
#
# Turns this transfer server off when no app it serves has had a transfer on it for
# IDLE_MIN minutes, or when all that is left waits for a destination's daily upload
# limit to reset (more than WAIT_MIN minutes away). A stopped Google Cloud machine costs nothing for its processor and
# memory. The app turns it on again when a transfer is started for it (Settings > Google
# Cloud machine), and the Oracle machine turns it on when the daily window resets. Runs every minute from cloudcopy-autosleep.timer, as root.
#
# On only while /etc/cloudcopy/autosleep exists. To keep the machine on:
#   sudo rm /etc/cloudcopy/autosleep

set -uo pipefail

IDLE_MIN=5
# Sleep through a daily-limit wait only when it lasts at least this long.
WAIT_MIN=20
# A machine that was just turned on first gets time to take its work.
MIN_UPTIME_SEC=600

[[ -f /etc/cloudcopy/autosleep ]] || exit 0
(( $(cut -d. -f1 /proc/uptime) >= MIN_UPTIME_SEC )) || exit 0

checked=0
for env in /etc/cloudcopy/*.env; do
  [[ -f "$env" ]] || continue
  name="$(basename "$env" .env)"
  systemctl is-active --quiet "cloudcopy@$name" || continue
  url="$(grep '^DATABASE_URL=' "$env" | cut -d= -f2- | sed 's/sslmode=no-verify/sslmode=require/')"
  server="$(grep '^TRANSFER_SERVER=' "$env" | cut -d= -f2-)"
  [[ "$server" =~ ^[a-z]+$ ]] || exit 0
  # Busy: a transfer that needs this server, or one that ended or changed in the last minutes.
  # A running transfer whose destination reached its daily limit (Settings, 730 GB unless
  # changed) does not need the server until the window resets.
  # When the database cannot be asked, the machine stays on.
  n="$(psql "$url" -tAX -c "
    select count(*) from jobs j
    left join provider_accounts pa on pa.id = j.dest_account_id
    where j.server = '$server' and (
      (j.state not in ('completed', 'failed', 'cancelled', 'paused')
        and not (j.state = 'running'
          and coalesce(pa.uploaded_24h, 0) >= coalesce((select (value->>'dailyCapGb')::numeric from settings where key = 'engine.limits'), 730) * 1e9
          and pa.uploaded_24h_reset_at > now() + interval '$WAIT_MIN minutes'))
      or j.updated_at > now() - interval '$IDLE_MIN minutes')" 2>/dev/null)" || exit 0
  [[ "$n" == "0" ]] || exit 0
  checked=$((checked + 1))
done
# Nothing running here at all: someone is working on the machine, leave it on.
(( checked > 0 )) || exit 0

logger -t cloudcopy-autosleep "no transfer can go on for now, turning the machine off"
systemctl poweroff
