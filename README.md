# AI Voice Studio (v3.6.8 — High-Speed Studio)

Aplikasi web **100% statis (GitHub Pages)** untuk Text-to-Speech (TTS) multilingual, **Neural Zero-Shot Voice Cloning**, Voice Studio, dan Audio Production Studio langsung di browser (iPhone Safari/PWA, Android Chrome, dan Desktop) — **tanpa backend, tanpa server, dan tanpa API berbayar**.

Seluruh bobot model AI diunduh langsung dari Hugging Face / CDN ke penyimpanan lokal browser (OPFS / IndexedDB / Cache Storage) dan tidak disimpan di repository GitHub.

## Fitur Utama (v3.6.8)

- **Dual Local AI Engine (Web Workers):**
  - **ArboTTS Fast (`Paradee-8M INT8`, ~8,6 MB):** WASM SIMD multi-worker pool (1–4 worker paralel, 45 dtk idle warm reuse di Desktop) + off-thread RBJ Biquad EQ & SOLA pitch-shift, mendukung Bahasa Indonesia & Inggris lengkap dengan ejaan angka, desimal, dan persen.
  - **OmniVoice Pro (`WebGPU f16`, ~1,21 GB; Desktop tanpa f16 memakai ONNX Runtime ~2,4 GB):** Multilingual (ID, EN, MS, JA, ZH, ES, FR, HI, dll.), auto-accent bahasa, **Kunci Suara Ini** (instan tanpa Encoder), preset **12/16/20/32 steps**, reusable GPU `Plan.reconfigure()`, dan isolated `decoder-worker.js` anti-refresh iPhone. Pada perangkat tanpa WebGPU f16 di HP atau bila butuh alternatif CPU ringan, gunakan **ArboTTS Fast**.
- **Voice Cloning & Voice Studio:**
  - **Neural Zero-Shot Cloning (`HiggsAudioV2 Encoder`, ~622 MB)** dengan mode hemat VRAM (`resident: false` di mobile) + opsional **Auto-Transkrip Whisper Large-v3-Turbo (~936 MB)**.
  - **Acoustic Fast Clone** berbasis ArboTTS tanpa model tambahan.
  - **Trim Editor** dengan diagnostik kualitas audio real-time, guard ukuran file (80 MB), mikrofon auto-cleanup (maks 60 dtk), **Edit Profil Suara**, serta **Backup & Impor JSON** profil suara.
- **Long-Form Production & Pengaturan Lanjutan:**
  - Penyimpanan chunk **Int16 OPFS/IndexedDB**, **O(1) Token Checkpoints** untuk **Stop & Resume**, **Persistent Production Queue** (tahan refresh), **Lazy-Load History** (< 1 MB RAM saat startup), dan **Disk-Backed Live Streaming Player**.
  - **Background Export Worker (`export-worker.js`):** Export WAV 16-bit, MP3 128 kbps (+ tag ID3v2 AI), dan **Split ZIP** (per 3/5/10 menit atau per paragraf/bab).
  - **Modal Pengaturan Lanjutan & Performa:** Kontrol WebGPU, Pacing GPU, Isolasi Decoder, Token Budget, Gelombang Reset, Worker ArboTTS, dan Split Export.
- **Model Manager V2 & Offline PWA:**
  - Unduh/verifikasi/hapus independen per model, resume **4 MB `.subparts`**, pelacakan versi model, verifikasi SHA-256 opsional, dan pre-warm runtime WASM untuk mode offline.

## Catatan Lisensi & Privasi

Seluruh teks, rekaman suara, dan audio hasil diproses **100% lokal di perangkat Anda** (tidak ada telemetri atau pengiriman ke server). Untuk fitur Stop/Resume dan Antrean, potongan naskah & token suara sementara disimpan lokal di IndexedDB/OPFS hingga selesai atau otomatis dibersihkan setelah 7 hari (dapat dihapus kapan saja melalui tombol **Buang** / **Hapus Semua**). Lihat `LICENSES.md` untuk detail lisensi model eksternal (termasuk lisensi **CC BY-NC** non-komersial untuk bobot OmniVoice dan **LGPL-3.0** untuk `lamejs`).
