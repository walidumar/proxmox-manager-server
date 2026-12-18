"""
Proxmox Manager - backend proxy untuk Proxmox VE API (multi-server).

Satu dashboard bisa terhubung ke BANYAK server/cluster Proxmox sekaligus. Server ini:
  * menyimpan, per sesi browser, daftar koneksi (ticket + CSRF, atau API token) di memori,
  * meneruskan /api/pve/<conn>/<path>  ->  https://<host-koneksi>:8006/api2/json/<path>,
  * mem-proxy websocket konsol VNC (noVNC) ke vncwebsocket Proxmox,
  * menyediakan /api/remote-migrate untuk migrasi VM/CT antar server yang tidak se-cluster
    (memakai fitur remote_migrate Proxmox; target harus terhubung dengan API token).

Jalankan:  python server.py  [--host 127.0.0.1] [--port 8080]
"""
import argparse
import asyncio
import logging
import secrets
import ssl
import time
from pathlib import Path
from urllib.parse import quote, urlsplit

import aiohttp
from aiohttp import web
from yarl import URL

log = logging.getLogger("pvemgr")
STATIC_DIR = Path(__file__).parent / "static"
SESSION_COOKIE = "pvemgr_sid"
SESSION_TTL = 2 * 60 * 60          # sesi aplikasi: 2 jam tanpa aktivitas
TICKET_RENEW = 90 * 60             # ticket PVE berlaku 2 jam -> perbarui tiap 90 menit
NET_ERRORS = (aiohttp.ClientError, asyncio.TimeoutError, OSError)


class PveConn:
    """Satu koneksi terautentikasi ke satu server atau satu cluster Proxmox."""

    def __init__(self, conn_id, label, base_url, verify_ssl, auth):
        self.id = conn_id
        self.label = label
        self.base_url = base_url.rstrip("/")
        self.verify_ssl = verify_ssl
        self.auth = auth                    # dict: mode=ticket|token
        self.ticket_time = time.time()
        self.version = None
        self.cluster = None                 # nama cluster bila server anggota cluster
        self.http = aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(ssl=self.ssl_ctx()),
            timeout=aiohttp.ClientTimeout(total=60, connect=10),
        )

    def ssl_ctx(self):
        ctx = ssl.create_default_context()
        if not self.verify_ssl:
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        return ctx

    @property
    def user(self):
        return self.auth.get("username") or self.auth.get("token_id")

    def headers(self, method="GET"):
        h = {}
        if self.auth["mode"] == "token":
            h["Authorization"] = f"PVEAPIToken={self.auth['token_id']}={self.auth['secret']}"
        else:
            h["Cookie"] = f"PVEAuthCookie={quote(self.auth['ticket'], safe='')}"
            if method != "GET":
                h["CSRFPreventionToken"] = self.auth["csrf"]
        return h

    async def maybe_renew(self):
        """Ticket PVE kedaluwarsa 2 jam; perbarui memakai ticket lama sebagai password."""
        if self.auth["mode"] != "ticket" or time.time() - self.ticket_time < TICKET_RENEW:
            return
        data = await login_ticket(self.http, self.base_url, self.auth["username"], self.auth["ticket"])
        self.auth.update(ticket=data["ticket"], csrf=data["CSRFPreventionToken"])
        self.ticket_time = time.time()

    async def get(self, path, **params):
        async with self.http.get(f"{self.base_url}/api2/json/{path}", headers=self.headers(),
                                 params=params) as r:
            if r.status != 200:
                raise web.HTTPBadGateway(text=f"{path}: HTTP {r.status} {r.reason}")
            return (await r.json(content_type=None))["data"]

    def info(self):
        return {"id": self.id, "label": self.label, "host": self.base_url, "user": self.user,
                "mode": self.auth["mode"], "version": self.version, "cluster": self.cluster}

    async def close(self):
        await self.http.close()


class AppSession:
    """Satu sesi browser = satu 'datacenter virtual' berisi banyak koneksi."""

    def __init__(self):
        self.conns: dict[str, PveConn] = {}
        self.last_used = time.time()

    async def close(self):
        for c in self.conns.values():
            await c.close()


SESSIONS: dict[str, AppSession] = {}


async def login_ticket(http, base_url, username, password, otp=None):
    form = {"username": username, "password": password}
    if otp:
        form["otp"] = otp
    async with http.post(f"{base_url}/api2/json/access/ticket", data=form) as r:
        body = await r.json(content_type=None) if r.content_type == "application/json" else None
        if r.status != 200 or not body or not body.get("data"):
            raise web.HTTPUnauthorized(text="Login gagal: username/password/realm salah")
        return body["data"]


def json_error(status, message, scope="pve"):
    # scope "app" = sesi aplikasi tidak ada (frontend kembali ke layar login)
    return web.json_response({"error": message, "scope": scope}, status=status)


def get_session(request) -> AppSession | None:
    sid = request.cookies.get(SESSION_COOKIE)
    s = SESSIONS.get(sid) if sid else None
    if s:
        s.last_used = time.time()
    return s


def normalize_host(host):
    host = host.strip().rstrip("/")
    if not host.startswith(("http://", "https://")):
        host = "https://" + host
    if urlsplit(host).port is None:         # tanpa port -> default 8006
        host += ":8006"
    return host


# ---------------------------------------------------------------- koneksi
async def handle_connect(request):
    """Tambah satu server/cluster Proxmox ke sesi (membuat sesi bila belum ada)."""
    p = await request.json()
    if not (p.get("host") or "").strip():
        return json_error(400, "Host wajib diisi")
    host = normalize_host(p["host"])
    verify = bool(p.get("verify_ssl"))
    conn_id = secrets.token_hex(4)

    if p.get("mode") == "token":
        auth = {"mode": "token", "token_id": (p.get("token_id") or "").strip(),
                "secret": (p.get("secret") or "").strip()}
        if not auth["token_id"] or not auth["secret"]:
            return json_error(400, "Token ID dan secret wajib diisi")
        c = PveConn(conn_id, "", host, verify, auth)
    else:
        user = (p.get("username") or "").strip()
        if "@" not in user:
            user = f"{user}@{(p.get('realm') or 'pam').strip()}"
        c = PveConn(conn_id, "", host, verify, {"mode": "ticket"})
        try:
            data = await login_ticket(c.http, host, user, p.get("password", ""), p.get("otp"))
        except web.HTTPUnauthorized as e:
            await c.close()
            return json_error(401, e.text)
        except NET_ERRORS as e:
            await c.close()
            return json_error(502, f"Tidak dapat terhubung ke {host}: {e}")
        if data.get("NeedTFA"):
            await c.close()
            return json_error(401, "Akun memakai 2FA: isi kolom kode OTP")
        c.auth.update(username=data["username"], ticket=data["ticket"],
                      csrf=data["CSRFPreventionToken"])

    # verifikasi koneksi + ambil info versi & cluster
    try:
        c.version = await c.get("version")
        status = await c.get("cluster/status")
    except web.HTTPBadGateway as e:
        await c.close()
        return json_error(401, f"Autentikasi ditolak Proxmox ({e.text})")
    except NET_ERRORS as e:
        await c.close()
        return json_error(502, f"Tidak dapat terhubung ke {host}: {e}")
    cl = next((x for x in status if x.get("type") == "cluster"), None)
    nodes = [x["name"] for x in status if x.get("type") == "node"]
    c.cluster = cl["name"] if cl else None
    c.label = (p.get("label") or "").strip() or c.cluster or (nodes[0] if nodes else urlsplit(host).hostname)

    sess = get_session(request)
    new_sid = None
    if not sess:
        new_sid = secrets.token_urlsafe(32)
        sess = SESSIONS[new_sid] = AppSession()
    # server yang sama (host + user) tidak dobel: ganti koneksi lama
    for old_id, old in list(sess.conns.items()):
        if old.base_url == c.base_url and old.user == c.user:
            sess.conns.pop(old_id)
            await old.close()
    sess.conns[conn_id] = c

    resp = web.json_response({"ok": True, "conn": c.info()})
    if new_sid:
        resp.set_cookie(SESSION_COOKIE, new_sid, httponly=True, samesite="Strict")
    return resp


async def handle_list_conns(request):
    s = get_session(request)
    if not s:
        return json_error(401, "Belum login", "app")
    return web.json_response({"conns": [c.info() for c in s.conns.values()]})


async def handle_disconnect(request):
    s = get_session(request)
    if not s:
        return json_error(401, "Belum login", "app")
    c = s.conns.pop(request.match_info["conn"], None)
    if c:
        await c.close()
    return web.json_response({"ok": True, "remaining": len(s.conns)})


async def handle_logout(request):
    sid = request.cookies.get(SESSION_COOKIE)
    s = SESSIONS.pop(sid, None) if sid else None
    if s:
        await s.close()
    resp = web.json_response({"ok": True})
    resp.del_cookie(SESSION_COOKIE)
    return resp


def get_conn(request, conn_id):
    s = get_session(request)
    if not s:
        raise web.HTTPUnauthorized(text="app")
    c = s.conns.get(conn_id)
    if not c:
        raise web.HTTPNotFound(text="conn")
    return c


# ---------------------------------------------------------------- proxy API
async def handle_proxy(request):
    conn_id = request.match_info["conn"]
    try:
        c = get_conn(request, conn_id)
    except web.HTTPUnauthorized:
        return json_error(401, "Sesi berakhir, silakan login lagi", "app")
    except web.HTTPNotFound:
        return json_error(404, "Koneksi server tidak ditemukan (sudah dilepas?)")
    try:
        await c.maybe_renew()
    except Exception:
        return json_error(401, f"Ticket {c.label} kedaluwarsa, sambungkan ulang server ini")

    # pakai path mentah (masih ter-encode) agar volid seperti "local:iso%2Fx.iso" tetap utuh
    prefix = f"/api/pve/{conn_id}/"
    path = request.raw_path.split("?", 1)[0][len(prefix):]
    url = URL(f"{c.base_url}/api2/json/{path}", encoded=True)
    method = request.method
    kwargs = {"headers": c.headers(method), "params": request.query}
    if method in ("POST", "PUT"):
        body = await request.read()
        if body:
            # Proxmox menerima form-urlencoded; boolean -> 1/0
            raw = await request.json()
            kwargs["data"] = {k: str(int(v) if isinstance(v, bool) else v)
                              for k, v in raw.items() if v is not None}
    try:
        async with c.http.request(method, url, **kwargs) as r:
            text = await r.text()
            if r.status >= 400:
                # Proxmox menaruh pesan error di status line / body
                return web.json_response({"error": r.reason or text, "detail": text, "scope": "pve"},
                                         status=r.status)
            return web.Response(text=text, status=r.status, content_type="application/json")
    except NET_ERRORS as e:
        return json_error(502, f"Gagal menghubungi {c.label}: {e}")


# ---------------------------------------------------------------- migrasi antar server
async def handle_remote_migrate(request):
    """
    Migrasi VM/CT ke server lain yang TIDAK se-cluster, memakai API Proxmox
    POST /nodes/{node}/{qemu|lxc}/{vmid}/remote_migrate (fitur eksperimental PVE 7.3+).
    Target endpoint (host, API token, fingerprint sertifikat) disusun di sini agar
    secret token target tidak pernah dikirim ke browser.
    """
    p = await request.json()
    try:
        src = get_conn(request, p.get("conn"))
        dst = get_conn(request, p.get("target_conn"))
    except web.HTTPUnauthorized:
        return json_error(401, "Sesi berakhir, silakan login lagi", "app")
    except web.HTTPNotFound:
        return json_error(404, "Koneksi server tidak ditemukan")
    if dst.auth["mode"] != "token":
        return json_error(400, f"Server tujuan '{dst.label}' harus terhubung memakai API Token "
                               "(Proxmox mensyaratkan token untuk remote-migrate).")
    vtype, node, vmid = p.get("type"), p.get("node"), str(p.get("vmid"))
    if vtype not in ("qemu", "lxc") or not node or not vmid.isdigit():
        return json_error(400, "Parameter tidak lengkap")

    u = urlsplit(dst.base_url)
    endpoint = f"host={u.hostname},port={u.port or 8006},apitoken=PVEAPIToken={dst.auth['token_id']}={dst.auth['secret']}"
    if u.scheme == "https":
        # fingerprint sertifikat pveproxy di node tujuan
        try:
            certs = await dst.get(f"nodes/{quote(p.get('target_node', ''))}/certificates/info")
            pick = (next((x for x in certs if x.get("filename") == "pveproxy-ssl.pem"), None)
                    or next((x for x in certs if x.get("filename") == "pve-ssl.pem"), None))
            if not pick:
                return json_error(502, "Fingerprint sertifikat server tujuan tidak ditemukan")
            endpoint += f",fingerprint={pick['fingerprint']}"
        except (web.HTTPBadGateway, *NET_ERRORS) as e:
            return json_error(502, f"Gagal membaca sertifikat server tujuan: {e}")

    form = {"target-endpoint": endpoint, "target-storage": p.get("target_storage") or "",
            "target-bridge": p.get("target_bridge") or "", "target-vmid": str(p.get("target_vmid") or vmid)}
    if p.get("online"):
        form["online" if vtype == "qemu" else "restart"] = "1"
    if p.get("delete"):
        form["delete"] = "1"
    form = {k: v for k, v in form.items() if v}
    try:
        await src.maybe_renew()
        async with src.http.post(f"{src.base_url}/api2/json/nodes/{quote(node)}/{vtype}/{vmid}/remote_migrate",
                                 headers=src.headers("POST"), data=form) as r:
            text = await r.text()
            if r.status >= 400:
                return web.json_response({"error": r.reason or text, "detail": text, "scope": "pve"},
                                         status=r.status)
            return web.Response(text=text, content_type="application/json")
    except NET_ERRORS as e:
        return json_error(502, f"Gagal menghubungi {src.label}: {e}")


# ---------------------------------------------------------------- konsol VNC
async def handle_vnc_ws(request):
    """Browser (noVNC) <-> server ini <-> wss://pve/.../vncwebsocket"""
    q = request.query
    try:
        c = get_conn(request, q.get("conn"))
    except (web.HTTPUnauthorized, web.HTTPNotFound):
        return json_error(401, "Belum login / koneksi tidak ada")
    node, vtype, vmid = q.get("node"), q.get("type"), q.get("vmid")
    port, ticket = q.get("port"), q.get("vncticket")
    if vtype == "node":                      # shell node (vncshell)
        target = f"/nodes/{quote(node or '')}/vncwebsocket"
    elif vtype in ("qemu", "lxc") and vmid:
        target = f"/nodes/{quote(node or '')}/{vtype}/{quote(vmid)}/vncwebsocket"
    else:
        target = None
    if not target or not all([node, port, ticket]):
        return json_error(400, "Parameter konsol tidak lengkap")

    ws_url = (c.base_url.replace("https://", "wss://").replace("http://", "ws://")
              + f"/api2/json{target}"
              + f"?port={quote(port)}&vncticket={quote(ticket, safe='')}")

    client_ws = web.WebSocketResponse(protocols=("binary",), max_msg_size=0)
    await client_ws.prepare(request)
    try:
        async with c.http.ws_connect(ws_url, headers=c.headers("GET"), protocols=("binary",),
                                     max_msg_size=0, heartbeat=30) as pve_ws:
            async def pipe(src, dst):
                async for msg in src:
                    if msg.type == aiohttp.WSMsgType.BINARY:
                        await dst.send_bytes(msg.data)
                    elif msg.type == aiohttp.WSMsgType.TEXT:
                        await dst.send_str(msg.data)
                    else:
                        break

            tasks = [asyncio.create_task(pipe(client_ws, pve_ws)),
                     asyncio.create_task(pipe(pve_ws, client_ws))]
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in tasks:
                t.cancel()
    except Exception as e:
        log.warning("VNC proxy error: %s", e)
    finally:
        await client_ws.close()
    return client_ws


# ---------------------------------------------------------------- app
async def cleanup_sessions(app):
    async def loop():
        while True:
            await asyncio.sleep(300)
            now = time.time()
            for sid, s in list(SESSIONS.items()):
                if now - s.last_used > SESSION_TTL:
                    SESSIONS.pop(sid, None)
                    await s.close()
    task = asyncio.create_task(loop())
    yield
    task.cancel()
    for s in SESSIONS.values():
        await s.close()


async def index(request):
    return web.FileResponse(STATIC_DIR / "index.html")


@web.middleware
async def no_cache_static(request, handler):
    resp = await handler(request)
    if request.path == "/" or request.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"   # selalu ambil versi terbaru setelah update
    return resp


def make_app():
    app = web.Application(client_max_size=10 * 1024 * 1024, middlewares=[no_cache_static])
    app.router.add_post("/auth/connect", handle_connect)
    app.router.add_get("/auth/connections", handle_list_conns)
    app.router.add_delete("/auth/connections/{conn}", handle_disconnect)
    app.router.add_post("/auth/logout", handle_logout)
    app.router.add_post("/api/remote-migrate", handle_remote_migrate)
    app.router.add_get("/ws/vnc", handle_vnc_ws)
    app.router.add_route("*", "/api/pve/{conn}/{path:.*}", handle_proxy)
    app.router.add_get("/", index)
    app.router.add_static("/static", STATIC_DIR)
    app.cleanup_ctx.append(cleanup_sessions)
    return app


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Proxmox Manager")
    ap.add_argument("--host", default="127.0.0.1", help="alamat listen (default 127.0.0.1)")
    ap.add_argument("--port", type=int, default=8080)
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    print(f"Proxmox Manager berjalan di http://{a.host}:{a.port}")
    web.run_app(make_app(), host=a.host, port=a.port, print=None)
