"""
Mock Proxmox VE API (sebagian kecil endpoint) untuk mencoba UI tanpa server Proxmox asli.

    python mock_pve.py                                -> cluster 2 node di http://127.0.0.1:8006
    python mock_pve.py --port 8007 --profile cabang   -> server standalone di http://127.0.0.1:8007
Login di Proxmox Manager dengan host http://127.0.0.1:8006 (lalu "Tambah server" untuk :8007),
user root, password apa saja (atau API token apa saja).
(Konsol VNC tidak didukung oleh mock.)
"""
import math
import random
import time

from aiohttp import web

T0 = time.time()
NODES = {"pve1": {"maxcpu": 16, "maxmem": 64 << 30}, "pve2": {"maxcpu": 8, "maxmem": 32 << 30}}
GUESTS = {
    100: dict(type="qemu", node="pve1", name="web-server", status="running", cpus=2, maxmem=4 << 30, maxdisk=32 << 30, uptime=86000),
    101: dict(type="qemu", node="pve1", name="db-server", status="running", cpus=4, maxmem=8 << 30, maxdisk=100 << 30, uptime=420000),
    102: dict(type="qemu", node="pve1", name="win-2022", status="stopped", cpus=4, maxmem=8 << 30, maxdisk=80 << 30, uptime=0),
    200: dict(type="lxc", node="pve2", name="dns", status="running", cpus=1, maxmem=512 << 20, maxdisk=8 << 30, uptime=999999),
    201: dict(type="lxc", node="pve2", name="proxy", status="stopped", cpus=1, maxmem=1 << 30, maxdisk=8 << 30, uptime=0),
    9000: dict(type="qemu", node="pve2", name="ubuntu-tmpl", status="stopped", cpus=2, maxmem=2 << 30, maxdisk=20 << 30, uptime=0, template=1),
}
SNAPS = {100: [{"name": "before_upgrade", "snaptime": int(T0) - 86400, "description": "sebelum upgrade"}]}
TASKS = []
STORAGES = [("local", "dir", "iso,vztmpl,backup"), ("local-lvm", "lvmthin", "images,rootdir")]
CLUSTER = "lab-cluster"

# profil kedua: server standalone (bukan cluster) untuk menguji dashboard multi-server
BRANCH_NODES = {"pve-cabang": {"maxcpu": 12, "maxmem": 48 << 30}}
BRANCH_GUESTS = {
    100: dict(type="qemu", node="pve-cabang", name="erp-cabang", status="running", cpus=4, maxmem=8 << 30, maxdisk=64 << 30, uptime=3600),
    150: dict(type="qemu", node="pve-cabang", name="pos-server", status="running", cpus=2, maxmem=4 << 30, maxdisk=32 << 30, uptime=7200),
    250: dict(type="lxc", node="pve-cabang", name="monitoring", status="stopped", cpus=1, maxmem=1 << 30, maxdisk=8 << 30, uptime=0),
}


def ok(data):
    return web.json_response({"data": data})


def upid(node, typ, vid):
    u = f"UPID:{node}:{random.randint(1, 1<<30):08X}:00000000:{int(time.time()):08X}:{typ}:{vid}:root@pam:"
    TASKS.insert(0, {"upid": u, "node": node, "type": typ, "id": str(vid), "user": "root@pam",
                     "starttime": int(time.time()), "endtime": int(time.time()) + 1, "status": "OK"})
    return u


def wave(base, amp, t, period=600):
    return max(0.0, base + amp * math.sin(t / period) + random.uniform(-amp / 3, amp / 3))


def guest_live(vid, g):
    run = g["status"] == "running"
    return dict(cpu=wave(0.2, 0.1, time.time() + vid) if run else 0, mem=int(g["maxmem"] * wave(0.5, 0.1, time.time())) if run else 0,
                uptime=g["uptime"] + int(time.time() - T0) if run else 0)


async def handler(request):
    p = request.match_info["path"].strip("/")
    parts = p.split("/")
    m = request.method
    form = dict(await request.post()) if m in ("POST", "PUT") else {}

    if p == "access/ticket":
        return ok({"username": form.get("username", "root@pam"), "ticket": "PVE:root@pam:MOCK", "CSRFPreventionToken": "MOCK"})
    if p == "version":
        return ok({"version": "8.3.0", "release": "8.3", "repoid": "mock"})
    if p == "cluster/nextid":
        return ok(str(next(i for i in range(100, 10**6) if i not in GUESTS)))
    if p == "cluster/status":
        head = [{"type": "cluster", "name": CLUSTER, "quorate": 1, "nodes": len(NODES), "version": 4}] if CLUSTER else []
        return ok(head + [{"type": "node", "name": n, "nodeid": i + 1, "ip": f"10.0.0.{i+11}", "online": 1, "local": int(i == 0)}
                          for i, n in enumerate(NODES)])
    if p == "cluster/tasks":
        return ok(TASKS[:50])
    if p == "cluster/resources":
        res = []
        for n, d in NODES.items():
            res.append(dict(type="node", id=f"node/{n}", node=n, status="online", cpu=wave(0.15, 0.05, time.time()), maxcpu=d["maxcpu"],
                            mem=int(d["maxmem"] * 0.45), maxmem=d["maxmem"], disk=30 << 30, maxdisk=100 << 30, uptime=int(time.time() - T0) + 500000))
            for s, typ, content in STORAGES:
                res.append(dict(type="storage", id=f"storage/{n}/{s}", node=n, storage=s, status="available", plugintype=typ,
                                content=content, disk=(120 if s == "local-lvm" else 40) << 30, maxdisk=(400 if s == "local-lvm" else 100) << 30, shared=0))
        for vid, g in GUESTS.items():
            res.append(dict(type=g["type"], id=f"{g['type']}/{vid}", vmid=vid, node=g["node"], name=g["name"], status=g["status"],
                            maxcpu=g["cpus"], maxmem=g["maxmem"], maxdisk=g["maxdisk"], template=g.get("template", 0), **guest_live(vid, g)))
        return ok(res)

    if parts[0] != "nodes" or len(parts) < 2:
        return ok(None)
    node = parts[1]
    rest = "/".join(parts[2:])

    if rest == "status":
        if m == "POST":
            return ok(None)
        return ok({"cpu": wave(0.15, 0.05, time.time()), "uptime": int(time.time() - T0) + 500000, "loadavg": ["0.52", "0.61", "0.70"],
                   "memory": {"used": int(NODES[node]["maxmem"] * 0.45), "total": NODES[node]["maxmem"]},
                   "swap": {"used": 0, "total": 8 << 30}, "rootfs": {"used": 30 << 30, "total": 100 << 30},
                   "cpuinfo": {"cpus": NODES[node]["maxcpu"], "model": "Intel(R) Xeon(R) E-2288G", "sockets": 1, "cores": NODES[node]["maxcpu"] // 2},
                   "pveversion": "pve-manager/8.3.0/mock", "current-kernel": {"release": "6.8.12-4-pve"}, "boot-info": {"mode": "efi"}, "ksm": {"shared": 0}})
    if rest == "rrddata" or rest.endswith("/rrddata"):
        now = int(time.time())
        out = []
        for i in range(70):
            t = now - (70 - i) * 60
            out.append({"time": t, "cpu": wave(0.2, 0.1, t), "iowait": wave(0.02, 0.01, t), "memused": (20 + 5 * math.sin(t / 900)) * (1 << 30),
                        "memtotal": 64 << 30, "mem": wave(2, 0.5, t) * (1 << 30), "maxmem": 4 << 30, "netin": wave(200000, 80000, t),
                        "netout": wave(90000, 40000, t), "loadavg": wave(0.6, 0.3, t), "diskread": wave(50000, 30000, t), "diskwrite": wave(80000, 40000, t)})
        return ok(out)
    if rest == "services":
        return ok([{"name": s, "service": s, "desc": d, "state": "running"} for s, d in
                   [("pveproxy", "PVE API Proxy Server"), ("pvedaemon", "PVE API Daemon"), ("pve-cluster", "The Proxmox VE cluster filesystem"),
                    ("corosync", "Corosync Cluster Engine"), ("sshd", "OpenBSD Secure Shell server"), ("chrony", "chrony NTP")]])
    if rest.startswith("services/"):
        return ok(upid(node, "srv" + parts[-1], parts[-2]))
    if rest == "network":
        return ok([{"iface": "eno1", "type": "eth", "active": 1, "autostart": 1}, {"iface": "vmbr0", "type": "bridge", "active": 1, "autostart": 1,
                   "cidr": "10.0.0.11/24", "gateway": "10.0.0.1", "bridge_ports": "eno1"}])
    if rest == "certificates/info":
        return ok([{"filename": "pve-ssl.pem", "fingerprint": "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"}])
    if rest == "disks/list":
        return ok([{"devpath": "/dev/nvme0n1", "type": "nvme", "model": "Samsung 980 PRO", "serial": "S5GXNX0R", "size": 1 << 40, "used": "LVM", "health": "PASSED", "wearout": 98}])
    if rest == "syslog":
        return ok([{"n": i, "t": f"Dec 18 10:{i:02d}:00 {node} pvedaemon[123]: <root@pam> successful auth for user 'root@pam'"} for i in range(30)])
    if rest == "tasks":
        return ok([t for t in TASKS if t["node"] == node])
    if rest.startswith("tasks/"):
        if rest.endswith("/log"):
            return ok([{"n": 1, "t": "mock task berjalan…"}, {"n": 2, "t": "TASK OK"}])
        return ok({"status": "stopped", "exitstatus": "OK"})
    if rest == "storage":
        want = request.query.get("content")
        return ok([{"storage": s, "type": t, "content": c, "active": 1} for s, t, c in STORAGES if not want or want in c])
    if rest.startswith("storage/"):
        st = parts[3]
        if rest.endswith("/status"):
            c = dict((s, (t, cc)) for s, t, cc in STORAGES)[st]
            return ok({"type": c[0], "content": c[1], "active": 1, "used": 40 << 30, "total": 100 << 30, "avail": 60 << 30, "shared": 0})
        if rest.endswith("/content"):
            items = []
            if st == "local":
                items = [{"volid": "local:iso/ubuntu-24.04-live-server-amd64.iso", "content": "iso", "format": "iso", "size": 2 << 30, "ctime": int(T0)},
                         {"volid": "local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst", "content": "vztmpl", "format": "tzst", "size": 120 << 20, "ctime": int(T0)},
                         {"volid": "local:backup/vzdump-qemu-100-2026_12_17-01_00_00.vma.zst", "content": "backup", "format": "vma.zst", "size": 3 << 30, "vmid": 100, "ctime": int(T0) - 30000}]
            else:
                items = [{"volid": f"local-lvm:vm-{v}-disk-0", "content": "images" if g["type"] == "qemu" else "rootdir", "format": "raw",
                          "size": g["maxdisk"], "vmid": v} for v, g in GUESTS.items() if g["node"] == node]
            want, vm = request.query.get("content"), request.query.get("vmid")
            return ok([i for i in items if (not want or i["content"] == want) and (not vm or str(i.get("vmid")) == vm)])
        return ok(upid(node, "imgdel", st))
    if rest == "vzdump":
        return ok(upid(node, "vzdump", form.get("vmid")))
    if rest in ("qemu", "lxc") and m == "POST":
        vid = int(form["vmid"])
        GUESTS[vid] = dict(type=rest, node=node, name=form.get("name") or form.get("hostname"), status="running" if form.get("start") == "1" else "stopped",
                           cpus=int(form.get("cores", 1)), maxmem=int(form.get("memory", 512)) << 20, maxdisk=32 << 30, uptime=0)
        return ok(upid(node, "qmcreate", vid))

    # guest
    if len(parts) >= 4 and parts[2] in ("qemu", "lxc"):
        vid = int(parts[3])
        g = GUESTS.get(vid)
        if not g:
            return web.json_response({"data": None}, status=500, reason=f"Configuration file for {vid} does not exist")
        sub = "/".join(parts[4:])
        if sub == "" and m == "DELETE":
            GUESTS.pop(vid)
            return ok(upid(node, "qmdestroy", vid))
        if sub == "status/current":
            return ok(dict(status=g["status"], name=g["name"], cpus=g["cpus"], maxmem=g["maxmem"], maxdisk=g["maxdisk"],
                           qmpstatus=g["status"], agent=1 if g["type"] == "qemu" else None, ha={"managed": 0}, **guest_live(vid, g)))
        if sub.startswith("status/"):
            cmd = parts[-1]
            g["status"] = {"start": "running", "stop": "stopped", "shutdown": "stopped", "resume": "running"}.get(cmd, g["status"])
            if cmd == "start":
                g["uptime"] = 0
            return ok(upid(node, "qm" + cmd, vid))
        if sub == "vncproxy":
            return ok({"port": "5900", "ticket": "PVEVNC:MOCK", "user": "root@pam"})
        if sub == "vncwebsocket":
            # hanya mengirim salam RFB lalu menutup -- cukup untuk menguji jalur proxy
            ws = web.WebSocketResponse(protocols=("binary",))
            await ws.prepare(request)
            await ws.send_bytes(b"RFB 003.008\n")
            await ws.close()
            return ws
        if sub == "agent/network-get-interfaces":
            return ok({"result": [{"name": "eth0", "ip-addresses": [{"ip-address": f"10.0.0.{vid % 200}", "prefix": 24}]}]})
        if sub == "interfaces":
            return ok([{"name": "eth0", "inet": f"10.0.0.{vid % 200}/24"}])
        if sub == "config":
            if m == "PUT":
                for k, v in form.items():
                    if k == "name" or k == "hostname":
                        g["name"] = v
                return ok(None)
            base = {"name" if g["type"] == "qemu" else "hostname": g["name"], "cores": g["cpus"], "memory": g["maxmem"] >> 20,
                    "net0": "virtio=BC:24:11:00:00:01,bridge=vmbr0", "onboot": 1, "ostype": "l26", "digest": "abc"}
            if g["type"] == "qemu":
                base.update(sockets=1, scsihw="virtio-scsi-single", scsi0=f"local-lvm:vm-{vid}-disk-0,size={g['maxdisk']>>30}G",
                            ide2="local:iso/ubuntu-24.04-live-server-amd64.iso,media=cdrom", boot="order=scsi0;ide2;net0", agent="1")
            else:
                base.update(rootfs=f"local-lvm:vm-{vid}-disk-0,size=8G", swap=512, unprivileged=1)
            return ok(base)
        if sub == "snapshot":
            if m == "POST":
                SNAPS.setdefault(vid, []).append({"name": form["snapname"], "snaptime": int(time.time()), "description": form.get("description", "")})
                return ok(upid(node, "qmsnapshot", vid))
            return ok(SNAPS.get(vid, []) + [{"name": "current", "description": "You are here!"}])
        if sub.startswith("snapshot/"):
            if m == "DELETE":
                SNAPS[vid] = [s for s in SNAPS.get(vid, []) if s["name"] != parts[5]]
            return ok(upid(node, "qmrollback", vid))
        if sub == "remote_migrate":
            print("remote_migrate diterima:", {k: (v if k != "target-endpoint" else v.split("apitoken=")[0] + "apitoken=***") for k, v in form.items()})
            return ok(upid(node, "qmigrate", vid))
        if sub in ("clone", "migrate", "resize"):
            return ok(upid(node, "qm" + sub, vid))
    return ok(None)


app = web.Application()
app.router.add_route("*", "/api2/json/{path:.*}", handler)

if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8006)
    ap.add_argument("--profile", choices=["cluster", "cabang"], default="cluster",
                    help="cluster = 2 node 'lab-cluster'; cabang = 1 server standalone")
    a = ap.parse_args()
    if a.profile == "cabang":
        NODES, GUESTS, SNAPS, CLUSTER = BRANCH_NODES, BRANCH_GUESTS, {}, None
    print(f"Mock Proxmox API ({a.profile}) di http://127.0.0.1:{a.port}")
    web.run_app(app, host="127.0.0.1", port=a.port, print=None)
