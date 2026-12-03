import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://drop.example.com";
const ADMIN = { authorization: `Bearer ${env.ADMIN_TOKEN}` };
const MiB = 1024 * 1024;

function req(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(ORIGIN + path, init));
}

async function jsonReq(path: string, method: string, body?: unknown, headers: HeadersInit = {}) {
  const res = await req(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, data: (await res.json()) as any };
}

async function createLink(opts: Record<string, unknown> = {}) {
  const { status, data } = await jsonReq("/api/admin/links", "POST", { label: "Test drop", ...opts }, ADMIN);
  expect(status).toBe(201);
  return data as { id: string; url: string; prefix: string };
}

function bytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

/** Runs the same calls the browser does: create → parts → complete. */
async function upload(linkId: string, name: string, content: Uint8Array) {
  const created = await jsonReq(`/api/drop/${linkId}/files`, "POST", { name, size: content.byteLength, type: "text/plain" });
  if (created.status !== 201) return created;
  const { id, partSize, partCount } = created.data;
  const parts = [];
  for (let i = 0; i < partCount; i++) {
    const chunk = content.slice(i * partSize, Math.min((i + 1) * partSize, content.byteLength));
    const res = await req(`/api/drop/${linkId}/files/${id}/parts/${i + 1}`, { method: "PUT", body: chunk });
    expect(res.status).toBe(200);
    parts.push(await res.json());
  }
  if (created.data.status === "complete") return created;
  return jsonReq(`/api/drop/${linkId}/files/${id}/complete`, "POST", { parts });
}

describe("admin auth", () => {
  it("rejects unauthenticated requests", async () => {
    expect((await jsonReq("/api/admin/links", "GET")).status).toBe(401);
    expect((await jsonReq("/api/admin/links", "GET", undefined, { authorization: "Bearer nope" })).status).toBe(401);
  });

  it("logs in with the token and accepts the session cookie", async () => {
    expect((await jsonReq("/api/admin/login", "POST", { token: "wrong" })).status).toBe(401);
    const login = await jsonReq("/api/admin/login", "POST", { token: env.ADMIN_TOKEN });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const session = await jsonReq("/api/admin/session", "GET", undefined, { cookie: cookie.split(";")[0] });
    expect(session.status).toBe(200);
  });

  it("rejects cross-origin state changes", async () => {
    const res = await jsonReq("/api/admin/links", "POST", {}, { ...ADMIN, origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});

describe("drop flow", () => {
  it("serves the upload page with no-referrer for /d/<id>", async () => {
    const link = await createLink();
    const res = await req(`/d/${link.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await res.text()).toContain("drop.js");
  });

  it("uploads files, submits once, then the link is dead", async () => {
    const link = await createLink();
    expect(link.url).toBe(`${ORIGIN}/d/${link.id}`);

    const info = await jsonReq(`/api/drop/${link.id}`, "GET");
    expect(info.status).toBe(200);
    expect(info.data).toMatchObject({ label: "Test drop", state: "open", files: [] });

    const a = await upload(link.id, "hello.txt", new TextEncoder().encode("hello world"));
    expect(a.status).toBe(200);
    expect(a.data).toMatchObject({ name: "hello.txt", size: 11, status: "complete" });

    const stored = await env.BUCKET.get(`${link.prefix}/hello.txt`);
    expect(await stored!.text()).toBe("hello world");

    const sub = await jsonReq(
      `/api/drop/${link.id}/submit`, "POST", { description: "here you go" }, { "cf-connecting-ip": "203.0.113.7" },
    );
    expect(sub.status).toBe(200);
    expect(sub.data.files).toHaveLength(1);

    // Single use: everything is closed now.
    const after = await jsonReq(`/api/drop/${link.id}`, "GET");
    expect(after.status).toBe(410);
    expect(after.data.state).toBe("submitted");
    expect((await jsonReq(`/api/drop/${link.id}/files`, "POST", { name: "x", size: 1 })).status).toBe(410);
    expect((await jsonReq(`/api/drop/${link.id}/submit`, "POST", {})).status).toBe(410);

    const list = await jsonReq("/api/admin/links", "GET", undefined, ADMIN);
    const row = list.data.links.find((l: any) => l.id === link.id);
    expect(row).toMatchObject({ state: "submitted", description: "here you go", submitterIp: "203.0.113.7", totalBytes: 11 });
    expect(row).not.toHaveProperty("submitterName");

    const dl = await req(`/api/admin/files/${row.files[0].id}`, { headers: ADMIN });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain('filename="hello.txt"');
    expect(await dl.text()).toBe("hello world");
  });

  it("handles multi-part files and reassembles them byte-for-byte", async () => {
    const link = await createLink();
    const content = bytes(10 * MiB + 12345);
    const created = await jsonReq(`/api/drop/${link.id}/files`, "POST", { name: "big.bin", size: content.byteLength });
    expect(created.data.partCount).toBe(2);
    const res = await upload(link.id, "big2.bin", content);
    expect(res.status).toBe(200);
    const obj = await env.BUCKET.get(`${link.prefix}/big2.bin`);
    const back = new Uint8Array(await obj!.arrayBuffer());
    expect(back.byteLength).toBe(content.byteLength);
    expect(back.every((b, i) => b === content[i])).toBe(true);
  });

  it("records the uploader's IP on each file", async () => {
    const link = await createLink();
    const created = await jsonReq(
      `/api/drop/${link.id}/files`, "POST", { name: "ip.txt", size: 0 }, { "cf-connecting-ip": "2001:db8::1" },
    );
    expect(created.status).toBe(201);
    const list = await jsonReq("/api/admin/links", "GET", undefined, ADMIN);
    const row = list.data.links.find((l: any) => l.id === link.id);
    expect(row.files[0].uploaderIp).toBe("2001:db8::1");
    // ...but the recipient's own view never exposes it.
    const pub = await jsonReq(`/api/drop/${link.id}`, "GET");
    expect(pub.data.files[0]).not.toHaveProperty("uploaderIp");
  });

  it("handles empty files", async () => {
    const link = await createLink();
    const res = await upload(link.id, "empty.txt", new Uint8Array(0));
    expect(res.status).toBe(201);
    expect(res.data.status).toBe("complete");
    expect((await env.BUCKET.head(`${link.prefix}/empty.txt`))?.size).toBe(0);
  });

  it("rejects parts of the wrong size", async () => {
    const link = await createLink();
    const created = await jsonReq(`/api/drop/${link.id}/files`, "POST", { name: "a.txt", size: 5 });
    const res = await req(`/api/drop/${link.id}/files/${created.data.id}/parts/1`, { method: "PUT", body: "too long!" });
    expect(res.status).toBe(400);
    const bad = await req(`/api/drop/${link.id}/files/${created.data.id}/parts/2`, { method: "PUT", body: "12345" });
    expect(bad.status).toBe(400);
  });

  it("won't submit with no files", async () => {
    const link = await createLink();
    const res = await jsonReq(`/api/drop/${link.id}/submit`, "POST", {});
    expect(res.status).toBe(400);
    expect((await jsonReq(`/api/drop/${link.id}`, "GET")).status).toBe(200);
  });

  it("sanitises and de-duplicates file names", async () => {
    const link = await createLink();
    const one = await upload(link.id, "../../etc/passwd", new TextEncoder().encode("x"));
    expect(one.data.name).toBe(".._.._etc_passwd");
    const a = await upload(link.id, "report.pdf", new TextEncoder().encode("1"));
    const b = await upload(link.id, "report.pdf", new TextEncoder().encode("2"));
    expect(a.data.name).toBe("report.pdf");
    expect(b.data.name).toBe("report (2).pdf");
    expect(await (await env.BUCKET.get(`${link.prefix}/report (2).pdf`))!.text()).toBe("2");
  });

  it("enforces the size limit", async () => {
    const link = await createLink({ maxBytes: 10 });
    expect((await upload(link.id, "a", bytes(6))).status).toBe(200);
    const over = await jsonReq(`/api/drop/${link.id}/files`, "POST", { name: "b", size: 5 });
    expect(over.status).toBe(413);
    expect((await upload(link.id, "c", bytes(4))).status).toBe(200);
  });

  it("lets the recipient remove a file before submitting", async () => {
    const link = await createLink();
    const up = await upload(link.id, "oops.txt", bytes(3));
    const del = await jsonReq(`/api/drop/${link.id}/files/${up.data.id}`, "DELETE");
    expect(del.status).toBe(200);
    expect(await env.BUCKET.head(`${link.prefix}/oops.txt`)).toBeNull();
    expect((await jsonReq(`/api/drop/${link.id}`, "GET")).data.files).toEqual([]);
  });

  it("discards an upload that finishes after the link was submitted", async () => {
    const link = await createLink();
    await upload(link.id, "first.txt", bytes(3));

    const created = await jsonReq(`/api/drop/${link.id}/files`, "POST", { name: "late.txt", size: 3 });
    const part = await req(`/api/drop/${link.id}/files/${created.data.id}/parts/1`, { method: "PUT", body: bytes(3) });
    const etag = await part.json();

    expect((await jsonReq(`/api/drop/${link.id}/submit`, "POST", {})).status).toBe(200);
    const late = await jsonReq(`/api/drop/${link.id}/files/${created.data.id}/complete`, "POST", { parts: [etag] });
    expect(late.status).toBe(410);
    expect(await env.BUCKET.head(`${link.prefix}/late.txt`)).toBeNull();

    const list = await jsonReq("/api/admin/links", "GET", undefined, ADMIN);
    const row = list.data.links.find((l: any) => l.id === link.id);
    expect(row.files.map((f: any) => f.name)).toEqual(["first.txt"]);
    expect(row.uploadsInProgress).toBe(0);
  });

  it("stops working when revoked or expired", async () => {
    const revoked = await createLink();
    expect((await jsonReq(`/api/admin/links/${revoked.id}/revoke`, "POST", undefined, ADMIN)).status).toBe(200);
    const r = await jsonReq(`/api/drop/${revoked.id}`, "GET");
    expect(r.status).toBe(410);
    expect(r.data.state).toBe("revoked");

    const expiring = await createLink({ expiresInHours: 0.000001 });
    await new Promise((res) => setTimeout(res, 20));
    const e = await jsonReq(`/api/drop/${expiring.id}`, "GET");
    expect(e.status).toBe(410);
    expect(e.data.state).toBe("expired");

    expect((await jsonReq(`/api/drop/doesnotexist`, "GET")).status).toBe(404);
  });

  it("deleting a link removes its files from R2", async () => {
    const link = await createLink();
    await upload(link.id, "a.txt", bytes(3));
    await upload(link.id, "b.txt", bytes(3));
    await jsonReq(`/api/drop/${link.id}/submit`, "POST", {});
    expect((await jsonReq(`/api/admin/links/${link.id}`, "DELETE", undefined, ADMIN)).status).toBe(200);
    const listed = await env.BUCKET.list({ prefix: `${link.prefix}/` });
    expect(listed.objects).toHaveLength(0);
    const list = await jsonReq("/api/admin/links", "GET", undefined, ADMIN);
    expect(list.data.links.some((l: any) => l.id === link.id)).toBe(false);
  });
});
