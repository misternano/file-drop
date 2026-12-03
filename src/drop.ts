// Recipient-facing API: everything here is authorised only by the unguessable link id.
import {
  OPEN_LINK_SQL,
  abortUpload,
  discardUnfinishedUploads,
  getFiles,
  getLink,
  linkState,
  publicFile,
  type FileRow,
  type LinkRow,
} from "./db";
import {
  HttpError, clientCountry, clientIp, json, randomToken, readJson, sanitizeFileName, uniqueName, type Env,
} from "./util";

const MiB = 1024 * 1024;
/** R2 requires ≥5 MiB for every part except the last. */
const MIN_PART_SIZE = 10 * MiB;
/** Each part is one Worker request; stay under the 100 MB request body limit. */
const MAX_PART_SIZE = 90 * MiB;
const MAX_PARTS = 10_000;
const MAX_FILES_PER_LINK = 1000;
const MAX_DESCRIPTION_LENGTH = 5000;

export function partSizeFor(size: number): number {
  const needed = Math.ceil(size / MAX_PARTS);
  return Math.max(MIN_PART_SIZE, Math.ceil(needed / MiB) * MiB);
}

export function partCountFor(size: number, partSize: number): number {
  return Math.max(1, Math.ceil(size / partSize));
}

function expectedPartLength(file: FileRow, partNumber: number): number {
  const count = partCountFor(file.size, file.part_size);
  return partNumber < count ? file.part_size : file.size - (count - 1) * file.part_size;
}

async function requireOpenLink(env: Env, id: string): Promise<LinkRow> {
  const link = await getLink(env, id);
  if (!link) throw new HttpError(404, "This link doesn't exist.", { state: "missing" });
  const state = linkState(link);
  if (state !== "open") throw new HttpError(410, closedMessage(state), { state });
  return link;
}

function closedMessage(state: string): string {
  switch (state) {
    case "submitted":
      return "This link has already been used — the files were submitted.";
    case "revoked":
      return "This link has been revoked.";
    case "expired":
      return "This link has expired.";
    default:
      return "This link is no longer accepting files.";
  }
}

async function requireFile(env: Env, linkId: string, fileId: string): Promise<FileRow> {
  const file = await env.DB.prepare("SELECT * FROM files WHERE id = ? AND link_id = ?")
    .bind(fileId, linkId)
    .first<FileRow>();
  if (!file) throw new HttpError(404, "File not found");
  return file;
}

export async function handleDrop(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  parts: string[],
): Promise<Response> {
  // parts: [linkId, ...rest]
  const [linkId, ...rest] = parts;
  const method = request.method;
  const route = rest.join("/");

  if (method === "GET" && route === "") return getDrop(env, linkId);
  if (method === "POST" && route === "files") return createFile(request, env, linkId);
  if (method === "POST" && route === "submit") return submit(request, env, ctx, linkId);

  if (rest[0] === "files" && rest[1]) {
    const fileId = rest[1];
    if (method === "PUT" && rest[2] === "parts" && rest[3] && rest.length === 4)
      return uploadPart(request, env, linkId, fileId, rest[3]);
    if (method === "POST" && rest[2] === "complete" && rest.length === 3)
      return completeFile(request, env, linkId, fileId);
    if (method === "DELETE" && rest.length === 2) return deleteFile(env, linkId, fileId);
  }
  throw new HttpError(404, "Not found");
}

async function getDrop(env: Env, linkId: string): Promise<Response> {
  const link = await requireOpenLink(env, linkId);
  const files = (await getFiles(env, linkId)).filter((f) => f.status === "complete");
  return json({
    label: link.label,
    state: "open",
    expiresAt: link.expires_at,
    maxBytes: link.max_bytes,
    usedBytes: files.reduce((n, f) => n + f.size, 0),
    files: files.map(publicFile),
  });
}

async function createFile(request: Request, env: Env, linkId: string): Promise<Response> {
  const link = await requireOpenLink(env, linkId);
  const body = await readJson<{ name?: unknown; size?: unknown; type?: unknown }>(request);

  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, "Invalid file size");
  const partSize = partSizeFor(size);
  if (partSize > MAX_PART_SIZE) throw new HttpError(413, "File is too large");

  const contentType =
    typeof body.type === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(body.type) && body.type.length < 128
      ? body.type
      : "application/octet-stream";

  const existing = await getFiles(env, linkId);
  if (existing.length >= MAX_FILES_PER_LINK) throw new HttpError(413, "Too many files for this link");
  const used = existing.reduce((n, f) => n + f.size, 0);
  if (link.max_bytes !== null && used + size > link.max_bytes) {
    throw new HttpError(413, "This upload would exceed the size limit for this link.", {
      maxBytes: link.max_bytes,
      usedBytes: used,
    });
  }

  const name = uniqueName(sanitizeFileName(body.name), new Set(existing.map((f) => f.name)));
  const key = `${link.prefix}/${name}`;
  const id = randomToken(12);
  const now = Date.now();

  // Zero-byte files can't go through multipart (no parts) — write them directly.
  if (size === 0) {
    await env.BUCKET.put(key, new Uint8Array(0), { httpMetadata: { contentType } });
    const inserted = await insertFile(env, link, {
      id, name, key, size, contentType, uploadId: "", partSize, status: "complete", now, ip: clientIp(request),
    });
    if (!inserted) {
      await env.BUCKET.delete(key);
      throw new HttpError(409, "Upload conflicted with another change, please retry.");
    }
    return json({ id, name, size, partSize, partCount: 0, status: "complete" }, 201);
  }

  const mpu = await env.BUCKET.createMultipartUpload(key, {
    httpMetadata: { contentType },
    customMetadata: { originalName: String(body.name ?? "").slice(0, 512) },
  });
  const inserted = await insertFile(env, link, {
    id, name, key, size, contentType, uploadId: mpu.uploadId, partSize, status: "uploading", now, ip: clientIp(request),
  });
  if (!inserted) {
    await mpu.abort().catch(() => {});
    throw new HttpError(409, "Upload conflicted with another change, please retry.");
  }
  return json(
    { id, name, size, partSize, partCount: partCountFor(size, partSize), status: "uploading" },
    201,
  );
}

/**
 * Insert the file row only if the link is still open and the total stays within
 * the cap — evaluated atomically by D1 so concurrent uploads can't overshoot.
 */
async function insertFile(
  env: Env,
  link: LinkRow,
  f: {
    id: string; name: string; key: string; size: number; contentType: string;
    uploadId: string; partSize: number; status: FileRow["status"]; now: number; ip: string | null;
  },
): Promise<boolean> {
  try {
    const res = await env.DB.prepare(
      `INSERT INTO files (id, link_id, name, key, size, content_type, upload_id, part_size, status, created_at, completed_at, uploader_ip)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (${OPEN_LINK_SQL})
         AND (? IS NULL OR (SELECT COALESCE(SUM(size), 0) FROM files WHERE link_id = ?) + ? <= ?)`,
    )
      .bind(
        f.id, link.id, f.name, f.key, f.size, f.contentType, f.uploadId, f.partSize, f.status, f.now,
        f.status === "complete" ? f.now : null, f.ip,
        link.id, f.now,
        link.max_bytes, link.id, f.size, link.max_bytes,
      )
      .run();
    return res.meta.changes === 1;
  } catch (err) {
    // UNIQUE(key) — a concurrent upload grabbed the same name.
    if (String(err).includes("UNIQUE")) return false;
    throw err;
  }
}

async function uploadPart(
  request: Request,
  env: Env,
  linkId: string,
  fileId: string,
  partParam: string,
): Promise<Response> {
  await requireOpenLink(env, linkId);
  const file = await requireFile(env, linkId, fileId);
  if (file.status !== "uploading") throw new HttpError(409, "File is already complete");

  const partNumber = Number(partParam);
  const count = partCountFor(file.size, file.part_size);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count) {
    throw new HttpError(400, "Invalid part number");
  }

  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader === null) throw new HttpError(411, "Content-Length required");
  const expected = expectedPartLength(file, partNumber);
  if (Number(lengthHeader) !== expected) {
    throw new HttpError(400, `Part ${partNumber} must be exactly ${expected} bytes`);
  }
  if (!request.body) throw new HttpError(400, "Missing body");

  const mpu = env.BUCKET.resumeMultipartUpload(file.key, file.upload_id);
  const part = await mpu.uploadPart(partNumber, request.body);
  return json({ partNumber: part.partNumber, etag: part.etag });
}

async function completeFile(
  request: Request,
  env: Env,
  linkId: string,
  fileId: string,
): Promise<Response> {
  await requireOpenLink(env, linkId);
  const file = await requireFile(env, linkId, fileId);
  if (file.status === "complete") return json(publicFile(file));

  const body = await readJson<{ parts?: unknown }>(request);
  const count = partCountFor(file.size, file.part_size);
  const parts = Array.isArray(body.parts) ? body.parts : [];
  const uploaded: R2UploadedPart[] = [];
  for (let i = 0; i < count; i++) {
    const p = parts[i] as { partNumber?: unknown; etag?: unknown } | undefined;
    if (!p || p.partNumber !== i + 1 || typeof p.etag !== "string") {
      throw new HttpError(400, `Expected ${count} parts in order, each with partNumber and etag`);
    }
    uploaded.push({ partNumber: i + 1, etag: p.etag });
  }
  if (parts.length !== count) throw new HttpError(400, `Expected exactly ${count} parts`);

  const mpu = env.BUCKET.resumeMultipartUpload(file.key, file.upload_id);
  let object: R2Object;
  try {
    object = await mpu.complete(uploaded);
  } catch (err) {
    throw new HttpError(400, `Could not assemble upload: ${(err as Error).message}`);
  }
  if (object.size !== file.size) {
    await env.BUCKET.delete(file.key);
    await env.DB.prepare("DELETE FROM files WHERE id = ?").bind(file.id).run();
    throw new HttpError(400, "Uploaded size doesn't match the declared size");
  }

  // Only mark complete if the link is *still* open; otherwise the object must not survive.
  const now = Date.now();
  const res = await env.DB.prepare(
    `UPDATE files SET status = 'complete', completed_at = ?, upload_id = ''
     WHERE id = ? AND status = 'uploading' AND EXISTS (${OPEN_LINK_SQL})`,
  )
    .bind(now, file.id, linkId, now)
    .run();
  if (res.meta.changes !== 1) {
    await env.BUCKET.delete(file.key);
    throw new HttpError(410, "This link closed before the upload finished.");
  }
  return json(publicFile({ ...file, status: "complete", completed_at: now, upload_id: "" }));
}

async function deleteFile(env: Env, linkId: string, fileId: string): Promise<Response> {
  await requireOpenLink(env, linkId);
  const file = await requireFile(env, linkId, fileId);
  if (file.status === "uploading") await abortUpload(env, file);
  else await env.BUCKET.delete(file.key);
  await env.DB.prepare("DELETE FROM files WHERE id = ?").bind(file.id).run();
  return json({ ok: true });
}

async function submit(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  linkId: string,
): Promise<Response> {
  const link = await requireOpenLink(env, linkId);
  const body = await readJson<{ description?: unknown }>(request);
  const description =
    typeof body.description === "string"
      ? body.description.trim().slice(0, MAX_DESCRIPTION_LENGTH) || null
      : null;
  const ip = clientIp(request);
  const country = clientCountry(request);

  const now = Date.now();
  // The single-use switch: flips exactly once, atomically, and only with ≥1 finished file.
  const res = await env.DB.prepare(
    `UPDATE links SET status = 'submitted', submitted_at = ?, message = ?, submitter_ip = ?, submitter_country = ?
     WHERE id = ? AND status = 'open' AND (expires_at IS NULL OR expires_at > ?)
       AND EXISTS (SELECT 1 FROM files WHERE link_id = ? AND status = 'complete')`,
  )
    .bind(now, description, ip, country, linkId, now, linkId)
    .run();

  if (res.meta.changes !== 1) {
    await requireOpenLink(env, linkId); // throws 410 if it closed meanwhile
    throw new HttpError(400, "Upload at least one file before submitting.");
  }

  await discardUnfinishedUploads(env, linkId);
  const files = (await getFiles(env, linkId)).filter((f) => f.status === "complete");

  if (env.NOTIFY_WEBHOOK_URL) {
    ctx.waitUntil(notify(env.NOTIFY_WEBHOOK_URL, request, link, files, description, ip, country));
  }
  return json({ ok: true, files: files.map(publicFile) });
}

async function notify(
  url: string,
  request: Request,
  link: LinkRow,
  files: FileRow[],
  description: string | null,
  ip: string | null,
  country: string | null,
): Promise<void> {
  const total = files.reduce((n, f) => n + f.size, 0);
  const origin = new URL(request.url).origin;
  const text =
    `📥 File drop submitted${link.label ? `: ${link.label}` : ""}\n` +
    `${files.length} file(s), ${formatBytes(total)}` +
    (ip ? `\nFrom IP: ${ip}${country ? ` (${country})` : ""}` : "") +
    (description ? `\nDescription: ${description}` : "") +
    `\nR2 prefix: ${link.prefix}/\n${origin}/admin`;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: text.slice(0, 1900), text }),
    });
  } catch (err) {
    console.error("notify webhook failed", err);
  }
}

function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}
