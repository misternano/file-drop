"use strict";

const linkId = decodeURIComponent(location.pathname.split("/")[2] || "");
const api = `/api/drop/${encodeURIComponent(linkId)}`;
const PART_CONCURRENCY = 3;
const PART_RETRIES = 4;

const $ = (id) => document.getElementById(id);
const els = {
  hero: $("hero"), eyebrow: $("eyebrow"), headline: $("headline"), lede: $("lede"), heroActions: $("hero-actions"),
  orbit: $("orbit"), scState: $("sc-state"), scAside: $("sc-aside"), scFiles: $("sc-files"), scSize: $("sc-size"),
  scLimit: $("sc-limit"), scMeter: $("sc-meter"), scChips: $("sc-chips"),
  upload: $("upload"), dropzone: $("dropzone"), picker: $("picker"), fileCard: $("file-card"), list: $("files"),
  description: $("description"), submit: $("submit"), status: $("status"), error: $("error"),
};

const ICONS = {
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
};
function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}

/** @type {{label: string, maxBytes: number|null, expiresAt: number|null}} */
let link = { label: "", maxBytes: null, expiresAt: null };
/** Each entry: { key, name, size, file?, serverId?, status, loaded, xhrs:Set, cancelled, li } */
const entries = [];
const queue = [];
let pumping = false;
let closed = false;

class LinkClosedError extends Error {}

function fmtBytes(n) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
}

function fmtWhen(ms) {
  const days = Math.round((ms - Date.now()) / 86400000);
  if (days >= 2) return `Expires in ${days} days`;
  const hours = Math.max(1, Math.round((ms - Date.now()) / 3600000));
  return `Expires in ${hours} hour${hours === 1 ? "" : "s"}`;
}

/** Swap the hero copy and hide the upload UI — used once the link can't take files anymore. */
function showFinal({ eyebrow, headline, lede, keepCard }) {
  els.eyebrow.textContent = eyebrow;
  els.headline.textContent = headline;
  els.lede.textContent = lede;
  els.heroActions.classList.add("hidden");
  els.upload.classList.add("hidden");
  els.orbit.classList.toggle("hidden", !keepCard);
  els.hero.classList.toggle("solo", !keepCard);
}

function closeLink(reason) {
  closed = true;
  for (const e of entries) for (const x of e.xhrs) x.abort();
  showFinal({
    eyebrow: "Link unavailable",
    headline: "This link is closed.",
    lede: reason || "This link is no longer accepting files.",
  });
}

async function call(method, path, body) {
  const res = await fetch(api + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 410 || (res.status === 404 && data.state === "missing")) {
    closeLink(data.error);
    throw new LinkClosedError(data.error);
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- rendering ----------

function render(e) {
  if (!e.li) {
    e.li = document.createElement("li");
    e.li.innerHTML = `<span class="idx"></span><span class="name"></span><span class="meta"></span>
      <button class="text-btn danger" type="button" aria-label="Remove">${icon("x")}</button>
      <div class="bar"><span></span></div>`;
    e.li.querySelector("button").addEventListener("click", () => removeEntry(e));
    els.list.appendChild(e.li);
  }
  const nameEl = e.li.querySelector(".name");
  nameEl.textContent = e.name;
  nameEl.title = e.name;
  const meta = e.li.querySelector(".meta");
  const pct = e.size ? Math.floor((e.loaded / e.size) * 100) : 100;
  e.li.className = e.status === "done" ? "done" : e.status === "failed" ? "failed" : "";
  meta.textContent =
    e.status === "done" ? fmtBytes(e.size)
    : e.status === "failed" ? `Failed: ${e.error || "try again"}`
    : e.status === "queued" ? `Waiting · ${fmtBytes(e.size)}`
    : e.status === "removing" ? "Removing…"
    : `${pct}% of ${fmtBytes(e.size)}`;
  e.li.querySelector(".bar > span").style.width = `${pct}%`;
  e.li.querySelector("button").disabled = e.status === "removing";
  updateSummary();
}

function renumber() {
  els.fileCard.classList.toggle("hidden", entries.length === 0);
  entries.forEach((e, i) => {
    if (e.li) e.li.querySelector(".idx").textContent = String(i + 1).padStart(2, "0");
  });
}

function updateSummary() {
  renumber();
  const done = entries.filter((e) => e.status === "done");
  const busy = entries.filter((e) => e.status === "queued" || e.status === "uploading");
  const total = done.reduce((n, e) => n + e.size, 0);
  els.submit.disabled = closed || busy.length > 0 || done.length === 0;
  els.status.textContent = busy.length
    ? `Uploading ${busy.length} file${busy.length === 1 ? "" : "s"}…`
    : done.length
      ? `${done.length} file${done.length === 1 ? "" : "s"} ready · ${fmtBytes(total)}`
      : "Add at least one file to submit.";
  renderCard();
}

/** The status card in the hero mirrors what's happening below. */
function renderCard() {
  const live = entries.filter((e) => e.status !== "failed" && e.status !== "removing");
  const busy = live.filter((e) => e.status === "queued" || e.status === "uploading");
  const reserved = live.reduce((n, e) => n + e.size, 0);
  const loaded = live.reduce((n, e) => n + (e.status === "done" ? e.size : e.loaded || 0), 0);

  if (!closed) {
    els.scState.textContent = busy.length ? "Uploading" : live.length ? "Ready to submit" : "Waiting for files";
    els.scState.classList.toggle("idle", !busy.length && !live.length);
  }
  els.scAside.textContent = link.expiresAt && !closed ? fmtWhen(link.expiresAt) : "";
  els.scFiles.textContent = String(live.length);
  els.scSize.textContent = fmtBytes(reserved);
  els.scLimit.textContent = link.maxBytes ? fmtBytes(link.maxBytes) : "None";
  const pct = link.maxBytes ? (reserved / link.maxBytes) * 100 : reserved ? (loaded / reserved) * 100 : 0;
  els.scMeter.style.width = `${Math.min(100, pct)}%`;

  const chips = live.slice(-4).map((e) => {
    const c = document.createElement("span");
    c.className = `chip${e.status === "done" ? "" : " accent"}`;
    c.innerHTML = icon(e.status === "done" ? "file" : "upload") + "<span></span>";
    c.querySelector("span").textContent = e.name;
    return c;
  });
  if (!chips.length) {
    const c = document.createElement("span");
    c.className = "chip";
    c.innerHTML = icon("upload") + "<span>Nothing yet</span>";
    chips.push(c);
  }
  els.scChips.replaceChildren(...chips);
}

// ---------- adding / removing ----------

function addFiles(fileList) {
  if (closed) return;
  els.error.textContent = "";
  for (const file of fileList) {
    const e = {
      key: crypto.randomUUID(), name: file.name, size: file.size, file,
      status: "queued", loaded: 0, xhrs: new Set(), cancelled: false,
    };
    entries.push(e);
    queue.push(e);
    render(e);
  }
  pump();
}

async function removeEntry(e) {
  e.cancelled = true;
  for (const x of e.xhrs) x.abort();
  const idx = queue.indexOf(e);
  if (idx >= 0) queue.splice(idx, 1);
  const wasStatus = e.status;
  e.status = "removing";
  render(e);
  try {
    if (e.serverId) await call("DELETE", `/files/${encodeURIComponent(e.serverId)}`);
  } catch (err) {
    if (err instanceof LinkClosedError) return;
    e.status = wasStatus === "done" ? "done" : "failed";
    e.error = err.message;
    render(e);
    return;
  }
  entries.splice(entries.indexOf(e), 1);
  e.li.remove();
  updateSummary();
}

// ---------- uploading ----------

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length && !closed) {
      const e = queue.shift();
      if (e.cancelled) continue;
      try {
        await uploadEntry(e);
      } catch (err) {
        if (err instanceof LinkClosedError || closed) return;
        if (e.cancelled) continue;
        e.status = "failed";
        e.error = err.message;
        render(e);
        // Free server-side space held by the half-finished upload.
        if (e.serverId) call("DELETE", `/files/${encodeURIComponent(e.serverId)}`).catch(() => {});
        e.serverId = undefined;
      }
    }
  } finally {
    pumping = false;
    updateSummary();
  }
}

async function uploadEntry(e) {
  e.status = "uploading";
  render(e);
  const created = await call("POST", "/files", {
    name: e.file.name, size: e.file.size, type: e.file.type || "",
  });
  e.serverId = created.id;
  if (created.name !== e.name) {
    e.name = created.name;
  }
  if (e.cancelled) throw new Error("cancelled");

  if (created.status !== "complete") {
    const loadedByPart = new Array(created.partCount).fill(0);
    const results = new Array(created.partCount);
    let next = 0;
    const worker = async () => {
      while (next < created.partCount && !e.cancelled && !closed) {
        const i = next++;
        const start = i * created.partSize;
        const blob = e.file.slice(start, Math.min(start + created.partSize, e.file.size));
        results[i] = await putPartWithRetry(e, created.id, i + 1, blob, (loaded) => {
          loadedByPart[i] = loaded;
          e.loaded = loadedByPart.reduce((a, b) => a + b, 0);
          render(e);
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, created.partCount) }, worker));
    if (e.cancelled) throw new Error("cancelled");
    if (closed) throw new LinkClosedError();
    await call("POST", `/files/${encodeURIComponent(created.id)}/complete`, { parts: results });
  }
  e.loaded = e.size;
  e.status = "done";
  e.file = undefined; // let the browser release it
  render(e);
}

async function putPartWithRetry(e, fileId, partNumber, blob, onProgress) {
  let lastErr;
  for (let attempt = 0; attempt < PART_RETRIES; attempt++) {
    if (e.cancelled) throw new Error("cancelled");
    try {
      return await putPart(e, fileId, partNumber, blob, onProgress);
    } catch (err) {
      lastErr = err;
      if (err instanceof LinkClosedError || err.fatal) throw err;
      onProgress(0);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw lastErr;
}

function putPart(e, fileId, partNumber, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    e.xhrs.add(xhr);
    xhr.open("PUT", `${api}/files/${encodeURIComponent(fileId)}/parts/${partNumber}`);
    xhr.upload.onprogress = (ev) => onProgress(ev.loaded);
    xhr.onload = () => {
      e.xhrs.delete(xhr);
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status === 410) {
        closeLink(data.error);
        return reject(new LinkClosedError(data.error));
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve({ partNumber: data.partNumber, etag: data.etag });
      const err = new Error(data.error || `Upload failed (${xhr.status})`);
      err.fatal = xhr.status >= 400 && xhr.status < 500 && xhr.status !== 408 && xhr.status !== 429;
      reject(err);
    };
    xhr.onerror = () => { e.xhrs.delete(xhr); reject(new Error("Network error")); };
    xhr.onabort = () => { e.xhrs.delete(xhr); reject(new Error("cancelled")); };
    xhr.send(blob);
  });
}

// ---------- submit ----------

async function submit() {
  els.error.textContent = "";
  els.submit.disabled = true;
  els.status.textContent = "Submitting…";
  try {
    const res = await call("POST", "/submit", { description: els.description.value });
    closed = true;
    const total = res.files.reduce((n, f) => n + f.size, 0);
    showFinal({
      eyebrow: link.label || "Delivered",
      headline: "Files sent.",
      lede: `${res.files.length} file${res.files.length === 1 ? "" : "s"} (${fmtBytes(total)}) delivered. This link has now expired, so you can close this page.`,
      keepCard: true,
    });
    els.scState.textContent = "Delivered";
    els.scState.classList.remove("idle");
    renderCard();
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (err) {
    if (err instanceof LinkClosedError) return;
    els.error.textContent = err.message;
    updateSummary();
  }
}

// ---------- wiring ----------

els.dropzone.addEventListener("click", () => els.picker.click());
els.dropzone.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); els.picker.click(); }
});
els.picker.addEventListener("change", () => { addFiles(els.picker.files); els.picker.value = ""; });
for (const type of ["dragenter", "dragover"]) {
  els.dropzone.addEventListener(type, (ev) => { ev.preventDefault(); els.dropzone.classList.add("over"); });
}
for (const type of ["dragleave", "drop"]) {
  els.dropzone.addEventListener(type, () => els.dropzone.classList.remove("over"));
}
els.dropzone.addEventListener("drop", (ev) => {
  ev.preventDefault();
  const files = [...(ev.dataTransfer?.files || [])].filter((f) => f.size > 0 || f.type !== "");
  addFiles(files);
});
// Dropping outside the zone shouldn't navigate away from the page.
window.addEventListener("dragover", (ev) => ev.preventDefault());
window.addEventListener("drop", (ev) => ev.preventDefault());
els.submit.addEventListener("click", submit);
window.addEventListener("beforeunload", (ev) => {
  if (!closed && entries.some((e) => e.status === "uploading" || e.status === "queued")) ev.preventDefault();
});

(async function init() {
  if (!linkId) return closeLink("This link is incomplete. Check you copied all of it.");
  try {
    const data = await call("GET", "");
    link = { label: data.label || "", maxBytes: data.maxBytes, expiresAt: data.expiresAt };
    if (link.label) {
      els.eyebrow.textContent = link.label;
      document.title = `Send files · ${link.label}`;
    }
    els.lede.textContent =
      "Files go straight into a private bucket as you add them. When everything's in, press submit. This link only works once.";
    // Files uploaded earlier (e.g. before a page reload) are still part of this drop.
    for (const f of data.files) {
      const e = { key: f.id, serverId: f.id, name: f.name, size: f.size, status: "done", loaded: f.size, xhrs: new Set() };
      entries.push(e);
      render(e);
    }
    els.heroActions.classList.remove("hidden");
    els.orbit.classList.remove("hidden");
    els.upload.classList.remove("hidden");
    updateSummary();
  } catch (err) {
    if (err instanceof LinkClosedError) return;
    els.lede.textContent = `Couldn't load this link: ${err.message}`;
  }
})();
