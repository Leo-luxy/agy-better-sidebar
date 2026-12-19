/**
 * Better Sidebar 核心纯逻辑模块单元测试
 *
 * 使用 Node 内置 test runner 与 assert/strict，所有文件系统操作均隔离在临时目录内。
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  MAX_TEXT_BYTES,
  TRUNCATED_TEXT_BYTES,
  atomicWriteTextFile,
  buildUntrackedUnifiedDiff,
  isSensitiveRoot,
  isValidBranchName,
  looksBinary,
  parseNumstatOutput,
  readTextPreviewSafe,
  resolveInsideRoot,
  searchWorkspace,
} from './core.mjs';

/** 创建隔离临时目录并在回调结束后彻底清理。 */
function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidebar-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 临时替换 HOME 环境变量以安全测试敏感目录规则（绝不触碰真实主目录）。 */
function withFakeHome(fakeHome, fn) {
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    return fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

describe('resolveInsideRoot 与路径安全校验', () => {
  it('1. 正常解析工作区内的已存在文件与待新建文件', () => {
    withTempDir((tmp) => {
      const root = join(tmp, 'workspace');
      mkdirSync(join(root, 'src'), { recursive: true });
      const existing = join(root, 'src', 'index.js');
      writeFileSync(existing, 'console.log(1);\n', 'utf-8');

      const resExisting = resolveInsideRoot(root, 'src/index.js');
      assert.ok(resExisting);
      assert.equal(resExisting.target, existing);

      const resNew = resolveInsideRoot(root, 'src/nested/new-file.txt');
      assert.ok(resNew);
      assert.equal(resNew.target, join(root, 'src', 'nested', 'new-file.txt'));
    });
  });

  it('2. 拦截 ../ 目录穿越与绝对路径越权访问', () => {
    withTempDir((tmp) => {
      const root = join(tmp, 'workspace');
      const outside = join(tmp, 'secret.txt');
      mkdirSync(root, { recursive: true });
      writeFileSync(outside, 'secret', 'utf-8');

      assert.equal(resolveInsideRoot(root, '../secret.txt'), null);
      assert.equal(resolveInsideRoot(root, 'a/b/../../../secret.txt'), null);
      assert.equal(resolveInsideRoot(root, outside), null);
    });
  });

  it('3. 拦截软链接父目录写入逃逸与悬空软链接逃逸', () => {
    withTempDir((tmp) => {
      const root = join(tmp, 'workspace');
      const outsideDir = join(tmp, 'outside');
      mkdirSync(root, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      // 工作区内软链接目录指向工作区外部
      const escapeLinkDir = join(root, 'escape_dir');
      symlinkSync(outsideDir, escapeLinkDir);

      // 目标文件与多层子目录均尚不存在，必须通过祖先 realpath 校验拦截
      assert.equal(resolveInsideRoot(root, 'escape_dir/pwned.txt'), null);
      assert.equal(resolveInsideRoot(root, 'escape_dir/deep/nested/pwned.txt'), null);

      // 悬空软链接指向工作区外不存在的文件
      const danglingLink = join(root, 'dangling.txt');
      symlinkSync(join(outsideDir, 'not-exist.txt'), danglingLink);
      assert.equal(resolveInsideRoot(root, 'dangling.txt'), null);
    });
  });

  it('4. 拦截全部敏感目录/凭据文件及指向敏感目录的软链接', () => {
    withTempDir((tmp) => {
      const fakeHome = join(tmp, 'fake-home');
      const sensitiveEntries = [
        '.ssh',
        '.gnupg',
        '.aws',
        '.kube',
        '.config/gcloud',
        '.docker',
        '.npmrc',
        '.netrc',
        '.pypirc',
      ];
      mkdirSync(fakeHome, { recursive: true });
      for (const rel of sensitiveEntries) {
        const full = join(fakeHome, rel);
        if (rel.endsWith('rc')) {
          writeFileSync(full, 'token=secret\n', 'utf-8');
        } else {
          mkdirSync(full, { recursive: true });
        }
      }

      const aliasToSsh = join(tmp, 'alias-ssh');
      symlinkSync(join(fakeHome, '.ssh'), aliasToSsh);

      withFakeHome(fakeHome, () => {
        for (const rel of sensitiveEntries) {
          const full = join(fakeHome, rel);
          assert.equal(isSensitiveRoot(full), true, `应拦截敏感路径: ${rel}`);
          if (!rel.endsWith('rc')) {
            assert.equal(isSensitiveRoot(join(full, 'child.txt')), true, `应拦截敏感子路径: ${rel}/child.txt`);
          }
        }
        assert.equal(isSensitiveRoot(aliasToSsh), true, '应拦截指向敏感目录的软链接');
        assert.equal(isSensitiveRoot(join(fakeHome, 'projects', 'demo')), false);
      });
    });
  });
});

describe('readTextPreviewSafe 与二进制检测', () => {
  it('5. 超过 2MB 的中文大文件仅读取头部 200KB 且截断边界零 \\uFFFD 乱码', () => {
    withTempDir((tmp) => {
      const filePath = join(tmp, 'large-zh.txt');
      // 3 字节中文字符“中”重复生成约 2.1 MB，确保 200 KB（204800 % 3 === 2）精准落在多字节字符中间
      const unit = '中';
      assert.equal(Buffer.byteLength(unit, 'utf-8'), 3);
      assert.equal(TRUNCATED_TEXT_BYTES % 3, 2);

      const repeatCount = Math.ceil((MAX_TEXT_BYTES + 128 * 1024) / 3);
      const largeContent = unit.repeat(repeatCount);
      writeFileSync(filePath, largeContent, 'utf-8');

      const preview = readTextPreviewSafe(filePath);
      assert.equal(preview.kind, 'text');
      assert.equal(preview.truncated, true);
      assert.equal(preview.size, Buffer.byteLength(largeContent, 'utf-8'));
      assert.ok(preview.size > MAX_TEXT_BYTES);
      assert.equal(preview.content.includes('\uFFFD'), false, '截断末尾不应出现 UTF-8 替换字符');
      assert.equal(preview.content.length, Math.floor(TRUNCATED_TEXT_BYTES / 3));
      assert.equal(Buffer.byteLength(preview.content, 'utf-8'), TRUNCATED_TEXT_BYTES - 2);
    });
  });

  it('6. 准确识别包含 NUL 字节的二进制内容（含大小文件）', () => {
    assert.equal(looksBinary(Buffer.from('hello 世界\n', 'utf-8')), false);
    assert.equal(looksBinary(Buffer.from([0x41, 0x00, 0x42])), true);
    assert.equal(looksBinary(Buffer.alloc(0)), false);

    withTempDir((tmp) => {
      const smallBin = join(tmp, 'small.bin');
      writeFileSync(smallBin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      const resSmall = readTextPreviewSafe(smallBin);
      assert.equal(resSmall.kind, 'binary');
      assert.equal(resSmall.reason, '二进制文件不支持直接文本预览。');

      const bigBin = join(tmp, 'big.bin');
      const header = Buffer.from([0x01, 0x02, 0x00, 0x03]);
      writeFileSync(bigBin, Buffer.concat([header, Buffer.alloc(1024, 0x61)]));
      const resBig = readTextPreviewSafe(bigBin, { maxBytes: 128, truncatedBytes: 64 });
      assert.equal(resBig.kind, 'binary');
    });
  });
});

describe('atomicWriteTextFile 原子写入与软链接防护', () => {
  it('7. 原子保存更新文件内容、不残留临时文件并保留原始权限 mode', () => {
    withTempDir((tmp) => {
      const filePath = join(tmp, 'script.sh');
      writeFileSync(filePath, '#!/bin/sh\necho old\n', 'utf-8');
      chmodSync(filePath, 0o755);

      atomicWriteTextFile(filePath, '#!/bin/sh\necho new\n', { allowedRoot: tmp });

      assert.equal(readFileSync(filePath, 'utf-8'), '#!/bin/sh\necho new\n');
      assert.equal(statSync(filePath).mode & 0o777, 0o755);
      const entries = readdirSync(tmp);
      assert.deepEqual(entries, ['script.sh']);

      // 校验组写权限 0o664 在常见 umask 0o022 下同样被完整保留
      const configPath = join(tmp, 'shared.cfg');
      writeFileSync(configPath, 'a=1\n', 'utf-8');
      chmodSync(configPath, 0o664);
      atomicWriteTextFile(configPath, 'a=2\n', { allowedRoot: tmp });
      assert.equal(statSync(configPath).mode & 0o777, 0o664);
    });
  });

  it('8. 拦截指向工作区外的软链接写入逃逸，并放行工作区内合法软链接', () => {
    withTempDir((tmp) => {
      const root = join(tmp, 'workspace');
      const outside = join(tmp, 'outside');
      mkdirSync(root, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const outsideTarget = join(outside, 'target.txt');
      writeFileSync(outsideTarget, 'ORIGINAL', 'utf-8');
      const escapeLink = join(root, 'escape.txt');
      symlinkSync(outsideTarget, escapeLink);

      assert.throws(() => {
        atomicWriteTextFile(escapeLink, 'HACKED', { allowedRoot: root });
      }, /超出工作区范围/);
      assert.equal(readFileSync(outsideTarget, 'utf-8'), 'ORIGINAL');
      assert.deepEqual(readdirSync(root), ['escape.txt']);

      // 工作区内合法软链接应可正常原子更新并保留软链接自身
      const insideReal = join(root, 'real.txt');
      writeFileSync(insideReal, 'old', 'utf-8');
      const insideLink = join(root, 'link.txt');
      symlinkSync(insideReal, insideLink);
      atomicWriteTextFile(insideLink, 'updated', { allowedRoot: root });
      assert.equal(readFileSync(insideReal, 'utf-8'), 'updated');
      assert.equal(lstatSync(insideLink).isSymbolicLink(), true);
    });
  });
});

describe('Git numstat 解析与未跟踪 Diff 构建', () => {
  it('9. parseNumstatOutput 正确处理 {old => new}、a => b、引号路径与二进制 -\\t-', () => {
    const map = new Map();
    const stdout = [
      '10\t2\tsrc/{old => new}/index.js',
      '3\t1\tsrc/{legacy => }/util.js',
      '4\t0\told_name.txt => new_name.txt',
      '5\t5\t"docs/带空格 路径.md"',
      '-\t-\tassets/logo.png',
      '2\t3\tsrc/new/index.js',
      '1\t0\t"old file.txt" => "new file.txt"',
    ].join('\n');

    parseNumstatOutput(stdout, map);

    assert.deepEqual(map.get('src/new/index.js'), { additions: 12, deletions: 5, isBinary: false });
    assert.deepEqual(map.get('src/util.js'), { additions: 3, deletions: 1, isBinary: false });
    assert.deepEqual(map.get('new_name.txt'), { additions: 4, deletions: 0, isBinary: false });
    assert.deepEqual(map.get('docs/带空格 路径.md'), { additions: 5, deletions: 5, isBinary: false });
    assert.deepEqual(map.get('assets/logo.png'), { additions: 0, deletions: 0, isBinary: true });
    assert.deepEqual(map.get('new file.txt'), { additions: 1, deletions: 0, isBinary: false });
  });

  it('10. buildUntrackedUnifiedDiff 覆盖文本、空文件、二进制与超阈值省略', () => {
    withTempDir((tmp) => {
      const textFile = join(tmp, 'hello.txt');
      writeFileSync(textFile, 'line1\nline2\n', 'utf-8');
      const textDiff = buildUntrackedUnifiedDiff('hello.txt', textFile);
      assert.ok(textDiff.includes('diff --git a/hello.txt b/hello.txt'));
      assert.ok(textDiff.includes('@@ -0,0 +1,2 @@'));
      assert.ok(textDiff.includes('+line1\n+line2\n'));

      const emptyFile = join(tmp, 'empty.txt');
      writeFileSync(emptyFile, '', 'utf-8');
      const emptyDiff = buildUntrackedUnifiedDiff('empty.txt', emptyFile);
      assert.ok(emptyDiff.includes('+++ b/empty.txt'));
      assert.equal(emptyDiff.includes('@@'), false);

      const binFile = join(tmp, 'data.bin');
      writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02]));
      const binDiff = buildUntrackedUnifiedDiff('data.bin', binFile);
      assert.ok(binDiff.includes('Binary files /dev/null and b/data.bin differ'));

      const bigFile = join(tmp, 'big.txt');
      writeFileSync(bigFile, 'x'.repeat(2048), 'utf-8');
      const bigDiff = buildUntrackedUnifiedDiff('big.txt', bigFile, 1024);
      assert.ok(bigDiff.includes('超过 1 KB 阈值，已省略行级 Diff'));

      assert.equal(buildUntrackedUnifiedDiff('missing.txt', join(tmp, 'missing.txt')), '');
    });
  });
});

describe('searchWorkspace 与分支名校验', () => {
  it('11. searchWorkspace 自动跳过 node_modules 等目录并按 showHidden 过滤隐藏文件', () => {
    withTempDir((tmp) => {
      const root = realpathSync(tmp);
      mkdirSync(join(root, 'src'), { recursive: true });
      mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
      mkdirSync(join(root, '.hidden_dir'), { recursive: true });

      writeFileSync(join(root, 'src', 'target.js'), '', 'utf-8');
      writeFileSync(join(root, 'node_modules', 'pkg', 'target.js'), '', 'utf-8');
      writeFileSync(join(root, '.target_secret'), '', 'utf-8');
      writeFileSync(join(root, '.hidden_dir', 'target_inside.txt'), '', 'utf-8');

      const defaultResults = searchWorkspace(root, 'target', false);
      assert.deepEqual(
        defaultResults.map((item) => item.relPath),
        ['src/target.js']
      );

      const hiddenResults = searchWorkspace(root, 'target', true);
      const hiddenPaths = hiddenResults.map((item) => item.relPath).sort();
      assert.deepEqual(hiddenPaths, ['.hidden_dir/target_inside.txt', '.target_secret', 'src/target.js']);
      assert.equal(existsSync(join(root, 'node_modules', 'pkg', 'target.js')), true);
      assert.deepEqual(searchWorkspace(root, '   ', true), []);
    });
  });

  it('12. isValidBranchName 拦截空串、连字符参数注入、空白与控制字符', () => {
    assert.equal(isValidBranchName(''), false);
    assert.equal(isValidBranchName('   '), false);
    assert.equal(isValidBranchName(null), false);
    assert.equal(isValidBranchName(undefined), false);
    assert.equal(isValidBranchName('-b'), false);
    assert.equal(isValidBranchName('--orphan'), false);
    assert.equal(isValidBranchName('feature/my branch'), false);
    assert.equal(isValidBranchName('feature\tname'), false);
    assert.equal(isValidBranchName('feature\ncheckout'), false);
    assert.equal(isValidBranchName('feature\x00bad'), false);
    assert.equal(isValidBranchName('feature\x1fbad'), false);
    assert.equal(isValidBranchName('feature\x7fbad'), false);

    assert.equal(isValidBranchName('main'), true);
    assert.equal(isValidBranchName('feature/ui-polish_v2.0'), true);
    assert.equal(isValidBranchName('release/2026-12'), true);
  });
});
