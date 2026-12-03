// Submission notifications. Discord webhooks get a rich embed; any other URL
// gets a plain JSON body ({ text, content }) that Slack-style webhooks accept.

export interface DropSummary {
  label: string;
  description: string | null;
  ip: string | null;
  country: string | null;
  prefix: string;
  submittedAt: number;
  adminUrl: string;
  files: { name: string; size: number }[];
}

const ACCENT = 0x5aa9ff;
const MAX_LISTED_FILES = 15;

export function isDiscordWebhook(url: string): boolean {
  try {
    const u = new URL(url);
    return /(^|\.)discord(app)?\.com$/.test(u.hostname) && u.pathname.startsWith("/api/webhooks/");
  } catch {
    return false;
  }
}

export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${units[i]}`;
}

/** "US" → 🇺🇸. Skips Cloudflare's special codes (XX = unknown, T1 = Tor). */
export function flag(country: string | null): string {
  if (!country || !/^[A-Z]{2}$/.test(country) || country === "XX" || country === "T1") return "";
  return String.fromCodePoint(...[...country].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** File names go inside a code block; a backtick would end it early. */
function codeSafe(s: string): string {
  return s.replace(/`/g, "ˋ");
}

/** Aligned two-column listing: name on the left, size on the right. */
function fileTable(files: DropSummary["files"]): string {
  const shown = files.slice(0, MAX_LISTED_FILES);
  const names = shown.map((f) => codeSafe(truncate(f.name, 34)));
  const sizes = shown.map((f) => formatBytes(f.size));
  const nameWidth = Math.max(...names.map((n) => [...n].length));
  const sizeWidth = Math.max(...sizes.map((s) => s.length));
  const lines = names.map((n, i) => `${n}${" ".repeat(nameWidth - [...n].length)}  ${sizes[i].padStart(sizeWidth)}`);
  if (files.length > shown.length) lines.push(`…and ${files.length - shown.length} more`);
  let table = lines.join("\n");
  // Embed field values are capped at 1024 characters.
  while (table.length > 1000) table = table.slice(0, table.lastIndexOf("\n"));
  return "```\n" + table + "\n```";
}

export function discordPayload(d: DropSummary) {
  const total = d.files.reduce((n, f) => n + f.size, 0);
  const from = d.ip ? `${flag(d.country)} \`${d.ip}\``.trim() : "Unknown";
  const description = d.description
    ? truncate(d.description, 1500)
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n")
    : "*No description*";

  return {
    username: "file drop",
    // The description is written by whoever had the link: never let it ping anyone.
    allowed_mentions: { parse: [] as string[] },
    embeds: [
      {
        author: { name: "📥 New file drop" },
        title: truncate(d.label || "Untitled drop", 256),
        url: d.adminUrl,
        description,
        color: ACCENT,
        fields: [
          { name: "Files", value: String(d.files.length), inline: true },
          { name: "Total size", value: formatBytes(total), inline: true },
          { name: "From", value: from, inline: true },
          { name: "Contents", value: fileTable(d.files), inline: false },
          { name: "R2 folder", value: `\`${codeSafe(d.prefix)}/\``, inline: false },
        ],
        footer: { text: "file drop" },
        timestamp: new Date(d.submittedAt).toISOString(),
      },
    ],
  };
}

export function plainPayload(d: DropSummary) {
  const total = d.files.reduce((n, f) => n + f.size, 0);
  const text =
    `📥 New file drop: ${d.label || "Untitled drop"}\n` +
    `${d.files.length} file${d.files.length === 1 ? "" : "s"}, ${formatBytes(total)}` +
    (d.ip ? `\nFrom: ${d.ip}${d.country ? ` (${d.country})` : ""}` : "") +
    (d.description ? `\nDescription: ${d.description}` : "") +
    `\nR2 folder: ${d.prefix}/\n${d.adminUrl}`;
  return { text, content: text.slice(0, 2000) };
}

export async function sendNotification(url: string, d: DropSummary): Promise<void> {
  const body = isDiscordWebhook(url) ? discordPayload(d) : plainPayload(d);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) console.error("notify webhook failed", res.status, await res.text());
  } catch (err) {
    console.error("notify webhook failed", err);
  }
}
