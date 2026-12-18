# Proxmox Manager

Aplikasi web untuk mengelola Proxmox VE (PVE) sepenuhnya lewat **Proxmox VE API**
(`/api2/json`). Backend Python (aiohttp) bertindak sebagai proxy, frontend HTML/JS tanpa build step.

## Fitur

| Area | Fitur | Endpoint API utama |
|---|---|---|
| **Multi-server** | Satu dashboard terhubung ke **banyak server standalone / cluster sekaligus**, digabung jadi satu "datacenter virtual" seolah-olah sudah di-cluster. Tambah/lepas/sambung ulang server kapan saja, daftar server diingat browser (tanpa password) | `/cluster/resources` tiap server, digabung |
| Migrasi antar server | Pindahkan VM/CT ke server lain yang **tidak se-cluster** (online bila VM berjalan) | `POST .../remote_migrate` (eksperimental, PVE 7.3+) |
| Koneksi | Login user/password (PAM/PVE realm, 2FA/OTP) atau **API Token**, opsi SSL self-signed, perpanjangan ticket otomatis | `POST /access/ticket`, header `PVEAPIToken` |
| Datacenter | Ringkasan gabungan CPU/RAM/storage semua server, daftar semua VM/CT, storage, riwayat task gabungan, status tiap server/cluster & quorum, peringatan VMID kembar | `/cluster/resources`, `/cluster/status`, `/cluster/tasks` |
| Node | Status & grafik (CPU, IO wait, RAM, jaringan, load), VM/CT, service (start/stop/restart), jaringan, disk & SMART, storage, task, syslog, **reboot/shutdown node**, **shell node** | `/nodes/{node}/status`, `rrddata`, `services`, `network`, `disks/list`, `syslog`, `vncshell` |
| VM / CT | **Start, Shutdown, Reboot, Stop, Reset, Suspend, Resume**, clone, migrate, hapus, IP (guest agent), grafik | `/nodes/{node}/{qemu\|lxc}/{vmid}/status/*`, `clone`, `migrate` |
| Konfigurasi | Ubah CPU/RAM, perbesar disk, opsi (nama, onboot, agent, boot order, tag, catatan), editor config mentah | `GET/PUT .../config`, `PUT .../resize` |
| Snapshot | Buat (opsional dengan RAM), rollback, hapus | `.../snapshot` |
| Backup | Backup sekarang (vzdump), daftar backup, restore, hapus | `/nodes/{node}/vzdump`, storage `content` |
| Preview / Konsol | Layar VM/CT langsung di halaman (tab *Preview*) atau jendela terpisah via **noVNC** | `vncproxy` + `vncwebsocket` |
| Buat baru | Wizard **Buat VM** (ISO, disk, bridge/VLAN, preset Windows UEFI+TPM) dan **Buat CT** (template, password/SSH key, IP) | `POST /nodes/{node}/qemu`, `POST /nodes/{node}/lxc` |
| Storage | Isi storage per jenis (ISO, template, backup, disk), hapus volume, **download ISO/template dari URL** | `.../storage/{s}/content`, `download-url` |

Semua aksi yang menghasilkan task (UPID) dipantau otomatis sampai selesai dan hasilnya muncul sebagai notifikasi.

## Menjalankan

Butuh Python 3.10+.

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python server.py
```

Buka http://127.0.0.1:8080, isi host Proxmox (mis. `192.168.1.10` — port 8006 dan `https://` otomatis).

Agar bisa diakses dari komputer lain di LAN: `python server.py --host 0.0.0.0 --port 8080`
(sebaiknya taruh di belakang reverse proxy HTTPS karena kredensial lewat aplikasi ini).

### Mencoba tanpa server Proxmox

```powershell
.\.venv\Scripts\python mock_pve.py
```
```powershell
.\.venv\Scripts\python mock_pve.py --port 8007 --profile cabang
```

Login ke host `http://127.0.0.1:8006` (cluster tiruan 2 node), user `root`, password apa saja.
Lalu **+ Tambah server** → `http://127.0.0.1:8007` (server standalone tiruan) dengan API Token
apa saja. Mock hanya menyediakan data contoh; konsol VNC tidak menampilkan layar sungguhan.

## Multi-server ("seolah-olah cluster")

- Setelah login server pertama, klik **⛓ Server** / **+ Tambah server** untuk menambah server lain.
  Satu koneksi bisa berupa server standalone atau satu cluster utuh (semua node-nya ikut tampil).
- Pohon kiri menampilkan semua node dari semua server; tiap node diberi label berwarna nama servernya.
- Ringkasan, daftar VM/CT, storage, dan task adalah **gabungan** semua server.
- Buat VM/CT: pilih node dari server mana pun; VMID yang disarankan dipastikan belum dipakai di server mana pun.
- **Migrate** menampilkan dua kelompok tujuan: node di server yang sama (migrasi biasa) dan
  node di server lain (**remote migrate**). Syarat remote migrate:
  - Proxmox VE 7.3+ di kedua sisi (fitur masih berlabel eksperimental oleh Proxmox).
  - Server **tujuan** terhubung memakai **API Token** dengan hak cukup di tujuan
    (mis. `PVEVMAdmin` + `PVEDatastoreUser` + `PVESDNUser`/akses bridge). Secret token tidak
    pernah dikirim ke browser — backend yang menyusun `target-endpoint` beserta fingerprint sertifikat tujuan.
  - Akun di server **sumber** perlu hak migrasi (`VM.Migrate`, dan biasanya `Sys.Modify`; paling mudah `root@pam`).
- Server yang mati / tidak terjangkau ditandai merah; server lain tetap bisa dikelola.
- Bila server Proxmox Manager di-restart, semua koneksi hilang (disimpan di memori) — hubungkan lagi
  lewat daftar server tersimpan.

Yang **tidak** didapat dibanding cluster sungguhan: HA otomatis antar server, shared config
(`/etc/pve`), dan live migration tanpa menyalin disk. Untuk itu tetap perlu `pvecm` cluster.

## Membuat API Token (disarankan untuk pemakaian rutin)

Di Proxmox: *Datacenter → Permissions → API Tokens → Add*. Contoh via shell:

```bash
pveum user token add root@pam manager --privsep 0
```

Login dengan Token ID `root@pam!manager` dan secret yang ditampilkan. Dengan `--privsep 1`
beri hak token lewat *Permissions* (mis. role `PVEVMAdmin` di `/vms`, `PVEAuditor` di `/`).

> Catatan: **Shell node** (`vncshell`) hanya bisa dengan login `root@pam` (bukan token) —
> ini batasan Proxmox. Konsol VM/CT bisa dengan keduanya.

## Arsitektur

```
                                                  ┌──> Proxmox A :8006 /api2/json
Browser ──HTTP/WS──> server.py (aiohttp) ─HTTPS/WSS─┼──> Proxmox B :8006 /api2/json
                                                  └──> Cluster C (semua node-nya)
  /auth/connect, /auth/connections   tambah / daftar / lepas koneksi (disimpan di memori server, per sesi browser)
  /api/pve/<conn>/<path>             diteruskan apa adanya ke /api2/json/<path> milik koneksi <conn>
  /api/remote-migrate                migrasi antar server (menyusun target-endpoint + token + fingerprint)
  /ws/vnc?conn=…                     proxy websocket ke .../vncwebsocket (noVNC)
```

Kenapa perlu backend? API Proxmox tidak mengirim header CORS dan biasanya memakai sertifikat
self-signed, sehingga browser tidak bisa memanggilnya langsung. Kredensial juga tidak pernah
disimpan di browser — browser hanya memegang cookie sesi acak (httpOnly).

noVNC dimuat dari CDN jsDelivr (repo GitHub noVNC v1.5.0). Untuk jaringan tanpa internet,
salin folder `core/` dan `vendor/` dari https://github.com/novnc/noVNC (tag v1.5.0) ke
`static/novnc/` — halaman konsol otomatis memakai salinan lokal bila ada.

## Struktur

```
server.py          backend: login, proxy API, proxy websocket VNC
mock_pve.py        server Proxmox tiruan untuk uji coba UI
static/index.html  kerangka halaman
static/app.js      seluruh logika UI (view datacenter/node/VM/storage, aksi, wizard)
static/app.css     tampilan
static/console.html konsol noVNC
```

## Referensi

- API viewer: https://pve.proxmox.com/pve-docs/api-viewer/
- Proxmox VE API wiki: https://pve.proxmox.com/wiki/Proxmox_VE_API
