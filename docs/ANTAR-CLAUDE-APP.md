# Aplikasi Antar-Muse (Windows + Android)

Satu aplikasi Tauri untuk Windows (NSIS) dan Android (APK universal),
workflow GitHub Actions **Build installers** (Android debug, Publish
jangan dicentang) menghasilkan `windows-x64-nsis` + `android-universal-debug`.

## Alur generate video -> Telegram
1. Koordinator publish job ke Cloudflare relay (`antar-muse-bridge/`).
2. Relay push `job_available` via WebSocket ke aplikasi yang terbuka
   (panel Bridge -> Webhook realtime: URL relay + BRIDGE_TOKEN + grup).
3. Aplikasi claim atomik di Supabase (project `antar-muse`,
   ref `xduvgrqhejhxxggyzytd`), lampirkan foto still asli, dispatch
   targetedOnly ke SATU worker grup (koordinator terlarang, maks 2
   in-flight per perangkat, rotasi bagi rata).
4. Worker balas REPLY done + video; aplikasi upload hasil ke relay ->
   Supabase Storage `results`, status done.
5. Koordinator (VM) terima push Realtime, kompres 720x1280 ~2-4MB,
   kirim Telegram @arilaffiliate_bot, catat message_id, tandai delivered.
   Job delivered tidak pernah dikirim ulang.
6. Worker limit/fail -> job dilempar ke worker lain otomatis.

## Galeri
Tombol **Galeri Hasil Video**: semua video dari grup + bridge/Supabase,
checkbox per video, Pilih Semua, **Download Terpilih**, **Download
Semua**, dan tombol download per video.

## Setup sekali
- Supabase: skema `antar-muse-bridge/supabase/schema.sql` sudah jalan
  di project xduvgrqhejhxxggyzytd (tabel jobs/workers, bucket
  stills/results terverifikasi 19 Des 2026).
- Cloudflare: deploy `antar-muse-bridge/worker` (wrangler), secret
  SUPABASE_URL=https://xduvgrqhejhxxggyzytd.supabase.co,
  SUPABASE_SERVICE_KEY (service_role, jangan lewat chat), BRIDGE_TOKEN.
- Aplikasi: install build terbaru, panel Bridge isi URL relay +
  BRIDGE_TOKEN, pilih grup AI AFFILIATE, Simpan & sambungkan webhook.
- Perangkat harus nyala + aplikasi terbuka saat batch jalan.

Belum terbukti end-to-end sampai relay ter-deploy dan satu video
beneran nyampe Telegram lewat jalur webhook ini.
