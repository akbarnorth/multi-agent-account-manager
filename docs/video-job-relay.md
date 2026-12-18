# Relay Tugas Video Antar-Muse (hemat token)

Fitur tambahan di fork ini: Muse utama (koordinator) melempar tugas
generate video ke akun Muse lain saat limit generate-nya habis, lewat
obrolan grup yang sudah ada di aplikasi. Koordinator tetap yang
mengirim video final ke user lewat Telegram.

## Kenapa hemat token

Di grup tidak ada obrolan bebas. Satu tugas = satu baris JSON pendek
(`JOB {...}`) + lampiran still. Balasan worker = satu baris JSON
(`REPLY {...}`). Tidak ada diskusi bolak-balik kecuali gagal.

## Alur

1. Koordinator membuat job (`src/video-jobs/protocol.ts`): id, niche,
   produk, still, prompt, aturan singkat, status `queued`.
2. `pickWorker()` (`src/video-jobs/select.ts`) memilih akun Muse yang
   login dengan sisa kuota terbesar (dari sinkronisasi kuota aplikasi).
   Akun yang kuotanya penuh atau sudah pernah mencoba job ini dilewati.
3. Job diposting ke grup "Tim Video Affiliate" dengan still terlampir,
   worker yang ditunjuk membalas `claim`, generate video, lalu membalas
   `done` + file hasil. Bila kena limit, worker membalas `limit` dan
   job otomatis antre lagi untuk akun berikutnya (failover).
4. Koordinator menjalankan intake:
   `node scripts/video-coordinator.mjs --queue jobs.json`
   Script mengompres hasil ke 720x1280 (~2-4MB, tanpa audio), mengirim
   via helper Telegram yang sudah ada, mencatat `message_id`, dan
   menandai job `delivered`. Job yang sudah terkirim tidak pernah
   dikirim ulang.

## Setup (sekali saja, oleh user)

1. Install aplikasi dari fork ini (build Tauri seperti upstream).
2. Tambahkan akun-akun Muse lain milik user di aplikasi dan login
   masing-masing (isolasi sesi per akun sudah disediakan aplikasi).
3. Buat grup berisi akun koordinator + akun worker.
4. Pastikan sinkronisasi kuota tiap akun terbaca, supaya pemilihan
   worker akurat.

## Sudah terhubung (increment 2)

- `src/video-jobs/relay.ts` terhubung ke UI grup (`src/main.ts`):
  antrean job persisten di aplikasi, balasan `REPLY` dari pesan grup
  dipindai otomatis tiap render, lampiran video pada pesan `done`
  diambil sebagai file hasil.
- API koordinator di aplikasi (konsol/devtools atau jembatan berikutnya):
  `window.videoJobs.dispatch(groupId, {id, niche, product, still, prompt, rules})`
  memilih worker Muse anggota grup dengan sisa kuota terbesar lalu
  memposting baris `JOB {...}` hanya ke worker itu;
  `window.videoJobs.redispatch(groupId, jobId)` untuk failover setelah
  balasan `limit`; `window.videoJobs.intake()` daftar job done siap kirim.
- Intake koordinator (`scripts/video-coordinator.mjs`) menerima
  `resultFile` berupa URL media grup: diunduh ke folder `intake/`
  di samping file antrean, lalu dikompres dan dikirim ke Telegram.

## Build aplikasi

VM Linux koordinator tidak punya Rust/Android SDK/webkit2gtk, jadi
installer native tidak dibuild di sana; frontend terverifikasi build
(`npm ci --ignore-scripts && npm run build`, output `dist/`).
Installer Windows (NSIS), macOS (DMG), Android (APK), iOS (IPA unsigned)
dibuild oleh workflow GitHub Actions yang sudah ada di repo
(`.github/workflows/release.yml`): push fork ini ke GitHub user,
lalu jalankan workflow "Build installers" (workflow_dispatch,
Android pilih debug bila belum punya keystore release) atau push tag
`v*`. Alternatif cepat tanpa build: unduh rilis resmi upstream
v0.5.0 dari halaman Releases repo asal — tapi rilis itu BELUM berisi
relay video-job fork ini.

## Tes pertama (setelah install)

1. Tambahkan akun-akun Muse worker, login masing-masing.
2. Buat grup "Tim Video Affiliate" berisi akun-akun worker itu.
3. Pastikan kuota tiap akun terbaca di aplikasi.
4. Dispatch 1 job tes (still 1 produk) ke grup; worker membalas
   `REPLY claim`, generate, lalu `REPLY done` + lampiran video.
5. Ekspor antrean job done ke `jobs.json` di mesin koordinator,
   jalankan `node scripts/video-coordinator.mjs --queue jobs.json`
   — video terkompres terkirim ke Telegram, message_id tercatat.

## Batasan yang masih ada

- Command grup native hanya mengirim teks: still dirujuk lewat field
  `still` (path/URL), belum terlampir biner bersama pesan JOB.
- Dispatch masih lewat `window.videoJobs` (belum ada tombol UI khusus
  dan belum ada jembatan otomatis dari Muse koordinator di VM ke
  aplikasi di perangkat user).
- Belum dites dengan akun Muse asli; perilaku worker membalas format
  REPLY persis perlu dibuktikan di tes pertama.

Kredit: proyek asli ldjx7/multi-agent-account-manager, terjemahan
Indonesia mukhlish20/multi-agent-account-manager, lisensi Apache-2.0.

## Bridge GitHub-queue (tanpa relay manual)

Koordinator dan aplikasi tidak saling lihat langsung, jadi repo GitHub
dipakai sebagai antrean bersama:

1. Koordinator push `queue/jobs.json` + `queue/stills/<id>.b64.txt`
   (script `scripts/bridge-publish-job.mjs`).
2. Aplikasi polling tiap 20 detik, mengubah still base64 jadi
   `queue/stills/<id>.jpg` di repo, lalu dispatch JOB ke grup worker
   otomatis (worker kuota terbesar). User tidak paste apa pun.
3. Worker balas REPLY di grup; aplikasi scan balasan, upload video hasil
   ke `results/<id>.mp4`, update status di `queue/jobs.json`.
4. Koordinator jalanin `scripts/bridge-intake.mjs`: unduh hasil, kompres
   720x1280, kirim Telegram, tandai delivered, push queue balik.

### Setup sekali oleh user

1. GitHub > Settings > Developer settings > Fine-grained tokens >
   Generate: repository access hanya `akbarnorth/multi-agent-account-manager`,
   permission Contents: Read and write. Token JANGAN dikirim ke chat.
2. Install aplikasi versi bridge (build dari fork setelah push ini),
   buka panel "Bridge Video Antar-Muse" di kanan bawah, paste token,
   repo sudah terisi, pilih grup "Tim Video Affiliate", Simpan & aktifkan.
3. Selesai. Setelah itu job mengalir sendiri; aplikasi harus terbuka
   (boleh di background) supaya polling jalan.

Catatan: repo publik, jadi still dan video hasil di `queue/`/`results/`
bisa dilihat publik. Token hanya tersimpan lokal di aplikasi.

## Galeri hasil video & hapus grup chat

- **Galeri Hasil Video**: tombol "🎬 Galeri Hasil Video" di panel Bridge
  (pojok kanan bawah). Mengumpulkan lampiran video dari semua grup chat +
  job bridge yang selesai (termasuk dari `queue/jobs.json` di repo),
  dikelompokkan per agen/worker, terbaru dulu. Video bisa diputar langsung
  (thumbnail 9:16) dan diunduh/dibuka lewat tautannya.
- **Hapus grup chat**: ikon tong sampah di header grup (desktop), tombol
  "Hapus grup chat" di laci alat grup (mobile), atau ikon tong sampah di
  daftar grup kontak (mobile). Selalu ada dialog konfirmasi. Penghapusan
  bersifat lokal di aplikasi (grup + riwayat pesan lokal hilang); akun
  anggota dan riwayat native di web masing-masing tidak terpengaruh.
