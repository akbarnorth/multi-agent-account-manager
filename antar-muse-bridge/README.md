# Antar-Muse Bridge v2 — realtime webhook (tanpa GitHub polling)

Pengganti bridge v1 (antrean GitHub yang di-polling tiap 20 detik, sumber
error 409 dan hasil video yang nggak keambil). Di v2 semua event **push**:

```
Coordinator (Muse utama, VM)                PC user (worker Muse accounts)
  publish.mjs ──POST /jobs──► Cloudflare Worker ──WebSocket job_available──► pc-client
       │                            │  ▲                                        │ claim atomik (maks 2)
       │ still ──► Supabase Storage │  └── upload hasil .mp4 ◄─────────────────┘
       │                            ▼
       │                       Supabase Postgres (jobs) + Storage (results)
       │                            │
  intake.mjs ◄── Supabase Realtime (WebSocket, status=done)
       │
       └── kompres 720x1280 ~2-4MB ──► Telegram @arilaffiliate_bot
```

Kenapa ini nggak kena masalah v1:

- **Nggak ada polling.** Job baru di-push ke PC lewat WebSocket detik itu
  juga; hasil video di-push ke coordinator lewat Supabase Realtime.
- **Nggak ada bentrok tulis (409).** Claim = satu fungsi SQL atomik
  (`claim_job`): satu pemenang, yang lain 409 claim-lost dan diam.
  Akun koordinator ditolak keras, maks 2 job in-flight per PC, worker yang
  kena limit/fail dicatat di `attempts` dan job langsung ditawarkan ulang
  ke worker lain. Lease 15 menit: job claimed tanpa hasil otomatis balik
  ke antrean.
- **Foto still beneran file**, bukan URL doang: PC client download still
  ke `inbox/<job-id>/still.jpg` sebelum job dikerjakan.
- **Hasil video beneran file**: di-upload ke Supabase Storage, coordinator
  download, kompres, kirim Telegram, catat `message_id`, tandai delivered.
  Job yang sudah terkirim nggak akan dikirim ulang (cek DB + state lokal).

## Setup — langkah user seminimal mungkin

Yang harus disediakan user: **akun Supabase (gratis) + akun Cloudflare
(gratis)**. Kunci-kuncinya jangan pernah dikirim lewat chat.

1. **Supabase** (sekali, ±3 menit)
   - Buat project baru di supabase.com.
   - SQL Editor → paste isi `supabase/schema.sql` → Run.
     (Bikin tabel `jobs`/`workers`, bucket privat `stills`/`results`,
     fungsi claim/report/requeue, dan nyalakan Realtime.)
   - Settings → API: catat **Project URL** dan **service_role key**
     (bukan anon key). Simpan sendiri, jangan paste ke chat.

2. **Cloudflare Worker** (sekali, ±3 menit)
   - Di folder `worker/`: `npx wrangler login`, lalu set secret:
     `npx wrangler secret put SUPABASE_URL`,
     `npx wrangler secret put SUPABASE_SERVICE_KEY`,
     `npx wrangler secret put BRIDGE_TOKEN`
     (BRIDGE_TOKEN = string acak panjang karangan sendiri).
   - `npx wrangler deploy` → dapat URL `https://antar-muse-bridge.<subdomain>.workers.dev`.

3. **PC user** (sekali)
   - Install Node.js ≥ 18 kalau belum ada.
   - Copy folder ini ke PC, isi `pc-client/.env` dari `.env.example`
     (WORKER_URL, BRIDGE_TOKEN yang sama, WORKER_ID unik mis. `pc-aril-1`).
   - Jalankan `node pc-client/client.mjs` dan biarin nyala (PC jangan mati
     pas batch jalan — sama seperti v1, ini batas fisiknya).

4. **Coordinator** (di VM Muse, dikerjakan Muse)
   - Isi `coordinator/.env` dari `.env.example`.
   - `node coordinator/intake.mjs` jalan terus (subscribe Realtime).
   - Publish job: `node coordinator/publish.mjs --id ... --niche ... --product ... --still foto.jpg --prompt "..."`
     (`--keep-audio` khusus home living).

## Seam terakhir: WORKER_CMD

PC client mengantar job sebagai paket file (`inbox/<id>/job.json` +
`still.jpg`) dan menunggu hasil di `outbox/<id>.mp4` (atau `.limit`/`.fail`).
Kalau `WORKER_CMD` di-set di `pc-client/.env`, perintah itu dijalankan tiap
job ke-claim dengan env `JOB_ID`, `JOB_DIR`, `STILL_PATH`, `PROMPT`, `OUTBOX`.

Jujur soal batasnya: aplikasi multi-agent di PC nggak punya API lokal buat
disuntik job dari luar, jadi menyambungkan paket file ini ke akun-akun
worker Muse di dalam aplikasi itu adalah satu-satunya bagian yang belum
terbukti end-to-end. Semua jalur lain (push job, claim atomik, upload
hasil, kompres, Telegram) sudah teruji lewat test di bawah. Jangan klaim
sistem ini beres sebelum satu video beneran nyampe Telegram lewat jalur ini.

## Galeri hasil

`GET /gallery` (header `Authorization: Bearer <BRIDGE_TOKEN>`) mengembalikan
job `done` + `delivered`, terbaru dulu, tiap job dengan `url` download
bertanda tangan 7 hari (`expires_in: 604800`) ke bucket privat `results`
plus `filename`, `niche`, `product`, `assignee`, `status`,
`telegram_message_id`, `created_at`, `updated_at`. Opsional `?limit=1..500`.
Job yang objeknya hilang tetap tampil dengan `url: null`. Untuk URL segar
satu job: `GET /jobs/<id>/result-url` (404 tidak ada, 409 belum selesai).

## Test

```
npm test
```

21 test: transisi status, koordinator nggak bisa ambil job, maks 2
in-flight, HMAC webhook, handler Worker lawan fake Supabase (create +
broadcast, claim satu pemenang, limit → requeue + attempts, upload hasil
hanya oleh assignee, galeri done+delivered + signed URL, result-url),
klasifikasi outbox, argumen kompres ffmpeg, idempotensi pengiriman Telegram.

## Keamanan

- `service_role` key hanya ada di Worker secret + `coordinator/.env` di VM.
  PC client nggak pernah lihat kunci Supabase, cuma `BRIDGE_TOKEN`.
- RLS nyala tanpa policy publik: anon/authenticated nggak bisa baca apa-apa.
- Bucket storage privat; still dibagikan lewat signed URL 7 hari.
- Webhook opsional ke coordinator ditandatangani HMAC-SHA256
  (`x-bridge-signature`), diverifikasi `verifyPayload` di `shared/protocol.mjs`.
