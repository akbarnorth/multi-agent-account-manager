# Push ke GitHub & Build Installer

Panduan buat naikin fork ini ke GitHub lu sendiri, terus build installer
(Windows / Android) pakai GitHub Actions. Nggak perlu install Rust/Tauri
di laptop, semua dibuild di server GitHub.

> Aplikasi aslinya: **multi-agent-account-manager** (叠号) karya ldjx7,
> terjemahan Indonesia oleh mukhlish20. Fork ini nambah relay job video
> antar-akun Muse (lihat `docs/video-job-relay.md`). Lisensi Apache-2.0,
> kredit upstream tetap dipertahankan.

## 1. Bikin repo kosong di GitHub

1. Buka https://github.com/new
2. **Repository name**: `multi-agent-account-manager` (bebas sih, tapi ini enak)
3. Pilih **Private** (disarankan, ini buat pemakaian sendiri) atau Public, terserah lu.
4. **JANGAN** centang "Add a README file", ".gitignore", atau "license" —
   repo harus bener-bener kosong biar push pertama nggak konflik.
5. Klik **Create repository**.

## 2. Push kode dari folder ini

Buka terminal di folder `multi-agent-account-manager` ini, lalu jalanin
(ganti `USERNAME` sama username GitHub lu):

```bash
git remote add origin https://github.com/USERNAME/multi-agent-account-manager.git
git branch -M main
git push -u origin main
```

Kalau diminta login, pakai akun GitHub lu (browser / token, sesuai setup git lu).
Push pertama ukurannya kecil karena `node_modules` dan `dist` udah di-ignore.

Alternatif tanpa terminal: download zip source-nya, extract, lalu upload
isinya lewat tombol **uploading an existing file** di halaman repo kosong.
Tapi cara terminal di atas lebih bersih dan folder `.github` ikut ke-upload
(upload manual lewat web kadang folder tersembunyi nggak ikut).

## 3. Jalanin workflow build

1. Di repo lu, buka tab **Actions**.
2. Kalau muncul tombol "I understand my workflows, go ahead and enable them",
   klik itu dulu.
3. Di daftar workflow sebelah kiri, pilih **Build installers**.
4. Klik **Run workflow** (kanan atas), lalu atur:
   - **Android build type**: pilih **`debug`** kalau lu belum punya keystore
     signing sendiri. Pilihan `release` bakal gagal di tahap signing karena
     butuh secret keystore. APK debug tetap bisa diinstall normal di HP.
   - **Publish GitHub Release**: biarin **tidak dicentang** (false).
     Kita cuma butuh artifact installernya.
5. Klik tombol hijau **Run workflow**.

Build-nya jalan paralel: Windows, macOS, Android, iOS. Biasanya butuh
belasan sampai puluhan menit. Nggak masalah kalau job platform yang nggak
lu pakai gagal (misalnya iOS) — yang penting job Windows/Android hijau.

## 4. Download installernya

1. Klik run **Build installers** yang barusan jalan (di tab Actions).
2. Scroll ke bawah ke bagian **Artifacts**.
3. Download yang lu butuh:
   - **windows-x64-nsis** → isinya file `*-setup.exe` buat Windows.
   - **android-universal-debug** → isinya file `.apk` buat Android.
   - (ada juga macos-universal-dmg dan ios-unsigned-ipa kalau butuh)
4. Artifact itu formatnya zip, extract dulu baru install.

Catatan: artifact GitHub Actions ada masa simpannya (default 90 hari),
jadi download dan simpan installernya di tempat lu sendiri.

## 5. Install & login akun Muse worker

1. Install aplikasinya:
   - Windows: jalanin `*-setup.exe`. Kalau SmartScreen nanya, pilih
     **More info → Run anyway** (aplikasi belum ditandatangani sertifikat).
   - Android: install APK-nya, izinkan "install dari sumber tidak dikenal"
     kalau diminta.
2. Buka aplikasinya, tambahkan akun Muse satu per satu pakai tombol **+ Tambah**
   di layanan Muse, lalu login akun worker lu di jendela yang kebuka.
   Tiap akun sesi-nya terisolasi, jadi nggak saling tabrakan.
3. Ulangi buat semua akun Muse worker yang lu punya.
4. Pastikan sisa kuota tiap akun kebaca di aplikasi — itu yang dipakai
   sistem buat milih worker yang generate.

Ingat: aplikasi ini memang menangani cookie/sesi akun lu. Pakai akun
worker cadangan, jangan akun utama yang paling penting, dan jangan
bagikan file backup `.maam` / cookie ke siapa pun.

## 6. Bikin grup "Tim Video Affiliate"

1. Di aplikasi, bikin obrolan grup baru (desktop: **Obrolan Grup → + Buat
   Obrolan Grup**; mobile: **Kontak → Grup Saya +**).
2. Kasih nama **Tim Video Affiliate**.
3. Masukkan semua akun Muse worker sebagai anggota grup.

## 7. Tes 1 job

1. Kirim satu job generate video percobaan lewat relay (format dan cara
   dispatch-nya ada di `docs/video-job-relay.md`).
2. Worker yang kuotanya paling besar harusnya balas `claim`, lalu generate,
   lalu balas `done` sambil lampirin file videonya di grup.
3. Kalau worker kena limit, dia balas `limit` dan job-nya dilempar ulang
   ke worker berikutnya.
4. Video hasil diambil koordinator, dikompres 720x1280, dan dikirim ke
   Telegram seperti biasa.

Kalau tes 1 job ini lolos, berarti rotasi generate antar-Muse udah jalan
dan batch video harian nggak lagi berhenti total pas satu akun kena limit.
