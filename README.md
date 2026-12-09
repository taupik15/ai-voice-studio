# AI Voice Studio (v1.0 — Final Release)

Website mandiri **100% statis (GitHub Pages)** untuk Text-to-Speech (TTS) multilingual, Voice Studio, **Neural Zero-Shot Voice Cloning**, dan Audio Production Studio langsung di browser (iPhone, Android, dan Desktop) — **tanpa backend, tanpa Render, tanpa API berbayar**.

Seluruh bobot model AI diunduh langsung dari **Hugging Face / CDN** ke penyimpanan lokal browser (IndexedDB / OPFS) dan **tidak dimasukkan ke repository GitHub**.

## Fitur Lengkap v1.0 (Phase 0 – Phase 9)

- **Dual Browser AI Engine (Web Worker)**:
  - **ArboTTS Fast (`Paradee-8M`, ~9 MB INT8 WASM SIMD)**: Bahasa Indonesia (G2P pepet/taling) & Inggris, 7 persona pria & wanita, jalan instan di semua perangkat tanpa butuh WebGPU.
  - **OmniVoice Pro (~1.2 GB WebGPU f16)**: Multilingual (Indonesia, Inggris, Melayu, Jepang, Mandarin, Spanyol, Prancis, Hindi, Auto), pilihan kualitas diffusion (`16 / 20 / 32 steps`), dan gaya suara kustom.
- **Voice Studio & Voice Library (Phase 5)**:
  - Buat, simpan permanen, preview, dan hapus profil suara pribadi (nama, deskripsi, pitch/EQ, gaya, kecepatan default) di IndexedDB.
- **Neural Zero-Shot Voice Cloning + Trim Editor (Phase 6)**:
  - Unggah audio atau rekam langsung dari mikrofon → potong bagian 5–15 detik terbaik di **Trim Editor** → ekstrak *voice embedding* lokal via **HiggsAudioV2 Audio Encoder (~622 MB)** di worker terpisah yang aman untuk RAM iPhone.
  - Mendukung ketik transkrip manual (hemat 936 MB) maupun **Auto-Transkrip Whisper large-v3-turbo (~936 MB, opsional)**.
  - Tersedia juga mode **Acoustic Fast Clone** (ArboTTS DSP, 9 MB) untuk perangkat tanpa WebGPU.
- **Audio Production Studio (Phase 7)**:
  - Chunking teks panjang otomatis + tag `[pause 0.8s]` + jeda antar paragraf.
  - **Antrean Produksi (Job Queue)** untuk memproses beberapa naskah/suara sekaligus.
  - **Riwayat Audio Permanen (IndexedDB)** — tidak hilang saat refresh, mendukung **Putar**, **Rename**, **Hapus**, serta export **WAV (24 kHz)** & **MP3 (128 kbps + ID3v2 AI marker)**.
- **Optimasi Perangkat & PWA Offline (Phase 8 & 9)**:
  - Isolasi worker otomatis saat cloning agar tab Safari iPhone tidak kehabisan RAM.
  - Opsi **Auto-Unload RAM** setelah selesai generate.
  - PWA penuh (`manifest.json` + `sw.js`) untuk **Add to Home Screen** dan pemakaian offline setelah model terunduh.

## Cara Deploy ke GitHub Pages (Langsung dari iPhone)

1. Ekstrak `ai-voice-studio-v1.0.zip` di aplikasi **Files** (iPhone).
2. Unggah seluruh isi folder (termasuk subfolder `js/`, `workers/`, `vendor/`, `icons/`) ke repository GitHub kamu.
3. Aktifkan **Settings → Pages → Branch `main` / `(root)` → Save**.
4. Buka URL GitHub Pages di Safari iPhone, lalu pilih **Share → Add to Home Screen** agar cache model lebih awet dan bisa dipakai offline.

## Lisensi

Lihat [`LICENSES.md`](./LICENSES.md) untuk rincian lisensi kode aplikasi (Apache 2.0) dan ketentuan lisensi bobot model eksternal (CC BY-NC untuk OmniVoice, Boson Higgs Audio 2 Community License, Whisper MIT, dll.).
