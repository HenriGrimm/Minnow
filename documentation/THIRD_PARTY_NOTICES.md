# Third-party notices

Minnow is distributed under the **GNU Affero General Public License v3** (AGPL-3.0). The packaged desktop app bundles Node.js dependencies from this repository's `package.json` (plus Electron/Chromium for the shell). This file lists representative major components and UI asset licenses. It is **not** a complete SPDX inventory — run `npx license-checker --production` (or `--direct` for top-level deps) against an installed `node_modules` tree for the full dependency graph and license strings shipped in a given build.

## Application runtime (representative)

| Component | Role | License | Source |
|-----------|------|---------|--------|
| **Electron** | Desktop shell (Chromium + Node) | MIT | https://github.com/electron/electron |
| **React** / **react-dom** | UI framework | MIT | https://github.com/facebook/react |
| **Vite** | Frontend build (artifacts in `dist/`) | MIT | https://github.com/vitejs/vite |
| **TypeScript** | Language tooling and compiler | Apache-2.0 | https://github.com/microsoft/TypeScript |
| **better-sqlite3** | Sessions and local SQLite stores | MIT | https://github.com/WiseLibs/better-sqlite3 |
| **express** | Tool server HTTP routing | MIT | https://github.com/expressjs/express |
| **connect** / **sirv** | Static asset and middleware serving | MIT | https://github.com/senchalabs/connect |
| **ws** | WebSocket transport | MIT | https://github.com/websockets/ws |
| **electron-updater** | In-app update downloads | MIT | https://github.com/electron-userland/electron-builder |
| **ai** (Vercel AI SDK) | Provider / streaming helpers | Apache-2.0 | https://github.com/vercel/ai |
| **Impeccable** | Local design detector | Apache-2.0 (packaged under `licenses/impeccable-LICENSE`) | https://github.com/pbakaus/impeccable |
| **frontend-design skill** (Anthropic) | Built-in `/frontend-design` skill, adapted | Apache-2.0 (shipped as `src/skills/frontend-design/LICENSE.txt`) | https://github.com/anthropics/claude-plugins-official |
| **CodeMirror** (`@codemirror/*`) | Code editor | MIT | https://github.com/codemirror |
| **@xterm/xterm** | Terminal emulator | MIT | https://github.com/xtermjs/xterm.js |
| **@xenova/transformers** | On-device embeddings (Brain) | Apache-2.0 | https://github.com/xenova/transformers.js |
| **highlight.js** | Syntax highlighting | BSD-3-Clause | https://github.com/highlightjs/highlight.js |
| **marked** | Markdown rendering | MIT | https://github.com/markedjs/marked |
| **DOMPurify** / **isomorphic-dompurify** | HTML sanitization | MIT | https://github.com/cure53/DOMPurify |
| **node-pty** / **@lydell/node-pty** | Interactive terminals | MIT | https://github.com/microsoft/node-pty |
| **@vscode/ripgrep** | Fast repo search | MIT | https://github.com/microsoft/vscode-ripgrep |
| Language servers (typescript-language-server, pyright, yaml-language-server, vscode-langservers-extracted, etc.) | Editor intelligence | MIT / Apache-2.0 | respective npm packages |
| **qrcode** | Connect a phone QR codes | MIT | https://github.com/soldair/node-qrcode |
| **Tailscale** (`tailscale.com/tsnet`, in `minnow-tailnet`) | Built-in Anywhere access for phones | BSD-3-Clause | https://github.com/tailscale/tailscale |
| **sherpa-onnx** (`sherpa-onnx-node`, with its own ONNX Runtime) | On-device dictation and read aloud | Apache-2.0 (ONNX Runtime: MIT) | https://github.com/k2-fsa/sherpa-onnx |
| **phonemizer** (eSpeak NG compiled to WebAssembly) | Pronunciation for the read-aloud voice | Apache-2.0; the embedded eSpeak NG is GPL-3.0-or-later | https://github.com/xenova/phonemizer.js, https://github.com/espeak-ng/espeak-ng |

Bundled language-server and model-weight downloads may carry additional licenses in their own packages or downloaded artifacts.

## Voice models

The voice-activity model ships in the installer; the others download to `~/.minnow/models/speech/` the first time voice needs them.

| Model | Role | License | Source |
|-------|------|---------|--------|
| **Silero VAD** (`resources/voice/silero_vad.onnx`) | Finds where speech starts and stops | MIT | https://github.com/snakers4/silero-vad |
| **NVIDIA Parakeet TDT 110M** and **Parakeet TDT 0.6B v3**, int8 conversions by sherpa-onnx | Speech recognition (English, and 25 European languages) | CC-BY-4.0 | https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3, https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models |
| **Kokoro-82M** v1.0 and its voices, converted by sherpa-onnx | Read-aloud voice | Apache-2.0 | https://huggingface.co/hexgrad/Kokoro-82M, https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0 |

Speech recognition uses NVIDIA's Parakeet models, licensed under [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/); Minnow uses the sherpa-onnx int8 conversions unchanged.

## Material Icon Theme

Minnow uses **Material Icon Theme** (PKief / Material Extensions) for file and folder icons in the Code file tree and editor tabs.

- Package: https://www.npmjs.com/package/material-icon-theme
- Repository: https://github.com/material-extensions/vscode-material-icon-theme
- License: MIT (see `node_modules/material-icon-theme/LICENSE`)

Copyright (c) Material Extensions.

## Uicons (Flaticon)

Minnow uses **Uicons** from Flaticon for UI chrome icons (sidebar, composer, git toolbar, app launcher, and related surfaces).

- Package: https://www.npmjs.com/package/@flaticon/flaticon-uicons
- License: see Flaticon / Freepik license terms for the installed package version

Attribution: Uicons by [Flaticon](https://www.flaticon.com/uicons). Confirm paid-license coverage or keep this notice visible per your Flaticon plan.

## Geist and Geist Mono

Minnow bundles Geist and Geist Mono subsets from Google Fonts for offline use. The fonts are distributed under the SIL Open Font License 1.1. The full license accompanies the build in `licenses/geist-OFL.txt`. [Geist Font project](https://github.com/vercel/geist-font)

## Provider logos

Provider marks in `public/logos/providers/` are from [Lobe Icons](https://github.com/lobehub/lobe-icons), licensed under MIT. The complete license is bundled in `public/logos/providers/LICENSE`. Names and logos are trademarks of their respective owners.
