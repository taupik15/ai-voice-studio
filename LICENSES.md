# Lisensi & Atribusi — AI Voice Studio

Repository ini hanya berisi kode aplikasi statis (HTML, CSS, JavaScript). Bobot model AI tidak disertakan di repository ini dan diunduh langsung dari sumber eksternal ke perangkat pengguna.

## 1. Kode Aplikasi & Engine

- **VocoLoco WebGPU Engine & Worker Helpers** (`workers/engine/`, `workers/tts-worker.js`, `workers/model-files.js`, `vendor/text-chunker.js`, dll.)
  - Sumber: [Magkino/vocoloco_tts](https://github.com/Magkino/vocoloco_tts)
  - Lisensi: **Apache License 2.0** (lihat `workers/engine/LICENSE`).
- **ArboTTS G2P, Lexicon & DSP Modules** (`js/arbo/g2p.js`, `js/arbo/en_dict.js`, `js/arbo/dsp.js`)
  - Sumber: [ARBO-TEAM/arbotts-demo](https://github.com/ARBO-TEAM/arbotts-demo)
- **lamejs MP3 Encoder** (`vendor/lamejs.min.js`, port LAME 3.98.4, unmodified)
  - Sumber (*Corresponding Source*): [zhuker/lamejs](https://github.com/zhuker/lamejs)
  - Lisensi: **LGPL-3.0** (lihat `vendor/LICENSE-lamejs`).
- **ONNX Runtime Web** (dimuat via CDN jsDelivr saat runtime)
  - Lisensi: **MIT License**.

## 2. Bobot Model Eksternal (Diunduh ke Perangkat Pengguna)

Model berikut diunduh langsung oleh browser pengguna dan tunduk pada lisensi masing-masing pemiliknya:

- **OmniVoice Main Model** (Xiaomi Corp. / k2-fsa, di-host di `Gigsu/vocoloco-onnx` Hugging Face)
  - Lisensi: **CC BY-NC** — **hanya untuk penggunaan non-komersial**.
- **Audio Decoder & Voice Encoder (Higgs Audio v2 Tokenizer)** oleh Boson AI
  - Lisensi: **Boson Higgs Audio 2 Community License** (berbasis Meta Llama 3 Community License).
  - *Built with Higgs Materials licensed from Boson AI USA, Inc., Copyright Boson AI USA, Inc., All Rights Reserved and Meta Llama 3 licensed under the Meta Llama 3 Community License, Copyright Meta Platforms, Inc., All Rights Reserved.*
- **Whisper large-v3-turbo** oleh OpenAI (opsional untuk auto-transkrip referensi cloning)
  - Lisensi: **MIT License**.
- **Qwen2 Tokenizer** (vocabulary & merges)
  - Lisensi: **Apache License 2.0**.
- **ArboTTS / Paradee-8M INT8 ONNX** (`ARBO-TEAM/arbotts-demo`)
  - Sumber: [ARBO-TEAM/arbotts-demo](https://github.com/ARBO-TEAM/arbotts-demo) (diunduh dari jsDelivr / GitHub).
  - Catatan lisensi: Ikuti ketentuan lisensi pada repository sumber `ARBO-TEAM/arbotts-demo`; verifikasi syarat lisensi terbaru di repository upstream sebelum distribusi komersial.
