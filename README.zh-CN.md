<div align="center">

<img src="docs/images/banner.svg" alt="Better Sidebar for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-0ea5e9.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A518-339933.svg" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
  <a href="https://www.agensi.io/r/LEOLU?to=/skills/workspace-multiformat-inspector-office-csv-md-tiff&utm_source=github"><img src="https://img.shields.io/badge/Agensi-免费%20SKILL.md-7c3aed.svg" alt="Agensi 免费 SKILL.md" /></a>
</p>

<p>
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

</div>

**Better Sidebar** 是一款专为 **Google Antigravity 2.0** 右侧辅助面板（Auxiliary Pane）打造的工作区文件树、Git 状态监控与多格式实时预览/编辑工作台插件。

> **使用 Claude Code、Cursor、Codex CLI、Copilot 或 Gemini CLI？** 可在 Agensi 免费获取跨 20+ 智能体通用的独立 `SKILL.md` 版本（**Workspace Multiformat Inspector (Office, CSV, MD & TIFF)**）：**[免费直达该技能](https://www.agensi.io/r/LEOLU?to=/skills/workspace-multiformat-inspector-office-csv-md-tiff&utm_source=github)** · **[全部技能商店 (agensi.io/r/LEOLU)](https://www.agensi.io/r/LEOLU?to=/creators/leo-lu&utm_source=github)**

---

## 界面预览

| 亮色模式 · 上下分栏（Markdown + KaTeX + 内联 SVG） | 暗色模式 · 左右分栏（代码在线编辑） |
| :---: | :---: |
| <img src="docs/images/preview-markdown-light.png" alt="Better Sidebar 亮色 Markdown 预览" width="400" /> | <img src="docs/images/preview-split-dark.png" alt="Better Sidebar 暗色分栏编辑器" width="520" /> |

---

## 核心功能

- **工作区文件树常态显示**：自动识别当前对话关联的工作区目录，记住目录展开状态，每 3 秒静默自动刷新，支持文件名搜索过滤及隐藏文件（`.*`）开关。
- **Git 变更状态集成**：基于 `git status --porcelain`（开启 `core.quotepath=false` 完整支持中文文件名），直观展示修改（`M`）、新增（`A`）、未跟踪（`U`）、删除（`D`）及子目录变更圆点标识。
- **4 种自适应分栏布局**：支持**上下分栏**、**左右分栏**、**仅目录**、**全屏预览**一键切换，并支持拖拽分栏线自定义比例。
- **多格式内联预览与编辑**：
  - **代码与文本**：带行号的代码/文本编辑器，支持 `Cmd/Ctrl + S` 直接保存回磁盘。
  - **Markdown**：内置离线 `marked` + `DOMPurify` + `KaTeX`（含 `mhchem` 化学公式），支持 GFM 表格、任务列表、代码块一键复制、行内/块级 LaTeX 公式以及内联/```` ```svg ```` 矢量图形（Shadow DOM 隔离、浅/暗底切换与 Lightbox 放大查看）。
  - **HTML 网页**：沙箱 `iframe` 实时渲染预览，支持与源码编辑一键切换。
  - **CSV / TSV 数据表**：自动解析为可横向滚动的结构化表格，支持与源码切换。
  - **图片与科研格式**：原生支持 PNG/JPG/GIF/WebP/SVG/BMP/ICO/AVIF，并通过本地 Python 自动转码支持 **TIFF/TIF**（含 16-bit / 32-bit 浮点科研图自动对比度归一化、CMYK 转 sRGB 与多页翻页）、**HEIC/HEIF**、**PSD**、**EXR/HDR** 与常见相机 **RAW（DNG/CR2/NEF/ARW 等）**。
  - **PDF 文档**：基于 `PyMuPDF`（回退 `pdftoppm`）提供按页高清渲染与懒加载、多档缩放、页码跳转与逐页文本提取复制。
  - **Office 文档（`.docx` / `.xlsx` / `.pptx`）**：免启动外部软件，直接内联查看 Word 段落与表格、Excel 多 Sheet 数据及 PPT 每页大纲与演讲备注。
- **高效快捷操作**：一键复制 `@相对路径` 引用到对话输入框、行内新建文件/文件夹与重命名、在系统文件管理器中定位、在 Antigravity 原生标签页打开或用系统默认应用打开。

---

## 安装指南

### 1. 克隆到 Antigravity 插件目录

```bash
git clone https://github.com/Leo-luxy/agy-better-sidebar.git ~/.gemini/config/plugins/better-sidebar
```

### 2. 安装前端离线依赖（Node.js）

Sidecar 使用本地 `marked`、`dompurify` 和 `katex` 实现完全离线的 Markdown 与公式渲染：

```bash
cd ~/.gemini/config/plugins/better-sidebar/sidecars/workspace_sidebar
npm install --omit=dev
```

### 3. 可选：安装 Python 高级预览依赖（PDF / Office / 科研图像）

目录树、Git 状态、代码编辑、Markdown、HTML、CSV 与常规图片预览**无需任何 Python 依赖即可开箱使用**。

如需开启 **PDF**、**Office（`.docx`/`.xlsx`/`.pptx`）** 及 **16/32-bit TIFF/HDR/PSD/RAW** 预览，请在你的 Python 环境中安装可选依赖：

```bash
pip install -r ~/.gemini/config/plugins/better-sidebar/sidecars/workspace_sidebar/requirements.txt
```

> **指定 Python 解释器**：插件默认按 `BETTER_SIDEBAR_PYTHON` → `CONDA_PREFIX` → `VIRTUAL_ENV` → `python3` 顺序探测解释器；若依赖安装在独立环境中，可通过环境变量 `BETTER_SIDEBAR_PYTHON` 显式指定路径。

### 4. 在 Antigravity 中启用

前往 Antigravity 的 **Customizations → Plugins** 启用 `better-sidebar`（或运行 `agy plugin enable better-sidebar`），随后在右侧辅助面板顶部标签页切换至 **Better Sidebar** 即可使用。

---

## 安全与架构说明

- **纯本地运行**：作为 Antigravity 本地 Sidecar 进程运行（`sidecars/workspace_sidebar/main.mjs`），无任何外部网络请求或遥测上报。
- **严格工作区沙箱**：所有文件读写、媒体接口与动作均通过 `realpathSync` 校验路径边界，严防目录穿越，并屏蔽 `~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube` 等敏感目录。
- **XSS 安全防护**：Markdown 渲染输出经由 `DOMPurify` 清洗，SVG 图形运行于隔离的 Shadow DOM 中。

---

## 致谢

- 本插件适配自 [omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)，针对 Google Antigravity 2.0 插件与 Sidecar 体系进行了重构与增强。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
