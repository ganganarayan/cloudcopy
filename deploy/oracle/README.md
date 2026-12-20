# Cloud Copy on Oracle Cloud (free egress)

> This sets up a complete, separate copy of the app with its own address and sign-in.
> The normal setup is one app on Railway with transfer servers behind it: see
> "Transfer servers" in the main README and deploy/transfer-server.sh.

Run Cloud Copy on an Oracle Cloud Always Free VM so the 3 TB MEGA to Google
Drive transfer uses Oracle's free egress (about 10 TB per month) instead of
billed Railway egress. The app is identical to the Railway build: streaming,
chunked, Postgres checkpoints, auto resume after a restart. Because it streams,
it needs almost no disk, unlike tools that stage whole files.

Added: 18-12-2026.

## Why Oracle for this job

- Always Free Ampere A1 shape: up to 4 ARM cores and 24 GB RAM, free.
- About 10 TB per month outbound free, which covers a 3 TB upload with room to
  spare. The MEGA download leg is inbound and does not count.
- The daily limiter is still Google Drive's 750 GB per day per account, so 3 TB
  takes about 4 days regardless of host. That is expected.

## What only you can do (Oracle console)

1. Create an Always Free VM. Ampere A1 (ARM), Oracle Linux 9 or Ubuntu 22.04.
   Give it a public IP. Boot volume at the default size is plenty, since the app
   streams and does not stage files to disk.
2. Open the VM's subnet Security List (or an NSG) for ingress TCP 80 and 443
   from 0.0.0.0/0. This is the step people miss: on OCI the cloud Security List
   and the VM's own firewall are two separate gates, and both must allow 80/443.
   The setup script opens the VM firewall; the Security List is yours to open.
3. Point a hostname at the VM's public IP. A real domain or a free DuckDNS
   subdomain is the reliable choice. No DNS to hand? Use the VM public IP with
   nip.io, for example 1-2-3-4.nip.io.

## One command on the VM

SSH in, then run (as root):

```bash
sudo REPO_URL=https://github.com/ganganarayan/cloudcopy.git \
     BRANCH=main \
     DOMAIN=your-host.example.com \
     bash <(curl -fsSL https://raw.githubusercontent.com/ganganarayan/cloudcopy/main/deploy/oracle/setup.sh)
```

Or clone first and run deploy/oracle/setup.sh. It installs Node 20, PostgreSQL
and Caddy, builds the app, creates the database, writes a starter .env (with a
generated database password and CREDENTIALS_KEY), installs the systemd service,
opens the VM firewall, and starts everything. Re-running is safe.

DOMAIN is optional. Without it the app still runs on loopback 8080 and you add
HTTPS later by re-running with DOMAIN set.

## Finish the Google side

1. Open https://your-host, sign in as the super admin and go to Settings.
2. Enter the Google client ID and secret there. They are stored encrypted and
   work at once, without a restart.
3. In Google Cloud Console, Credentials, your OAuth client, add this exact
   redirect URI (Settings shows it with a Copy button):
   `https://your-host/api/v1/accounts/gdrive/callback`

## Verify

```bash
systemctl status cloudcopy          # active (running)
journalctl -u cloudcopy -f          # live logs
curl -s http://127.0.0.1:8080/healthz   # {"status":"ok",...}
curl -s https://your-host/healthz       # same, through Caddy TLS
```

Then open https://your-host, connect MEGA and Google Drive, pick a source and a
destination folder, set the conflict policy to Skip if it already exists, and
start the transfer.

## Operating a multi-day run

- Resume is automatic. If the VM reboots or the process restarts, systemd brings
  Cloud Copy back and it resumes every in-flight file from its last committed
  offset. Nothing restarts from zero.
- Watch progress in the app, or with `journalctl -u cloudcopy -f`.
- MEGA source account needs a transfer quota of at least 3 TB for the month, or
  MEGA throttles the download. Check your MEGA plan.
- Google Drive stops accepting uploads after 750 GB in a day and resumes the
  next window. Daily-cap aware pausing is the next planned engine change; until
  then, a file blocked by the daily cap retries and may need a manual retry when
  the window resets.

## Files here

- setup.sh: one-command VM bootstrap (idempotent).
- cloudcopy.service: systemd unit, Restart=always.
- Caddyfile: reverse proxy with automatic HTTPS, WebSocket passthrough.
- env.example: environment template (setup.sh fills the secrets).

## Same setup on Google Cloud

setup.sh also runs unchanged on a Google Compute Engine VM with Ubuntu 22.04.
The app detects which cloud it is on, and the "Run transfers on" dropdown
switches between the Google and Oracle copies. Each copy has its own database,
sign-in and connected accounts.

Use the Standard network tier. Google lists data sent from a VM to Google Drive
as "No charge"; check the billing report after a small test before a large run.
On a VM with 2 GB of RAM, add 2 GB of swap before running setup.sh.
