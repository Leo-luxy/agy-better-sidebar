#!/usr/bin/env python3
"""解析 Office 文档（.docx / .xlsx / .pptx）为结构化 JSON，供 Better Sidebar 预览使用。"""

import json
import os
import sys


def parse_docx(file_path: str) -> dict:
    """按原始文档顺序提取 Word 段落与表格。"""
    from docx import Document
    from docx.oxml.table import CT_Tbl
    from docx.oxml.text.paragraph import CT_P
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = Document(file_path)
    blocks = []
    max_blocks = 500
    truncated = False

    for child in doc.element.body.iterchildren():
        if len(blocks) >= max_blocks:
            truncated = True
            break
        if isinstance(child, CT_P):
            para = Paragraph(child, doc)
            text = para.text.strip()
            if not text:
                continue
            style_name = (para.style.name if para.style else "") or ""
            level = 0
            lower = style_name.lower()
            if "heading" in lower or "标题" in lower or lower == "title":
                for ch in style_name:
                    if ch.isdigit():
                        level = min(int(ch), 6)
                        break
                if level == 0:
                    level = 1
            blocks.append({"type": "paragraph", "level": level, "style": style_name, "text": text})
        elif isinstance(child, CT_Tbl):
            table = Table(child, doc)
            rows = []
            for r_idx, row in enumerate(table.rows):
                if r_idx >= 100:
                    break
                rows.append([cell.text.strip() for cell in row.cells[:30]])
            if rows:
                blocks.append({"type": "table", "rows": rows})

    return {"format": "docx", "blocks": blocks, "truncated": truncated}


def parse_xlsx(file_path: str) -> dict:
    """读取 Excel 工作簿的工作表名称与前 150 行数据。"""
    import openpyxl

    wb = openpyxl.load_workbook(file_path, read_only=True, data_only=True)
    sheets = []
    max_sheets = 12
    max_rows = 150
    max_cols = 40

    for idx, sheet_name in enumerate(wb.sheetnames):
        if idx >= max_sheets:
            break
        ws = wb[sheet_name]
        rows = []
        truncated = False
        for r_idx, row in enumerate(ws.iter_rows(values_only=True)):
            if r_idx >= max_rows:
                truncated = True
                break
            formatted = ["" if v is None else str(v) for v in row[:max_cols]]
            rows.append(formatted)
        # 裁掉末尾全空行，保证表格紧凑
        while rows and all(cell == "" for cell in rows[-1]):
            rows.pop()
        sheets.append({
            "name": sheet_name,
            "rows": rows,
            "maxRow": ws.max_row or len(rows),
            "maxCol": ws.max_column or (max((len(r) for r in rows), default=0)),
            "truncated": truncated,
        })

    wb.close()
    return {"format": "xlsx", "sheets": sheets, "totalSheets": len(wb.sheetnames)}


def parse_pptx(file_path: str) -> dict:
    """提取 PowerPoint 每页幻灯片的标题、文本、表格与备注。"""
    from pptx import Presentation

    prs = Presentation(file_path)
    slides = []
    max_slides = 100

    for idx, slide in enumerate(prs.slides, start=1):
        if idx > max_slides:
            break
        title_text = ""
        if slide.shapes.title and slide.shapes.title.has_text_frame:
            title_text = slide.shapes.title.text_frame.text.strip()

        texts = []
        tables = []
        for shape in slide.shapes:
            if shape == slide.shapes.title:
                continue
            if shape.has_text_frame:
                lines = [p.text.strip() for p in shape.text_frame.paragraphs if p.text.strip()]
                if lines:
                    texts.append("\n".join(lines))
            elif shape.has_table:
                rows = []
                for r_idx, row in enumerate(shape.table.rows):
                    if r_idx >= 50:
                        break
                    rows.append([cell.text.strip() for cell in row.cells[:20]])
                if rows:
                    tables.append(rows)

        notes = ""
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            notes = slide.notes_slide.notes_text_frame.text.strip()

        slides.append({
            "index": idx,
            "title": title_text,
            "texts": texts,
            "tables": tables,
            "notes": notes,
        })

    return {
        "format": "pptx",
        "slides": slides,
        "totalSlides": len(prs.slides),
        "truncated": len(prs.slides) > max_slides,
    }


def main() -> None:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "缺少文件路径参数"}, ensure_ascii=False))
        sys.exit(1)

    target = sys.argv[1]
    ext = os.path.splitext(target)[1].lower()
    try:
        if ext == ".docx":
            result = parse_docx(target)
        elif ext in (".xlsx", ".xlsm"):
            result = parse_xlsx(target)
        elif ext == ".pptx":
            result = parse_pptx(target)
        else:
            result = {"error": f"不支持的 Office 格式: {ext}"}
        print(json.dumps(result, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"error": f"解析失败: {exc}"}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
