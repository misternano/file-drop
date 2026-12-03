# file-drop

Single-use upload links backed by Cloudflare R2.

1. You create a share link in `/admin`. You can add a label, an expiry, and a size cap.
2. You send the link (`https://<your-worker>/d/<token>`) to someone.
3. They drag in files. Each file uploads straight into your R2 bucket as they add it. They can remove files, then press **Submit** and optionally add a description.
4. Submitting expires the link for good. You see the drop in `/admin` and can download from there, or browse the bucket directly.

It's one Cloudflare Worker.

The UI is a single dark column over a soft Perlin-noise background, loosely inspired by the ncc.dev sites. To change the accent colour, edit `--accent` and `--accent-soft` at the top of `public/app.css`. **R2** holds the files, **D1** keeps track of links, and the UI is static HTML/JS with no build step.

## How it works

- **The link is the credential.** It carries a 128-bit random token. The pages send `Referrer-Policy: no-referrer` and `noindex` so the token doesn't leak.
- **Uploads stream through the Worker** using R2 multipart uploads. No S3 API keys or bucket CORS setup are needed. Files are split into parts of 10 MiB or more, uploaded 3 parts at a time with retries, so file size is effectively unlimited (up to about 900 GB per file).
- **Single use is atomic.** Submitting runs one conditional `UPDATE … WHERE status = 'open'` in D1, so a link can be submitted only once. Uploads still in flight when the link closes are aborted. An upload that tries to finish after the link closes is rejected, and its object is deleted.
- **Files land at** `<date>_<label-slug>_<random>/<filename>` in the bucket. Names are sanitised (no `/` or `\`). Duplicates become `name (2).ext`.
- **IP logging:** the submitter's IP (and country, from Cloudflare) is recorded on submit, and each file records the IP that uploaded it. Both show in `/admin` and in the webhook notification. They're never shown back to the recipient.
- **Admin auth** uses one secret, `ADMIN_TOKEN`. The browser gets an `HttpOnly`, `SameSite=Strict` session cookie. Scripts can send `Authorization: Bearer $ADMIN_TOKEN` instead.

## Deploy

You need a Cloudflare account with R2 enabled.

```bash
npm install
npx wrangler login
npx wrangler deploy                 # creates the R2 bucket + D1 database on first deploy
npm run db:migrate:remote           # create the tables
openssl rand -base64 32 | npx wrangler secret put ADMIN_TOKEN
```

Then open `https://file-drop.<your-subdomain>.workers.dev/admin` and sign in with the token. Keep a copy of the token somewhere, such as a password manager, before you pipe it in.

To use an existing bucket or database instead, edit `bucket_name` or add `database_id` in `wrangler.jsonc`.

**Optional extras:**

- **Custom domain:** add a route under Workers → your worker → *Domains & Routes*.
- **Notifications:** set `NOTIFY_WEBHOOK_URL` in `wrangler.jsonc` to a webhook URL, and you'll get a message each time a drop is submitted. A Discord webhook gets a rich embed: label, description, file count, total size, sender IP with a country flag, a file list and the R2 folder. It links straight to `/admin`, and can't @-mention anyone. Any other URL gets a plain `{"text", "content"}` JSON body, which works with Slack-style webhooks.
- **Extra protection for `/admin`:** put `/admin*` and `/api/admin/*` behind Cloudflare Access.

## Updating

After pulling changes, deploy and re-run migrations. Applying migrations is safe to repeat; it only applies new ones.

```bash
npx wrangler deploy
npm run db:migrate:remote
```

## Local development

```bash
cp .dev.vars.example .dev.vars      # then edit ADMIN_TOKEN
npm run db:migrate:local
npm run dev                         # http://localhost:8787/admin
```

Local R2 and D1 data is stored under `.wrangler/`.

## Tests

```bash
npm test          # runs inside the Workers runtime (Miniflare) against local R2 + D1
npm run typecheck
```

## API

Everything the UI does goes through this JSON API.

| Method | Path | Auth | |
|---|---|---|---|
| POST | `/api/admin/links` | admin | `{label?, expiresInHours?, maxBytes?}` → link incl. `url` |
| GET | `/api/admin/links` | admin | all links with state, files, description and submitter IP |
| POST | `/api/admin/links/:id/revoke` | admin | close a link without deleting anything |
| DELETE | `/api/admin/links/:id` | admin | delete the link **and its files in R2** |
| GET | `/api/admin/files/:fileId` | admin | download a file |
| GET | `/api/drop/:id` | link | link info + uploaded files (`410` once used/expired/revoked) |
| POST | `/api/drop/:id/files` | link | `{name, size, type}` → `{id, partSize, partCount}` |
| PUT | `/api/drop/:id/files/:fileId/parts/:n` | link | raw bytes of part *n* → `{partNumber, etag}` |
| POST | `/api/drop/:id/files/:fileId/complete` | link | `{parts: [{partNumber, etag}]}` |
| DELETE | `/api/drop/:id/files/:fileId` | link | remove a file before submitting |
| POST | `/api/drop/:id/submit` | link | `{description?}` — closes the link |

To create a link from the command line:

```bash
curl -s -X POST https://<host>/api/admin/links \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"Photos from Jo","expiresInHours":72}' | jq -r .url
```

## Notes and limits

- Each part is a separate Worker request, which keeps every request under the 100 MB body limit.
- R2 deletes abandoned multipart uploads automatically after 7 days. That covers someone who closes the tab mid-upload and never comes back.
- Files on a link that expired before submission stay in the bucket. They show up in the admin list under the expired link, where you can delete them.
