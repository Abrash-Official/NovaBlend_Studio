# NovaBlend Studio

NovaBlend Studio is a free, open-source desktop video editor for Windows built with Tauri, Rust, React, and FFmpeg. It is a lightweight alternative to CapCut with free 4K export, no watermarks, and fast playback for large (8GB+) gameplay and mobile recordings.

Developed by **[Abrash-Official](https://github.com/Abrash-Official)**.

---

## Download

Get the latest Windows release here:

**[github.com/Abrash-Official/NovaBlend_Studio/releases/latest](https://github.com/Abrash-Official/NovaBlend_Studio/releases/latest)**

Download the `.msi` or `.exe` installer and run it. You do not need Node.js, Rust, or any build tools to use the app. Those are only required if you want to build NovaBlend Studio from source.

---

## Key Features

- **Multi-track timeline** with live preview for video and audio clips.
- **Free 4K export** with FPS and resolution presets (720p, 1080p, 2K, 4K) and a progress view.
- **Hardware-accelerated export** using NVIDIA NVENC (`h264_nvenc`), with automatic fallback to CPU encoding (`libx264`) when NVENC is not available.
- **Preview proxies for large files.** HEVC footage is converted to H.264 preview proxies so playback stays smooth on long, high-bitrate recordings.
- **Keyframes and effects** applied directly on the timeline.
- **Media Bin** for importing video and audio.
- **Local project files.** Create, open, and save projects (`.nbs.json`) on your own machine.

---

## Why NovaBlend Studio

| | NovaBlend Studio |
|---|---|
| 4K Export | Free, no paywall |
| Watermark | None |
| Open Source | Yes (MIT License) |
| Offline Support | 100% local. Editing and export run on your machine |
| Large File Playback | Optimized for 8GB+ recordings |

---

## FAQ

**Is 4K export completely free?**
Yes. 4K export is included at no cost, with no watermark and no subscription.

**Do I need an NVIDIA GPU?**
No. An NVIDIA GPU with current drivers enables faster NVENC export. Without one, NovaBlend Studio exports using the CPU encoder (`libx264`) automatically.

**Does it require an internet connection or account?**
No. There is no account or sign-in. Import, editing, preview, and export all run locally.

**How does it handle large iPhone or gameplay recordings?**
iPhone recordings are often HEVC, which is slow to decode during scrubbing. NovaBlend Studio creates an H.264 preview proxy for these files so the timeline plays back smoothly. Wait until the Media Bin shows **Ready** before previewing.

---

## Apps Overview

This repository contains two apps:

| App | Folder | Stack | Platforms |
|-----|--------|-------|-----------|
| **Desktop** | repo root (`src/`, `src-tauri/`) | Tauri + React + TypeScript + Tailwind | Windows |
| **Mobile** | [`NovaBlend Studio Mobile/`](./NovaBlend%20Studio%20Mobile/) | Expo + React Native | iOS and Android |

---

## Building from Source (Desktop, Windows)

The desktop app provides preview and timeline editing in the UI, and exports through a bundled **FFmpeg** sidecar. Export prefers **`h264_nvenc`** (NVIDIA GPU), with automatic **libx264** CPU fallback.

### Requirements

Install these on Windows **before** cloning and running:

| Tool | Why | Notes |
|------|-----|--------|
| [Node.js](https://nodejs.org/) 20+ (LTS) | Frontend and Tauri CLI | Includes `npm` |
| [Rust](https://rustup.rs/) (stable) | Tauri backend | Install via `rustup` |
| [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) | MSVC linker for Rust | Workload: **Desktop development with C++** |
| WebView2 Runtime | Tauri UI shell | Usually already installed on Windows 10/11 |
| FFmpeg Windows x64 binary | Sidecar for probe, preview, and export | See [FFmpeg sidecar](#3-add-the-ffmpeg-sidecar) |

Optional but recommended:

- An NVIDIA GPU with current drivers for **NVENC** hardware export.
- Without NVENC, export still works using **CPU (libx264)**.

### Clone

```bash
git clone https://github.com/Abrash-Official/NovaBlend_Studio.git
cd NovaBlend_Studio
```

### Setup

#### 1) Install Node dependencies

```bash
npm install
```

#### 2) Install or verify Rust

```bash
rustc --version
cargo --version
```

If those commands fail, install Rust from https://rustup.rs, reopen the terminal, and confirm `rustc --version`.

#### 3) Add the FFmpeg sidecar

Tauri expects the binary at:

```text
src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe
```

Example (PowerShell):

```powershell
Copy-Item "C:\path\to\your\ffmpeg.exe" `
  ".\src-tauri\binaries\ffmpeg-x86_64-pc-windows-msvc.exe"
```

More detail: [`src-tauri/binaries/README.md`](src-tauri/binaries/README.md)

#### 4) Generate app icons (optional)

```bash
npm run icons
```

#### 5) Run locally (development)

**Option A: launcher**

```bat
run.bat
```

- `1`: run locally (`npm run tauri dev`)
- `2`: build release into `src-tauri\target\release`
- `0`: close

**Option B: terminal**

```bash
npm run tauri dev
```

### Build a Windows release and installer

```bash
npm run tauri build
```

Outputs after a successful build:

- App: `src-tauri/target/release/novablend-studio.exe`
- Bundled FFmpeg copy: `src-tauri/target/release/ffmpeg.exe`
- NSIS setup: `src-tauri/target/release/bundle/nsis/`
- MSI: `src-tauri/target/release/bundle/msi/`

Saved projects (when you use **Save**) are written next to the running `.exe` (for example `projects/*.nbs.json`). Those folders are gitignored.

### Desktop troubleshooting

| Problem | Fix |
|---------|-----|
| `cargo` or `rustc` not found | Install Rust from https://rustup.rs and reopen the terminal (or use `run.bat`) |
| Port `1420` already in use | Close the other NovaBlend or Vite process, then run again |
| Preview stays black or shows "Processing" | Wait until the Media Bin shows **Ready**. HEVC files need a preview proxy first |
| NVENC export fails | Update NVIDIA drivers, or rely on the automatic **libx264** fallback |
| Missing FFmpeg sidecar | Copy `ffmpeg.exe` to `src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe` |

---

## Mobile (iOS and Android)

A phone-first editor lives in **`NovaBlend Studio Mobile/`** in this same repository. Full details: [`NovaBlend Studio Mobile/README.md`](./NovaBlend%20Studio%20Mobile/README.md).

### Run (development)

```bash
cd "NovaBlend Studio Mobile"
npm install
npx expo start
```

Then use Expo Go, an iOS simulator, or an Android emulator.

### Mobile builds

- **Android APK (local):** `NovaBlend Studio Mobile/dist/app-release.apk`
- **iOS:** run `npx eas-cli login`, then `npx eas-cli build --platform ios --profile preview`. This builds in the cloud, since iOS cannot be compiled on Windows.

See [`NovaBlend Studio Mobile/README.md`](./NovaBlend%20Studio%20Mobile/README.md) for full build notes.

### Notes

- The in-app **update banner** can point to GitHub Releases. Installing updates is still manual on iOS.
- Project package sharing works today. Native **MP4 export** on mobile is planned for a later release.

---

## License

NovaBlend Studio is licensed under the [MIT License](./LICENSE).
