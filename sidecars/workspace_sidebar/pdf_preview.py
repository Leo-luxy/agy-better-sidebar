#!/usr/bin/env python3
"""PDF 元数据读取、按页高清 PNG 渲染与文本提取脚本，供 Better Sidebar 预览使用。"""

import json
import os
import shutil
import subprocess
import sys


def clamp_dpi(raw_dpi: str | None) -> int:
    """将 DPI 参数钳位在 [72, 300] 区间，默认 150。"""
    if not raw_dpi:
        return 150
    try:
        val = int(float(raw_dpi))
    except ValueError:
        return 150
    return max(72, min(300, val))


def parse_page_num(raw_page: str | None) -> int:
    """解析 1-based 页码参数，无效时抛出 ValueError。"""
    if not raw_page:
        raise ValueError("缺少页码参数")
    page_num = int(raw_page)
    if page_num < 1:
        raise ValueError("页码必须大于等于 1")
    return page_num


def cmd_info(pdf_path: str) -> dict:
    """读取 PDF 总页数、文档元数据以及每一页的宽高尺寸（pt）。"""
    try:
        import fitz

        doc = fitz.open(pdf_path)
        try:
            if doc.needs_pass:
                return {"error": "该 PDF 已加密，请使用系统应用打开。"}
            meta = doc.metadata or {}
            pages = []
            for idx in range(len(doc)):
                rect = doc[idx].rect
                pages.append({
                    "page": idx + 1,
                    "width": round(float(rect.width), 1),
                    "height": round(float(rect.height), 1),
                })
            return {
                "pageCount": len(doc),
                "title": meta.get("title") or "",
                "author": meta.get("author") or "",
                "pages": pages,
            }
        finally:
            doc.close()
    except ImportError:
        from pypdf import PdfReader

        reader = PdfReader(pdf_path)
        if reader.is_encrypted:
            return {"error": "该 PDF 已加密，请使用系统应用打开。"}
        meta = reader.metadata or {}
        pages = []
        for idx, page in enumerate(reader.pages):
            box = page.mediabox
            pages.append({
                "page": idx + 1,
                "width": round(float(box.width), 1),
                "height": round(float(box.height), 1),
            })
        return {
            "pageCount": len(reader.pages),
            "title": str(meta.get("/Title") or ""),
            "author": str(meta.get("/Author") or ""),
            "pages": pages,
        }


def cmd_page(pdf_path: str, page_num: int, dpi: int) -> bytes:
    """将指定页渲染为白底高清 PNG 字节流。"""
    try:
        import fitz

        doc = fitz.open(pdf_path)
        try:
            if doc.needs_pass:
                raise RuntimeError("该 PDF 已加密，请使用系统应用打开。")
            total = len(doc)
            if page_num > total:
                raise ValueError(f"页码超出范围（共 {total} 页，请求第 {page_num} 页）")
            pix = doc[page_num - 1].get_pixmap(dpi=dpi, alpha=False)
            return pix.tobytes("png")
        finally:
            doc.close()
    except ImportError:
        pdftoppm_bin = shutil.which("pdftoppm")
        if not pdftoppm_bin:
            raise RuntimeError("未找到 PyMuPDF 或 pdftoppm，无法渲染 PDF 页面")
        proc = subprocess.run(
            [
                pdftoppm_bin,
                "-png",
                "-r",
                str(dpi),
                "-f",
                str(page_num),
                "-l",
                str(page_num),
                "-singlefile",
                pdf_path,
            ],
            capture_output=True,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout:
            err_msg = proc.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(err_msg or "pdftoppm 渲染失败")
        return proc.stdout


def cmd_text(pdf_path: str, page_num: int) -> dict:
    """提取指定页的纯文本内容。"""
    try:
        import fitz

        doc = fitz.open(pdf_path)
        try:
            if doc.needs_pass:
                return {"error": "该 PDF 已加密，请使用系统应用打开。"}
            total = len(doc)
            if page_num > total:
                return {"error": f"页码超出范围（共 {total} 页，请求第 {page_num} 页）"}
            text = doc[page_num - 1].get_text("text") or ""
            return {"page": page_num, "text": text}
        finally:
            doc.close()
    except ImportError:
        from pypdf import PdfReader

        reader = PdfReader(pdf_path)
        if reader.is_encrypted:
            return {"error": "该 PDF 已加密，请使用系统应用打开。"}
        total = len(reader.pages)
        if page_num > total:
            return {"error": f"页码超出范围（共 {total} 页，请求第 {page_num} 页）"}
        text = reader.pages[page_num - 1].extract_text() or ""
        return {"page": page_num, "text": text}


def main() -> None:
    if len(sys.argv) < 3:
        print(json.dumps({"error": "用法: pdf_preview.py <info|page|text> <pdf_path> [page] [dpi]"}, ensure_ascii=False))
        sys.exit(1)

    action = sys.argv[1].strip().lower()
    pdf_path = sys.argv[2]

    if not os.path.isfile(pdf_path):
        msg = "PDF 文件不存在"
        if action == "page":
            sys.stderr.write(msg + "\n")
        else:
            print(json.dumps({"error": msg}, ensure_ascii=False))
        sys.exit(1)

    if action == "info":
        try:
            result = cmd_info(pdf_path)
            print(json.dumps(result, ensure_ascii=False))
            if "error" in result:
                sys.exit(1)
        except Exception as exc:
            print(json.dumps({"error": f"读取 PDF 信息失败: {exc}"}, ensure_ascii=False))
            sys.exit(1)
        return

    if action == "page":
        try:
            page_num = parse_page_num(sys.argv[3] if len(sys.argv) > 3 else None)
            dpi = clamp_dpi(sys.argv[4] if len(sys.argv) > 4 else None)
            png_bytes = cmd_page(pdf_path, page_num, dpi)
            sys.stdout.buffer.write(png_bytes)
            sys.stdout.buffer.flush()
        except Exception as exc:
            sys.stderr.write(f"渲染 PDF 第 {sys.argv[3] if len(sys.argv) > 3 else '?'} 页失败: {exc}\n")
            sys.exit(1)
        return

    if action == "text":
        try:
            page_num = parse_page_num(sys.argv[3] if len(sys.argv) > 3 else None)
            result = cmd_text(pdf_path, page_num)
            print(json.dumps(result, ensure_ascii=False))
            if "error" in result:
                sys.exit(1)
        except Exception as exc:
            print(json.dumps({"error": f"提取 PDF 文本失败: {exc}"}, ensure_ascii=False))
            sys.exit(1)
        return

    print(json.dumps({"error": f"未知 PDF 子命令: {action}"}, ensure_ascii=False))
    sys.exit(1)


if __name__ == "__main__":
    main()
