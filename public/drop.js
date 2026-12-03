"use strict";

const linkId = decodeURIComponent(location.pathname.split("/")[2] || "");
const api = `/api/drop/${encodeURIComponent(linkId)}`;
const PART_CONCURRENCY = 3;
const PART_RETRIES = 4;

const $ = (id) => document.getElementById(id);
const els = {
  loading: $("loading"), closed: $("closed"), closedReason: $("closed-reason"),
  done: $("done"), doneSummary: $("done-summary"), drop: $("drop"), title: $("title"),
  limits: $("limits"), dropzone: $("dropzone"), picker: $("picker"), list: $("files"),
  sender: $("sender"), message: $("message"), submit: $("submit"), status: $("status"), error: $("error"),
};

/** @type {{maxBytes: number|null, expiresAt: number|null}} */
let link = { maxBytes: null, expiresAt: null };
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

function show(section) {
  for (const s of [els.loading, els.closed, els.done, els.drop]) s.classList.toggle("hidden", s !== section);
}

function closeLink(reason) {
  closed = true;
  for (const e of entries) for (const x of e.xhrs) x.abort();
  els.closedReason.textContent = reason || "This link is no longer accepting files.";
  show(els.closed);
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
    e.li.innerHTML = `<span class="name"></span><span class="meta"></span>
      <button class="link" type="button" aria-label="Remove">Remove</button>
      <div class="bar"><span></span></div>`;
    e.li.querySelector(".name").textContent = e.name;
    e.li.querySelector(".name").title = e.name;
    e.li.querySelector("button").addEventListener("click", () => removeEntry(e));
    els.list.appendChild(e.li);
  }
  const meta = e.li.querySelector(".meta");
  const pct = e.size ? Math.floor((e.loaded / e.size) * 100) : 100;
  e.li.className = e.status === "done" ? "done" : e.status === "failed" ? "failed" : "";
  meta.textContent =
    e.status === "done" ? fmtBytes(e.size)
    : e.status === "failed" ? `Failed — ${e.error || "try again"}`
    : e.status === "queued" ? `Waiting · ${fmtBytes(e.size)}`
    : `${pct}% of ${fmtBytes(e.size)}`;
  e.li.querySelector(".bar > span").style.width = `${pct}%`;
  e.li.querySelector("button").disabled = e.status === "removing";
  updateSummary();
}

function updateSummary() {
  const done = entries.filter((e) => e.status === "done");
  const busy = entries.filter((e) => e.status === "queued" || e.status === "uploading");
  const total = done.reduce((n, e) => n + e.size, 0);
  els.submit.disabled = closed || busy.length > 0 || done.length === 0;
  els.status.textContent = busy.length
    ? `Uploading ${busy.length} file${busy.length === 1 ? "" : "s"}…`
    : done.length
      ? `${done.length} file${done.length === 1 ? "" : "s"} ready · ${fmtBytes(total)}`
      : "";
}

function renderLimits() {
  const bits = [];
  if (link.maxBytes) {
    const used = entries.filter((e) => e.status !== "failed").reduce((n, e) => n + e.size, 0);
    bits.push(`Up to ${fmtBytes(link.maxBytes)} total (${fmtBytes(Math.max(0, link.maxBytes - used))} left)`);
  }
  if (link.expiresAt) bits.push(`Link expires ${new Date(link.expiresAt).toLocaleString()}`);
  els.limits.textContent = bits.join(" · ");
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
  renderLimits();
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
  renderLimits();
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
        renderLimits();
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
    e.li.querySelector(".name").textContent = e.name;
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
    const res = await call("POST", "/submit", {
      name: els.sender.value, message: els.message.value,
    });
    closed = true;
    const total = res.files.reduce((n, f) => n + f.size, 0);
    els.doneSummary.textContent = `${res.files.length} file${res.files.length === 1 ? "" : "s"} (${fmtBytes(total)}) delivered.`;
    show(els.done);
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
  if (!linkId) return closeLink("This link is incomplete.");
  try {
    const data = await call("GET", "");
    link = { maxBytes: data.maxBytes, expiresAt: data.expiresAt };
    if (data.label) {
      els.title.textContent = `Send files: ${data.label}`;
      document.title = `Send files: ${data.label}`;
    }
    // Files uploaded earlier (e.g. before a page reload) are still part of this drop.
    for (const f of data.files) {
      const e = { key: f.id, serverId: f.id, name: f.name, size: f.size, status: "done", loaded: f.size, xhrs: new Set() };
      entries.push(e);
      render(e);
    }
    renderLimits();
    show(els.drop);
  } catch (err) {
    if (err instanceof LinkClosedError) return;
    els.loading.textContent = `Couldn't load this link: ${err.message}`;
  }
})();
