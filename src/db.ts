import type { Env } from "./util";

export interface LinkRow {
  id: string;
  label: string;
  prefix: string;
  status: "open" | "submitted" | "revoked";
  created_at: number;
  expires_at: number | null;
  max_bytes: number | null;
  submitted_at: number | null;
  /** Legacy: no longer collected. */
  submitter_name: string | null;
  /** The recipient's description of what they sent. */
  message: string | null;
  submitter_ip: string | null;
  submitter_country: string | null;
}

export interface FileRow {
  id: string;
  link_id: string;
  name: string;
  key: string;
  size: number;
  content_type: string;
  upload_id: string;
  part_size: number;
  status: "uploading" | "complete";
  created_at: number;
  completed_at: number | null;
  uploader_ip: string | null;
}

/** What a link looks like from the outside: stored status plus time-based expiry. */
export type LinkState = "open" | "submitted" | "revoked" | "expired";

export function linkState(link: LinkRow, now = Date.now()): LinkState {
  if (link.status !== "open") return link.status;
  if (link.expires_at !== null && link.expires_at <= now) return "expired";
  return "open";
}

/** SQL fragment (+ bind order: link id, now) matching a link that can still accept uploads. */
export const OPEN_LINK_SQL =
  "SELECT 1 FROM links WHERE id = ? AND status = 'open' AND (expires_at IS NULL OR expires_at > ?)";

export async function getLink(env: Env, id: string): Promise<LinkRow | null> {
  return env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first<LinkRow>();
}

export async function getFiles(env: Env, linkId: string): Promise<FileRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM files WHERE link_id = ? ORDER BY created_at, name",
  )
    .bind(linkId)
    .all<FileRow>();
  return results;
}

export function publicFile(f: FileRow) {
  return {
    id: f.id,
    name: f.name,
    size: f.size,
    contentType: f.content_type,
    status: f.status,
    createdAt: f.created_at,
    completedAt: f.completed_at,
  };
}

/** Abort in-flight multipart uploads and forget them. Used when a link closes. */
export async function discardUnfinishedUploads(env: Env, linkId: string): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM files WHERE link_id = ? AND status = 'uploading'",
  )
    .bind(linkId)
    .all<FileRow>();
  await Promise.all(results.map((f) => abortUpload(env, f)));
  if (results.length) {
    await env.DB.prepare("DELETE FROM files WHERE link_id = ? AND status = 'uploading'")
      .bind(linkId)
      .run();
  }
}

export async function abortUpload(env: Env, f: FileRow): Promise<void> {
  if (!f.upload_id) return;
  try {
    await env.BUCKET.resumeMultipartUpload(f.key, f.upload_id).abort();
  } catch {
    // Already completed/aborted, or expired — nothing to clean up.
  }
}
