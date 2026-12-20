<div align="center">

<img src="docs/images/banner.svg" alt="Better Sidebar for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-0ea5e9.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A518-339933.svg" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
  <a href="https://www.agensi.io/r/LEOLU?to=/skills/workspace-multiformat-inspector-office-csv-md-tiff&utm_source=github"><img src="https://img.shields.io/badge/Agensi-Free%20SKILL.md-7c3aed.svg" alt="Agensi Free SKILL.md" /></a>
</p>

<p>
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

</div>

**Better Sidebar** is a workspace file explorer, Git status monitor, and multi-format live preview/editor workbench running natively in the **Google Antigravity 2.0** Auxiliary Pane.

> **Using Claude Code, Cursor, Codex CLI, Copilot, or Gemini CLI?** Get the standalone cross-agent `SKILL.md` edition (**Workspace Multiformat Inspector (Office, CSV, MD & TIFF)**) on Agensi: **[Install Free Skill](https://www.agensi.io/r/LEOLU?to=/skills/workspace-multiformat-inspector-office-csv-md-tiff&utm_source=github)** · **[All Skills (agensi.io/r/LEOLU)](https://www.agensi.io/r/LEOLU?to=/creators/leo-lu&utm_source=github)**

---

## Visual Preview

| Light Mode · Split Vertical (Markdown + KaTeX + SVG) | Dark Mode · Split Horizontal (Inline Code Editor) |
| :---: | :---: |
| <img src="docs/images/preview-markdown-light.png" alt="Better Sidebar Light Markdown Preview" width="400" /> | <img src="docs/images/preview-split-dark.png" alt="Better Sidebar Dark Split Editor" width="520" /> |

---

## Core Features

- **Persistent Workspace File Tree**: Automatically detects active workspace URIs in Antigravity, remembers expanded directories, silently refreshes every 3 seconds, and supports filename filtering plus a hidden-dotfile (`.*`) toggle.
- **Git Status Integration**: Parses `git status --porcelain` with full UTF-8 filename support (`core.quotepath=false`) and highlights Modified (`M`), Added (`A`), Untracked (`U`), Deleted (`D`), and dirty-directory indicators.
- **4 Adaptive Layouts**: Switch seamlessly between **Split Vertical**, **Split Horizontal**, **Tree Only**, and **Preview Only** with a draggable divider.
- **Multi-Format Preview & Inline Editing**:
  - **Code & Plain Text**: Line-numbered inline editor with `Cmd/Ctrl + S` direct save to disk.
  - **Markdown**: Offline rendering powered by `marked`, `DOMPurify`, and `KaTeX` (`mhchem` included), supporting GFM tables, task lists, code block copy, inline/block LaTeX formulas, and inline/fenced SVG diagrams with Shadow DOM isolation, theme canvas toggle, and lightbox zoom.
  - **HTML**: Sandboxed `iframe` live preview with one-click source editing toggle.
  - **CSV / TSV**: Structured, horizontally scrollable table view with source toggle.
  - **Images & Scientific Formats**: Native PNG/JPG/GIF/WebP/SVG/BMP/ICO/AVIF plus backend Python transcoding for **TIFF/TIF** (including 16-bit/32-bit float auto-contrast normalization, CMYK-to-sRGB, and multi-page TIFFs), **HEIC/HEIF**, **PSD**, **EXR/HDR**, and camera **RAW** (`DNG`, `CR2`, `NEF`, `ARW`, etc.).
  - **PDF**: High-DPI paginated rendering via `PyMuPDF` (with `pdftoppm` fallback), lazy page loading, zoom presets, page jumping, and per-page text extraction.
  - **Office Documents (`.docx` / `.xlsx` / `.pptx`)**: Fast inline structured preview of Word paragraphs & tables, Excel sheets, and PowerPoint slide outlines & speaker notes.
- **Quick Productivity Actions**: One-click `@relative/path` reference copy for chat prompts, create file/folder/rename inline, reveal in system file manager, open with native Antigravity tab, or open in default OS application.

---

## Installation

### 1. Clone into Antigravity Plugins Directory

```bash
git clone https://github.com/Leo-luxy/agy-better-sidebar.git ~/.gemini/config/plugins/better-sidebar
```

### 2. Install Node.js Frontend Dependencies

The sidecar bundles `marked`, `dompurify`, and `katex` for fully offline Markdown & math rendering:

```bash
cd ~/.gemini/config/plugins/better-sidebar/sidecars/workspace_sidebar
npm install --omit=dev
```

### 3. Optional: Python Dependencies for PDF / Office / Scientific Images

Basic file tree, Git status, code editing, Markdown, HTML, CSV, and standard image previews work **out of the box** without Python packages.

To enable inline previews for **PDF**, **Office (`.docx`/`.xlsx`/`.pptx`)**, and **16/32-bit TIFF/HDR/PSD/RAW** images, install the optional Python packages in your active Python environment:

```bash
pip install -r ~/.gemini/config/plugins/better-sidebar/sidecars/workspace_sidebar/requirements.txt
```

> **Custom Python Interpreter**: By default, Better Sidebar checks `BETTER_SIDEBAR_PYTHON`, `CONDA_PREFIX`, `VIRTUAL_ENV`, and `python3` in order. Set `BETTER_SIDEBAR_PYTHON=/path/to/python` if your packages live in a dedicated environment.

### 4. Enable in Antigravity

Open **Customizations → Plugins** in Antigravity (or run `agy plugin list` / `agy plugin enable better-sidebar`), then open **Better Sidebar** from the Auxiliary Pane switcher.

---

## Security & Architecture

- **100% Local Execution**: Runs purely as a local Antigravity sidecar process (`sidecars/workspace_sidebar/main.mjs`); zero external telemetry or cloud requests.
- **Workspace Sandbox Guard**: Every read, write, raw media, and action API resolves real paths via `realpathSync` and strictly rejects directory traversal outside registered workspace roots as well as sensitive directories (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`).
- **XSS-Safe Markdown**: All rendered HTML passes through `DOMPurify`, and SVGs render inside isolated Shadow DOM containers.

---

## Acknowledgments

- Adapted from [omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) for the Google Antigravity 2.0 plugin & sidecar ecosystem.

## License

Released under the [MIT License](LICENSE).
