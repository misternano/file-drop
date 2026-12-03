"use strict";

const $ = (id) => document.getElementById(id);
const GB = 1024 ** 3;

function fmtBytes(n) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
}
const fmtDate = (ms) => new Date(ms).toLocaleString();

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
  $("login").classList.remove("hidden");
  $("app").classList.add("hidden");
  $("token").focus();
}
function showApp() {
  $("login").classList.add("hidden");
  $("app").classList.remove("hidden");
  loadLinks();
}

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const old = button.textContent;
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = old), 1200);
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

function renderLink(l) {
  const stateText = { open: "Waiting for upload", submitted: "Submitted", expired: "Expired", revoked: "Revoked" }[l.state];
  const details = [];
  details.push(`Created ${fmtDate(l.createdAt)}`);
  if (l.state === "submitted") details.push(`submitted ${fmtDate(l.submittedAt)}`);
  else if (l.expiresAt) details.push(`${l.state === "expired" ? "expired" : "expires"} ${fmtDate(l.expiresAt)}`);
  if (l.maxBytes) details.push(`limit ${fmtBytes(l.maxBytes)}`);
  if (l.files.length) details.push(`${l.files.length} file${l.files.length === 1 ? "" : "s"}, ${fmtBytes(l.totalBytes)}`);
  if (l.uploadsInProgress) details.push(`${l.uploadsInProgress} uploading`);

  const actions = [];
  if (l.state === "open") {
    actions.push(el("button", { class: "link", type: "button", onclick: (ev) => copy(l.url, ev.target) }, "Copy link"));
    actions.push(el("button", { class: "link", type: "button", onclick: () => revoke(l) }, "Revoke"));
  }
  actions.push(el("button", { class: "link danger", type: "button", onclick: () => remove(l) }, "Delete"));

  return el("div", { class: "link-card" },
    el("header", {},
      el("div", {},
        el("span", { class: "title" }, l.label || "Untitled drop"), " ",
        el("span", { class: `badge ${l.state}` }, stateText)),
      el("div", {}, actions)),
    l.state === "open" ? el("div", { class: "url muted" }, l.url) : null,
    el("div", { class: "small muted" }, details.join(" · ")),
    el("div", { class: "small muted" }, "R2: ", el("code", {}, `${l.prefix}/`)),
    l.submitterName ? el("div", { class: "small" }, `From: ${l.submitterName}`) : null,
    l.message ? el("div", { class: "message small" }, l.message) : null,
    l.files.length
      ? el("ul", { class: "files" }, l.files.map((f) =>
          el("li", {},
            el("span", { class: "name", title: f.name }, el("a", { href: `/api/admin/files/${encodeURIComponent(f.id)}` }, f.name)),
            el("span", { class: "meta" }, fmtBytes(f.size)),
            el("span"))))
      : null,
  );
}

async function loadLinks() {
  const box = $("links");
  try {
    const { links } = await call("GET", "/links");
    box.replaceChildren(...(links.length ? links.map(renderLink) : [el("p", { class: "muted" }, "No links yet.")]));
  } catch (err) {
    box.replaceChildren(el("p", { class: "error" }, err.message));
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
    $("created-url").value = link.url;
    $("created").classList.remove("hidden");
    $("created-url").select();
    $("label").value = "";
    loadLinks();
  } catch (err) {
    $("create-error").textContent = err.message;
  }
});

$("created-copy").addEventListener("click", (ev) => copy($("created-url").value, ev.target));
$("refresh").addEventListener("click", loadLinks);
$("logout").addEventListener("click", async () => {
  await call("POST", "/logout").catch(() => {});
  showLogin();
});

call("GET", "/session").then(showApp, () => {});
