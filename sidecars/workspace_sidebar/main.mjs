/**
 * Better Sidebar for Antigravity — Sidecar 后端服务
 *
 * 提供当前工作区目录树、Git 状态、文件名搜索、多格式文件读取/编辑保存及 Finder 快捷操作。
 */
import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OFFICE_SCRIPT = join(__dirname, 'office_preview.py');
const PDF_SCRIPT = join(__dirname, 'pdf_preview.py');
const IMAGE_SCRIPT = join(__dirname, 'image_preview.py');

const IS_WIN = process.platform === 'win32';

const NATIVE_IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.jfif', '.pjpeg', '.pjp',
  '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif',
]);
const TRANSCODE_IMAGE_EXTS = new Set([
  '.tif', '.tiff', '.heic', '.heif', '.jp2', '.j2k', '.jpx',
  '.psd', '.tga', '.icns', '.ppm', '.pgm', '.pbm', '.pnm',
  '.dds', '.pcx', '.dib', '.exr', '.hdr',
  '.dng', '.cr2', '.nef', '.arw', '.raf', '.orf', '.rw2',
]);
const IMAGE_EXTS = new Set([...NATIVE_IMAGE_EXTS, ...TRANSCODE_IMAGE_EXTS]);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);
const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.xlsm', '.pptx']);
const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.pjpeg': 'image/jpeg',
  '.pjp': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.bmp': 'image/bmp',
  '.dib': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jp2': 'image/jp2',
  '.j2k': 'image/jp2',
  '.jpx': 'image/jpx',
  '.psd': 'image/vnd.adobe.photoshop',
  '.tga': 'image/x-tga',
  '.icns': 'image/icns',
  '.ppm': 'image/x-portable-pixmap',
  '.pgm': 'image/x-portable-graymap',
  '.pbm': 'image/x-portable-bitmap',
  '.pnm': 'image/x-portable-anymap',
  '.dds': 'image/vnd.ms-dds',
  '.pcx': 'image/x-pcx',
  '.exr': 'image/x-exr',
  '.hdr': 'image/vnd.radiance',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
};

const SKIP_SEARCH_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  'dist',
  'build',
  '.DS_Store',
]);

const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
const TRUNCATED_TEXT_BYTES = 200 * 1024; // 200 KB
const MAX_MEDIA_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_IMAGE_TRANSCODE_BYTES = 200 * 1024 * 1024; // 200 MB，兼容高分辨率科研 TIFF

/** 已登记的工作区根目录缓存，保证 /api/raw 等 GET 接口也仅服务工作区内的文件。 */
const registeredRoots = new Set();

function pickPython() {
  const candidates = [];
  if (process.env.BETTER_SIDEBAR_PYTHON) {
    candidates.push(process.env.BETTER_SIDEBAR_PYTHON);
  }
  for (const envKey of ['CONDA_PREFIX', 'VIRTUAL_ENV']) {
    const prefix = process.env[envKey];
    if (prefix) {
      candidates.push(
        IS_WIN ? join(prefix, 'Scripts', 'python.exe') : join(prefix, 'bin', 'python')
      );
      if (!IS_WIN) {
        candidates.push(join(prefix, 'bin', 'python3'));
      }
    }
  }
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return IS_WIN ? 'python' : 'python3';
}

function uriToPath(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : null;
}

function isSensitiveRoot(absPath) {
  const home = homedir();
  const blocked = [
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.kube'),
  ];
  return blocked.some((b) => absPath === b || absPath.startsWith(b + sep));
}

function registerRoot(dirPath) {
  if (!dirPath || !isAbsolute(dirPath)) return null;
  const abs = resolve(dirPath);
  if (isSensitiveRoot(abs)) return null;
  try {
    const st = statSync(abs);
    if (!st.isDirectory()) return null;
    const real = realpathSync(abs);
    registeredRoots.add(abs);
    registeredRoots.add(real);
    return abs;
  } catch {
    return null;
  }
}

/**
 * 校验目标路径位于指定工作区根目录内，防止目录穿越。
 */
function resolveInsideRoot(rootPath, targetPath) {
  if (!rootPath || !targetPath) return null;
  const validRoot = registerRoot(rootPath);
  if (!validRoot) return null;
  const absTarget = resolve(validRoot, targetPath);
  if (absTarget !== validRoot && !absTarget.startsWith(validRoot + sep)) {
    return null;
  }
  let realRoot;
  try {
    realRoot = realpathSync(validRoot);
  } catch {
    return null;
  }
  if (existsSync(absTarget)) {
    try {
      const realTarget = realpathSync(absTarget);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return { root: validRoot, target: absTarget };
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(file, args, { encoding: 'utf-8', timeout: 5000, ...options }, (err, stdout, stderr) => {
      resolvePromise({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function execFileBufferAsync(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { encoding: 'buffer', timeout: 20000, maxBuffer: 25 * 1024 * 1024, ...options },
      (err, stdout, stderr) => {
        resolvePromise({
          err,
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || ''),
          stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf-8') : String(stderr || ''),
        });
      }
    );
  });
}

function runSpawnStdin(cmd, args, text) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    } catch (err) {
      rejectPromise(err);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      done(rejectPromise, new Error(`${cmd} 写入超时`));
    }, 3000);
    let errBuf = '';
    child.stderr?.on('data', (d) => {
      errBuf += d.toString('utf-8');
    });
    child.on('error', (err) => done(rejectPromise, err));
    child.on('close', (code) => {
      if (code === 0) done(resolvePromise, true);
      else done(rejectPromise, new Error(errBuf.trim() || `${cmd} exited with ${code}`));
    });
    child.stdin.end(text, 'utf-8');
  });
}

async function copyTextToSystemClipboard(text) {
  if (process.platform === 'darwin') {
    await runSpawnStdin('pbcopy', [], text);
    return;
  }
  if (process.platform === 'win32') {
    await runSpawnStdin('clip', [], text);
    return;
  }
  try {
    await runSpawnStdin('xclip', ['-selection', 'clipboard'], text);
  } catch {
    await runSpawnStdin('xsel', ['--clipboard', '--input'], text);
  }
}

const MAX_PDF_WORKERS = 3;
let activePdfWorkers = 0;
const pdfTaskQueue = [];

/** 限制 PDF 渲染并发数，避免快速滚动时拉起过多 Python 子进程。 */
function runPdfTask(task) {
  return new Promise((resolvePromise, rejectPromise) => {
    const run = async () => {
      activePdfWorkers++;
      try {
        resolvePromise(await task());
      } catch (err) {
        rejectPromise(err);
      } finally {
        activePdfWorkers--;
        const next = pdfTaskQueue.shift();
        if (next) next();
      }
    };
    if (activePdfWorkers < MAX_PDF_WORKERS) {
      run();
    } else {
      pdfTaskQueue.push(run);
    }
  });
}

const MAX_PDF_CACHE_PAGES = 40;
const MAX_PDF_CACHE_BYTES = 40 * 1024 * 1024;
const pdfPageCache = new Map();
const pdfPageInflight = new Map();
let pdfCacheBytes = 0;

function getPdfCache(key) {
  const buf = pdfPageCache.get(key);
  if (!buf) return null;
  pdfPageCache.delete(key);
  pdfPageCache.set(key, buf);
  return buf;
}

function setPdfCache(key, buf) {
  if (pdfPageCache.has(key)) {
    pdfCacheBytes -= pdfPageCache.get(key).length;
    pdfPageCache.delete(key);
  }
  pdfPageCache.set(key, buf);
  pdfCacheBytes += buf.length;
  while (pdfPageCache.size > MAX_PDF_CACHE_PAGES || pdfCacheBytes > MAX_PDF_CACHE_BYTES) {
    const oldestKey = pdfPageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldBuf = pdfPageCache.get(oldestKey);
    pdfPageCache.delete(oldestKey);
    pdfCacheBytes -= oldBuf ? oldBuf.length : 0;
  }
}

function resolvePdfTarget(rootInput, pathInput) {
  const resolved = resolveInsideRoot(rootInput, pathInput);
  if (!resolved || !existsSync(resolved.target)) {
    return {
      errorResp: new Response(JSON.stringify({ error: 'PDF 文件不存在或超出工作区范围' }), {
        status: 404,
        contentType: 'application/json',
      }),
    };
  }
  const st = statSync(resolved.target);
  if (!st.isFile() || extname(resolved.target).toLowerCase() !== '.pdf') {
    return {
      errorResp: new Response(JSON.stringify({ error: '目标不是有效的 PDF 文件' }), {
        status: 400,
        contentType: 'application/json',
      }),
    };
  }
  if (st.size > MAX_MEDIA_BYTES) {
    return {
      errorResp: new Response(JSON.stringify({ error: 'PDF 文件超过 50 MB，请使用系统应用打开。' }), {
        status: 400,
        contentType: 'application/json',
      }),
    };
  }
  return { target: resolved.target, stat: st };
}

const MAX_IMAGE_WORKERS = 3;
let activeImageWorkers = 0;
const imageTaskQueue = [];

/** 限制图片转码并发数，避免快速切换或 Markdown 多图加载时拉起过多子进程。 */
function runImageTask(task) {
  return new Promise((resolvePromise, rejectPromise) => {
    const run = async () => {
      activeImageWorkers++;
      try {
        resolvePromise(await task());
      } catch (err) {
        rejectPromise(err);
      } finally {
        activeImageWorkers--;
        const next = imageTaskQueue.shift();
        if (next) next();
      }
    };
    if (activeImageWorkers < MAX_IMAGE_WORKERS) {
      run();
    } else {
      imageTaskQueue.push(run);
    }
  });
}

const MAX_IMAGE_CACHE_ITEMS = 30;
const MAX_IMAGE_CACHE_BYTES = 48 * 1024 * 1024;
const imageRenderCache = new Map();
const imageRenderInflight = new Map();
let imageCacheBytes = 0;

function getImageCache(key) {
  const buf = imageRenderCache.get(key);
  if (!buf) return null;
  imageRenderCache.delete(key);
  imageRenderCache.set(key, buf);
  return buf;
}

function setImageCache(key, buf) {
  if (imageRenderCache.has(key)) {
    imageCacheBytes -= imageRenderCache.get(key).length;
    imageRenderCache.delete(key);
  }
  imageRenderCache.set(key, buf);
  imageCacheBytes += buf.length;
  while (imageRenderCache.size > MAX_IMAGE_CACHE_ITEMS || imageCacheBytes > MAX_IMAGE_CACHE_BYTES) {
    const oldestKey = imageRenderCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldBuf = imageRenderCache.get(oldestKey);
    imageRenderCache.delete(oldestKey);
    imageCacheBytes -= oldBuf ? oldBuf.length : 0;
  }
}

function resolveImageTarget(rootInput, pathInput) {
  const resolved = resolveInsideRoot(rootInput, pathInput);
  if (!resolved || !existsSync(resolved.target)) {
    return {
      errorResp: new Response(JSON.stringify({ error: '图片文件不存在或超出工作区范围' }), {
        status: 404,
        contentType: 'application/json',
      }),
    };
  }
  const st = statSync(resolved.target);
  const ext = extname(resolved.target).toLowerCase();
  if (!st.isFile() || !IMAGE_EXTS.has(ext)) {
    return {
      errorResp: new Response(JSON.stringify({ error: '目标不是支持的图片文件' }), {
        status: 400,
        contentType: 'application/json',
      }),
    };
  }
  const limit = TRANSCODE_IMAGE_EXTS.has(ext) ? MAX_IMAGE_TRANSCODE_BYTES : MAX_MEDIA_BYTES;
  if (st.size > limit) {
    const mb = Math.round(limit / (1024 * 1024));
    return {
      errorResp: new Response(JSON.stringify({ error: `图片文件超过 ${mb} MB，请使用系统应用打开。` }), {
        status: 400,
        contentType: 'application/json',
      }),
    };
  }
  return { target: resolved.target, stat: st, ext };
}

function isPngBuffer(buf) {
  return (
    buf &&
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  );
}

async function transcodeImageToPng(target, stat, frame = 1, maxDim = 2400) {
  const cacheKey = `${target}|${stat.mtimeMs}|${frame}|${maxDim}`;
  const cached = getImageCache(cacheKey);
  if (cached) return cached;

  let taskPromise = imageRenderInflight.get(cacheKey);
  if (!taskPromise) {
    taskPromise = runImageTask(async () => {
      const py = pickPython();
      const { err, stdout, stderr } = await execFileBufferAsync(
        py,
        [IMAGE_SCRIPT, 'render', target, String(frame), String(maxDim)],
        { timeout: 30000 }
      );
      if (err || !isPngBuffer(stdout)) {
        const msg = stderr.trim() || err?.message || '图片转码失败';
        const status = msg.includes('超出范围') || msg.includes('不支持第') ? 400 : 500;
        const e = new Error(msg);
        e.status = status;
        throw e;
      }
      setImageCache(cacheKey, stdout);
      return stdout;
    }).finally(() => {
      imageRenderInflight.delete(cacheKey);
    });
    imageRenderInflight.set(cacheKey, taskPromise);
  }
  return taskPromise;
}

const gitSummaryCache = new Map();
const GIT_CACHE_TTL_MS = 1500;
const MAX_DIFF_TEXT_CHARS = 1024 * 1024;
const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024;

function invalidateGitCache(root) {
  if (!root) return;
  gitSummaryCache.delete(root);
  try {
    gitSummaryCache.delete(realpathSync(root));
  } catch {}
}

async function hasGitHead(root) {
  const { err } = await execFileAsync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD']);
  return !err;
}

async function getGitBranchInfo(root) {
  if (!existsSync(join(root, '.git'))) {
    return { isGitRepo: false, branch: '', branches: [] };
  }
  const [symRes, refsRes] = await Promise.all([
    execFileAsync('git', ['-C', root, 'symbolic-ref', '--short', 'HEAD']),
    execFileAsync('git', ['-C', root, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads']),
  ]);

  let branch = symRes.err ? '' : symRes.stdout.trim();
  if (!branch) {
    const revRes = await execFileAsync('git', ['-C', root, 'rev-parse', '--short', 'HEAD']);
    if (!revRes.err && revRes.stdout.trim()) {
      branch = `HEAD@${revRes.stdout.trim()}`;
    } else {
      try {
        const headRaw = readFileSync(join(root, '.git', 'HEAD'), 'utf-8').trim();
        const m = headRaw.match(/^ref:\s*refs\/heads\/(.+)$/);
        branch = m ? m[1].trim() : 'main';
      } catch {
        branch = 'main';
      }
    }
  }

  const branchSet = new Set();
  const branches = [];
  if (!refsRes.err && refsRes.stdout) {
    for (const line of refsRes.stdout.split('\n')) {
      const b = line.trim();
      if (b && !branchSet.has(b)) {
        branchSet.add(b);
        branches.push(b);
      }
    }
  }
  if (branch && !branch.startsWith('HEAD@') && !branchSet.has(branch)) {
    branches.unshift(branch);
  }
  return { isGitRepo: true, branch, branches };
}

function parseNumstatOutput(stdout, map) {
  for (const line of (stdout || '').split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0].trim();
    const delRaw = parts[1].trim();
    let filePart = parts.slice(2).join('\t').trim();
    if (filePart.includes(' => ')) {
      filePart = filePart.replace(/\{[^}]*?\s=>\s([^}]*?)\}/g, '$1');
      if (filePart.includes(' => ')) {
        filePart = filePart.split(' => ').pop().trim();
      }
    }
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    const isBinary = addRaw === '-' || delRaw === '-';
    const additions = isBinary ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delRaw, 10) || 0;
    const prev = map.get(filePart);
    if (prev) {
      map.set(filePart, {
        additions: prev.additions + additions,
        deletions: prev.deletions + deletions,
        isBinary: prev.isBinary || isBinary,
      });
    } else {
      map.set(filePart, { additions, deletions, isBinary });
    }
  }
}

async function getGitNumstatMap(root, hasHead) {
  const map = new Map();
  if (hasHead) {
    const res = await execFileAsync(
      'git',
      ['-C', root, '-c', 'core.quotepath=false', 'diff', 'HEAD', '--numstat'],
      { maxBuffer: 4 * 1024 * 1024 }
    );
    if (!res.err) parseNumstatOutput(res.stdout, map);
    return map;
  }
  const [stagedRes, unstagedRes] = await Promise.all([
    execFileAsync('git', ['-C', root, '-c', 'core.quotepath=false', 'diff', '--cached', '--numstat'], { maxBuffer: 4 * 1024 * 1024 }),
    execFileAsync('git', ['-C', root, '-c', 'core.quotepath=false', 'diff', '--numstat'], { maxBuffer: 4 * 1024 * 1024 }),
  ]);
  if (!stagedRes.err) parseNumstatOutput(stagedRes.stdout, map);
  if (!unstagedRes.err) parseNumstatOutput(unstagedRes.stdout, map);
  return map;
}

/** 获取指定工作区的完整 Git 摘要（含分支、按修改时间排序的未提交变更列表与增删行数统计）。 */
async function getGitSummary(root, force = false) {
  const gitDir = join(root, '.git');
  if (!existsSync(gitDir)) {
    return { isGitRepo: false, branch: '', branches: [], statuses: {}, changeCount: 0, changes: [] };
  }

  const cached = gitSummaryCache.get(root);
  if (!force && cached && Date.now() - cached.ts < GIT_CACHE_TTL_MS) {
    return cached.data;
  }

  const [branchInfo, hasHead, statusRes] = await Promise.all([
    getGitBranchInfo(root),
    hasGitHead(root),
    execFileAsync(
      'git',
      ['-C', root, '-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
      { maxBuffer: 2 * 1024 * 1024 }
    ),
  ]);

  if (statusRes.err) {
    const fallback = {
      isGitRepo: true,
      branch: branchInfo.branch,
      branches: branchInfo.branches,
      statuses: {},
      changeCount: 0,
      changes: [],
    };
    gitSummaryCache.set(root, { ts: Date.now(), data: fallback });
    return fallback;
  }

  const numstatMap = await getGitNumstatMap(root, hasHead);
  const statuses = {};
  const changes = [];
  const seenRel = new Set();

  for (const line of statusRes.stdout.split('\n')) {
    if (!line || line.length < 4) continue;
    const code = line.slice(0, 2);
    let filePart = line.slice(3).trim();
    if (filePart.includes(' -> ')) {
      filePart = filePart.split(' -> ').pop().trim();
    }
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    if (!filePart || seenRel.has(filePart)) continue;
    seenRel.add(filePart);

    let label = 'M';
    if (code === '??') label = 'U';
    else if (code.includes('A')) label = 'A';
    else if (code.includes('D')) label = 'D';
    else if (code.includes('R')) label = 'R';
    statuses[filePart] = label;

    const fullPath = join(root, filePart);
    let size = 0;
    let mtime = 0;
    let existsOnDisk = false;
    try {
      const st = statSync(fullPath);
      if (st.isFile()) {
        size = st.size;
        mtime = st.mtimeMs;
        existsOnDisk = true;
      }
    } catch {}

    let additions = 0;
    let deletions = 0;
    let isBinary = false;
    const statEntry = numstatMap.get(filePart);
    if (statEntry) {
      additions = statEntry.additions;
      deletions = statEntry.deletions;
      isBinary = statEntry.isBinary;
    } else if (label === 'U' && existsOnDisk) {
      if (size > MAX_UNTRACKED_DIFF_BYTES) {
        isBinary = true;
      } else {
        try {
          const buf = readFileSync(fullPath);
          if (looksBinary(buf)) {
            isBinary = true;
          } else {
            const text = buf.toString('utf-8').replace(/\r\n?/g, '\n');
            additions = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
          }
        } catch {}
      }
    }

    changes.push({
      name: basename(fullPath),
      path: fullPath,
      relPath: filePart,
      uri: pathToFileURL(fullPath).href,
      ext: extname(fullPath).toLowerCase(),
      isDir: false,
      gitStatus: label,
      staged: code[0] !== ' ' && code[0] !== '?',
      unstaged: code[1] !== ' ',
      mtime,
      size,
      additions,
      deletions,
      isBinary,
    });
  }

  // 严格按修改时间倒序排列（已删除或 mtime 相同的文件按相对路径排序）
  changes.sort((a, b) => (b.mtime - a.mtime) || a.relPath.localeCompare(b.relPath, 'zh-CN'));

  const result = {
    isGitRepo: true,
    branch: branchInfo.branch,
    branches: branchInfo.branches,
    statuses,
    changeCount: changes.length,
    changes,
  };
  gitSummaryCache.set(root, { ts: Date.now(), data: result });
  return result;
}

/** 获取指定工作区的 Git 状态映射表（兼容封装）。 */
async function getGitStatus(root, force = false) {
  return getGitSummary(root, force);
}

function buildUntrackedUnifiedDiff(relPath, targetPath) {
  if (!existsSync(targetPath)) return '';
  let st;
  try {
    st = statSync(targetPath);
  } catch {
    return '';
  }
  if (!st.isFile()) return '';
  if (st.size > MAX_UNTRACKED_DIFF_BYTES) {
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,1 @@\n+ [新文件体积 ${Math.round(st.size / 1024)} KB，超过 512 KB 阈值，已省略行级 Diff]\n`;
  }
  const buf = readFileSync(targetPath);
  if (looksBinary(buf)) {
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`;
  }
  const text = buf.toString('utf-8').replace(/\r\n?/g, '\n');
  if (text.length === 0) {
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n`;
  }
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  const body = lines.map((l) => `+${l}`).join('\n');
  return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

async function getGitDiffText(root, targetRelPath = '') {
  const summary = await getGitSummary(root, true);
  if (!summary.isGitRepo) {
    return { ok: true, mode: targetRelPath ? 'file' : 'all', branch: '', changeCount: 0, diff: '', truncated: false };
  }
  const hasHead = await hasGitHead(root);

  if (targetRelPath) {
    const status = summary.statuses[targetRelPath] || '';
    let diff = '';
    if (status === 'U') {
      diff = buildUntrackedUnifiedDiff(targetRelPath, join(root, targetRelPath));
    } else if (hasHead) {
      const res = await execFileAsync(
        'git',
        ['-C', root, '-c', 'core.quotepath=false', 'diff', 'HEAD', '-U3', '--', targetRelPath],
        { maxBuffer: 6 * 1024 * 1024, timeout: 15000 }
      );
      diff = res.err ? '' : res.stdout;
    } else {
      const [stagedRes, unstagedRes] = await Promise.all([
        execFileAsync('git', ['-C', root, '-c', 'core.quotepath=false', 'diff', '--cached', '-U3', '--', targetRelPath], { maxBuffer: 4 * 1024 * 1024 }),
        execFileAsync('git', ['-C', root, '-c', 'core.quotepath=false', 'diff', '-U3', '--', targetRelPath], { maxBuffer: 4 * 1024 * 1024 }),
      ]);
      diff = [stagedRes.err ? '' : stagedRes.stdout, unstagedRes.err ? '' : unstagedRes.stdout].filter(Boolean).join('\n');
    }
    let truncated = false;
    if (diff.length > MAX_DIFF_TEXT_CHARS) {
      diff = diff.slice(0, MAX_DIFF_TEXT_CHARS);
      truncated = true;
    }
    return {
      ok: true,
      mode: 'file',
      relPath: targetRelPath,
      gitStatus: status,
      branch: summary.branch,
      changeCount: summary.changeCount,
      diff,
      truncated,
    };
  }

  let chunks = [];
  if (hasHead) {
    const res = await execFileAsync(
      'git',
      ['-C', root, '-c', 'core.quotepath=false', 'diff', 'HEAD', '-U3'],
      { maxBuffer: 8 * 1024 * 1024, timeout: 20000 }
    );
    if (!res.err && res.stdout) chunks.push(res.stdout);
  } else {
    const [stagedRes, unstagedRes] = await Promise.all([
      execFileAsync('git', ['-C', root, '-c', 'core.quotepath=false', 'diff', '--cached', '-U3'], { maxBuffer: 6 * 1024 * 1024 }),
      execFileAsync('git', ['-C', root, '-c', 'core.quotepath=false', 'diff', '-U3'], { maxBuffer: 6 * 1024 * 1024 }),
    ]);
    if (!stagedRes.err && stagedRes.stdout) chunks.push(stagedRes.stdout);
    if (!unstagedRes.err && unstagedRes.stdout) chunks.push(unstagedRes.stdout);
  }

  for (const ch of summary.changes) {
    if (ch.gitStatus === 'U') {
      const uDiff = buildUntrackedUnifiedDiff(ch.relPath, ch.path);
      if (uDiff) chunks.push(uDiff);
    }
  }

  let diff = chunks.join('\n').trim();
  let truncated = false;
  if (diff.length > MAX_DIFF_TEXT_CHARS) {
    diff = diff.slice(0, MAX_DIFF_TEXT_CHARS);
    truncated = true;
  }
  return {
    ok: true,
    mode: 'all',
    branch: summary.branch,
    changeCount: summary.changeCount,
    diff,
    truncated,
  };
}

function isSubpathGitDirty(relDir, gitStatuses) {
  const prefix = relDir ? `${relDir}/` : '';
  for (const key of Object.keys(gitStatuses)) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function listDirectory(root, dir, showHidden, gitStatuses) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const items = [];
  for (const ent of entries) {
    const name = ent.name;
    if (name === '.DS_Store') continue;
    if (!showHidden && name.startsWith('.')) continue;

    const fullPath = join(dir, name);
    const relPath = relative(root, fullPath).split(sep).join('/');
    let isDir = ent.isDirectory();
    const isSymlink = ent.isSymbolicLink();
    let size = 0;
    let mtime = 0;

    try {
      const st = statSync(fullPath);
      isDir = st.isDirectory();
      size = st.size;
      mtime = st.mtimeMs;
    } catch {
      try {
        const lst = lstatSync(fullPath);
        isDir = lst.isDirectory();
        size = lst.size;
        mtime = lst.mtimeMs;
      } catch {
        // 损坏的软链接或无权限项
      }
    }

    const ext = isDir ? '' : extname(name).toLowerCase();
    let gitStatus = gitStatuses[relPath] || '';
    if (isDir && !gitStatus && isSubpathGitDirty(relPath, gitStatuses)) {
      gitStatus = '•';
    }

    items.push({
      name,
      path: fullPath,
      relPath,
      uri: pathToFileURL(fullPath).href,
      isDir,
      isSymlink,
      size,
      mtime,
      ext,
      gitStatus,
    });
  }

  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base' });
  });
  return items;
}

function searchWorkspace(root, query, showHidden) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const results = [];
  const queue = [root];
  let visited = 0;
  const maxVisited = 6000;
  const maxResults = 150;

  while (queue.length > 0 && visited < maxVisited && results.length < maxResults) {
    const current = queue.shift();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (visited >= maxVisited || results.length >= maxResults) break;
      visited++;
      const name = ent.name;
      if (name === '.DS_Store' || SKIP_SEARCH_DIRS.has(name)) continue;
      if (!showHidden && name.startsWith('.')) continue;

      const fullPath = join(current, name);
      const relPath = relative(root, fullPath).split(sep).join('/');
      const isDir = ent.isDirectory();
      if (isDir) queue.push(fullPath);

      if (name.toLowerCase().includes(q) || relPath.toLowerCase().includes(q)) {
        let size = 0;
        let mtime = 0;
        try {
          const st = statSync(fullPath);
          size = st.size;
          mtime = st.mtimeMs;
        } catch {}
        results.push({
          name,
          path: fullPath,
          relPath,
          uri: pathToFileURL(fullPath).href,
          isDir,
          ext: isDir ? '' : extname(name).toLowerCase(),
          size,
          mtime,
        });
      }
    }
  }
  return results;
}

function looksBinary(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api(
  '/styles.css',
  () =>
    new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
      contentType: 'text/css; charset=utf-8',
      headers: { 'Cache-Control': 'no-cache' },
    }),
  'GET'
);

app.api(
  '/app.js',
  () =>
    new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
      contentType: 'application/javascript; charset=utf-8',
      headers: { 'Cache-Control': 'no-cache' },
    }),
  'GET'
);

/** 注册静态文件路由（带惰性内存缓存，兼容二进制字体与前端依赖脚本）。 */
function registerStaticFile(urlPath, filePath, contentType) {
  if (!existsSync(filePath)) return;
  let cache = null;
  app.api(
    urlPath,
    () => {
      if (cache === null) {
        cache = readFileSync(filePath);
      }
      return new Response(cache, {
        contentType,
        headers: { 'Cache-Control': 'public, max-age=86400' },
      });
    },
    'GET'
  );
}

registerStaticFile(
  '/vendor/katex/katex.min.js',
  join(__dirname, 'node_modules', 'katex', 'dist', 'katex.min.js'),
  'application/javascript; charset=utf-8'
);
registerStaticFile(
  '/vendor/katex/katex.min.css',
  join(__dirname, 'node_modules', 'katex', 'dist', 'katex.min.css'),
  'text/css; charset=utf-8'
);
registerStaticFile(
  '/vendor/katex/mhchem.min.js',
  join(__dirname, 'node_modules', 'katex', 'dist', 'contrib', 'mhchem.min.js'),
  'application/javascript; charset=utf-8'
);
registerStaticFile(
  '/vendor/marked/marked.min.js',
  join(__dirname, 'node_modules', 'marked', 'marked.min.js'),
  'application/javascript; charset=utf-8'
);
registerStaticFile(
  '/vendor/dompurify/purify.min.js',
  join(__dirname, 'node_modules', 'dompurify', 'dist', 'purify.min.js'),
  'application/javascript; charset=utf-8'
);

const katexFontsDir = join(__dirname, 'node_modules', 'katex', 'dist', 'fonts');
if (existsSync(katexFontsDir)) {
  const fontMimeMap = {
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
  };
  for (const fname of readdirSync(katexFontsDir)) {
    const ext = extname(fname).toLowerCase();
    const fontMime = fontMimeMap[ext];
    if (fontMime) {
      registerStaticFile(`/vendor/katex/fonts/${fname}`, join(katexFontsDir, fname), fontMime);
    }
  }
}

app.api(
  '/api/workspaces',
  async (data) => {
    let rawUris = [];
    if (typeof data.uris === 'string' && data.uris.trim()) {
      try {
        const parsed = JSON.parse(data.uris);
        if (Array.isArray(parsed)) rawUris = parsed;
      } catch {
        rawUris = data.uris.split(',').map((s) => s.trim()).filter(Boolean);
      }
    }
    const workspaces = [];
    const seen = new Set();
    for (const u of rawUris) {
      const p = uriToPath(u);
      const valid = registerRoot(p);
      if (valid && !seen.has(valid)) {
        seen.add(valid);
        workspaces.push({ name: basename(valid) || valid, path: valid, isFallback: false });
      }
    }
    if (workspaces.length === 0) {
      const candidates = [
        process.env.BETTER_SIDEBAR_DEFAULT_WORKSPACE,
        process.cwd(),
        homedir(),
      ].filter(Boolean);
      for (const c of candidates) {
        const valid = registerRoot(c);
        if (valid && !seen.has(valid)) {
          seen.add(valid);
          workspaces.push({ name: basename(valid) || valid, path: valid, isFallback: true });
          break;
        }
      }
    }
    await Promise.all(
      workspaces.map(async (ws) => {
        const info = await getGitBranchInfo(ws.path);
        ws.isGitRepo = info.isGitRepo;
        ws.branch = info.branch;
      })
    );
    return { workspaces };
  },
  'GET'
);

app.api(
  '/api/tree',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const dirInput = typeof data.dir === 'string' && data.dir ? data.dir : rootInput;
    const showHidden = data.showHidden === '1' || data.showHidden === 'true';
    const forceGit = data.force === '1' || data.force === 'true';

    const resolved = resolveInsideRoot(rootInput, dirInput);
    if (!resolved) {
      return new Response(JSON.stringify({ error: '工作区目录不存在或无权限访问' }), {
        status: 400,
        contentType: 'application/json',
      });
    }

    const { root, target: dir } = resolved;
    const summary = await getGitSummary(root, forceGit);
    const items = listDirectory(root, dir, showHidden, summary.statuses);
    return {
      root,
      dir,
      isGitRepo: summary.isGitRepo,
      branch: summary.branch,
      branches: summary.branches,
      changeCount: summary.changeCount,
      changes: summary.changes,
      items,
    };
  },
  'GET'
);

app.api(
  '/api/git/status',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const validRoot = registerRoot(rootInput);
    if (!validRoot) {
      return new Response(JSON.stringify({ error: '工作区目录不存在或无权限访问' }), {
        status: 400,
        contentType: 'application/json',
      });
    }
    const force = data.force === '1' || data.force === 'true';
    const summary = await getGitSummary(validRoot, force);
    return { root: validRoot, ...summary };
  },
  'GET'
);

app.api(
  '/api/git/diff',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path.trim() : '';
    const validRoot = registerRoot(rootInput);
    if (!validRoot) {
      return new Response(JSON.stringify({ error: '工作区目录不存在或无权限访问' }), {
        status: 400,
        contentType: 'application/json',
      });
    }

    let relPath = '';
    if (pathInput) {
      const resolved = resolveInsideRoot(validRoot, pathInput);
      if (!resolved) {
        return new Response(JSON.stringify({ error: '路径超出工作区范围' }), {
          status: 400,
          contentType: 'application/json',
        });
      }
      relPath = relative(resolved.root, resolved.target).split(sep).join('/');
    }

    return getGitDiffText(validRoot, relPath);
  },
  'GET'
);

app.api(
  '/api/git/checkout',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const targetBranch = typeof data.branch === 'string' ? data.branch.trim() : '';
    const validRoot = registerRoot(rootInput);
    if (!validRoot) {
      return new Response(JSON.stringify({ error: '工作区目录不存在或无权限访问' }), {
        status: 400,
        contentType: 'application/json',
      });
    }
    if (!targetBranch || targetBranch.startsWith('-')) {
      return new Response(JSON.stringify({ error: '无效的分支名称' }), {
        status: 400,
        contentType: 'application/json',
      });
    }

    const branchInfo = await getGitBranchInfo(validRoot);
    if (!branchInfo.isGitRepo) {
      return new Response(JSON.stringify({ error: '当前目录不是 Git 仓库' }), {
        status: 400,
        contentType: 'application/json',
      });
    }
    if (!branchInfo.branches.includes(targetBranch)) {
      return new Response(JSON.stringify({ error: `本地分支不存在：${targetBranch}` }), {
        status: 404,
        contentType: 'application/json',
      });
    }

    const res = await execFileAsync('git', ['-C', validRoot, 'checkout', targetBranch], { timeout: 15000 });
    if (res.err) {
      const msg = res.stderr.trim() || res.stdout.trim() || res.err.message || '切换分支失败';
      return new Response(JSON.stringify({ error: msg }), {
        status: 409,
        contentType: 'application/json',
      });
    }

    invalidateGitCache(validRoot);
    const summary = await getGitSummary(validRoot, true);
    return { ok: true, root: validRoot, ...summary };
  },
  'POST'
);

app.api(
  '/api/search',
  (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const query = typeof data.q === 'string' ? data.q : '';
    const showHidden = data.showHidden === '1' || data.showHidden === 'true';
    const validRoot = registerRoot(rootInput);
    if (!validRoot) {
      return { items: [] };
    }
    return { items: searchWorkspace(validRoot, query, showHidden) };
  },
  'GET'
);

app.api(
  '/api/file',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const resolved = resolveInsideRoot(rootInput, pathInput);
    if (!resolved || !existsSync(resolved.target)) {
      return new Response(JSON.stringify({ error: '文件不存在或超出工作区范围' }), {
        status: 404,
        contentType: 'application/json',
      });
    }

    const { root, target } = resolved;
    const st = statSync(target);
    if (!st.isFile()) {
      return new Response(JSON.stringify({ error: '目标不是常规文件' }), {
        status: 400,
        contentType: 'application/json',
      });
    }

    const name = basename(target);
    const relPath = relative(root, target).split(sep).join('/');
    const ext = extname(name).toLowerCase();
    const baseInfo = {
      name,
      path: target,
      relPath,
      uri: pathToFileURL(target).href,
      ext,
      size: st.size,
      mtime: st.mtimeMs,
    };

    if (IMAGE_EXTS.has(ext)) {
      let text = null;
      if (ext === '.svg' && st.size <= 512 * 1024) {
        try {
          text = readFileSync(target, 'utf-8');
        } catch {}
      }
      return {
        ...baseInfo,
        kind: 'image',
        content: text,
        needsTranscode: TRANSCODE_IMAGE_EXTS.has(ext),
      };
    }

    if (ext === '.pdf') {
      return { ...baseInfo, kind: 'pdf' };
    }

    if (AUDIO_EXTS.has(ext)) {
      return { ...baseInfo, kind: 'audio' };
    }

    if (VIDEO_EXTS.has(ext)) {
      return { ...baseInfo, kind: 'video' };
    }

    if (OFFICE_EXTS.has(ext)) {
      if (st.size > 20 * 1024 * 1024) {
        return { ...baseInfo, kind: 'binary', reason: 'Office 文件超过 20 MB，请使用系统应用打开。' };
      }
      const py = pickPython();
      const { err, stdout, stderr } = await execFileAsync(py, [OFFICE_SCRIPT, target], {
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (err) {
        return {
          ...baseInfo,
          kind: 'office_error',
          error: stderr || err.message || 'Office 解析失败',
        };
      }
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error) {
          return { ...baseInfo, kind: 'office_error', error: parsed.error };
        }
        return { ...baseInfo, kind: 'office', office: parsed };
      } catch (e) {
        return { ...baseInfo, kind: 'office_error', error: e.message };
      }
    }

    // 文本或二进制检测
    if (st.size > MAX_TEXT_BYTES) {
      const fd = readFileSync(target);
      if (looksBinary(fd)) {
        return { ...baseInfo, kind: 'binary', reason: '二进制文件不支持直接文本预览。' };
      }
      const slice = fd.subarray(0, TRUNCATED_TEXT_BYTES).toString('utf-8');
      return { ...baseInfo, kind: 'text', content: slice, truncated: true };
    }

    const buf = readFileSync(target);
    if (looksBinary(buf)) {
      return { ...baseInfo, kind: 'binary', reason: '二进制文件不支持直接文本预览。' };
    }

    return {
      ...baseInfo,
      kind: 'text',
      content: buf.toString('utf-8'),
      truncated: false,
    };
  },
  'GET'
);

app.api(
  '/api/raw',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const resolved = resolveInsideRoot(rootInput, pathInput);
    if (!resolved || !existsSync(resolved.target)) {
      return new Response('Not found', { status: 404 });
    }
    const st = statSync(resolved.target);
    const ext = extname(resolved.target).toLowerCase();
    const isTranscodeImage = TRANSCODE_IMAGE_EXTS.has(ext);
    const rawFlag = data.raw === '1' || data.raw === 'true';
    const maxAllowed = isTranscodeImage ? MAX_IMAGE_TRANSCODE_BYTES : MAX_MEDIA_BYTES;

    if (!st.isFile() || st.size > maxAllowed) {
      return new Response('File too large or invalid', { status: 400 });
    }

    if (isTranscodeImage && !rawFlag) {
      try {
        const pngBuf = await transcodeImageToPng(resolved.target, st, 1, 2400);
        return new Response(pngBuf, {
          contentType: 'image/png',
          headers: {
            'Cache-Control': 'private, max-age=3600',
            'Content-Length': String(pngBuf.length),
          },
        });
      } catch (err) {
        return new Response(err.message || '图片转码失败', { status: err.status || 500 });
      }
    }

    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const buf = readFileSync(resolved.target);
    const headers = {
      'Cache-Control': 'no-cache',
      'Content-Length': String(buf.length),
    };
    if (ext === '.pdf') {
      headers['Content-Disposition'] = 'inline';
    }
    return new Response(buf, {
      contentType,
      headers,
    });
  },
  'GET'
);

app.api(
  '/api/image/info',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const checked = resolveImageTarget(rootInput, pathInput);
    if (checked.errorResp) return checked.errorResp;

    const py = pickPython();
    const { err, stdout, stderr } = await execFileAsync(py, [IMAGE_SCRIPT, 'info', checked.target], {
      timeout: 20000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error) {
          return new Response(JSON.stringify({ error: parsed.error }), {
            status: 400,
            contentType: 'application/json',
          });
        }
        return parsed;
      } catch {}
    }
    return new Response(JSON.stringify({ error: stderr || err?.message || '读取图片信息失败' }), {
      status: 500,
      contentType: 'application/json',
    });
  },
  'GET'
);

app.api(
  '/api/image/render',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const checked = resolveImageTarget(rootInput, pathInput);
    if (checked.errorResp) return checked.errorResp;

    const frame = data.frame !== undefined ? Number.parseInt(String(data.frame), 10) : 1;
    if (!Number.isInteger(frame) || frame < 1) {
      return new Response(JSON.stringify({ error: '无效的帧号参数' }), {
        status: 400,
        contentType: 'application/json',
      });
    }

    const rawMaxDim = data.maxDim !== undefined ? Number.parseInt(String(data.maxDim), 10) : 2400;
    const maxDim =
      rawMaxDim === 0
        ? 0
        : Number.isFinite(rawMaxDim)
          ? Math.max(256, Math.min(4096, rawMaxDim))
          : 2400;

    try {
      const pngBuf = await transcodeImageToPng(checked.target, checked.stat, frame, maxDim);
      return new Response(pngBuf, {
        contentType: 'image/png',
        headers: {
          'Cache-Control': 'private, max-age=3600',
          'Content-Length': String(pngBuf.length),
        },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message || '图片转码失败' }), {
        status: err.status || 500,
        contentType: 'application/json',
      });
    }
  },
  'GET'
);

app.api(
  '/api/pdf/info',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const checked = resolvePdfTarget(rootInput, pathInput);
    if (checked.errorResp) return checked.errorResp;

    const py = pickPython();
    const { err, stdout, stderr } = await execFileAsync(py, [PDF_SCRIPT, 'info', checked.target], {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error) {
          return new Response(JSON.stringify({ error: parsed.error }), {
            status: 400,
            contentType: 'application/json',
          });
        }
        return parsed;
      } catch {}
    }
    return new Response(JSON.stringify({ error: stderr || err?.message || '读取 PDF 信息失败' }), {
      status: 500,
      contentType: 'application/json',
    });
  },
  'GET'
);

app.api(
  '/api/pdf/page',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const checked = resolvePdfTarget(rootInput, pathInput);
    if (checked.errorResp) return checked.errorResp;

    const pageNum = Number.parseInt(String(data.page ?? ''), 10);
    if (!Number.isInteger(pageNum) || pageNum < 1) {
      return new Response(JSON.stringify({ error: '无效的页码参数' }), {
        status: 400,
        contentType: 'application/json',
      });
    }

    const rawDpi = Number.parseInt(String(data.dpi ?? '150'), 10);
    const dpi = Number.isFinite(rawDpi) ? Math.max(72, Math.min(300, rawDpi)) : 150;
    const cacheKey = `${checked.target}|${checked.stat.mtimeMs}|${pageNum}|${dpi}`;

    const cached = getPdfCache(cacheKey);
    if (cached) {
      return new Response(cached, {
        contentType: 'image/png',
        headers: {
          'Cache-Control': 'private, max-age=3600',
          'Content-Length': String(cached.length),
        },
      });
    }

    let taskPromise = pdfPageInflight.get(cacheKey);
    if (!taskPromise) {
      taskPromise = runPdfTask(async () => {
        const py = pickPython();
        const { err, stdout, stderr } = await execFileBufferAsync(py, [
          PDF_SCRIPT,
          'page',
          checked.target,
          String(pageNum),
          String(dpi),
        ]);
        const isPng =
          stdout.length >= 8 &&
          stdout[0] === 0x89 &&
          stdout[1] === 0x50 &&
          stdout[2] === 0x4e &&
          stdout[3] === 0x47;
        if (err || !isPng) {
          const msg = stderr.trim() || err?.message || 'PDF 页面渲染失败';
          const status = msg.includes('超出范围') ? 400 : 500;
          const e = new Error(msg);
          e.status = status;
          throw e;
        }
        setPdfCache(cacheKey, stdout);
        return stdout;
      }).finally(() => {
        pdfPageInflight.delete(cacheKey);
      });
      pdfPageInflight.set(cacheKey, taskPromise);
    }

    try {
      const pngBuf = await taskPromise;
      return new Response(pngBuf, {
        contentType: 'image/png',
        headers: {
          'Cache-Control': 'private, max-age=3600',
          'Content-Length': String(pngBuf.length),
        },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message || 'PDF 页面渲染失败' }), {
        status: err.status || 500,
        contentType: 'application/json',
      });
    }
  },
  'GET'
);

app.api(
  '/api/pdf/text',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const checked = resolvePdfTarget(rootInput, pathInput);
    if (checked.errorResp) return checked.errorResp;

    const pageNum = Number.parseInt(String(data.page ?? ''), 10);
    if (!Number.isInteger(pageNum) || pageNum < 1) {
      return new Response(JSON.stringify({ error: '无效的页码参数' }), {
        status: 400,
        contentType: 'application/json',
      });
    }

    const py = pickPython();
    const { err, stdout, stderr } = await execFileAsync(py, [
      PDF_SCRIPT,
      'text',
      checked.target,
      String(pageNum),
    ], {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error) {
          return new Response(JSON.stringify({ error: parsed.error }), {
            status: 400,
            contentType: 'application/json',
          });
        }
        return parsed;
      } catch {}
    }
    return new Response(JSON.stringify({ error: stderr || err?.message || '提取 PDF 文本失败' }), {
      status: 500,
      contentType: 'application/json',
    });
  },
  'GET'
);

app.api(
  '/api/save',
  (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const content = typeof data.content === 'string' ? data.content : null;
    if (content === null) {
      return new Response(JSON.stringify({ error: '缺少文件内容' }), { status: 400, contentType: 'application/json' });
    }
    const resolved = resolveInsideRoot(rootInput, pathInput);
    if (!resolved) {
      return new Response(JSON.stringify({ error: '非法路径' }), { status: 400, contentType: 'application/json' });
    }
    writeFileSync(resolved.target, content, 'utf-8');
    invalidateGitCache(resolved.root);
    const st = statSync(resolved.target);
    return { ok: true, size: st.size, mtime: st.mtimeMs };
  },
  'POST'
);

app.api(
  '/api/action',
  async (data) => {
    const rootInput = typeof data.root === 'string' ? data.root : '';
    const pathInput = typeof data.path === 'string' ? data.path : '';
    const action = typeof data.action === 'string' ? data.action : '';
    const name = typeof data.name === 'string' ? data.name.trim() : '';

    if (action === 'copyText') {
      const text = typeof data.text === 'string' ? data.text : '';
      if (!text || text.length > 200000) {
        return new Response(JSON.stringify({ error: '剪贴板内容为空或超出限制' }), {
          status: 400,
          contentType: 'application/json',
        });
      }
      try {
        await copyTextToSystemClipboard(text);
        return { ok: true };
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message || '写入系统剪贴板失败' }), {
          status: 500,
          contentType: 'application/json',
        });
      }
    }

    const resolved = resolveInsideRoot(rootInput, pathInput);
    if (!resolved) {
      return new Response(JSON.stringify({ error: '路径超出工作区范围' }), {
        status: 400,
        contentType: 'application/json',
      });
    }
    const { root, target } = resolved;

    if (action === 'reveal') {
      if (process.platform === 'darwin') {
        await execFileAsync('open', ['-R', target]);
      } else if (process.platform === 'win32') {
        await execFileAsync('explorer', [`/select,${target}`]);
      } else {
        await execFileAsync('xdg-open', [dirname(target)]);
      }
      return { ok: true };
    }
    if (action === 'openExternal') {
      if (process.platform === 'darwin') {
        await execFileAsync('open', [target]);
      } else if (process.platform === 'win32') {
        await execFileAsync('cmd', ['/c', 'start', '', target]);
      } else {
        await execFileAsync('xdg-open', [target]);
      }
      return { ok: true };
    }
    if (action === 'mkdir' || action === 'touch') {
      if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
        return new Response(JSON.stringify({ error: '名称不合法' }), { status: 400, contentType: 'application/json' });
      }
      const newPath = join(target, name);
      if (existsSync(newPath)) {
        return new Response(JSON.stringify({ error: '同名文件或文件夹已存在' }), {
          status: 409,
          contentType: 'application/json',
        });
      }
      if (action === 'mkdir') {
        mkdirSync(newPath, { recursive: true });
      } else {
        writeFileSync(newPath, '', 'utf-8');
      }
      invalidateGitCache(root);
      return { ok: true, path: newPath, relPath: relative(root, newPath).split(sep).join('/') };
    }
    if (action === 'rename') {
      if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
        return new Response(JSON.stringify({ error: '新名称不合法' }), { status: 400, contentType: 'application/json' });
      }
      const newPath = join(dirname(target), name);
      if (existsSync(newPath)) {
        return new Response(JSON.stringify({ error: '目标名称已存在' }), {
          status: 409,
          contentType: 'application/json',
        });
      }
      renameSync(target, newPath);
      invalidateGitCache(root);
      return { ok: true, path: newPath, relPath: relative(root, newPath).split(sep).join('/') };
    }

    return new Response(JSON.stringify({ error: `未知操作: ${action}` }), {
      status: 400,
      contentType: 'application/json',
    });
  },
  'POST'
);

app.run();
