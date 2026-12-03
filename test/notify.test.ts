import { afterEach, describe, expect, it, vi } from "vitest";
import { discordPayload, flag, isDiscordWebhook, plainPayload, sendNotification, type DropSummary } from "../src/notify";

const drop: DropSummary = {
  label: "Tax documents from Sam",
  description: "W-2 and the receipts video.\n@everyone look",
  ip: "203.0.113.7",
  country: "US",
  prefix: "2026-12-03_tax-documents-from-sam_a24aec",
  submittedAt: Date.UTC(2026, 11, 3, 12, 0, 0),
  adminUrl: "https://drop.example.com/admin",
  files: [
    { name: "notes.txt", size: 6 },
    { name: "big-video.mov", size: 26_214_400 },
  ],
};

describe("webhook detection", () => {
  it("recognises Discord webhook URLs", () => {
    expect(isDiscordWebhook("https://discord.com/api/webhooks/1/abc")).toBe(true);
    expect(isDiscordWebhook("https://ptb.discord.com/api/webhooks/1/abc")).toBe(true);
    expect(isDiscordWebhook("https://discordapp.com/api/webhooks/1/abc")).toBe(true);
    expect(isDiscordWebhook("https://hooks.slack.com/services/x")).toBe(false);
    expect(isDiscordWebhook("https://evil-discord.com/api/webhooks/1")).toBe(false);
    expect(isDiscordWebhook("not a url")).toBe(false);
  });
});

describe("discord embed", () => {
  it("builds a rich embed with the drop's details", () => {
    const p = discordPayload(drop);
    const e = p.embeds[0];
    expect(e.title).toBe("Tax documents from Sam");
    expect(e.url).toBe("https://drop.example.com/admin");
    expect(e.color).toBe(0x5aa9ff);
    expect(e.timestamp).toBe("2026-12-03T12:00:00.000Z");
    expect(e.description).toBe("> W-2 and the receipts video.\n> @everyone look");
    const fields = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    expect(fields["Files"]).toBe("2");
    expect(fields["Total size"]).toBe("25 MB");
    expect(fields["From"]).toBe("🇺🇸 `203.0.113.7`");
    expect(fields["Contents"]).toBe("```\nnotes.txt        6 B\nbig-video.mov  25 MB\n```");
    expect(fields["R2 folder"]).toBe("`2026-12-03_tax-documents-from-sam_a24aec/`");
  });

  it("never lets the recipient's text ping anyone", () => {
    expect(discordPayload(drop).allowed_mentions).toEqual({ parse: [] });
  });

  it("stays inside Discord's limits with lots of files and odd names", () => {
    const files = Array.from({ length: 40 }, (_, i) => ({ name: `\`weird\`-${"x".repeat(80)}-${i}.bin`, size: i * 1000 }));
    const e = discordPayload({ ...drop, files, description: null }).embeds[0];
    const contents = e.fields.find((f) => f.name === "Contents")!.value;
    expect(contents.length).toBeLessThanOrEqual(1024);
    expect(contents).toContain("…and 25 more");
    expect(contents.slice(3, -3)).not.toContain("`");
    expect(e.description).toBe("*No description*");
  });

  it("handles a missing IP and unknown country", () => {
    expect(discordPayload({ ...drop, ip: null }).embeds[0].fields[2].value).toBe("Unknown");
    expect(flag("XX")).toBe("");
    expect(flag("T1")).toBe("");
    expect(flag("GB")).toBe("🇬🇧");
  });
});

describe("sending", () => {
  afterEach(() => vi.restoreAllMocks());

  it("posts the embed to Discord and plain text elsewhere", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    await sendNotification("https://discord.com/api/webhooks/1/abc", drop);
    await sendNotification("https://hooks.slack.com/services/x", drop);
    const [discordBody, slackBody] = spy.mock.calls.map((c) => JSON.parse(String(c[1]!.body)));
    expect(discordBody.embeds).toHaveLength(1);
    expect(slackBody).toEqual(plainPayload(drop));
    expect(slackBody.text).toContain("From: 203.0.113.7 (US)");
  });

  it("doesn't throw when the webhook is down", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sendNotification("https://discord.com/api/webhooks/1/abc", drop)).resolves.toBeUndefined();
  });
});
