# AI Voice Studio (MVP v0.1)

Website mandiri **100% statis (GitHub Pages)** untuk Text-to-Speech (TTS) multilingual dan Voice Cloning lokal langsung di browser (iPhone, Android, dan Desktop) — **tanpa backend, tanpa Render, tanpa API berbayar**.

Semua model AI diunduh langsung oleh perangkat pengguna dari **Hugging Face / CDN** dan disimpan di penyimpanan lokal browser (IndexedDB / OPFS). Tidak ada file bobot model di dalam repository ini.

## Fitur MVP v0.1 (Phase 0 – Phase 4)

- **Mobile-first UI & PWA**: Desain responsif khusus iPhone/Android dengan navigasi bawah, mendukung **Add to Home Screen** dan mode offline setelah model terunduh.
- **AI Model Manager**: Unduh model otomatis/manual dengan progress persentase, cancel, retry, resume (chunk 32 MB paralel untuk OmniVoice), cek kapasitas storage, unload RAM, dan hapus model.
- **Dual Browser AI Engine (Web Worker)**:
  - **ArboTTS Fast (`Paradee-8M`, ~9 MB INT8 WASM SIMD)**: Khusus Bahasa Indonesia (G2P pepet/taling) & Inggris, 7 karakter suara pria & wanita, jalan sangat cepat di semua HP tanpa butuh WebGPU.
  - **OmniVoice Pro (~1.2 GB WebGPU f16)**: Multilingual (Indonesia, Inggris, Melayu, Jepang, Mandarin, Spanyol, Prancis, Hindi, Auto) + instruksi gaya suara kustom.
- **Studio Audio Player & Export**: Waveform interaktif, kontrol kecepatan & jeda (`[pause 0.8s]`), chunking teks panjang otomatis, export **WAV (24 kHz)** & **MP3 (128 kbps + metadata AI)**, serta riwayat audio sesi.
- **Voice Cloning (Acoustic MVP)**: Unggah audio atau rekam langsung lewat mikrofon untuk adaptasi karakter suara lokal via ArboTTS DSP.

## Cara Deploy ke GitHub Pages (Langsung dari iPhone)

1. Ekstrak file `ai-voice-studio-v0.1.zip` di aplikasi **Files** (iPhone).
2. Buka GitHub di browser, buat repository baru (misal `ai-voice-studio`).
3. Pilih **Add file → Upload files**, lalu unggah seluruh isi folder `ai-voice-studio` (termasuk `index.html`, `styles.css`, `js/`, `workers/`, `vendor/`, `icons/`).
4. Buka **Settings → Pages → Build and deployment → Source: Deploy from a branch → Branch: `main` / `(root)` → Save**.
5. Tunggu ~1 menit, buka URL GitHub Pages kamu, lalu pilih **Share → Add to Home Screen** di Safari iPhone agar berjalan seperti aplikasi native dan cache model lebih awet.

## Lisensi

Lihat [`LICENSES.md`](./LICENSES.md) untuk rincian lisensi kode aplikasi (Apache 2.0) serta ketentuan lisensi bobot model eksternal (CC BY-NC untuk OmniVoice, Boson Higgs Audio 2 Community License untuk tokenizer audio, dll.).
