# Cloudflare route (MEGA to Google Drive)

A Cloudflare Worker that carries the bytes of a MEGA to Drive transfer. The app on Railway
does everything else (plans the files, opens the Drive upload, records progress, checks
the MD5 at the end) and sends the Worker one piece of a file at a time: POST /chunk with a
bearer secret. The Worker reads that piece from MEGA in parallel ranges, decrypts it with
Web Crypto, hashes it and uploads it to Drive. File data never reaches Railway.

- A piece is at most 64 MiB: Cloudflare refuses an outgoing body over 100 MB.
- The MD5 state goes back and forth with each piece, so the whole file is still checked.
- Drive to MEGA is not carried here: Google or Oracle do that.
- Needs the Workers Paid plan (the free plan allows 10 ms of CPU a request).

Deploy from this folder, then enter the Worker's address and the secret in the app under
Settings, Cloudflare route:

```powershell
npx wrangler deploy
npx wrangler secret put TRANSFER_SECRET
```
