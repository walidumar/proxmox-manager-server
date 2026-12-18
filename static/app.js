/* Proxmox Manager - frontend (vanilla JS, tanpa build step)
 *
 * Multi-server: dashboard terhubung ke banyak server/cluster Proxmox sekaligus dan
 * menggabungkan semuanya menjadi satu "datacenter virtual".
 *   /api/pve/<conn>/<path>  ->  https://<host koneksi>:8006/api2/json/<path>
 * Setiap resource (node, VM, CT, storage) diberi tanda `conn` = id koneksi asalnya.
 */
"use strict";

// ================================================================ util
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = v => String(v ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const enc = encodeURIComponent;
const navAttr = v => `data-nav="${esc(JSON.stringify(v))}"`;

function fmtBytes(b, d = 1) {
  if (b == null || isNaN(b)) return "-";
  const u = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0; b = Number(b);
  while (Math.abs(b) >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i ? d : 0)} ${u[i]}`;
}
function fmtUptime(s) {
  if (!s) return "-";
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return d ? `${d} hari ${h}j ${m}m` : h ? `${h}j ${m}m` : `${m}m ${Math.floor(s % 60)}dtk`;
}
const pct = (a, b) => b ? Math.min(100, a / b * 100) : 0;
const fmtPct = v => `${(v ?? 0).toFixed(1)}%`;
const fmtTime = t => t ? new Date(t * 1000).toLocaleString("id-ID") : "-";
function barHtml(p) {
  const cls = p > 90 ? "crit" : p > 75 ? "warn" : "";
  return `<div class="bar"><i class="${cls}" style="width:${p.toFixed(1)}%"></i></div>`;
}

// ================================================================ API (per koneksi)
class ApiError extends Error {}
async function api(conn, method, path, body) {
  const opt = { method, headers: {} };
  let url = `/api/pve/${enc(conn)}/${path}`;
  if (body && method === "GET") url += "?" + new URLSearchParams(body);
  else if (body) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  const r = await fetch(url, opt);
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && j.scope === "app") { showLogin("Sesi berakhir, silakan hubungkan lagi."); throw new ApiError("Belum login"); }
  if (!r.ok) throw new ApiError(j.error || `HTTP ${r.status}`);
  return j.data;
}
/** pv(conn).GET(path) — pv menerima id koneksi atau objek ber-properti conn */
const pv = c => {
  const id = typeof c === "string" ? c : c.conn;
  return {
    GET: (p, q) => api(id, "GET", p, q),
    POST: (p, b) => api(id, "POST", p, b || {}),
    PUT: (p, b) => api(id, "PUT", p, b || {}),
    DEL: (p, q) => api(id, "DELETE", p + (q ? "?" + new URLSearchParams(q) : "")),
  };
};

// ================================================================ toast / modal
function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = msg;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), kind === "err" ? 8000 : 4500);
}
const errToast = e => toast(esc(e.message), "err");

/** modal({title, body(html), okText, danger, wide, onOk(formEl) -> false = tetap buka}) */
function modal({ title, body, okText = "OK", cancelText = "Batal", danger, wide, onOk, noFooter, onOpen }) {
  return new Promise(resolve => {
    const bg = document.createElement("div");
    bg.className = "modal-bg";
    bg.innerHTML = `<form class="modal ${wide ? "wide" : ""}">
      <header>${esc(title)}</header>
      <div class="mbody">${body}<div class="error hidden" data-err></div></div>
      ${noFooter ? `<footer><button type="button" class="btn" data-cancel>Tutup</button></footer>` :
      `<footer><button type="button" class="btn" data-cancel>${cancelText}</button>
        <button class="btn ${danger ? "danger" : "primary"}" data-ok>${okText}</button></footer>`}
    </form>`;
    const form = $("form", bg);
    const close = v => { bg.remove(); resolve(v); };
    form._close = close;
    $("[data-cancel]", bg).onclick = () => close(null);
    bg.addEventListener("mousedown", e => { if (e.target === bg) close(null); });
    form.onsubmit = async e => {
      e.preventDefault();
      const btn = $("[data-ok]", bg), err = $("[data-err]", bg);
      err.classList.add("hidden");
      btn.disabled = true;
      try {
        const res = onOk ? await onOk(form) : true;
        if (res !== false) close(res ?? true);
      } catch (ex) {
        err.textContent = ex.message; err.classList.remove("hidden");
      } finally { btn.disabled = false; }
    };
    $("#modal-root").append(bg);
    onOpen?.(form);
    setTimeout(() => $("input:not([type=hidden]):not([type=checkbox]),select", form)?.focus(), 30);
  });
}
const confirmBox = (title, html, okText = "Ya", danger = true) =>
  modal({ title, body: `<p>${html}</p>`, okText, danger });
const formData = f => Object.fromEntries(new FormData(f).entries());

// ================================================================ state
const S = {
  conns: [], connErr: {}, resources: [], view: { kind: "dc" }, tab: "summary", filter: "",
  timer: null, charts: {}, timeframe: "hour", tasks: [],
};
const CONN_COLORS = ["#ff8f2b", "#58a6ff", "#3fb950", "#d2a8ff", "#f778ba", "#e3b341", "#39c5cf", "#ff7b72"];
const connById = id => S.conns.find(c => c.id === id);
const connColor = id => CONN_COLORS[Math.max(0, S.conns.findIndex(c => c.id === id)) % CONN_COLORS.length];
const connLabel = id => connById(id)?.label || "?";
const multi = () => S.conns.length > 1;
/** chip kecil berwarna penanda server asal */
const connChip = id => `<span class="chip" style="--c:${connColor(id)}" title="${esc(connById(id)?.host || "")}">${esc(connLabel(id))}</span>`;

const guests = () => S.resources.filter(r => r.type === "qemu" || r.type === "lxc");
const nodes = () => S.resources.filter(r => r.type === "node")
  .sort((a, b) => connLabel(a.conn).localeCompare(connLabel(b.conn)) || a.node.localeCompare(b.node));
const gkey = g => `${g.conn}|${g.vmid}`;
const nkey = n => `${n.conn}|${n.node}`;
const findGuest = key => guests().find(g => gkey(g) === key);
const findNode = key => nodes().find(n => nkey(n) === key);
const gpath = g => `nodes/${enc(g.node)}/${g.type}/${g.vmid}`;
const gname = g => `${g.type === "lxc" ? "CT" : "VM"} ${g.vmid}${g.name ? " " + g.name : ""}${multi() ? ` [${connLabel(g.conn)}]` : ""}`;
/** VMID yang dipakai lebih dari sekali di server berbeda */
function dupVmids() {
  const seen = {}, dup = new Set();
  for (const g of guests()) { if (seen[g.vmid] && seen[g.vmid] !== g.conn) dup.add(g.vmid); seen[g.vmid] = g.conn; }
  return dup;
}

// ================================================================ task watcher
async function watchTask(conn, node, upid, label, onDone) {
  if (!upid || typeof upid !== "string" || !upid.startsWith("UPID")) { onDone?.(true); return; }
  toast(`<span class="spin"></span> ${esc(label)} dimulai…`);
  refreshTasks();
  for (let i = 0; i < 2400; i++) {
    await new Promise(r => setTimeout(r, 1500));
    let st;
    try { st = await pv(conn).GET(`nodes/${enc(node)}/tasks/${enc(upid)}/status`); } catch { continue; }
    if (st.status === "stopped") {
      const ok = st.exitstatus === "OK" || st.exitstatus?.startsWith("WARNINGS");
      toast(`${ok ? "✔" : "✖"} ${esc(label)}: ${esc(st.exitstatus)}`, ok ? "ok" : "err");
      await refreshAll();
      onDone?.(ok);
      return;
    }
  }
}

// ================================================================ form koneksi (dipakai login & dialog tambah server)
const SAVED_KEY = "pvemgr_servers";
const savedServers = () => JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");
function rememberServer(p) {
  const list = savedServers().filter(s => !(s.host === p.host && (s.username || s.token_id) === (p.username || p.token_id)));
  list.unshift({ label: p.label, host: p.host, mode: p.mode, username: p.username, realm: p.realm,
    token_id: p.token_id, verify_ssl: !!p.verify_ssl });
  localStorage.setItem(SAVED_KEY, JSON.stringify(list.slice(0, 30)));
}
function forgetServer(i) {
  const list = savedServers(); list.splice(i, 1);
  localStorage.setItem(SAVED_KEY, JSON.stringify(list));
}

function connectFieldsHtml(p = {}) {
  const mode = p.mode || "ticket";
  return `<div class="row2">
      <label>Host Proxmox<input name="host" placeholder="192.168.1.10 atau pve.lab.local:8006" required value="${esc(p.host || "")}"></label>
      <label>Nama tampilan <span class="muted">(opsional)</span><input name="label" placeholder="mis. Kantor Pusat" value="${esc(p.label || "")}"></label>
    </div>
    <input type="hidden" name="mode" value="${mode}">
    <div class="seg" data-seg>
      <button type="button" data-mode="ticket" class="${mode === "ticket" ? "on" : ""}">Username &amp; Password</button>
      <button type="button" data-mode="token" class="${mode === "token" ? "on" : ""}">API Token</button>
    </div>
    <div data-for="ticket" class="${mode === "ticket" ? "" : "hidden"}">
      <div class="row2">
        <label>Username <input name="username" placeholder="root" autocomplete="username" value="${esc(p.username || "")}"></label>
        <label>Realm<select name="realm">
          <option value="pam" ${p.realm !== "pve" ? "selected" : ""}>Linux PAM (pam)</option>
          <option value="pve" ${p.realm === "pve" ? "selected" : ""}>Proxmox VE (pve)</option></select></label>
      </div>
      <div class="row2">
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <label>Kode OTP / 2FA <span class="muted">(opsional)</span> <input name="otp" autocomplete="one-time-code"></label>
      </div>
    </div>
    <div data-for="token" class="${mode === "token" ? "" : "hidden"}">
      <label>Token ID <input name="token_id" placeholder="root@pam!manager" value="${esc(p.token_id || "")}"></label>
      <label>Secret <input name="secret" type="password" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"></label>
      <p class="muted" style="margin:6px 0 0;font-size:12px">API Token diperlukan bila server ini ingin menjadi <b>tujuan migrasi antar server</b>.</p>
    </div>
    <label class="check"><input type="checkbox" name="verify_ssl" ${p.verify_ssl ? "checked" : ""}> Verifikasi sertifikat SSL
      <span class="muted">(matikan untuk sertifikat self-signed)</span></label>`;
}
// tombol mode (password / token) di form koneksi mana pun
document.addEventListener("click", e => {
  const b = e.target.closest("[data-seg] button[data-mode]");
  if (!b) return;
  const f = b.closest("form");
  f.mode.value = b.dataset.mode;
  $$("[data-seg] button", f).forEach(x => x.classList.toggle("on", x === b));
  $$("[data-for]", f).forEach(d => d.classList.toggle("hidden", d.dataset.for !== b.dataset.mode));
});

/** kirim form koneksi -> /auth/connect */
async function submitConnect(f) {
  const p = formData(f);
  p.verify_ssl = f.verify_ssl.checked;
  const r = await fetch("/auth/connect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  rememberServer({ ...p, label: p.label || j.conn.label });
  return j.conn;
}

function savedListHtml(onlyDisconnected) {
  const list = savedServers().map((s, i) => ({ ...s, i }))
    .filter(s => !onlyDisconnected || !S.conns.some(c => c.host.includes(s.host.replace(/^https?:\/\//, "")) && c.user === (s.mode === "token" ? s.token_id : (s.username?.includes("@") ? s.username : `${s.username}@${s.realm}`))));
  if (!list.length) return "";
  return `<div class="saved"><div class="muted" style="font-size:12px;margin:12px 0 4px">Server tersimpan (klik untuk mengisi form):</div>
    ${list.map(s => `<div class="saved-item" data-saved="${s.i}">
      <span><b>${esc(s.label || s.host)}</b> <span class="muted">${esc(s.host)} · ${esc(s.mode === "token" ? s.token_id : s.username)}</span></span>
      <button type="button" class="btn sm ghost" data-forget="${s.i}" title="Lupakan">✕</button></div>`).join("")}</div>`;
}
function bindSavedList(root, f) {
  $$("[data-saved]", root).forEach(el => el.onclick = e => {
    if (e.target.closest("[data-forget]")) return;
    const s = savedServers()[+el.dataset.saved];
    $("[data-fields]", f) ? ($("[data-fields]", f).innerHTML = connectFieldsHtml(s)) : ($("#login-fields").innerHTML = connectFieldsHtml(s));
    (f.password && f.mode.value === "ticket" ? f.password : f.secret)?.focus();
  });
  $$("[data-forget]", root).forEach(b => b.onclick = () => { forgetServer(+b.dataset.forget); b.closest("[data-saved]").remove(); });
}

// ================================================================ login (server pertama)
function showLogin(msg) {
  $("#app-view").classList.add("hidden");
  $("#login-view").classList.remove("hidden");
  clearInterval(S.timer);
  S.conns = []; S.resources = [];
  $("#modal-root").innerHTML = "";
  const err = $("#login-error");
  err.classList.toggle("hidden", !msg); err.textContent = msg || "";
  $("#saved-servers").innerHTML = savedListHtml(false);
  $("#login-fields").innerHTML = connectFieldsHtml(savedServers()[0] || {});
  bindSavedList($("#saved-servers"), $("#login-form"));
}

$("#login-form").onsubmit = async e => {
  e.preventDefault();
  const f = e.target, btn = $("button[type=submit]", f), err = $("#login-error");
  err.classList.add("hidden");
  btn.disabled = true; btn.innerHTML = `<span class="spin"></span> Menghubungkan…`;
  try {
    await submitConnect(f);
    await startApp();
  } catch (ex) {
    err.textContent = ex.message; err.classList.remove("hidden");
  } finally { btn.disabled = false; btn.textContent = "Hubungkan"; }
};

$("#btn-logout").onclick = async () => {
  if (multi() && !await confirmBox("Keluar", `Lepas koneksi ke <b>${S.conns.length} server</b>?`, "Keluar", false)) return;
  await fetch("/auth/logout", { method: "POST" });
  showLogin();
};

// ================================================================ app shell
async function loadConns() {
  const r = await fetch("/auth/connections");
  if (!r.ok) return false;
  S.conns = (await r.json()).conns;
  return S.conns.length > 0;
}

async function startApp() {
  if (!await loadConns()) return showLogin();
  $("#login-view").classList.add("hidden");
  $("#app-view").classList.remove("hidden");
  await refreshAll();
  renderView();
  clearInterval(S.timer);
  S.timer = setInterval(() => { if (!document.hidden) refreshAll(true); }, 5000);
}

/** ambil cluster/resources dari SEMUA server secara paralel lalu gabungkan */
async function refreshAll(auto = false) {
  const results = await Promise.allSettled(S.conns.map(c => pv(c.id).GET("cluster/resources")));
  const all = [];
  results.forEach((r, i) => {
    const id = S.conns[i].id;
    if (r.status === "fulfilled") { delete S.connErr[id]; for (const x of r.value) all.push({ ...x, conn: id }); }
    else S.connErr[id] = r.reason?.message || "gagal";
  });
  if (!S.conns.length) return;
  S.resources = all;
  $("#conn-count").textContent = S.conns.length;
  renderTree();
  refreshTasks();
  if (auto && S.viewAuto && !$("#modal-root").children.length) renderView(true);
}

$("#tree-search").oninput = e => { S.filter = e.target.value.toLowerCase(); renderTree(); };
$("#tasks-toggle").onclick = () => $(".tasks-bar").classList.toggle("open");
$("#btn-create-vm").onclick = () => createVmDialog().catch(errToast);
$("#btn-create-ct").onclick = () => createCtDialog().catch(errToast);
$("#btn-servers").onclick = () => navigate({ kind: "dc" }, "servers");

// ---------------------------------------------------------------- tree
function renderTree() {
  const f = S.filter, v = S.view;
  const sel = (kind, key) => v.kind === kind && (v.key ?? "") === key ? "sel" : "";
  const nOnline = nodes().filter(n => n.status === "online").length;
  let h = `<div class="ti ${sel("dc", "")}" ${navAttr({ kind: "dc" })}><span class="ic">▦</span> Datacenter
    <span class="id" style="margin-left:auto">${S.conns.length} server · ${nOnline} node</span></div>`;
  // server yang gagal dihubungi
  for (const c of S.conns.filter(c => S.connErr[c.id])) {
    h += `<div class="ti l1" ${navAttr({ kind: "dc" })} data-tab-go="servers" title="${esc(S.connErr[c.id])}">
      <span class="dot offline"></span> ${connChip(c.id)} <span class="muted">tidak terjangkau</span></div>`;
  }
  const dup = dupVmids();
  for (const n of nodes()) {
    const gs = guests().filter(g => g.conn === n.conn && g.node === n.node)
      .filter(g => !f || `${g.vmid} ${g.name}`.toLowerCase().includes(f))
      .sort((a, b) => a.vmid - b.vmid);
    const sts = S.resources.filter(r => r.type === "storage" && r.conn === n.conn && r.node === n.node);
    if (f && !gs.length && !n.node.toLowerCase().includes(f)) continue;
    h += `<div class="ti l1 ${sel("node", nkey(n))}" ${navAttr({ kind: "node", key: nkey(n) })}>
      <span class="dot ${n.status}"></span> <b>${esc(n.node)}</b> ${multi() ? connChip(n.conn) : ""}</div>`;
    for (const g of gs) {
      h += `<div class="ti l2 ${sel("guest", gkey(g))}" ${navAttr({ kind: "guest", key: gkey(g) })} title="${esc(g.name)}">
        <span class="dot ${g.template ? "" : g.status}"></span>
        <span class="ic">${g.type === "lxc" ? "⬡" : "▣"}</span>
        <span class="id ${dup.has(g.vmid) ? "dup" : ""}" ${dup.has(g.vmid) ? `title="VMID ${g.vmid} juga dipakai di server lain"` : ""}>${g.vmid}</span>
        ${esc(g.name || "")} ${g.template ? `<span class="tmpl">tmpl</span>` : ""}</div>`;
    }
    if (!f) for (const s of sts.sort((a, b) => a.storage.localeCompare(b.storage))) {
      const key = `${n.conn}|${n.node}|${s.storage}`;
      h += `<div class="ti l2 ${sel("storage", key)}" ${navAttr({ kind: "storage", key })}>
        <span class="dot ${s.status}"></span><span class="ic">⛁</span> ${esc(s.storage)}</div>`;
    }
  }
  $("#tree").innerHTML = h;
  $$("#tree [data-nav]").forEach(el => el.onclick = () => navigate(JSON.parse(el.dataset.nav), el.dataset.tabGo));
}

function navigate(view, tab = "summary") {
  S.view = view; S.tab = tab;
  renderTree();
  $("#main").scrollTop = 0;
  renderView();
}

async function renderView(auto = false) {
  const v = S.view;
  const main = $("#main");
  const token = (S.renderToken = Symbol());
  const scroll = main.scrollTop;
  if (!auto) main.innerHTML = `<div class="empty"><span class="spin"></span> Memuat…</div>`;
  try {
    let html;
    S.viewAuto = false;
    if (v.kind === "dc") html = await viewDatacenter();
    else if (v.kind === "node") html = await viewNode(v.key);
    else if (v.kind === "guest") html = await viewGuest(v.key);
    else if (v.kind === "storage") html = await viewStorage(v.key);
    if (token !== S.renderToken) return;         // user sudah pindah halaman
    main.innerHTML = html;
    main.scrollTop = scroll;
    bindView();
  } catch (e) {
    if (token !== S.renderToken || auto) return;
    main.innerHTML = `<div class="error">${esc(e.message)}</div>`;
  }
}

function tabsHtml(list) {
  return `<div class="tabs">${list.map(([k, l]) =>
    `<button data-tab="${k}" class="${S.tab === k ? "on" : ""}">${l}</button>`).join("")}</div>`;
}

/** pasang event handler generik setelah render */
function bindView() {
  $$("#main [data-tab]").forEach(b => b.onclick = () => { S.tab = b.dataset.tab; renderView(); });
  $$("#main [data-nav]").forEach(el => el.onclick = e => {
    if (e.target.closest("button")) return;
    e.preventDefault();
    navigate(JSON.parse(el.dataset.nav));
  });
  $$("#main [data-act]").forEach(b => b.onclick = e => {
    e.stopPropagation();
    Promise.resolve(ACTIONS[b.dataset.act](b.dataset)).catch(errToast);
  });
  bindCharts();
}

// ================================================================ charts (SVG)
let chartSeq = 0;
function chartHtml(title, times, series, fmt, maxY) {
  const id = "c" + (++chartSeq);
  const W = 600, H = 120;
  const all = series.flatMap(s => s.values).filter(v => v != null && !isNaN(v));
  const max = maxY ?? Math.max(1e-9, ...all) * 1.1;
  const n = times.length;
  const x = i => n > 1 ? i / (n - 1) * W : 0;
  const y = v => H - (v / max) * (H - 6);
  let paths = "";
  for (const s of series) {
    let d = "";
    s.values.forEach((v, i) => { if (v != null && !isNaN(v)) d += `${d ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`; });
    paths += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.6" vector-effect="non-scaling-stroke"/>`;
    if (d) paths += `<path d="${d}L${W},${H}L0,${H}Z" fill="${s.color}" opacity=".08"/>`;
  }
  const grid = [0.25, 0.5, 0.75].map(g => `<line x1="0" x2="${W}" y1="${H * g}" y2="${H * g}" stroke="#223040" stroke-dasharray="3 4"/>`).join("");
  S.charts[id] = { times, series, fmt };
  return `<div class="panel"><h2>${esc(title)} <span class="muted" style="margin-left:auto;font-size:12px">maks ${fmt(max / 1.1)}</span></h2>
    <div class="chart-legend">${series.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join("")}</div>
    <div class="chart-wrap" data-chart="${id}">
      <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${paths}
        <line class="cursor" x1="0" x2="0" y1="0" y2="${H}" stroke="#7d8fa3" stroke-width="1" vector-effect="non-scaling-stroke" opacity="0"/></svg>
      <div class="chart-tip hidden"></div></div></div>`;
}
function bindCharts() {
  $$("[data-chart]").forEach(w => {
    const c = S.charts[w.dataset.chart]; if (!c) return;
    const tip = $(".chart-tip", w), cur = $(".cursor", w);
    w.onmousemove = e => {
      const r = w.getBoundingClientRect(), n = c.times.length;
      const i = Math.max(0, Math.min(n - 1, Math.round((e.clientX - r.left) / r.width * (n - 1))));
      const px = n > 1 ? i / (n - 1) * 600 : 0;
      cur.setAttribute("x1", px); cur.setAttribute("x2", px); cur.setAttribute("opacity", 1);
      tip.classList.remove("hidden");
      tip.style.left = (e.clientX - r.left) + "px"; tip.style.top = "20px";
      tip.innerHTML = `${new Date(c.times[i] * 1000).toLocaleTimeString("id-ID")}<br>` +
        c.series.map(s => `<span style="color:${s.color}">${esc(s.label)}: ${c.fmt(s.values[i])}</span>`).join("<br>");
    };
    w.onmouseleave = () => { tip.classList.add("hidden"); cur.setAttribute("opacity", 0); };
  });
}
function rrdCharts(rrd, kind) {
  S.charts = {};
  rrd = (rrd || []).filter(r => r.time);
  if (!rrd.length) return `<div class="panel empty">Belum ada data grafik.</div>`;
  const t = rrd.map(r => r.time), col = k => rrd.map(r => r[k]);
  const out = [];
  out.push(chartHtml("CPU", t, [{ label: "CPU", color: "#ff8f2b", values: rrd.map(r => r.cpu != null ? r.cpu * 100 : null) },
    ...(kind === "node" ? [{ label: "IO wait", color: "#58a6ff", values: rrd.map(r => r.iowait != null ? r.iowait * 100 : null) }] : [])],
    v => v == null ? "-" : v.toFixed(1) + "%"));
  out.push(kind === "node"
    ? chartHtml("Memori", t, [{ label: "Total", color: "#7d8fa3", values: col("memtotal") }, { label: "Terpakai", color: "#3fb950", values: col("memused") }], v => fmtBytes(v))
    : chartHtml("Memori", t, [{ label: "Maks", color: "#7d8fa3", values: col("maxmem") }, { label: "Terpakai", color: "#3fb950", values: col("mem") }], v => fmtBytes(v)));
  out.push(chartHtml("Jaringan", t, [{ label: "Masuk", color: "#58a6ff", values: col("netin") }, { label: "Keluar", color: "#d2a8ff", values: col("netout") }], v => v == null ? "-" : fmtBytes(v) + "/s"));
  if (kind === "node") out.push(chartHtml("Load average", t, [{ label: "loadavg", color: "#d29922", values: col("loadavg") }], v => v == null ? "-" : v.toFixed(2)));
  else out.push(chartHtml("Disk IO", t, [{ label: "Baca", color: "#3fb950", values: col("diskread") }, { label: "Tulis", color: "#f85149", values: col("diskwrite") }], v => v == null ? "-" : fmtBytes(v) + "/s"));
  return `<div class="grid2">${out.join("")}</div>`;
}
const timeframeSel = () => `<select data-timeframe style="width:auto">
  ${[["hour", "1 jam"], ["day", "1 hari"], ["week", "1 minggu"], ["month", "1 bulan"], ["year", "1 tahun"]]
    .map(([k, l]) => `<option value="${k}" ${S.timeframe === k ? "selected" : ""}>${l}</option>`).join("")}</select>`;
document.addEventListener("change", e => {
  if (e.target.matches("[data-timeframe]")) { S.timeframe = e.target.value; renderView(); }
});

// ================================================================ VIEW: datacenter (gabungan semua server)
async function viewDatacenter() {
  S.viewAuto = S.tab === "summary";
  const head = `<div class="page-head"><h1>▦ Datacenter</h1>
      <span class="muted">${S.conns.length} server terhubung</span>
      <div class="actions"><button class="btn primary" data-act="addserver">+ Tambah server</button></div></div>` +
    tabsHtml([["summary", "Ringkasan"], ["guests", "Semua VM/CT"], ["storage", "Storage"], ["tasks", "Riwayat Task"], ["servers", `Server (${S.conns.length})`]]);
  const ns = nodes(), gs = guests().filter(g => !g.template);
  if (S.tab === "summary") {
    const on = ns.filter(n => n.status === "online");
    const cpu = on.reduce((a, n) => a + n.cpu * n.maxcpu, 0), maxcpu = on.reduce((a, n) => a + n.maxcpu, 0);
    const mem = on.reduce((a, n) => a + n.mem, 0), maxmem = on.reduce((a, n) => a + n.maxmem, 0);
    const st = S.resources.filter(r => r.type === "storage" && r.status === "available");
    const uniq = new Map(); st.forEach(s => uniq.set(s.shared ? `${s.conn}|${s.storage}` : `${s.conn}|${s.id}`, s));
    const disk = [...uniq.values()].reduce((a, s) => a + (s.disk || 0), 0), maxdisk = [...uniq.values()].reduce((a, s) => a + (s.maxdisk || 0), 0);
    const run = gs.filter(g => g.status === "running");
    const down = S.conns.filter(c => S.connErr[c.id]);
    const dup = dupVmids();
    return head +
      (down.length ? `<div class="error" style="margin-bottom:14px">Tidak terjangkau: ${down.map(c => `<b>${esc(c.label)}</b> (${esc(S.connErr[c.id])})`).join(", ")}</div>` : "") +
      (dup.size ? `<div class="warnbox">VMID dipakai di lebih dari satu server: <b>${[...dup].join(", ")}</b>. Tidak masalah selama server tidak di-cluster, tetapi akan bentrok bila kelak digabung / dimigrasi.</div>` : "") +
      `<div class="cards">
      <div class="card"><h3>Server</h3><div class="big">${S.conns.length - down.length}/${S.conns.length}</div><div class="sub">terhubung</div></div>
      <div class="card"><h3>Node</h3><div class="big">${on.length}/${ns.length}</div><div class="sub">online</div></div>
      <div class="card"><h3>VM / CT berjalan</h3><div class="big">${run.length}/${gs.length}</div>
        <div class="sub">${gs.filter(g => g.type === "qemu").length} VM · ${gs.filter(g => g.type === "lxc").length} CT</div></div>
      <div class="card"><h3>CPU</h3><div class="big">${fmtPct(pct(cpu, maxcpu))}</div><div class="sub">${maxcpu} vCPU total</div>${barHtml(pct(cpu, maxcpu))}</div>
      <div class="card"><h3>Memori</h3><div class="big">${fmtPct(pct(mem, maxmem))}</div><div class="sub">${fmtBytes(mem)} / ${fmtBytes(maxmem)}</div>${barHtml(pct(mem, maxmem))}</div>
      <div class="card"><h3>Storage</h3><div class="big">${fmtPct(pct(disk, maxdisk))}</div><div class="sub">${fmtBytes(disk)} / ${fmtBytes(maxdisk)}</div>${barHtml(pct(disk, maxdisk))}</div>
    </div>
    <div class="panel"><h2>Node</h2>${nodesTable(ns)}</div>
    <div class="panel"><h2>VM / CT berjalan</h2>${guestsTable(run)}</div>`;
  }
  if (S.tab === "guests") return head + `<div class="panel">${guestsTable(guests())}</div>`;
  if (S.tab === "storage") {
    const st = S.resources.filter(r => r.type === "storage").sort((a, b) => a.id.localeCompare(b.id));
    return head + `<div class="panel">${storageTable(st)}</div>`;
  }
  if (S.tab === "tasks") return head + `<div class="panel">${tasksTable(await fetchAllTasks())}</div>`;
  if (S.tab === "servers") return head + await serversPanel();
  return head;
}

/** daftar server terhubung + status cluster masing-masing */
async function serversPanel() {
  const stats = await Promise.all(S.conns.map(c => pv(c.id).GET("cluster/status").catch(e => ({ error: e.message }))));
  const rows = S.conns.map((c, i) => {
    const st = stats[i], cl = Array.isArray(st) ? st.find(x => x.type === "cluster") : null;
    const ns = Array.isArray(st) ? st.filter(x => x.type === "node") : [];
    const ok = Array.isArray(st);
    return `<tr>
      <td>${connChip(c.id)}</td>
      <td class="mono">${esc(c.host)}</td>
      <td>${ok ? (cl ? `cluster <b>${esc(cl.name)}</b> ${cl.quorate ? "✔ quorate" : "<span style='color:var(--err)'>✖ tidak quorate</span>"}` : "standalone") : "-"}</td>
      <td>${ok ? ns.map(n => `<span class="dot ${n.online ? "online" : "offline"}"></span> ${esc(n.name)}`).join(" &nbsp;") : "-"}</td>
      <td>${esc(c.version?.version || "-")}</td>
      <td class="mono">${esc(c.user)} <span class="tmpl">${c.mode === "token" ? "token" : "password"}</span></td>
      <td><span class="badge ${ok ? "online" : "offline"}">${ok ? "terhubung" : "gagal"}</span>${ok ? "" : `<div class="muted" style="font-size:12px">${esc(st.error)}</div>`}</td>
      <td style="white-space:nowrap"><button class="btn sm" data-act="reconnect" data-conn="${c.id}">Sambung ulang</button>
        <button class="btn sm danger" data-act="removeserver" data-conn="${c.id}">Lepas</button></td></tr>`;
  }).join("");
  return `<div class="panel"><h2>Server Proxmox terhubung</h2>
    <p class="muted" style="margin-top:0">Setiap baris adalah satu server standalone atau satu cluster. Semuanya digabung di dashboard ini
      seolah-olah satu cluster: node, VM/CT, storage, dan task tampil bersama.</p>
    <table><tr><th>Nama</th><th>Host</th><th>Tipe</th><th>Node</th><th>Versi</th><th>Login</th><th>Status</th><th></th></tr>${rows}</table></div>
    <div class="panel"><h2>Catatan</h2><ul class="muted" style="margin:0;padding-left:18px;line-height:1.7">
      <li>Migrasi VM/CT <b>antar server yang berbeda</b> memakai fitur <code>remote-migrate</code> Proxmox (eksperimental, PVE 7.3+). Server tujuan harus terhubung dengan <b>API Token</b>.</li>
      <li>Daftar server tersimpan di browser ini tanpa password/secret — saat membuka ulang, isi lagi password/secret.</li>
      <li>VMID sebaiknya unik di semua server; aplikasi otomatis menyarankan VMID yang belum dipakai di server mana pun.</li></ul></div>`;
}

function nodesTable(ns) {
  if (!ns.length) return `<div class="empty">Tidak ada node</div>`;
  return `<table><tr><th>Node</th>${multi() ? "<th>Server</th>" : ""}<th>Status</th><th>CPU</th><th>Memori</th><th>Disk root</th><th>Uptime</th></tr>
    ${ns.map(n => `<tr class="click" ${navAttr({ kind: "node", key: nkey(n) })}>
      <td><b>${esc(n.node)}</b></td>${multi() ? `<td>${connChip(n.conn)}</td>` : ""}<td><span class="badge ${n.status}">${n.status}</span></td>
      <td style="width:16%">${fmtPct((n.cpu || 0) * 100)} <span class="muted">/ ${n.maxcpu || "-"} cpu</span>${barHtml((n.cpu || 0) * 100)}</td>
      <td style="width:18%">${fmtBytes(n.mem)} / ${fmtBytes(n.maxmem)}${barHtml(pct(n.mem, n.maxmem))}</td>
      <td style="width:18%">${fmtBytes(n.disk)} / ${fmtBytes(n.maxdisk)}${barHtml(pct(n.disk, n.maxdisk))}</td>
      <td>${fmtUptime(n.uptime)}</td></tr>`).join("")}</table>`;
}

function guestActionsHtml(g, small = true) {
  const sm = small ? "sm" : "", d = `data-key="${esc(gkey(g))}"`;
  if (g.template) return `<button class="btn ${sm}" data-act="clone" ${d}>Clone</button>`;
  const run = g.status === "running", paused = g.lock === "suspended" || g.status === "paused";
  return `
    <button class="btn ${sm}" data-act="start" ${d} ${run ? "disabled" : ""}>▶ Start</button>
    <button class="btn ${sm}" data-act="shutdown" ${d} ${!run ? "disabled" : ""}>⏻ Shutdown</button>
    <button class="btn ${sm}" data-act="reboot" ${d} ${!run ? "disabled" : ""}>↻ Reboot</button>
    <button class="btn ${sm} danger" data-act="stop" ${d} ${!run && !paused ? "disabled" : ""}>■ Stop</button>
    <button class="btn ${sm}" data-act="console" ${d} ${!run ? "disabled" : ""}>🖥 Konsol</button>`;
}

function guestsTable(list) {
  if (!list.length) return `<div class="empty">Tidak ada VM/CT</div>`;
  list = [...list].sort((a, b) => a.vmid - b.vmid || connLabel(a.conn).localeCompare(connLabel(b.conn)));
  return `<table><tr><th>ID</th><th>Nama</th><th>Tipe</th><th>Node</th>${multi() ? "<th>Server</th>" : ""}<th>Status</th><th class="num">CPU</th><th class="num">Memori</th><th>Uptime</th><th></th></tr>
    ${list.map(g => `<tr class="click" ${navAttr({ kind: "guest", key: gkey(g) })}>
      <td class="mono">${g.vmid}</td><td><b>${esc(g.name || "")}</b> ${g.template ? `<span class="tmpl">template</span>` : ""}</td>
      <td>${g.type === "lxc" ? "CT" : "VM"}</td><td>${esc(g.node)}</td>${multi() ? `<td>${connChip(g.conn)}</td>` : ""}
      <td><span class="badge ${g.status}">${g.status}</span></td>
      <td class="num">${g.status === "running" ? fmtPct(g.cpu * 100) : "-"}</td>
      <td class="num">${g.status === "running" ? `${fmtBytes(g.mem)} / ${fmtBytes(g.maxmem)}` : fmtBytes(g.maxmem)}</td>
      <td>${fmtUptime(g.uptime)}</td>
      <td style="white-space:nowrap">${guestActionsHtml(g)}</td></tr>`).join("")}</table>`;
}

function storageTable(list) {
  if (!list.length) return `<div class="empty">Tidak ada storage</div>`;
  return `<table><tr><th>Storage</th><th>Node</th>${multi() ? "<th>Server</th>" : ""}<th>Tipe</th><th>Konten</th><th>Status</th><th style="width:25%">Pemakaian</th></tr>
    ${list.map(s => `<tr class="click" ${navAttr({ kind: "storage", key: `${s.conn}|${s.node}|${s.storage}` })}>
      <td><b>${esc(s.storage)}</b> ${s.shared ? `<span class="tmpl">shared</span>` : ""}</td><td>${esc(s.node)}</td>${multi() ? `<td>${connChip(s.conn)}</td>` : ""}
      <td>${esc(s.plugintype || "-")}</td><td class="muted">${esc(s.content || "")}</td>
      <td><span class="badge ${s.status === "available" ? "online" : "offline"}">${s.status}</span></td>
      <td>${fmtBytes(s.disk)} / ${fmtBytes(s.maxdisk)} (${fmtPct(pct(s.disk, s.maxdisk))})${barHtml(pct(s.disk, s.maxdisk))}</td></tr>`).join("")}</table>`;
}

async function fetchAllTasks() {
  const res = await Promise.allSettled(S.conns.map(c => pv(c.id).GET("cluster/tasks")));
  return res.flatMap((r, i) => r.status === "fulfilled" ? r.value.map(t => ({ ...t, conn: S.conns[i].id })) : [])
    .sort((a, b) => (b.starttime || 0) - (a.starttime || 0));
}

function tasksTable(tasks) {
  if (!tasks?.length) return `<div class="empty">Tidak ada task</div>`;
  return `<table><tr><th>Mulai</th><th>Selesai</th><th>Node</th>${multi() ? "<th>Server</th>" : ""}<th>User</th><th>Tipe</th><th>ID</th><th>Status</th><th></th></tr>
    ${tasks.slice(0, 200).map(t => {
      const ok = !t.status || t.status === "OK";
      return `<tr><td>${fmtTime(t.starttime)}</td><td>${t.endtime ? fmtTime(t.endtime) : `<span class="spin"></span>`}</td>
      <td>${esc(t.node)}</td>${multi() ? `<td>${connChip(t.conn)}</td>` : ""}<td>${esc(t.user)}</td><td>${esc(t.type)}</td><td>${esc(t.id || "")}</td>
      <td style="color:${t.endtime ? (ok ? "var(--ok)" : "var(--err)") : "var(--muted)"}">${esc(t.status || "berjalan")}</td>
      <td><button class="btn sm" data-act="tasklog" data-conn="${t.conn}" data-node="${esc(t.node)}" data-upid="${esc(t.upid)}">Log</button></td></tr>`;
    }).join("")}</table>`;
}

async function refreshTasks() {
  try {
    const t = await fetchAllTasks();
    $("#tasks-running").textContent = t.filter(x => !x.endtime).length || "";
    $("#tasks-list").innerHTML = tasksTable(t.slice(0, 25));
    $$("#tasks-list [data-act]").forEach(b => b.onclick = () => Promise.resolve(ACTIONS[b.dataset.act](b.dataset)).catch(errToast));
  } catch { /* abaikan */ }
}

// ================================================================ VIEW: node
async function viewNode(key) {
  const res = findNode(key);
  if (!res) return `<div class="error">Node tidak ditemukan (server terputus?).</div>`;
  const node = res.node, n = enc(node), P = pv(res);
  const online = res.status === "online";
  const da = `data-conn="${res.conn}" data-node="${esc(node)}"`;
  const head = `<div class="page-head"><h1><span class="dot ${res.status}"></span> Node ${esc(node)}</h1>
    <span class="badge ${res.status}">${res.status}</span> ${connChip(res.conn)}
    <div class="actions">
      <button class="btn" data-act="nodeshell" ${da} ${!online ? "disabled" : ""}>🖥 Shell</button>
      <button class="btn" data-act="noderestart" ${da} ${!online ? "disabled" : ""}>↻ Reboot node</button>
      <button class="btn danger" data-act="nodeshutdown" ${da} ${!online ? "disabled" : ""}>⏻ Shutdown node</button>
    </div></div>` +
    tabsHtml([["summary", "Ringkasan"], ["guests", "VM/CT"], ["services", "Service"], ["network", "Jaringan"], ["disks", "Disk"], ["storage", "Storage"], ["tasks", "Task"], ["syslog", "Syslog"]]);
  if (!online) return head + `<div class="error">Node offline.</div>`;

  if (S.tab === "summary") {
    S.viewAuto = true;
    const [st, rrd] = await Promise.all([P.GET(`nodes/${n}/status`), P.GET(`nodes/${n}/rrddata`, { timeframe: S.timeframe, cf: "AVERAGE" }).catch(() => [])]);
    const cpuP = (st.cpu || 0) * 100, memP = pct(st.memory?.used, st.memory?.total);
    return head + `<div class="cards">
      <div class="card"><h3>CPU</h3><div class="big">${fmtPct(cpuP)}</div><div class="sub">${st.cpuinfo?.cpus} cpu · ${esc(st.cpuinfo?.model || "")}</div>${barHtml(cpuP)}</div>
      <div class="card"><h3>Memori</h3><div class="big">${fmtPct(memP)}</div><div class="sub">${fmtBytes(st.memory?.used)} / ${fmtBytes(st.memory?.total)}</div>${barHtml(memP)}</div>
      <div class="card"><h3>Swap</h3><div class="big">${fmtPct(pct(st.swap?.used, st.swap?.total))}</div><div class="sub">${fmtBytes(st.swap?.used)} / ${fmtBytes(st.swap?.total)}</div>${barHtml(pct(st.swap?.used, st.swap?.total))}</div>
      <div class="card"><h3>Root FS</h3><div class="big">${fmtPct(pct(st.rootfs?.used, st.rootfs?.total))}</div><div class="sub">${fmtBytes(st.rootfs?.used)} / ${fmtBytes(st.rootfs?.total)}</div>${barHtml(pct(st.rootfs?.used, st.rootfs?.total))}</div>
      <div class="card"><h3>Uptime</h3><div class="big">${fmtUptime(st.uptime)}</div><div class="sub">load: ${(st.loadavg || []).join(" · ")}</div></div>
    </div>
    <div class="panel"><table class="kv">
      <tr><td>Server / koneksi</td><td>${esc(connLabel(res.conn))} — <span class="mono">${esc(connById(res.conn)?.host)}</span></td></tr>
      <tr><td>Versi PVE</td><td>${esc(st.pveversion)}</td></tr>
      <tr><td>Kernel</td><td>${esc(st["current-kernel"]?.release || st.kversion)}</td></tr>
      <tr><td>CPU</td><td>${esc(st.cpuinfo?.model)} — ${st.cpuinfo?.sockets} socket, ${st.cpuinfo?.cores} core/socket, ${st.cpuinfo?.cpus} thread</td></tr>
      <tr><td>Boot mode</td><td>${esc(st["boot-info"]?.mode || "-")}${st["boot-info"]?.secureboot ? " (secure boot)" : ""}</td></tr>
      <tr><td>KSM sharing</td><td>${fmtBytes(st.ksm?.shared)}</td></tr></table></div>
    <div class="panel" style="display:flex;align-items:center;gap:10px"><b>Grafik</b> ${timeframeSel()}</div>
    ${rrdCharts(rrd, "node")}`;
  }
  if (S.tab === "guests") { S.viewAuto = true; return head + `<div class="panel">${guestsTable(guests().filter(g => g.conn === res.conn && g.node === node))}</div>`; }
  if (S.tab === "services") {
    const sv = (await P.GET(`nodes/${n}/services`)).sort((a, b) => a.name.localeCompare(b.name));
    return head + `<div class="panel"><table><tr><th>Service</th><th>Deskripsi</th><th>Status</th><th></th></tr>
      ${sv.map(s => `<tr><td class="mono">${esc(s.name)}</td><td>${esc(s.desc)}</td>
        <td><span class="badge ${s.state === "running" ? "running" : "stopped"}">${esc(s.state)}</span></td>
        <td style="white-space:nowrap">${["start", "stop", "restart"].map(c =>
          `<button class="btn sm ${c === "stop" ? "danger" : ""}" data-act="service" ${da} data-svc="${esc(s.service || s.name)}" data-cmd="${c}">${c}</button>`).join("")}</td></tr>`).join("")}</table></div>`;
  }
  if (S.tab === "network") {
    const net = (await P.GET(`nodes/${n}/network`)).sort((a, b) => a.iface.localeCompare(b.iface));
    return head + `<div class="panel"><table><tr><th>Interface</th><th>Tipe</th><th>Aktif</th><th>Autostart</th><th>CIDR</th><th>Gateway</th><th>Port/Slave</th><th>Komentar</th></tr>
      ${net.map(i => `<tr><td class="mono"><b>${esc(i.iface)}</b></td><td>${esc(i.type)}</td><td>${i.active ? "✔" : "—"}</td><td>${i.autostart ? "✔" : "—"}</td>
        <td class="mono">${esc(i.cidr || i.address || "")}</td><td class="mono">${esc(i.gateway || "")}</td>
        <td class="mono">${esc(i.bridge_ports || i.slaves || "")}</td><td>${esc(i.comments || "")}</td></tr>`).join("")}</table></div>`;
  }
  if (S.tab === "disks") {
    const disks = await P.GET(`nodes/${n}/disks/list`);
    return head + `<div class="panel"><table><tr><th>Device</th><th>Tipe</th><th>Model</th><th>Serial</th><th class="num">Ukuran</th><th>Dipakai</th><th>Health</th><th>Wearout</th></tr>
      ${disks.map(d => `<tr><td class="mono">${esc(d.devpath)}</td><td>${esc(d.type)}</td><td>${esc(d.model)}</td><td class="mono">${esc(d.serial)}</td>
        <td class="num">${fmtBytes(d.size)}</td><td>${esc(d.used || "-")}</td>
        <td style="color:${d.health === "PASSED" || d.health === "OK" ? "var(--ok)" : "var(--warn)"}">${esc(d.health || "-")}</td>
        <td>${d.wearout != null && d.wearout !== "N/A" ? d.wearout + "%" : "-"}</td></tr>`).join("")}</table></div>`;
  }
  if (S.tab === "storage") return head + `<div class="panel">${storageTable(S.resources.filter(r => r.type === "storage" && r.conn === res.conn && r.node === node))}</div>`;
  if (S.tab === "tasks") return head + `<div class="panel">${tasksTable((await P.GET(`nodes/${n}/tasks`, { limit: 100 })).map(t => ({ ...t, conn: res.conn })))}</div>`;
  if (S.tab === "syslog") {
    const lines = await P.GET(`nodes/${n}/syslog`, { limit: 300 });
    return head + `<div class="panel"><pre class="mono" style="max-height:65vh;overflow:auto;margin:0;white-space:pre-wrap">${esc(lines.map(l => l.t).join("\n"))}</pre></div>`;
  }
  return head;
}

// ================================================================ VIEW: guest (VM / CT)
async function viewGuest(key) {
  const g = findGuest(key);
  if (!g) return `<div class="error">VM/CT tidak ditemukan (mungkin sudah dihapus / dimigrasi).</div>`;
  const p = gpath(g), isVm = g.type === "qemu", P = pv(g);
  const d = `data-key="${esc(gkey(g))}"`;
  const run = g.status === "running";
  const head = `<div class="page-head">
    <h1><span class="dot ${g.status}"></span> ${isVm ? "VM" : "CT"} ${g.vmid} <span class="muted">${esc(g.name || "")}</span></h1>
    <span class="badge ${g.status}">${g.status}</span> ${g.lock ? `<span class="badge paused">lock: ${esc(g.lock)}</span>` : ""}
    <span class="muted">di node <a href="#" ${navAttr({ kind: "node", key: `${g.conn}|${g.node}` })}>${esc(g.node)}</a></span> ${multi() ? connChip(g.conn) : ""}
    <div class="actions">${guestActionsHtml(g, false)}
      ${isVm && run ? `<button class="btn" data-act="reset" ${d}>Reset</button>
        <button class="btn" data-act="suspend" ${d}>⏸ Suspend</button>` : ""}
      ${isVm && (g.status === "paused" || g.lock === "suspended") ? `<button class="btn" data-act="resume" ${d}>⏯ Resume</button>` : ""}
      ${!g.template ? `<button class="btn" data-act="clone" ${d}>Clone</button>` : ""}
      <button class="btn" data-act="migrate" ${d}>⇄ Migrate</button>
      <button class="btn" data-act="backup" ${d}>Backup</button>
      <button class="btn danger" data-act="destroy" ${d} ${run ? "disabled title='Hentikan dulu'" : ""}>Hapus</button>
    </div></div>` +
    tabsHtml([["summary", "Ringkasan"], ["hardware", isVm ? "Hardware" : "Resource"], ["options", "Konfigurasi"], ["snapshots", "Snapshot"], ["backups", "Backup"], ["preview", "Preview"]]);

  if (S.tab === "summary") {
    S.viewAuto = true;
    const [st, rrd] = await Promise.all([P.GET(`${p}/status/current`), P.GET(`${p}/rrddata`, { timeframe: S.timeframe, cf: "AVERAGE" }).catch(() => [])]);
    let ips = "";
    if (run) {
      try {
        if (isVm && st.agent) {
          const r = await P.GET(`${p}/agent/network-get-interfaces`);
          ips = (r.result || []).filter(i => i.name !== "lo").flatMap(i => (i["ip-addresses"] || []).map(a => `${esc(a["ip-address"])}/${a.prefix} <span class="muted">(${esc(i.name)})</span>`)).join("<br>");
        } else if (!isVm) {
          const r = await P.GET(`${p}/interfaces`);
          ips = (r || []).filter(i => i.name !== "lo").map(i => `${esc(i.inet || "")} ${esc(i.inet6 || "")} <span class="muted">(${esc(i.name)})</span>`).join("<br>");
        }
      } catch { ips = `<span class="muted">tidak tersedia</span>`; }
    }
    const cpuP = (st.cpu || 0) * 100, memP = pct(st.mem, st.maxmem);
    return head + `<div class="cards">
      <div class="card"><h3>CPU</h3><div class="big">${run ? fmtPct(cpuP) : "-"}</div><div class="sub">${st.cpus} vCPU</div>${barHtml(run ? cpuP : 0)}</div>
      <div class="card"><h3>Memori</h3><div class="big">${run ? fmtPct(memP) : "-"}</div><div class="sub">${fmtBytes(st.mem)} / ${fmtBytes(st.maxmem)}</div>${barHtml(run ? memP : 0)}</div>
      <div class="card"><h3>Disk boot</h3><div class="big">${fmtBytes(st.maxdisk)}</div><div class="sub">${!isVm && st.disk ? `terpakai ${fmtBytes(st.disk)}` : "&nbsp;"}</div></div>
      <div class="card"><h3>Uptime</h3><div class="big">${fmtUptime(st.uptime)}</div><div class="sub">${esc(st.qmpstatus || st.status)}</div></div>
    </div>
    <div class="panel"><table class="kv">
      <tr><td>Nama</td><td>${esc(st.name)}</td></tr>
      <tr><td>Server</td><td>${esc(connLabel(g.conn))} — node ${esc(g.node)}</td></tr>
      <tr><td>HA</td><td>${esc(st.ha?.managed ? st.ha.state : "tidak dikelola")}</td></tr>
      ${isVm ? `<tr><td>QEMU Guest Agent</td><td>${st.agent ? "aktif" : "tidak aktif"}</td></tr>
        <tr><td>Versi mesin</td><td>${esc(st["running-machine"] || "-")} / QEMU ${esc(st["running-qemu"] || "-")}</td></tr>` : ""}
      <tr><td>Alamat IP</td><td>${ips || `<span class="muted">${run ? (isVm ? "butuh QEMU guest agent" : "-") : "VM tidak berjalan"}</span>`}</td></tr>
      <tr><td>Tag</td><td>${esc(g.tags || "-")}</td></tr></table></div>
    <div class="panel" style="display:flex;align-items:center;gap:10px"><b>Grafik</b> ${timeframeSel()}</div>
    ${rrdCharts(rrd, "guest")}`;
  }

  if (S.tab === "hardware" || S.tab === "options") {
    const cfg = await P.GET(`${p}/config`);
    const hwKeys = /^(cores|sockets|cpu|memory|balloon|swap|bios|machine|scsihw|vga|rootfs|(ide|sata|scsi|virtio|efidisk|tpmstate|unused|net|mp|usb|hostpci|serial)\d+)$/;
    const keys = Object.keys(cfg).filter(k => k !== "digest" && (S.tab === "hardware" ? hwKeys.test(k) : !hwKeys.test(k))).sort();
    return head + `<div class="panel"><h2>${S.tab === "hardware" ? "Hardware / resource" : "Opsi"}
      <span class="actions">${S.tab === "hardware" ? `<button class="btn sm primary" data-act="editres" ${d}>Ubah CPU / RAM</button>
        <button class="btn sm" data-act="resize" ${d}>Perbesar disk</button>` : `<button class="btn sm primary" data-act="editopt" ${d}>Ubah opsi</button>`}
        <button class="btn sm" data-act="rawcfg" ${d}>Edit mentah</button></span></h2>
      <table class="kv">${keys.map(k => `<tr><td class="mono">${esc(k)}</td><td class="mono">${esc(cfg[k])}</td></tr>`).join("") || `<tr><td colspan=2 class="empty">kosong</td></tr>`}</table></div>`;
  }

  if (S.tab === "snapshots") {
    const snaps = (await P.GET(`${p}/snapshot`)).filter(s => s.name !== "current").sort((a, b) => (a.snaptime || 0) - (b.snaptime || 0));
    return head + `<div class="panel"><h2>Snapshot <span class="actions"><button class="btn sm primary" data-act="snapnew" ${d}>+ Buat snapshot</button></span></h2>
      ${snaps.length ? `<table><tr><th>Nama</th><th>Waktu</th><th>RAM</th><th>Deskripsi</th><th>Induk</th><th></th></tr>
      ${snaps.map(s => `<tr><td><b>${esc(s.name)}</b></td><td>${fmtTime(s.snaptime)}</td><td>${s.vmstate ? "✔" : "—"}</td>
        <td>${esc(s.description || "")}</td><td class="muted">${esc(s.parent || "")}</td>
        <td style="white-space:nowrap"><button class="btn sm" data-act="snaprollback" ${d} data-snap="${esc(s.name)}">Rollback</button>
        <button class="btn sm danger" data-act="snapdel" ${d} data-snap="${esc(s.name)}">Hapus</button></td></tr>`).join("")}</table>`
      : `<div class="empty">Belum ada snapshot.</div>`}</div>`;
  }

  if (S.tab === "backups") {
    const stor = S.resources.filter(r => r.type === "storage" && r.conn === g.conn && r.node === g.node && r.status === "available" && /backup/.test(r.content || ""));
    const lists = await Promise.all(stor.map(s => P.GET(`nodes/${enc(g.node)}/storage/${enc(s.storage)}/content`, { content: "backup", vmid: g.vmid }).catch(() => [])));
    const items = lists.flat().sort((a, b) => (b.ctime || 0) - (a.ctime || 0));
    return head + `<div class="panel"><h2>Backup <span class="actions"><button class="btn sm primary" data-act="backup" ${d}>Backup sekarang</button></span></h2>
      ${items.length ? `<table><tr><th>Volume</th><th>Waktu</th><th class="num">Ukuran</th><th>Catatan</th><th></th></tr>
      ${items.map(b => `<tr><td class="mono">${esc(b.volid)}</td><td>${fmtTime(b.ctime)}</td><td class="num">${fmtBytes(b.size)}</td><td>${esc(b.notes || "")}</td>
        <td style="white-space:nowrap"><button class="btn sm" data-act="restore" ${d} data-volid="${esc(b.volid)}">Restore</button>
        <button class="btn sm danger" data-act="delvol" data-conn="${g.conn}" data-node="${esc(g.node)}" data-volid="${esc(b.volid)}">Hapus</button></td></tr>`).join("")}</table>`
      : `<div class="empty">Belum ada backup di storage node ini.</div>`}</div>`;
  }

  if (S.tab === "preview") {
    return head + `<div class="panel"><h2>Preview layar
      <span class="actions"><button class="btn sm" data-act="console" ${d} ${!run ? "disabled" : ""}>Buka di jendela baru ↗</button></span></h2>
      ${run ? `<iframe src="${consoleUrl(g)}" style="width:100%;height:70vh;border:1px solid var(--line);border-radius:6px;background:#000"></iframe>`
        : `<div class="empty">VM/CT tidak berjalan. Jalankan dulu untuk melihat layar.</div>`}</div>`;
  }
  return head;
}
const consoleUrl = g => `/static/console.html?` + new URLSearchParams({ conn: g.conn, node: g.node, type: g.type, vmid: g.vmid, label: multi() ? connLabel(g.conn) : "" });

// ================================================================ VIEW: storage
async function viewStorage(key) {
  const [conn, node, storage] = key.split("|");
  const n = enc(node), s = enc(storage), P = pv(conn);
  const st = await P.GET(`nodes/${n}/storage/${s}/status`);
  const content = await P.GET(`nodes/${n}/storage/${s}/content`).catch(() => []);
  const types = [...new Set(content.map(c => c.content))];
  const tab = types.includes(S.tab) ? S.tab : types[0];
  const list = content.filter(c => c.content === tab).sort((a, b) => a.volid.localeCompare(b.volid));
  const label = { iso: "ISO", vztmpl: "Template CT", backup: "Backup", images: "Disk VM", rootdir: "Disk CT", snippets: "Snippets", import: "Import" };
  const da = `data-conn="${conn}" data-node="${esc(node)}"`;
  return `<div class="page-head"><h1>⛁ ${esc(storage)} <span class="muted">@ ${esc(node)}</span></h1>
      <span class="badge ${st.active ? "online" : "offline"}">${st.active ? "aktif" : "nonaktif"}</span> ${multi() ? connChip(conn) : ""}
      <div class="actions">${/iso|vztmpl/.test(st.content) ? `<button class="btn" data-act="dlurl" ${da} data-storage="${esc(storage)}">⤓ Download dari URL</button>` : ""}</div></div>
    <div class="cards"><div class="card"><h3>Pemakaian</h3><div class="big">${fmtPct(pct(st.used, st.total))}</div>
      <div class="sub">${fmtBytes(st.used)} / ${fmtBytes(st.total)}</div>${barHtml(pct(st.used, st.total))}</div>
      <div class="card"><h3>Tipe</h3><div class="big">${esc(st.type)}</div><div class="sub">${esc(st.content)}</div></div>
      <div class="card"><h3>Tersedia</h3><div class="big">${fmtBytes(st.avail)}</div><div class="sub">${st.shared ? "shared" : "lokal"}</div></div></div>
    ${types.length ? `<div class="tabs">${types.map(t => `<button data-tab="${t}" class="${t === tab ? "on" : ""}">${label[t] || t} (${content.filter(c => c.content === t).length})</button>`).join("")}</div>` : ""}
    <div class="panel">${list.length ? `<table><tr><th>Volume</th><th>Format</th><th class="num">Ukuran</th><th>VMID</th><th>Dibuat</th><th></th></tr>
      ${list.map(c => `<tr><td class="mono">${esc(c.volid)}</td><td>${esc(c.format)}</td><td class="num">${fmtBytes(c.size)}</td>
        <td>${c.vmid ?? ""}</td><td>${fmtTime(c.ctime)}</td>
        <td><button class="btn sm danger" data-act="delvol" ${da} data-volid="${esc(c.volid)}">Hapus</button></td></tr>`).join("")}</table>`
      : `<div class="empty">Storage kosong.</div>`}</div>`;
}

// ================================================================ helper dialog
/** opsi <select> node: semua node online di SEMUA server, value = "conn|node" */
function nodeOptionsAll(selKey, filter = () => true) {
  return nodes().filter(n => n.status === "online" && filter(n))
    .map(n => `<option value="${esc(nkey(n))}" ${nkey(n) === selKey ? "selected" : ""}>${esc(n.node)}${multi() ? ` — ${esc(connLabel(n.conn))}` : ""}</option>`).join("");
}
/** VMID berikutnya yang belum dipakai di server mana pun */
async function nextFreeId(conn) {
  let id = Number(await pv(conn).GET("cluster/nextid"));
  const used = new Set(guests().map(g => g.vmid));
  while (used.has(id)) id++;
  return id;
}
async function storagesFor(conn, node, content) {
  const list = await pv(conn).GET(`nodes/${enc(node)}/storage`, { content, enabled: 1 }).catch(() => []);
  return list.filter(s => s.active !== 0);
}
async function contentFor(conn, node, storages, content) {
  const lists = await Promise.all(storages.map(s => pv(conn).GET(`nodes/${enc(node)}/storage/${enc(s.storage)}/content`, { content }).catch(() => [])));
  return lists.flat();
}
async function bridgesFor(conn, node) {
  const net = await pv(conn).GET(`nodes/${enc(node)}/network`, { type: "any_bridge" }).catch(() => []);
  return net.filter(n => /bridge/i.test(n.type || "bridge")).map(n => n.iface).sort();
}
const defaultNodeKey = () => S.view.kind === "node" ? S.view.key
  : S.view.kind === "guest" ? (() => { const g = findGuest(S.view.key); return g && `${g.conn}|${g.node}`; })()
  : nodes().find(n => n.status === "online") && nkey(nodes().find(n => n.status === "online"));

// ================================================================ ACTIONS
async function guestPower(g, cmd, label) {
  const upid = await pv(g).POST(`${gpath(g)}/status/${cmd}`);
  watchTask(g.conn, g.node, upid, `${label} ${gname(g)}`);
}

const ACTIONS = {
  // --- server / koneksi
  async addserver() {
    await modal({ title: "Tambah server Proxmox", okText: "Hubungkan", wide: true,
      body: `<p class="muted" style="margin-top:6px">Server standalone atau cluster lain. Node, VM/CT, dan storage-nya akan bergabung di dashboard ini.</p>
        ${savedListHtml(true)}<div data-fields>${connectFieldsHtml({})}</div>`,
      onOpen: f => bindSavedList(f, f),
      onOk: async f => {
        const c = await submitConnect(f);
        toast(`✔ Terhubung ke <b>${esc(c.label)}</b>`, "ok");
        await loadConns(); await refreshAll(); renderView();
      } });
  },
  async reconnect(d) {
    const c = connById(d.conn);
    const saved = savedServers().find(s => c.host.includes(s.host.replace(/^https?:\/\//, ""))) || {};
    await modal({ title: `Sambung ulang ${c.label}`, okText: "Hubungkan", wide: true,
      body: `<div data-fields>${connectFieldsHtml({ ...saved, label: c.label, host: saved.host || c.host, mode: c.mode,
        token_id: c.mode === "token" ? c.user : saved.token_id, username: c.mode === "ticket" ? c.user : saved.username })}</div>`,
      onOk: async f => {
        await submitConnect(f);          // server mengganti koneksi lama dengan host+user yang sama
        toast(`✔ ${esc(c.label)} tersambung ulang`, "ok");
        await loadConns(); await refreshAll(); renderView();
      } });
  },
  async removeserver(d) {
    const c = connById(d.conn);
    if (!await confirmBox("Lepas server", `Lepas <b>${esc(c.label)}</b> dari dashboard? Server Proxmox-nya tidak terpengaruh.`, "Lepas", false)) return;
    const r = await (await fetch(`/auth/connections/${enc(d.conn)}`, { method: "DELETE" })).json();
    if (!r.remaining) { await fetch("/auth/logout", { method: "POST" }); return showLogin(); }
    await loadConns(); delete S.connErr[d.conn]; await refreshAll(); renderView();
  },

  // --- power VM/CT
  async start(d) { await guestPower(findGuest(d.key), "start", "Start"); },
  async shutdown(d) {
    const g = findGuest(d.key);
    if (await confirmBox("Shutdown", `Kirim sinyal shutdown (ACPI) ke <b>${esc(gname(g))}</b>?`, "Shutdown", false))
      await guestPower(g, "shutdown", "Shutdown");
  },
  async reboot(d) {
    const g = findGuest(d.key);
    if (await confirmBox("Reboot", `Reboot <b>${esc(gname(g))}</b>?`, "Reboot", false)) await guestPower(g, "reboot", "Reboot");
  },
  async stop(d) {
    const g = findGuest(d.key);
    if (await confirmBox("Stop paksa", `Matikan paksa <b>${esc(gname(g))}</b>? Seperti mencabut kabel listrik: data yang belum tersimpan bisa hilang.`, "Stop"))
      await guestPower(g, "stop", "Stop");
  },
  async reset(d) {
    const g = findGuest(d.key);
    if (await confirmBox("Reset", `Reset paksa (hard reset) <b>${esc(gname(g))}</b>?`, "Reset")) await guestPower(g, "reset", "Reset");
  },
  async suspend(d) { await guestPower(findGuest(d.key), "suspend", "Suspend"); },
  async resume(d) { await guestPower(findGuest(d.key), "resume", "Resume"); },

  console(d) {
    const g = findGuest(d.key);
    window.open(consoleUrl(g), `con-${g.conn}-${g.vmid}`, "width=1100,height=780");
  },
  nodeshell(d) {
    window.open(`/static/console.html?` + new URLSearchParams({ conn: d.conn, node: d.node, type: "node", label: multi() ? connLabel(d.conn) : "" }),
      `shell-${d.conn}-${d.node}`, "width=1000,height=700");
  },

  // --- node
  async noderestart(d) {
    if (await confirmBox("Reboot node", `Reboot node <b>${esc(d.node)}</b> (${esc(connLabel(d.conn))})? Semua VM/CT di node ini akan ikut berhenti/di-restart sesuai konfigurasi.`, "Reboot node")) {
      await pv(d.conn).POST(`nodes/${enc(d.node)}/status`, { command: "reboot" });
      toast(`Perintah reboot dikirim ke ${esc(d.node)}`, "ok");
    }
  },
  async nodeshutdown(d) {
    const ok = await modal({ title: "Shutdown node", danger: true, okText: "Shutdown",
      body: `<p>Matikan node <b>${esc(d.node)}</b> (${esc(connLabel(d.conn))})? Node harus dinyalakan ulang secara fisik / lewat IPMI.</p>
        <label>Ketik nama node untuk konfirmasi<input name="c" autocomplete="off"></label>`,
      onOk: f => { if (f.c.value !== d.node) throw new Error("Nama node tidak cocok"); } });
    if (ok) {
      await pv(d.conn).POST(`nodes/${enc(d.node)}/status`, { command: "shutdown" });
      toast(`Perintah shutdown dikirim ke ${esc(d.node)}`, "ok");
    }
  },
  async service(d) {
    if (d.cmd !== "start" && !await confirmBox("Service", `${d.cmd} service <b>${esc(d.svc)}</b> di ${esc(d.node)}?`, d.cmd, d.cmd === "stop")) return;
    const upid = await pv(d.conn).POST(`nodes/${enc(d.node)}/services/${enc(d.svc)}/${d.cmd}`);
    watchTask(d.conn, d.node, upid, `${d.cmd} ${d.svc}`, () => renderView());
  },
  async tasklog(d) {
    const log = await pv(d.conn).GET(`nodes/${enc(d.node)}/tasks/${enc(d.upid)}/log`, { limit: 1000 }).catch(e => [{ t: e.message }]);
    modal({ title: `Log task — ${connLabel(d.conn)}`, wide: true, noFooter: true, body: `<p class="mono muted" style="word-break:break-all">${esc(d.upid)}</p><pre>${esc(log.map(l => l.t).join("\n"))}</pre>` });
  },

  // --- clone / migrate / backup
  async clone(d) {
    const g = findGuest(d.key);
    const nextid = await nextFreeId(g.conn);
    await modal({ title: `Clone ${gname(g)}`, okText: "Clone",
      body: `<div class="row2"><label>VMID baru<input name="newid" type="number" value="${nextid}" required></label>
        <label>Node tujuan<select name="target">${nodeOptionsAll(`${g.conn}|${g.node}`, n => n.conn === g.conn)}</select></label></div>
        <label>${g.type === "lxc" ? "Hostname" : "Nama"}<input name="name" value="${esc((g.name || "clone") + "-clone")}"></label>
        <label class="check"><input type="checkbox" name="full" checked> Full clone (salinan independen; jika tidak dicentang = linked clone, hanya untuk template)</label>
        ${multi() ? `<p class="muted">Clone hanya ke node di server yang sama. Untuk memindah ke server lain gunakan <b>Migrate</b>.</p>` : ""}`,
      onOk: async f => {
        const target = f.target.value.split("|")[1];
        const body = { newid: f.newid.value, full: f.full.checked ? 1 : 0 };
        if (target !== g.node) body.target = target;
        body[g.type === "lxc" ? "hostname" : "name"] = f.name.value;
        const upid = await pv(g).POST(`${gpath(g)}/clone`, body);
        watchTask(g.conn, g.node, upid, `Clone ${g.vmid} → ${f.newid.value}`);
      } });
  },

  /** migrate: node lain di server yang sama (native) ATAU node di server lain (remote-migrate) */
  async migrate(d) {
    const g = findGuest(d.key);
    const targets = nodes().filter(n => n.status === "online" && !(n.conn === g.conn && n.node === g.node));
    if (!targets.length) return toast("Tidak ada node lain yang online untuk tujuan migrasi.", "err");
    const opts = (same) => targets.filter(n => (n.conn === g.conn) === same)
      .map(n => `<option value="${esc(nkey(n))}">${esc(n.node)}${same ? "" : ` — ${esc(connLabel(n.conn))}`}</option>`).join("");
    const run = g.status === "running";
    const fieldsFor = async key => {
      const [conn, node] = key.split("|");
      if (conn === g.conn) {
        return `<p class="muted">Migrasi di dalam cluster <b>${esc(connLabel(conn))}</b> (native).</p>` +
          (run ? (g.type === "qemu"
            ? `<label class="check"><input type="checkbox" name="online" checked> Live migration (online)</label>
               <label class="check"><input type="checkbox" name="lds"> Sertakan disk lokal (with-local-disks)</label>`
            : `<label class="check"><input type="checkbox" name="restart" checked> Restart mode (CT akan restart di node tujuan)</label>`) : "");
      }
      const tc = connById(conn);
      const [st, br, vmid] = await Promise.all([storagesFor(conn, node, g.type === "qemu" ? "images" : "rootdir"), bridgesFor(conn, node), nextFreeId(conn)]);
      return `<div class="warnbox" style="margin-top:10px">Migrasi <b>antar server</b> ${esc(connLabel(g.conn))} → ${esc(tc.label)} memakai
          <code>remote_migrate</code> (fitur eksperimental Proxmox 7.3+). Disk disalin lewat jaringan; durasi tergantung ukuran disk.
          ${tc.mode !== "token" ? `<br><b style="color:var(--err)">Server tujuan terhubung dengan password — sambung ulang ${esc(tc.label)} memakai API Token agar bisa jadi tujuan.</b>` : ""}</div>
        <div class="row3"><label>VMID di tujuan<input name="target_vmid" type="number" value="${vmid}" required></label>
          <label>Storage tujuan<select name="target_storage">${st.map(s => `<option>${esc(s.storage)}</option>`).join("")}</select></label>
          <label>Bridge tujuan<select name="target_bridge">${br.map(b => `<option>${esc(b)}</option>`).join("") || "<option>vmbr0</option>"}</select></label></div>
        ${run ? `<label class="check"><input type="checkbox" name="online" checked> ${g.type === "qemu" ? "Online (live) migration" : "Restart CT di tujuan"}</label>` : ""}
        <label class="check"><input type="checkbox" name="delete" checked> Hapus VM/CT sumber setelah migrasi berhasil</label>`;
    };
    const firstKey = targets.find(n => n.conn === g.conn) ? nkey(targets.find(n => n.conn === g.conn)) : nkey(targets[0]);
    await modal({ title: `Migrate ${gname(g)}`, okText: "Migrate", wide: true,
      body: `<label>Node tujuan<select name="target">
          ${opts(true) ? `<optgroup label="Server yang sama (${esc(connLabel(g.conn))})">${opts(true)}</optgroup>` : ""}
          ${opts(false) ? `<optgroup label="Server lain (remote migrate)">${opts(false)}</optgroup>` : ""}</select></label>
        <div data-mig>${await fieldsFor(firstKey)}</div>`,
      onOpen: f => {
        f.target.value = firstKey;
        f.target.onchange = async () => { $("[data-mig]", f).innerHTML = `<span class="spin"></span>`; $("[data-mig]", f).innerHTML = await fieldsFor(f.target.value); };
      },
      onOk: async f => {
        const [conn, node] = f.target.value.split("|");
        if (conn === g.conn) {
          const body = { target: node };
          if (f.online?.checked) body.online = 1;
          if (f.lds?.checked) body["with-local-disks"] = 1;
          if (f.restart?.checked) body.restart = 1;
          const upid = await pv(g).POST(`${gpath(g)}/migrate`, body);
          watchTask(g.conn, g.node, upid, `Migrate ${g.vmid} → ${node}`);
          return;
        }
        const r = await fetch("/api/remote-migrate", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conn: g.conn, node: g.node, type: g.type, vmid: g.vmid, target_conn: conn, target_node: node,
            target_vmid: f.target_vmid.value, target_storage: f.target_storage.value, target_bridge: f.target_bridge.value,
            online: !!f.online?.checked, delete: !!f.delete?.checked }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
        watchTask(g.conn, g.node, j.data, `Remote migrate ${g.vmid} → ${connLabel(conn)}/${node}`);
      } });
  },
  async backup(d) {
    const g = findGuest(d.key);
    const stor = S.resources.filter(r => r.type === "storage" && r.conn === g.conn && r.node === g.node && r.status === "available" && /backup/.test(r.content || ""));
    if (!stor.length) return toast("Tidak ada storage dengan konten 'backup' di node ini.", "err");
    await modal({ title: `Backup ${gname(g)}`, okText: "Backup",
      body: `<div class="row2"><label>Storage<select name="storage">${stor.map(s => `<option>${esc(s.storage)}</option>`).join("")}</select></label>
        <label>Mode<select name="mode"><option value="snapshot">Snapshot</option><option value="suspend">Suspend</option><option value="stop">Stop</option></select></label></div>
        <div class="row2"><label>Kompresi<select name="compress"><option value="zstd">ZSTD</option><option value="lzo">LZO</option><option value="gzip">GZIP</option><option value="0">Tanpa</option></select></label>
        <label>Catatan<input name="notes" value="{{guestname}}"></label></div>`,
      onOk: async f => {
        const upid = await pv(g).POST(`nodes/${enc(g.node)}/vzdump`, { vmid: g.vmid, storage: f.storage.value, mode: f.mode.value,
          compress: f.compress.value, "notes-template": f.notes.value });
        watchTask(g.conn, g.node, upid, `Backup ${g.vmid}`, () => S.tab === "backups" && renderView());
      } });
  },
  async restore(d) {
    const g = findGuest(d.key);
    if (!await confirmBox("Restore backup", `Restore <span class="mono">${esc(d.volid)}</span> ke ${esc(gname(g))}? <b>Disk dan konfigurasi yang sekarang akan ditimpa.</b> ${g.status === "running" ? "VM/CT harus dimatikan dulu." : ""}`, "Restore")) return;
    const body = g.type === "qemu" ? { vmid: g.vmid, archive: d.volid, force: 1 } : { vmid: g.vmid, ostemplate: d.volid, restore: 1, force: 1 };
    const upid = await pv(g).POST(`nodes/${enc(g.node)}/${g.type}`, body);
    watchTask(g.conn, g.node, upid, `Restore ${g.vmid}`);
  },
  async delvol(d) {
    if (!await confirmBox("Hapus volume", `Hapus permanen <span class="mono">${esc(d.volid)}</span>? Tindakan ini tidak bisa dibatalkan.`, "Hapus")) return;
    const st = d.volid.split(":")[0];
    const upid = await pv(d.conn).DEL(`nodes/${enc(d.node)}/storage/${enc(st)}/content/${enc(d.volid)}`);
    if (upid) watchTask(d.conn, d.node, upid, `Hapus ${d.volid}`, () => renderView());
    else { toast("Volume dihapus", "ok"); renderView(); }
  },
  async destroy(d) {
    const g = findGuest(d.key);
    await modal({ title: `Hapus ${gname(g)}`, danger: true, okText: "Hapus permanen",
      body: `<p>Seluruh disk dan konfigurasi <b>${esc(gname(g))}</b> akan dihapus permanen. Tindakan ini tidak bisa dibatalkan.</p>
        <label class="check"><input type="checkbox" name="purge" checked> Hapus juga dari job backup/replikasi/HA (purge)</label>
        <label>Ketik VMID <b>${g.vmid}</b> untuk konfirmasi<input name="c" autocomplete="off"></label>`,
      onOk: async f => {
        if (f.c.value !== String(g.vmid)) throw new Error("VMID tidak cocok");
        const upid = await pv(g).DEL(gpath(g), f.purge.checked ? { purge: 1, "destroy-unreferenced-disks": 1 } : undefined);
        watchTask(g.conn, g.node, upid, `Hapus ${g.vmid}`, () => navigate({ kind: "node", key: `${g.conn}|${g.node}` }));
      } });
  },

  // --- snapshot
  async snapnew(d) {
    const g = findGuest(d.key);
    await modal({ title: `Snapshot ${gname(g)}`, okText: "Buat",
      body: `<label>Nama (huruf, angka, _ -)<input name="snapname" pattern="[A-Za-z][A-Za-z0-9_\\-]*" required value="snap_${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}"></label>
        <label>Deskripsi<textarea name="description" rows="2"></textarea></label>
        ${g.type === "qemu" && g.status === "running" ? `<label class="check"><input type="checkbox" name="vmstate"> Sertakan RAM (vmstate)</label>` : ""}`,
      onOk: async f => {
        const body = { snapname: f.snapname.value, description: f.description.value };
        if (f.vmstate?.checked) body.vmstate = 1;
        const upid = await pv(g).POST(`${gpath(g)}/snapshot`, body);
        watchTask(g.conn, g.node, upid, `Snapshot ${g.vmid}/${body.snapname}`, () => renderView());
      } });
  },
  async snaprollback(d) {
    const g = findGuest(d.key);
    if (!await confirmBox("Rollback snapshot", `Kembalikan ${esc(gname(g))} ke snapshot <b>${esc(d.snap)}</b>? Semua perubahan setelah snapshot ini akan hilang.`, "Rollback")) return;
    watchTask(g.conn, g.node, await pv(g).POST(`${gpath(g)}/snapshot/${enc(d.snap)}/rollback`), `Rollback ${g.vmid}/${d.snap}`, () => renderView());
  },
  async snapdel(d) {
    const g = findGuest(d.key);
    if (!await confirmBox("Hapus snapshot", `Hapus snapshot <b>${esc(d.snap)}</b>?`, "Hapus")) return;
    watchTask(g.conn, g.node, await pv(g).DEL(`${gpath(g)}/snapshot/${enc(d.snap)}`), `Hapus snapshot ${d.snap}`, () => renderView());
  },

  // --- konfigurasi
  async editres(d) {
    const g = findGuest(d.key), cfg = await pv(g).GET(`${gpath(g)}/config`), isVm = g.type === "qemu";
    await modal({ title: `Ubah resource ${gname(g)}`, okText: "Simpan",
      body: `<div class="row2"><label>Core<input name="cores" type="number" min="1" value="${cfg.cores || 1}"></label>
        ${isVm ? `<label>Socket<input name="sockets" type="number" min="1" value="${cfg.sockets || 1}"></label>` : `<label>CPU limit (0 = tak terbatas)<input name="cpulimit" type="number" min="0" step="0.5" value="${cfg.cpulimit || 0}"></label>`}</div>
        <div class="row2"><label>Memori (MiB)<input name="memory" type="number" min="16" value="${cfg.memory || 512}"></label>
        ${isVm ? `<label>Balloon min (MiB, 0 = mati)<input name="balloon" type="number" min="0" value="${cfg.balloon ?? ""}" placeholder="default"></label>` : `<label>Swap (MiB)<input name="swap" type="number" min="0" value="${cfg.swap ?? 512}"></label>`}</div>
        <p class="muted">Sebagian perubahan baru berlaku setelah VM di-restart (ditandai "pending" oleh Proxmox).</p>`,
      onOk: async f => {
        const body = Object.fromEntries(Object.entries(formData(f)).filter(([, v]) => v !== ""));
        await pv(g).PUT(`${gpath(g)}/config`, { ...body, digest: cfg.digest });
        toast("Konfigurasi disimpan", "ok"); renderView();
      } });
  },
  async editopt(d) {
    const g = findGuest(d.key), cfg = await pv(g).GET(`${gpath(g)}/config`), isVm = g.type === "qemu";
    const nameKey = isVm ? "name" : "hostname";
    await modal({ title: `Opsi ${gname(g)}`, okText: "Simpan",
      body: `<label>${isVm ? "Nama" : "Hostname"}<input name="${nameKey}" value="${esc(cfg[nameKey] || "")}"></label>
        <label class="check"><input type="checkbox" name="onboot" ${cfg.onboot ? "checked" : ""}> Start saat boot (onboot)</label>
        ${isVm ? `<label class="check"><input type="checkbox" name="agent" ${/^(1|enabled=1)/.test(cfg.agent || "") ? "checked" : ""}> QEMU Guest Agent</label>
          <label>Urutan boot<input name="boot" value="${esc(cfg.boot || "")}" placeholder="order=scsi0;ide2;net0"></label>` : ""}
        <label>Startup (order=,up=,down=)<input name="startup" value="${esc(cfg.startup || "")}" placeholder="order=1,up=30"></label>
        <label>Tag (pisah dengan ;)<input name="tags" value="${esc(cfg.tags || "")}"></label>
        <label>Catatan<textarea name="description" rows="3">${esc(cfg.description || "")}</textarea></label>`,
      onOk: async f => {
        const body = { [nameKey]: f[nameKey].value, onboot: f.onboot.checked ? 1 : 0, tags: f.tags.value,
          description: f.description.value, digest: cfg.digest };
        const del = [];
        for (const k of ["startup", "boot"]) if (f[k]) { if (f[k].value) body[k] = f[k].value; else if (cfg[k]) del.push(k); }
        if (isVm) body.agent = f.agent.checked ? 1 : 0;
        if (!body.tags) { delete body.tags; if (cfg.tags) del.push("tags"); }
        if (del.length) body.delete = del.join(",");
        await pv(g).PUT(`${gpath(g)}/config`, body);
        toast("Opsi disimpan", "ok"); await refreshAll(); renderView();
      } });
  },
  async rawcfg(d) {
    const g = findGuest(d.key), cfg = await pv(g).GET(`${gpath(g)}/config`);
    const keys = Object.keys(cfg).filter(k => k !== "digest").sort();
    await modal({ title: `Edit konfigurasi mentah ${gname(g)}`, okText: "Simpan", wide: true,
      body: `<p class="muted">Satu baris per opsi: <code>kunci: nilai</code>. Hapus baris untuk menghapus opsi. Perubahan dikirim lewat <code>PUT /config</code>.</p>
        <textarea name="raw" rows="18" class="mono" spellcheck="false">${esc(keys.map(k => `${k}: ${cfg[k]}`).join("\n"))}</textarea>`,
      onOk: async f => {
        const body = {}, now = {};
        for (const line of f.raw.value.split("\n")) {
          const m = line.match(/^\s*([\w-]+)\s*:\s?(.*)$/); if (m) now[m[1]] = m[2];
        }
        for (const [k, v] of Object.entries(now)) if (String(cfg[k]) !== v) body[k] = v;
        const del = keys.filter(k => !(k in now));
        if (del.length) body.delete = del.join(",");
        if (!Object.keys(body).length) return true;
        await pv(g).PUT(`${gpath(g)}/config`, { ...body, digest: cfg.digest });
        toast("Konfigurasi disimpan", "ok"); renderView();
      } });
  },
  async resize(d) {
    const g = findGuest(d.key), cfg = await pv(g).GET(`${gpath(g)}/config`);
    const disks = Object.keys(cfg).filter(k => /^(ide|sata|scsi|virtio|mp)\d+$|^rootfs$/.test(k) && !/media=cdrom/.test(cfg[k]));
    if (!disks.length) return toast("Tidak ada disk yang bisa diperbesar.", "err");
    await modal({ title: `Perbesar disk ${gname(g)}`, okText: "Perbesar",
      body: `<label>Disk<select name="disk">${disks.map(k => `<option value="${k}">${k} — ${esc(cfg[k])}</option>`).join("")}</select></label>
        <label>Tambah ukuran (GiB)<input name="size" type="number" min="1" value="10" required></label>
        <p class="muted">Disk hanya bisa diperbesar, tidak bisa diperkecil. Partisi di dalam OS perlu diperluas manual.</p>`,
      onOk: async f => {
        const r = await pv(g).PUT(`${gpath(g)}/resize`, { disk: f.disk.value, size: `+${f.size.value}G` });
        if (typeof r === "string" && r.startsWith("UPID")) watchTask(g.conn, g.node, r, `Resize ${g.vmid} ${f.disk.value}`, () => renderView());
        else { toast("Disk diperbesar", "ok"); renderView(); }
      } });
  },
  async dlurl(d) {
    await modal({ title: `Download ke ${d.storage}`, okText: "Download",
      body: `<label>Jenis<select name="content"><option value="iso">ISO image</option><option value="vztmpl">Template CT</option></select></label>
        <label>URL<input name="url" type="url" required placeholder="https://…/image.iso"></label>
        <label>Nama file<input name="filename" required placeholder="image.iso"></label>`,
      onOpen: f => {
        f.url.addEventListener("input", () => { if (!f.filename.dataset.touched) f.filename.value = f.url.value.split("/").pop().split("?")[0]; });
        f.filename.addEventListener("input", () => f.filename.dataset.touched = 1);
      },
      onOk: async f => {
        const upid = await pv(d.conn).POST(`nodes/${enc(d.node)}/storage/${enc(d.storage)}/download-url`,
          { content: f.content.value, url: f.url.value, filename: f.filename.value });
        watchTask(d.conn, d.node, upid, `Download ${f.filename.value}`, () => renderView());
      } });
  },
};

// ================================================================ create VM / CT
async function createVmDialog() {
  let key = defaultNodeKey();
  if (!key) return toast("Tidak ada node online", "err");
  const load = async () => {
    const [conn, node] = key.split("|");
    const [nextid, diskSt, isoSt, bridges] = await Promise.all([nextFreeId(conn), storagesFor(conn, node, "images"), storagesFor(conn, node, "iso"), bridgesFor(conn, node)]);
    return { nextid, diskSt, isos: await contentFor(conn, node, isoSt, "iso"), bridges };
  };
  let o = await load();
  const body = () => `<div class="row3"><label>Node${multi() ? " — server" : ""}<select name="node">${nodeOptionsAll(key)}</select></label>
      <label>VMID<input name="vmid" type="number" value="${o.nextid}" required></label>
      <label>Nama<input name="name" placeholder="web-01" required pattern="[A-Za-z0-9][A-Za-z0-9.\\-]*"></label></div>
    <div class="row2"><label>ISO<select name="iso"><option value="">(tanpa media)</option>${o.isos.map(i => `<option>${esc(i.volid)}</option>`).join("")}</select></label>
      <label>Tipe OS<select name="ostype"><option value="l26">Linux 6.x/5.x/4.x</option><option value="win11">Windows 11/2022/2025</option><option value="win10">Windows 10/2016/2019</option><option value="other">Lainnya</option></select></label></div>
    <div class="row3"><label>Socket<input name="sockets" type="number" min="1" value="1"></label>
      <label>Core<input name="cores" type="number" min="1" value="2"></label>
      <label>Memori (MiB)<input name="memory" type="number" min="64" value="2048"></label></div>
    <div class="row2"><label>Storage disk<select name="storage">${o.diskSt.map(s => `<option>${esc(s.storage)}</option>`).join("")}</select></label>
      <label>Ukuran disk (GiB)<input name="disk" type="number" min="1" value="32"></label></div>
    <div class="row2"><label>Bridge<select name="bridge">${o.bridges.map(b => `<option>${esc(b)}</option>`).join("") || "<option>vmbr0</option>"}</select></label>
      <label>VLAN tag (opsional)<input name="vlan" type="number" min="1" max="4094"></label></div>
    <label class="check"><input type="checkbox" name="agent" checked> Aktifkan QEMU Guest Agent</label>
    <label class="check"><input type="checkbox" name="start"> Jalankan setelah dibuat</label>`;
  const onNodeChange = async e => {
    key = e.target.value; o = await load();
    const f = $("#modal-root form"), keep = formData(f);
    $(".mbody", f).innerHTML = body() + `<div class="error hidden" data-err></div>`;
    for (const [k, val] of Object.entries(keep))
      if (f[k] && !["node", "storage", "iso", "bridge", "vmid"].includes(k) && f[k].type !== "checkbox") f[k].value = val;
    f.node.onchange = onNodeChange;
  };
  await modal({ title: "Buat VM baru", okText: "Buat VM", wide: true, body: body(),
    onOpen: f => { f.node.onchange = onNodeChange; },
    onOk: async f => {
      const v = formData(f);
      const [conn, node] = v.node.split("|");
      const net = `virtio,bridge=${v.bridge}${v.vlan ? `,tag=${v.vlan}` : ""}`;
      const req = { vmid: v.vmid, name: v.name, ostype: v.ostype, sockets: v.sockets, cores: v.cores, memory: v.memory,
        cpu: "x86-64-v2-AES", scsihw: "virtio-scsi-single", scsi0: `${v.storage}:${v.disk},iothread=1`,
        net0: net, boot: `order=scsi0${v.iso ? ";ide2" : ""};net0`, agent: f.agent.checked ? 1 : 0, start: f.start.checked ? 1 : 0 };
      if (v.iso) req.ide2 = `${v.iso},media=cdrom`;
      if (v.ostype.startsWith("win")) { req.bios = "ovmf"; req.machine = "q35"; req.efidisk0 = `${v.storage}:1,efitype=4m,pre-enrolled-keys=1`; req.tpmstate0 = `${v.storage}:1,version=v2.0`; }
      const upid = await pv(conn).POST(`nodes/${enc(node)}/qemu`, req);
      watchTask(conn, node, upid, `Buat VM ${v.vmid}`, ok => ok && navigate({ kind: "guest", key: `${conn}|${v.vmid}` }));
    } });
}

async function createCtDialog() {
  let key = defaultNodeKey();
  if (!key) return toast("Tidak ada node online", "err");
  const load = async () => {
    const [conn, node] = key.split("|");
    const [nextid, rootSt, tmplSt, bridges] = await Promise.all([nextFreeId(conn), storagesFor(conn, node, "rootdir"), storagesFor(conn, node, "vztmpl"), bridgesFor(conn, node)]);
    return { nextid, rootSt, tmpls: await contentFor(conn, node, tmplSt, "vztmpl"), bridges };
  };
  let o = await load();
  const body = () => `<div class="row2"><label>Node${multi() ? " — server" : ""}<select name="node">${nodeOptionsAll(key)}</select></label>
        <label>VMID<input name="vmid" type="number" value="${o.nextid}" required></label></div>
      <div class="row2"><label>Hostname<input name="hostname" required placeholder="ct-01"></label>
        <label>Template<select name="ostemplate" required>${o.tmpls.map(t => `<option>${esc(t.volid)}</option>`).join("")}</select></label></div>
      ${o.tmpls.length ? "" : `<div class="warnbox">Belum ada template CT di node ini. Unduh dulu lewat Storage → Download dari URL, atau <code>pveam</code>.</div>`}
      <div class="row2"><label>Password root<input name="password" type="password" minlength="5" required autocomplete="new-password"></label>
        <label>SSH public key (opsional)<input name="ssh" placeholder="ssh-ed25519 AAAA…"></label></div>
      <div class="row3"><label>Core<input name="cores" type="number" min="1" value="1"></label>
        <label>Memori (MiB)<input name="memory" type="number" min="16" value="512"></label>
        <label>Swap (MiB)<input name="swap" type="number" min="0" value="512"></label></div>
      <div class="row2"><label>Storage root<select name="storage">${o.rootSt.map(s => `<option>${esc(s.storage)}</option>`).join("")}</select></label>
        <label>Ukuran root (GiB)<input name="disk" type="number" min="1" value="8"></label></div>
      <div class="row3"><label>Bridge<select name="bridge">${o.bridges.map(b => `<option>${esc(b)}</option>`).join("") || "<option>vmbr0</option>"}</select></label>
        <label>IPv4 (CIDR atau dhcp)<input name="ip" value="dhcp"></label>
        <label>Gateway<input name="gw" placeholder="192.168.1.1"></label></div>
      <label class="check"><input type="checkbox" name="unpriv" checked> Unprivileged container</label>
      <label class="check"><input type="checkbox" name="start"> Jalankan setelah dibuat</label>`;
  const onNodeChange = async e => {
    key = e.target.value; o = await load();
    const f = $("#modal-root form"), keep = formData(f);
    $(".mbody", f).innerHTML = body() + `<div class="error hidden" data-err></div>`;
    for (const [k, val] of Object.entries(keep))
      if (f[k] && !["node", "storage", "ostemplate", "bridge", "vmid"].includes(k) && f[k].type !== "checkbox") f[k].value = val;
    f.node.onchange = onNodeChange;
  };
  await modal({ title: "Buat Container (LXC)", okText: "Buat CT", wide: true, body: body(),
    onOpen: f => { f.node.onchange = onNodeChange; },
    onOk: async f => {
      const v = formData(f);
      const [conn, node] = v.node.split("|");
      let net = `name=eth0,bridge=${v.bridge},ip=${v.ip || "dhcp"}`;
      if (v.gw && v.ip !== "dhcp") net += `,gw=${v.gw}`;
      const req = { vmid: v.vmid, hostname: v.hostname, ostemplate: v.ostemplate, password: v.password,
        cores: v.cores, memory: v.memory, swap: v.swap, rootfs: `${v.storage}:${v.disk}`, net0: net,
        unprivileged: f.unpriv.checked ? 1 : 0, start: f.start.checked ? 1 : 0, features: f.unpriv.checked ? "nesting=1" : undefined };
      if (v.ssh) req["ssh-public-keys"] = v.ssh;
      const upid = await pv(conn).POST(`nodes/${enc(node)}/lxc`, req);
      watchTask(conn, node, upid, `Buat CT ${v.vmid}`, ok => ok && navigate({ kind: "guest", key: `${conn}|${v.vmid}` }));
    } });
}

// ================================================================ boot
startApp();
