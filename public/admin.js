"use strict";

const $ = (id) => document.getElementById(id);
const GB = 1024 ** 3;


const ICONS = {
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
};
function svg(name) {
  const t = document.createElement("template");
  t.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  return t.content.firstChild;
}

function fmtBytes(n) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
}
const fmtDate = (ms) =>
  new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

async function call(method, path, body) {
  const res = await fetch(`/api/admin${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login") {
    showLogin();
    throw new Error(data.error || "Not signed in");
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function showLogin() {
  $("login-form").classList.remove("hidden");
  $("app").classList.add("hidden");
  $("logout").classList.add("hidden");
  $("token").focus();
}
function showApp() {
  $("login-form").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("logout").classList.remove("hidden");
  loadLinks();
}

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const label = button.lastChild;
    const old = label.textContent;
    label.textContent = "Copied";
    setTimeout(() => (label.textContent = old), 1200);
  } catch {
    prompt("Copy this link:", text);
  }
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

const STATE_TEXT = { open: "Open", submitted: "Received", expired: "Expired", revoked: "Revoked" };

function fact(label, value) {
  return el("span", {}, `${label} `, el("b", {}, value));
}

function renderLink(l) {
  const title = l.label || "Untitled";
  const facts = [fact("Created", fmtDate(l.createdAt))];
  if (l.state === "submitted") facts.push(fact("Received", fmtDate(l.submittedAt)));
  else if (l.expiresAt) facts.push(fact(l.state === "expired" ? "Expired" : "Expires", fmtDate(l.expiresAt)));
  if (l.maxBytes) facts.push(fact("Limit", fmtBytes(l.maxBytes)));
  if (l.files.length) facts.push(fact(`${l.files.length} file${l.files.length === 1 ? "" : "s"}`, fmtBytes(l.totalBytes)));
  if (l.uploadsInProgress) facts.push(fact("Uploading", String(l.uploadsInProgress)));
  if (l.submitterIp) facts.push(fact("IP", l.submitterIp + (l.submitterCountry ? ` (${l.submitterCountry})` : "")));
  facts.push(el("span", {}, "R2 ", el("b", { class: "mono" }, `${l.prefix}/`)));

  const actions = [];
  if (l.state === "open") {
    actions.push(el("button", { class: "text-btn", type: "button", onclick: (ev) => copy(l.url, ev.currentTarget) }, svg("copy"), "Copy"));
    actions.push(el("button", { class: "text-btn", type: "button", onclick: () => revoke(l) }, svg("ban"), "Revoke"));
  }
  actions.push(el("button", { class: "text-btn danger", type: "button", onclick: () => remove(l) }, svg("trash"), "Delete"));

  return el("article", { class: "card link-card" },
    el("div", { class: "link-head" },
      el("div", { class: "link-title" },
        el("span", { title }, title),
        el("span", { class: `badge ${l.state}` }, STATE_TEXT[l.state])),
      el("div", { class: "link-actions" }, actions)),
    el("div", { class: "facts" }, facts),
    l.description ? el("div", { class: "quote" }, l.description) : null,
    l.files.length
      ? el("ul", { class: "file-list" }, l.files.map((f) =>
          el("li", { class: "done" },
            el("span", { class: "name", title: f.name },
              el("a", { href: `/api/admin/files/${encodeURIComponent(f.id)}` }, f.name)),
            el("span", { class: "meta-col" },
              fmtBytes(f.size) + (f.uploaderIp && f.uploaderIp !== l.submitterIp ? ` · ${f.uploaderIp}` : "")),
            el("a", { class: "text-btn", href: `/api/admin/files/${encodeURIComponent(f.id)}`, "aria-label": `Download ${f.name}` }, svg("download")))))
      : null,
  );
}

async function loadLinks() {
  try {
    const { links } = await call("GET", "/links");
    $("links").replaceChildren(
      ...(links.length ? links.map(renderLink) : [el("p", { class: "empty" }, "No links yet.")]),
    );
  } catch (err) {
    $("links").replaceChildren(el("p", { class: "error" }, err.message));
  }
}

async function revoke(l) {
  if (!confirm(`Revoke "${l.label || "Untitled drop"}"? The recipient won't be able to upload anymore. Files already received are kept.`)) return;
  try { await call("POST", `/links/${encodeURIComponent(l.id)}/revoke`); } catch (err) { alert(err.message); }
  loadLinks();
}

async function remove(l) {
  const what = l.files.length ? ` and permanently delete its ${l.files.length} file(s) from R2` : "";
  if (!confirm(`Delete "${l.label || "Untitled drop"}"${what}?`)) return;
  try { await call("DELETE", `/links/${encodeURIComponent(l.id)}`); } catch (err) { alert(err.message); }
  loadLinks();
}

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("login-error").textContent = "";
  try {
    await call("POST", "/login", { token: $("token").value });
    $("token").value = "";
    showApp();
  } catch (err) {
    $("login-error").textContent = err.message;
  }
});

$("create-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("create-error").textContent = "";
  const gb = parseFloat($("max-size").value);
  try {
    const link = await call("POST", "/links", {
      label: $("label").value,
      expiresInHours: $("expires").value || null,
      maxBytes: gb > 0 ? Math.round(gb * GB) : null,
    });
    $("created-url").textContent = link.url;
    $("created").classList.remove("hidden");
    $("label").value = "";
    loadLinks();
  } catch (err) {
    $("create-error").textContent = err.message;
  }
});

$("created-copy").addEventListener("click", (ev) => copy($("created-url").textContent, ev.currentTarget));
$("logout").addEventListener("click", async () => {
  await call("POST", "/logout").catch(() => {});
  showLogin();
});
// Refresh when you come back to the tab, so new submissions show up.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !$("app").classList.contains("hidden")) loadLinks();
});

call("GET", "/session").then(showApp, (err) => {
  showLogin();
  // e.g. "ADMIN_TOKEN secret is not set" — worth showing rather than a silent login box.
  if (!/not signed in/i.test(err.message)) $("login-error").textContent = err.message;
});
