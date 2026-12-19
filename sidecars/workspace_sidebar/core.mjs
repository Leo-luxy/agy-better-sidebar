/**
 * Better Sidebar for Antigravity — 可测试纯逻辑核心模块
 *
 * 集中承载路径安全校验、大文件安全预览读取、原子写入、Git numstat/未跟踪 Diff 构建、
 * 工作区搜索及分支名校验逻辑；本模块无 SidecarApp 启动副作用，便于单元测直接导入。
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SKIP_SEARCH_DIRS = new Set([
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

export const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
export const TRUNCATED_TEXT_BYTES = 200 * 1024; // 200 KB
export const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024; // 512 KB

/** 已登记的工作区根目录缓存，保证 /api/raw 等 GET 接口也仅服务工作区内的文件。 */
export const registeredRoots = new Set();

const SENSITIVE_HOME_ENTRIES = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  join('.config', 'gcloud'),
  '.docker',
  '.npmrc',
  '.netrc',
  '.pypirc',
];

/** 动态收集当前用户主目录下的敏感路径列表（兼容原始路径与 realpath）。 */
function getSensitivePaths() {
  const home = homedir();
  const resolvedHome = resolve(home);
  const paths = new Set();

  for (const rel of SENSITIVE_HOME_ENTRIES) {
    const p = resolve(resolvedHome, rel);
    paths.add(p);
    try {
      if (existsSync(p)) {
        paths.add(realpathSync(p));
      }
    } catch {
      // 忽略无权限读取的条目
    }
  }

  try {
    if (existsSync(resolvedHome)) {
      const realHome = realpathSync(resolvedHome);
      if (realHome !== resolvedHome) {
        for (const rel of SENSITIVE_HOME_ENTRIES) {
          paths.add(resolve(realHome, rel));
        }
      }
    }
  } catch {
    // 忽略主目录 realpath 失败
  }

  return Array.from(paths);
}

function isPathWithin(candidate, base) {
  return candidate === base || candidate.startsWith(base + sep);
}

/**
 * 判断绝对路径（及其 realpath，若存在）是否命中敏感目录或凭据文件。
 */
export function isSensitiveRoot(absPath) {
  if (!absPath || typeof absPath !== 'string') return false;
  const blocked = getSensitivePaths();
  const normalized = resolve(absPath);
  if (blocked.some((b) => isPathWithin(normalized, b))) {
    return true;
  }
  if (existsSync(normalized)) {
    try {
      const real = realpathSync(normalized);
      if (blocked.some((b) => isPathWithin(real, b))) {
        return true;
      }
    } catch {
      // 无法解析 realpath 时保持基于 normalized 的判定
    }
  }
  return false;
}

/**
 * 校验并登记工作区根目录。
 */
export function registerRoot(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || !isAbsolute(dirPath)) return null;
  const abs = resolve(dirPath);
  if (isSensitiveRoot(abs)) return null;
  try {
    const st = statSync(abs);
    if (!st.isDirectory()) return null;
    const real = realpathSync(abs);
    if (isSensitiveRoot(real)) return null;
    registeredRoots.add(abs);
    registeredRoots.add(real);
    return abs;
  } catch {
    return null;
  }
}

/**
 * 向上查找最近一个已存在的祖先目录，用于校验新建/未落盘目标的软链接逃逸风险。
 */
function findNearestExistingAncestor(absPath) {
  let current = dirname(absPath);
  while (true) {
    if (existsSync(current)) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * 校验目标路径位于指定工作区根目录内，防止目录穿越与软链接逃逸。
 *
 * - 目标已存在时：校验 realpathSync(absTarget) 位于 realRoot 内且非敏感路径。
 * - 目标尚不存在时：向上逐级查找最近已存在祖先目录，校验其 realpath 位于 realRoot 内且非敏感路径。
 * - 目标为悬空软链接时：直接拦截，避免写入穿透到工作区外。
 */
export function resolveInsideRoot(rootPath, targetPath, { registerRootFn } = {}) {
  if (!rootPath || !targetPath) return null;
  const reg = typeof registerRootFn === 'function' ? registerRootFn : registerRoot;
  const validRoot = reg(rootPath);
  if (!validRoot) return null;

  const absTarget = resolve(validRoot, targetPath);
  if (!isPathWithin(absTarget, validRoot)) {
    return null;
  }

  let realRoot;
  try {
    realRoot = realpathSync(validRoot);
  } catch {
    return null;
  }

  if (isSensitiveRoot(realRoot) || isSensitiveRoot(absTarget)) {
    return null;
  }

  if (existsSync(absTarget)) {
    try {
      const realTarget = realpathSync(absTarget);
      if (!isPathWithin(realTarget, realRoot)) {
        return null;
      }
      if (isSensitiveRoot(realTarget)) {
        return null;
      }
    } catch {
      return null;
    }
  } else {
    // 拦截悬空软链接（existsSync 为 false 但 lstatSync 可见）
    try {
      const lst = lstatSync(absTarget);
      if (lst.isSymbolicLink()) {
        return null;
      }
    } catch {
      // 目标确实不存在，继续校验最近已存在祖先目录
    }

    const ancestor = findNearestExistingAncestor(absTarget);
    if (!ancestor) {
      return null;
    }
    try {
      const realAncestor = realpathSync(ancestor);
      if (!isPathWithin(realAncestor, realRoot)) {
        return null;
      }
      if (isSensitiveRoot(realAncestor)) {
        return null;
      }
    } catch {
      return null;
    }
  }

  return { root: validRoot, target: absTarget };
}

/**
 * 检测缓冲区前 8 KB 是否包含 NUL 字节以判断二进制内容。
 */
export function looksBinary(buf) {
  if (!buf || buf.length === 0) return false;
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * 剥离缓冲区末尾不完整的多字节 UTF-8 序列，防止按字节截断产生 `\uFFFD` 乱码。
 */
function trimIncompleteUtf8Tail(buf) {
  const len = buf.length;
  if (len === 0) return buf;
  let contCount = 0;
  let i = len - 1;
  while (i >= 0 && contCount < 3 && (buf[i] & 0xc0) === 0x80) {
    contCount++;
    i--;
  }
  if (i < 0) return buf;
  const lead = buf[i];
  let expectedLen = 1;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;

  const actualLen = contCount + 1;
  if (actualLen < expectedLen) {
    return buf.subarray(0, i);
  }
  return buf;
}

/**
 * 安全读取文本预览内容：超过 maxBytes 时仅读取头部 truncatedBytes 字节并防止截断 UTF-8 半字符。
 */
export function readTextPreviewSafe(
  targetPath,
  { maxBytes = MAX_TEXT_BYTES, truncatedBytes = TRUNCATED_TEXT_BYTES } = {}
) {
  const st = statSync(targetPath);
  const size = st.size;

  if (size > maxBytes) {
    const toRead = Math.min(Math.max(0, truncatedBytes), size);
    const buf = Buffer.allocUnsafe(toRead);
    let fd;
    let totalRead = 0;
    try {
      fd = openSync(targetPath, 'r');
      while (totalRead < toRead) {
        const bytesRead = readSync(fd, buf, totalRead, toRead - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
    }

    const slice = buf.subarray(0, totalRead);
    if (looksBinary(slice)) {
      return { kind: 'binary', reason: '二进制文件不支持直接文本预览。' };
    }
    const cleanSlice = trimIncompleteUtf8Tail(slice);
    return {
      kind: 'text',
      content: cleanSlice.toString('utf-8'),
      truncated: true,
      size,
    };
  }

  const buf = readFileSync(targetPath);
  if (looksBinary(buf)) {
    return { kind: 'binary', reason: '二进制文件不支持直接文本预览。' };
  }
  return {
    kind: 'text',
    content: buf.toString('utf-8'),
    truncated: false,
    size,
  };
}

/**
 * 原子写入文本文件：先写入同目录唯一临时文件并恢复原权限，再 rename 替换。
 * 若目标为软链接，先校验其 realpath 位于 allowedRoot 内（如有传入）且非敏感路径。
 */
export function atomicWriteTextFile(targetPath, content, { allowedRoot } = {}) {
  let writeTarget = targetPath;
  let originalMode = null;

  let lst = null;
  try {
    lst = lstatSync(targetPath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw err;
    }
  }

  if (lst) {
    if (lst.isSymbolicLink()) {
      const realTarget = realpathSync(targetPath);
      if (allowedRoot) {
        const realRoot = realpathSync(allowedRoot);
        if (!isPathWithin(realTarget, realRoot)) {
          throw new Error('拒绝写入：软链接目标超出工作区范围');
        }
      }
      if (isSensitiveRoot(realTarget)) {
        throw new Error('拒绝写入：软链接指向敏感路径');
      }
      const targetStat = statSync(realTarget);
      if (!targetStat.isFile()) {
        throw new Error('拒绝写入：软链接目标不是常规文件');
      }
      originalMode = targetStat.mode & 0o7777;
      writeTarget = realTarget;
    } else {
      if (!lst.isFile()) {
        throw new Error('目标不是常规文件');
      }
      originalMode = lst.mode & 0o7777;
    }
  }

  const tmpPath = `${writeTarget}.${process.pid}.${Date.now()}_${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    writeFileSync(
      tmpPath,
      content,
      originalMode !== null ? { encoding: 'utf-8', mode: originalMode } : { encoding: 'utf-8' }
    );
    if (originalMode !== null) {
      // 显式 chmod 以抵消进程 umask 对原权限位的削减
      chmodSync(tmpPath, originalMode);
    }
    renameSync(tmpPath, writeTarget);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // 忽略清理失败，保留原始异常
    }
    throw err;
  }
}

function stripOuterQuotes(str) {
  if (str.length >= 2 && str.startsWith('"') && str.endsWith('"')) {
    return str.slice(1, -1);
  }
  return str;
}

/**
 * 解析 `git diff --numstat` 输出，兼容 `{old => new}`、`a => b`、引号路径与二进制 `-\t-`。
 */
export function parseNumstatOutput(stdout, map) {
  for (const line of (stdout || '').split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0].trim();
    const delRaw = parts[1].trim();
    let filePart = parts.slice(2).join('\t').trim();

    if (filePart.includes(' => ')) {
      if (!filePart.includes('" => "')) {
        filePart = stripOuterQuotes(filePart);
      }
      let expandedBrace = false;
      filePart = filePart.replace(/\{[^}]*?\s=>\s([^}]*?)\}/g, (_, rhs) => {
        expandedBrace = true;
        return rhs;
      });
      if (expandedBrace) {
        filePart = filePart.replace(/\/{2,}/g, '/');
      }
      if (filePart.includes(' => ')) {
        filePart = filePart.split(' => ').pop().trim();
      }
    }
    filePart = stripOuterQuotes(filePart);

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

/**
 * 为未跟踪的新文件构建标准 Unified Diff 字符串。
 */
export function buildUntrackedUnifiedDiff(
  relPath,
  targetPath,
  maxUntrackedBytes = MAX_UNTRACKED_DIFF_BYTES
) {
  if (!existsSync(targetPath)) return '';
  let st;
  try {
    st = statSync(targetPath);
  } catch {
    return '';
  }
  if (!st.isFile()) return '';
  if (st.size > maxUntrackedBytes) {
    const thresholdKb = Math.round(maxUntrackedBytes / 1024);
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,1 @@\n+ [新文件体积 ${Math.round(st.size / 1024)} KB，超过 ${thresholdKb} KB 阈值，已省略行级 Diff]\n`;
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

/**
 * 广度优先搜索工作区文件名/相对路径，自动跳过构建产物目录并可选过滤隐藏文件。
 */
export function searchWorkspace(
  root,
  query,
  showHidden = false,
  { maxVisited = 6000, maxResults = 150, skipDirs = SKIP_SEARCH_DIRS } = {}
) {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!q) return [];
  const results = [];
  const queue = [root];
  let visited = 0;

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
      if (name === '.DS_Store' || skipDirs.has(name)) continue;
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
        } catch {
          // 忽略无法获取 stat 的条目（如损坏软链接）
        }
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

/**
 * 校验 Git 分支名称：非空、不以 `-` 开头、不含空白或控制字符。
 */
export function isValidBranchName(targetBranch) {
  if (typeof targetBranch !== 'string' || !targetBranch) return false;
  if (targetBranch.startsWith('-')) return false;
  if (/[\s\x00-\x1f\x7f]/.test(targetBranch)) return false;
  return true;
}
