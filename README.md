# Cloud Copy

Streams files **directly between cloud providers** (MEGA ↔ Google Drive, both ways) through a server — data never touches your disk and never routes through your PC. Close the browser or shut off your machine and transfers keep running; they survive server restarts by checkpointing to PostgreSQL. Chunked, resumable, multi-terabyte capable.

## Run it locally (no Docker needed)

```bash
npm install
npm run dev          # server on http://localhost:8080 (auto-starts an embedded PostgreSQL)
npm run dev:web      # in a second terminal → Vite UI on http://localhost:5173
```

`npm run dev` needs no configuration: it spins up a persistent embedded PostgreSQL under `.dev/` and generates a local credentials key. Open **http://localhost:5173**.

- **MEGA**: enter email + password in the Accounts panel → browse and select files/folders on the left.
- **Google Drive**: needs a Google OAuth client (below). Once configured, click **Connect**. Tick files or folders and press **Transfer** (the arrows choose the direction), or drag them to the other side. They go into the folder ticked on the receiving side, or else the one open there. **Current Transfers** shows live speed and totals, **Log** keeps date, files, size and duration of every transfer.
- **File lists**: each account is scanned once in the background and its list is kept in PostgreSQL. The bar at the bottom shows the progress, number of files and total size. After that Drive is only asked what changed; MEGA is read again after 6 hours or with **Refresh**.
- **Duplicates**: before a transfer starts, the lists are compared. You see what is already in the target or elsewhere in that account, and choose skip, update, replace or keep both.
- **Organize** (button on each side): new folder, rename, move and delete. Deleted items go to the **Trash** page, use storage for 30 days, can be restored until then, and are then deleted for good.

Prefer your own Postgres? Set `DATABASE_URL` and `CREDENTIALS_KEY` (see `.env.example`) and use `npm run dev:external`.

### Google OAuth setup (for Drive)

1. [console.cloud.google.com](https://console.cloud.google.com) → new project → enable **Google Drive API**.
2. OAuth consent screen: External, add your email as a test user.
3. Create an **OAuth client ID** (Web application) with redirect URI
   `http://localhost:8080/api/v1/accounts/gdrive/callback`.
4. Enter the id and secret in the app, under **Settings**. They are stored encrypted and work at once.

## What works today

- MEGA (session-only auth — password never stored) and Google Drive (OAuth, resumable uploads) provider adapters.
- Streaming transfer engine: bounded chunks, per-chunk checkpoints, **resume after restart** from `committed_offset`, exponential-backoff retries, MEGA→Drive md5 verification.
- Settings page: Google client ID and secret (encrypted, shown as first and last 4 characters), transfer defaults, files at once, daily upload limit.
- If a file already exists: skip, skip if the size matches, update older files, replace, keep both, or ask for each file.
- MCP server at `/mcp` for Claude and other AI apps: browse, check for duplicates, start and follow transfers. Sign-in with OAuth, the address and the connected apps are under **Settings**.
- Dual-pane browser UI, live progress over WebSocket, pause/resume/cancel/retry, notification bell.
- REST API + OpenAPI at `/api/docs`, Prometheus `/metrics`, `/healthz`.

Verified by 24 automated tests, including an end-to-end engine test that transfers a multi-chunk file, **kills mid-transfer and resumes without re-uploading committed bytes**, and recovers from an injected 429.

## Architecture

```
API (Fastify REST + OpenAPI + WebSocket + /metrics)
Services  →  Scan → job_files
Transfer Engine (Postgres SKIP LOCKED queue → streaming workers with checkpoints)
Provider SDK  →  MEGA / Google Drive adapters
PostgreSQL (metadata, checkpoints, events)
```

The full 17-table schema (inventories, execution plans, upload sessions, events, feature flags, templates, schedules) is in place. Redis-backed queueing, the planner/simulation, sync modes, and templates/schedules are scaffolded in the schema and slot in without migration changes — see [the plan](../../.claude/plans) for the production roadmap.

## Deploy (Railway)

`Dockerfile` + `railway.toml` build a single service that serves the API and the built web app on one origin. Add a Railway **PostgreSQL** plugin (injects `DATABASE_URL`) and set `CREDENTIALS_KEY`, `PUBLIC_URL`. The Google client ID and secret go into the app's Settings page. For "runs while my PC is off", use a paid always-on service.

### Transfer servers

There is one app with one address, one sign-in and one database: the one on Hostinger. It never carries file data. The files go from cloud to cloud through a transfer server, chosen under **Run transfers on** for each new transfer.

- A transfer server is the same program with `TRANSFER_SERVER=hostinger`, `google` or `oracle`. It has no web address: it connects to the app's database, takes the transfers marked for it and reports back. PostgreSQL LISTEN/NOTIFY makes that quick; a lost message only costs a few seconds.
- **Hostinger** is a second Coolify app on the same server as the live app, built from this repository and branch: `TRANSFER_SERVER=hostinger`, `DATABASE_URL` (the internal address) and `CREDENTIALS_KEY` of the app, no domain, no health check, one copy only, and limits of 1 processor and 1.5 GB so the live apps stay quick. It is what transfers run on until the user chooses another, once it has connected for the first time. It takes no part in the split by file size. It counts its own traffic, in and out; at the monthly limit in Settings (5,000 GB of the plan's 8,000 unless changed) it takes no new files and hands its transfers to Google Cloud, because past the plan's limit Hostinger slows the whole server down.
- Set up or update a Google or Oracle machine with [deploy/transfer-server.sh](deploy/transfer-server.sh). `NAME` (staging, production) lets one machine serve both. Update the app first, then the transfer servers, because the app changes the database.
- In development (`npm run dev`) the app carries the transfers itself.
- **Cloudflare** is a third route, for MEGA to Google Drive only: a Cloudflare Worker ([deploy/cloudflare](deploy/cloudflare)) moves the bytes, one piece of at most 64 MiB per request, and the app plans the files, opens the Drive uploads and records progress in its own process while such a transfer is open. Its address and secret are set in Settings. Drive to MEGA stays on the machines.

## Monorepo

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/shared` | `@cloudcopy/shared` | Enums, DTOs, WS event types |
| `packages/provider-sdk` | `@cloudcopy/provider-sdk` | `CloudProvider` contract, `CloudObject`, capabilities, errors |
| `apps/server` | `@cloudcopy/server` | Fastify API, engine, adapters |
| `apps/web` | `@cloudcopy/web` | React + Vite + Tailwind UI |

## Known limits (pragmatic first pass)

- Only a super admin can sign in. On first start the server prints a setup code to its console; open the app and use it once to create the super admin, who takes over any existing accounts and jobs.
- **Forgot password?** on the sign-in page prints a one-time code to the same console (Railway, the service, Logs). It works once, for 30 minutes, and signs out every other browser.
- The schema is ready for tenants (tenants, tenant_members, tenant_settings, and a tenant_id on accounts, jobs, events and templates), but no screen creates them yet. A NULL tenant_id means platform level.
- Drive → MEGA: MEGA cannot continue an upload after a server restart, so a file that was under way starts again (finished files stay). MEGA gives no checksum, so originals in Drive are never deleted. Google Docs, Sheets, Slides and shortcuts are skipped: they are not files.
- Files keep their original modified date (from the MEGA fingerprint; the MEGA upload time is used only when a file has none).
- Folders keep the date MEGA shows for them, which is when the folder was added to MEGA: MEGA stores no other folder date. Dates are set after the last file of a job. Running a transfer again also corrects folders copied earlier.
- The folder tree is recreated inside the chosen folder, empty folders included. Same-named folders in one place are merged.
- Overwrite moves the old Drive file to the trash, and only after the new one has arrived.
- Chunk prefetch is sequential (correct + resumable); parallel MEGA prefetch is a throughput optimization for later.
- MEGA free-tier transfer quotas and Drive's 750 GB/day cap apply — large transfers back off and retry.
