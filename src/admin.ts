// Owner-facing API: create/list/revoke/delete links and download received files.
import {
  discardUnfinishedUploads,
  abortUpload,
  getFiles,
  getLink,
  linkState,
  publicFile,
  type FileRow,
  type LinkRow,
} from "./db";
import {
  HttpError,
  base64url,
  contentDisposition,
  json,
  randomToken,
  readJson,
  slugify,
  timingSafeEqualStr,
  type Env,
} from "./util";

const COOKIE = "fd_admin";
const SESSION_DAYS = 30;
const HOUR = 3600_000;

async function sessionValue(env: Env): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(requireToken(env)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("file-drop-admin-session-v1"));
  return base64url(sig);
}

function requireToken(env: Env): string {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) {
    throw new HttpError(500, "ADMIN_TOKEN secret is not set (or shorter than 16 characters).");
  }
  return env.ADMIN_TOKEN;
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/** Accepts either the session cookie (browser) or `Authorization: Bearer <ADMIN_TOKEN>` (scripts). */
async function isAuthed(request: Request, env: Env): Promise<boolean> {
  const token = requireToken(env);
  const auth = request.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return timingSafeEqualStr(auth.slice(7), token);
  const cookie = getCookie(request, COOKIE);
  return cookie !== null && timingSafeEqualStr(cookie, await sessionValue(env));
}

function sessionCookie(value: string, maxAge: number): string {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

export async function handleAdmin(request: Request, env: Env, parts: string[]): Promise<Response> {
  const method = request.method;

  // Basic CSRF guard on top of SameSite=Strict: reject cross-origin state changes.
  if (method !== "GET" && method !== "HEAD") {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) throw new HttpError(403, "Bad origin");
  }

  const route = parts.join("/");

  if (method === "POST" && route === "login") {
    const { token } = await readJson<{ token?: unknown }>(request);
    if (typeof token !== "string" || !timingSafeEqualStr(token, requireToken(env))) {
      throw new HttpError(401, "Wrong token");
    }
    return json({ ok: true }, 200, {
      "set-cookie": sessionCookie(await sessionValue(env), SESSION_DAYS * 86400),
    });
  }
  if (method === "POST" && route === "logout") {
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  if (!(await isAuthed(request, env))) throw new HttpError(401, "Not signed in");

  if (method === "GET" && route === "session") return json({ ok: true });
  if (method === "GET" && route === "links") return listLinks(request, env);
  if (method === "POST" && route === "links") return createLink(request, env);

  if (parts[0] === "links" && parts[1]) {
    const id = parts[1];
    if (method === "POST" && parts[2] === "revoke" && parts.length === 3) return revokeLink(env, id);
    if (method === "DELETE" && parts.length === 2) return deleteLink(env, id);
  }
  if (method === "GET" && parts[0] === "files" && parts[1] && parts.length === 2) {
    return downloadFile(env, parts[1]);
  }
  throw new HttpError(404, "Not found");
}

function linkView(request: Request, link: LinkRow, files: FileRow[]) {
  const complete = files.filter((f) => f.status === "complete");
  return {
    id: link.id,
    url: `${new URL(request.url).origin}/d/${link.id}`,
    label: link.label,
    prefix: link.prefix,
    state: linkState(link),
    createdAt: link.created_at,
    expiresAt: link.expires_at,
    maxBytes: link.max_bytes,
    submittedAt: link.submitted_at,
    description: link.message,
    submitterIp: link.submitter_ip,
    submitterCountry: link.submitter_country,
    totalBytes: complete.reduce((n, f) => n + f.size, 0),
    uploadsInProgress: files.length - complete.length,
    files: complete.map((f) => ({ ...publicFile(f), uploaderIp: f.uploader_ip })),
  };
}

async function listLinks(request: Request, env: Env): Promise<Response> {
  const [{ results: links }, { results: files }] = await env.DB.batch<LinkRow | FileRow>([
    env.DB.prepare("SELECT * FROM links ORDER BY created_at DESC LIMIT 500"),
    env.DB.prepare(
      "SELECT * FROM files WHERE link_id IN (SELECT id FROM links ORDER BY created_at DESC LIMIT 500) ORDER BY created_at, name",
    ),
  ]);
  const byLink = new Map<string, FileRow[]>();
  for (const f of files as FileRow[]) {
    const list = byLink.get(f.link_id) ?? [];
    list.push(f);
    byLink.set(f.link_id, list);
  }
  return json({
    links: (links as LinkRow[]).map((l) => linkView(request, l, byLink.get(l.id) ?? [])),
  });
}

async function createLink(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ label?: unknown; expiresInHours?: unknown; maxBytes?: unknown }>(request);
  const label = typeof body.label === "string" ? body.label.trim().slice(0, 200) : "";

  let expiresAt: number | null = null;
  if (body.expiresInHours !== undefined && body.expiresInHours !== null && body.expiresInHours !== "") {
    const hours = Number(body.expiresInHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 366) {
      throw new HttpError(400, "expiresInHours must be between 0 and 8784");
    }
    expiresAt = Date.now() + Math.round(hours * HOUR);
  }

  let maxBytes: number | null = null;
  if (body.maxBytes !== undefined && body.maxBytes !== null && body.maxBytes !== "") {
    maxBytes = Number(body.maxBytes);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new HttpError(400, "Invalid maxBytes");
  }

  const now = Date.now();
  const id = randomToken(16);
  const date = new Date(now).toISOString().slice(0, 10);
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const prefix = `${date}_${slugify(label) || "drop"}_${suffix}`;

  await env.DB.prepare(
    "INSERT INTO links (id, label, prefix, status, created_at, expires_at, max_bytes) VALUES (?, ?, ?, 'open', ?, ?, ?)",
  )
    .bind(id, label, prefix, now, expiresAt, maxBytes)
    .run();

  const link = (await getLink(env, id))!;
  return json(linkView(request, link, []), 201);
}

async function revokeLink(env: Env, id: string): Promise<Response> {
  const link = await getLink(env, id);
  if (!link) throw new HttpError(404, "Link not found");
  await env.DB.prepare("UPDATE links SET status = 'revoked' WHERE id = ? AND status = 'open'").bind(id).run();
  await discardUnfinishedUploads(env, id);
  return json({ ok: true });
}

/** Deletes the link, its records, and every file it received from R2. */
async function deleteLink(env: Env, id: string): Promise<Response> {
  const link = await getLink(env, id);
  if (!link) throw new HttpError(404, "Link not found");
  // Close it first so nothing new lands while we clean up.
  await env.DB.prepare("UPDATE links SET status = 'revoked' WHERE id = ? AND status = 'open'").bind(id).run();

  const files = await getFiles(env, id);
  await Promise.all(files.filter((f) => f.status === "uploading").map((f) => abortUpload(env, f)));
  const keys = files.filter((f) => f.status === "complete").map((f) => f.key);
  for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));

  await env.DB.batch([
    env.DB.prepare("DELETE FROM files WHERE link_id = ?").bind(id),
    env.DB.prepare("DELETE FROM links WHERE id = ?").bind(id),
  ]);
  return json({ ok: true });
}

async function downloadFile(env: Env, fileId: string): Promise<Response> {
  const file = await env.DB.prepare("SELECT * FROM files WHERE id = ? AND status = 'complete'")
    .bind(fileId)
    .first<FileRow>();
  if (!file) throw new HttpError(404, "File not found");
  const object = await env.BUCKET.get(file.key);
  if (!object) throw new HttpError(404, "File is missing from the bucket");
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "content-disposition": contentDisposition(file.name),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
