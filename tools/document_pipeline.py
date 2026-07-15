#!/usr/bin/env python3
from __future__ import annotations

import argparse
import contextlib
import html
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List

from bs4 import BeautifulSoup
from docx import Document
from lxml import etree
import fitz
from weasyprint import HTML

NS = {
    'hp': 'http://www.hancom.co.kr/hwpml/2011/paragraph',
    'hs': 'http://www.hancom.co.kr/hwpml/2011/section',
}


def clean_text(text: str) -> str:
    return (
        str(text)
        .replace('\r\n', '\n')
        .replace('\r', '\n')
        .replace('\xa0', ' ')
        .strip('\ufeff')
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description='Document extraction / render helper')
    sub = parser.add_subparsers(dest='cmd', required=True)

    p_extract = sub.add_parser('extract', help='Extract blocks from a document')
    p_extract.add_argument('input', help='Path to input document')

    p_pdf = sub.add_parser('render-pdf', help='Render HTML file to PDF using WeasyPrint')
    p_pdf.add_argument('--html', required=True, help='Path to HTML file')
    p_pdf.add_argument('--output', required=True, help='Path to PDF output')

    p_overlay = sub.add_parser('overlay-pdf', help='Replace PDF text while preserving the original page layout')
    p_overlay.add_argument('--source', required=True, help='Path to source PDF')
    p_overlay.add_argument('--json', required=True, help='Path to translated blocks JSON file')
    p_overlay.add_argument('--output', required=True, help='Path to translated PDF output')

    p_hwpx = sub.add_parser('build-hwpx', help='Build a basic editable HWPX from translated blocks')
    p_hwpx.add_argument('--json', required=True, help='Path to blocks JSON file')
    p_hwpx.add_argument('--template', required=True, help='Path to HWPX template')
    p_hwpx.add_argument('--output', required=True, help='Path to HWPX output')

    p_pdf_hwpx = sub.add_parser('pdf-to-hwpx', help='Build a layout-preserving image-backed HWPX from a translated PDF')
    p_pdf_hwpx.add_argument('--pdf', required=True, help='Path to translated PDF')
    p_pdf_hwpx.add_argument('--template', required=True, help='Path to base HWPX template')
    p_pdf_hwpx.add_argument('--output', required=True, help='Path to HWPX output')

    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if args.cmd == 'extract':
        data = extract_document(Path(args.input))
        print(json.dumps(data, ensure_ascii=False))
        return
    if args.cmd == 'render-pdf':
        render_pdf(Path(args.html), Path(args.output))
        print(json.dumps({'ok': True, 'output': str(Path(args.output))}, ensure_ascii=False))
        return
    if args.cmd == 'overlay-pdf':
        build_overlay_pdf(Path(args.source), Path(args.json), Path(args.output))
        print(json.dumps({'ok': True, 'output': str(Path(args.output))}, ensure_ascii=False))
        return
    if args.cmd == 'build-hwpx':
        build_hwpx(Path(args.json), Path(args.template), Path(args.output))
        print(json.dumps({'ok': True, 'output': str(Path(args.output))}, ensure_ascii=False))
        return
    if args.cmd == 'pdf-to-hwpx':
        build_image_hwpx_from_pdf(Path(args.pdf), Path(args.template), Path(args.output))
        print(json.dumps({'ok': True, 'output': str(Path(args.output))}, ensure_ascii=False))
        return


def extract_document(path: Path) -> Dict[str, Any]:
    ext = path.suffix.lower()
    if ext == '.pdf':
        return extract_pdf(path)
    if ext == '.hwpx':
        return extract_hwpx(path)
    if ext == '.hwp':
        return extract_hwp(path)
    if ext == '.docx':
        return extract_docx(path)
    if ext in {'.txt', '.md', '.csv'}:
        return extract_text_file(path)
    raise SystemExit(json.dumps({'ok': False, 'error': f'지원하지 않는 파일 형식: {ext}'} , ensure_ascii=False))


def extract_text_file(path: Path) -> Dict[str, Any]:
    text = path.read_text(encoding='utf-8-sig', errors='replace')
    lines = [line.rstrip() for line in text.splitlines()]
    blocks: List[Dict[str, Any]] = []
    for line in lines:
        if line.strip():
            blocks.append({'type': 'paragraph', 'text': line, 'source': 'text'})
        else:
            blocks.append({'type': 'blank', 'text': ''})
    return wrap_result(path, 'text', blocks)


def extract_docx(path: Path) -> Dict[str, Any]:
    doc = Document(str(path))
    blocks: List[Dict[str, Any]] = []

    for para in doc.paragraphs:
        text = clean_text(para.text)
        if text:
            blocks.append({'type': 'paragraph', 'text': text, 'source': 'docx'})
        else:
            blocks.append({'type': 'blank', 'text': ''})

    for table in doc.tables:
        rows = []
        for row in table.rows:
            rows.append([clean_text(cell.text) for cell in row.cells])
        if any(any(cell.strip() for cell in row) for row in rows):
            blocks.append({'type': 'table', 'rows': rows, 'source': 'docx'})

    return wrap_result(path, 'docx', blocks)


def extract_pdf(path: Path) -> Dict[str, Any]:
    doc = fitz.open(str(path))
    blocks: List[Dict[str, Any]] = []

    for page_index, page in enumerate(doc):
        page_items: List[Dict[str, Any]] = []
        try:
            page_dict = page.get_text('dict', flags=fitz.TEXTFLAGS_DICT)
        except Exception:
            page_dict = {'blocks': []}

        for text_block in page_dict.get('blocks', []):
            if text_block.get('type') != 0:
                continue
            for line in text_block.get('lines', []):
                spans = [span for span in line.get('spans', []) if str(span.get('text', '')).strip()]
                if not spans:
                    continue
                text = ''.join(str(span.get('text', '')) for span in spans)
                if not text.strip():
                    continue
                bbox = [float(v) for v in line.get('bbox', spans[0].get('bbox', (0, 0, 0, 0)))]
                first = spans[0]
                flags = int(first.get('flags', 0) or 0)
                page_items.append({
                    'type': 'paragraph',
                    'text': clean_text(text),
                    'page': page_index + 1,
                    'bbox': bbox,
                    'page_width': float(page.rect.width),
                    'page_height': float(page.rect.height),
                    'font_size': float(first.get('size', 11) or 11),
                    'font_name': str(first.get('font', '')),
                    'font_flags': flags,
                    'color': int(first.get('color', 0) or 0),
                    'order': [bbox[1], bbox[0]],
                    'source': 'pdf-line',
                })

        page_items = merge_pdf_line_items(page, sorted(page_items, key=lambda x: (x['order'][0], x['order'][1])))
        blocks.extend(page_items)
        if page_index < len(doc) - 1:
            blocks.append({'type': 'page_break'})

    return wrap_result(path, 'pdf', blocks)


def extract_hwpx(path: Path) -> Dict[str, Any]:
    blocks: List[Dict[str, Any]] = []
    with zipfile.ZipFile(path, 'r') as z:
        section_names = sorted(
            [n for n in z.namelist() if re.fullmatch(r'Contents/section\d+\.xml', n, re.I)],
            key=lambda n: int(re.search(r'(\d+)', n).group(1)) if re.search(r'(\d+)', n) else 0,
        )
        if not section_names:
            raise SystemExit(json.dumps({'ok': False, 'error': 'HWPX 내부에서 Contents/section*.xml을 찾지 못했습니다.'}, ensure_ascii=False))

        for section_name in section_names:
            xml = z.read(section_name).decode('utf-8', errors='replace')
            try:
                root = etree.fromstring(xml.encode('utf-8'))
            except Exception:
                blocks.extend(extract_hwpx_from_xml_text(xml))
                continue

            text_nodes = root.findall('.//{*}t')
            for text_index, node in enumerate(text_nodes):
                text = clean_text(node.text or '')
                if not text.strip():
                    continue
                blocks.append({
                    'type': 'paragraph',
                    'text': text,
                    'source': 'hwpx-run',
                    'section': section_name,
                    'text_index': text_index,
                })

    return wrap_result(path, 'hwpx', blocks)


def extract_hwpx_from_xml_text(xml: str) -> List[Dict[str, Any]]:
    blocks: List[Dict[str, Any]] = []
    for p in re.findall(r'<hp:p\b[\s\S]*?</hp:p>', xml):
        text = extract_hwpx_text_from_p_xml(p)
        blocks.append({'type': 'paragraph', 'text': text, 'source': 'hwpx'})
    return blocks


def extract_hwpx_text_from_p_xml(p_xml: str) -> str:
    normalized = p_xml.replace('<hp:lineBreak', '\n<hp:lineBreak').replace('<hp:tab', '\t<hp:tab')
    parts = []
    for match in re.finditer(r'<hp:t\b[^>]*>([\s\S]*?)</hp:t>', normalized):
        parts.append(xml_unescape(match.group(1)))
    return ''.join(parts)


def extract_hwpx_paragraph_text(p_el) -> str:
    parts: List[str] = []
    for node in p_el.iter():
        local = etree.QName(node).localname
        if local == 't' and node.text:
            parts.append(xml_unescape(node.text))
        elif local == 'lineBreak':
            parts.append('\n')
        elif local == 'tab':
            parts.append('\t')
    return ''.join(parts)


def extract_hwpx_table(tbl_el) -> List[List[str]]:
    rows: List[List[str]] = []
    for tr in tbl_el.iter():
        if etree.QName(tr).localname != 'tr':
            continue
        row: List[str] = []
        for tc in tr:
            if etree.QName(tc).localname != 'tc':
                continue
            text_parts = []
            for node in tc.iter():
                local = etree.QName(node).localname
                if local == 't' and node.text:
                    text_parts.append(xml_unescape(node.text))
                elif local == 'lineBreak':
                    text_parts.append('\n')
                elif local == 'tab':
                    text_parts.append('\t')
            row.append(clean_text(''.join(text_parts)))
        if row:
            rows.append(row)
    return rows


def extract_hwp(path: Path) -> Dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix='hwp_extract_') as tmp:
        html_path = Path(tmp) / 'doc.html'
        cmd = ['hwp5html', '--html', '--output', str(html_path), str(path)]
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            raise SystemExit(json.dumps({'ok': False, 'error': 'HWP를 HTML로 변환하지 못했습니다: ' + (result.stderr or result.stdout)}, ensure_ascii=False))
        html_text = html_path.read_text(encoding='utf-8', errors='replace')
        soup = BeautifulSoup(html_text, 'html.parser')

        blocks: List[Dict[str, Any]] = []
        body = soup.body or soup
        for child in body.children:
            if getattr(child, 'name', None) is None:
                continue
            name = child.name.lower()
            if name == 'p':
                text = clean_text(child.get_text('\n', strip=True))
                if text:
                    blocks.append({'type': 'paragraph', 'text': text, 'source': 'hwp'})
                else:
                    blocks.append({'type': 'blank', 'text': ''})
            elif name == 'table':
                rows = []
                for tr in child.find_all('tr'):
                    row = []
                    for cell in tr.find_all(['td', 'th']):
                        row.append(clean_text(cell.get_text('\n', strip=True)))
                    if row:
                        rows.append(row)
                if rows:
                    blocks.append({'type': 'table', 'rows': rows, 'source': 'hwp'})
            elif name in {'h1', 'h2', 'h3', 'h4', 'h5', 'h6'}:
                text = clean_text(child.get_text(' ', strip=True))
                if text:
                    blocks.append({'type': 'paragraph', 'text': text, 'style': name, 'source': 'hwp'})
            elif name == 'hr':
                blocks.append({'type': 'page_break'})

        if not blocks:
            # fallback to plain text
            txt_path = Path(tmp) / 'doc.txt'
            subprocess.run(['hwp5txt', '--output', str(txt_path), str(path)], capture_output=True, text=True)
            text = txt_path.read_text(encoding='utf-8', errors='replace')
            for line in text.splitlines():
                if line.strip():
                    blocks.append({'type': 'paragraph', 'text': line.strip(), 'source': 'hwp'})
                else:
                    blocks.append({'type': 'blank', 'text': ''})

        return wrap_result(path, 'hwp', blocks)


def wrap_result(path: Path, kind: str, blocks: List[Dict[str, Any]]) -> Dict[str, Any]:
    source_text = blocks_to_plain_text(blocks)
    return {
        'ok': True,
        'kind': kind,
        'filename': path.name,
        'blocks': blocks,
        'sourceText': source_text,
        'blockCount': len(blocks),
    }


def blocks_to_plain_text(blocks: List[Dict[str, Any]]) -> str:
    lines: List[str] = []
    for block in blocks:
        t = block.get('type')
        if t == 'paragraph':
            text = clean_text(block.get('text', ''))
            if text:
                lines.append(text)
            else:
                lines.append('')
        elif t == 'table':
            rows = block.get('rows') or []
            for row in rows:
                row_text = ' | '.join(clean_text(c) for c in row)
                lines.append(row_text)
        elif t == 'page_break':
            lines.append('\n--- PAGE BREAK ---\n')
        else:
            lines.append('')
    return '\n'.join(lines).strip('\n')


def blocks_to_html(blocks: List[Dict[str, Any]], title: str = '번역 결과') -> str:
    parts = [
        '<!doctype html>',
        '<html lang="ko">',
        '<head>',
        '<meta charset="utf-8">',
        f'<title>{escape_html(title)}</title>',
        '<style>',
        'body{font-family:"Malgun Gothic","Apple SD Gothic Neo",sans-serif;line-height:1.75;color:#111827;max-width:980px;margin:32px auto;padding:0 18px;background:#fff;}',
        '.doc{padding:24px 0;}',
        '.para{margin:0 0 14px;font-size:15.5px;white-space:pre-wrap;word-break:keep-all;}',
        '.blank{height:12px;}',
        '.tbl{width:100%;border-collapse:collapse;margin:10px 0 18px;font-size:14.5px;}',
        '.tbl th,.tbl td{border:1px solid #cbd5e1;padding:8px 10px;vertical-align:top;word-break:keep-all;}',
        '.tbl th{background:#eef2ff;}',
        '.page-break{page-break-after:always;height:1px;}',
        '</style>',
        '</head>',
        '<body><div class="doc">'
    ]
    for block in blocks:
        t = block.get('type')
        if t == 'paragraph':
            text = escape_html(clean_text(block.get('text', ''))).replace('\n', '<br>')
            if text:
                parts.append(f'<p class="para">{text}</p>')
            else:
                parts.append('<div class="blank"></div>')
        elif t == 'table':
            rows = block.get('rows') or []
            if rows:
                parts.append('<table class="tbl">')
                first = True
                for row in rows:
                    row_cells = []
                    for cell in row:
                        tag = 'th' if first else 'td'
                        cell_text = escape_html(clean_text(cell)).replace('\n', '<br>')
                        row_cells.append(f'<{tag}>{cell_text}</{tag}>')
                    cells = ''.join(row_cells)
                    parts.append(f'<tr>{cells}</tr>')
                    first = False
                parts.append('</table>')
        elif t == 'page_break':
            parts.append('<div class="page-break"></div>')
        else:
            parts.append('<div class="blank"></div>')
    parts.append('</div></body></html>')
    return ''.join(parts)


def render_pdf(html_path: Path, output_path: Path) -> None:
    html_text = html_path.read_text(encoding='utf-8', errors='replace')
    HTML(string=html_text, base_url=str(html_path.parent)).write_pdf(str(output_path))


PDF_FONT_FILES = {
    'serif': '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
    'serif-bold': '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf',
    'sans': '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    'sans-bold': '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
}


def build_overlay_pdf(source_path: Path, json_path: Path, output_path: Path) -> None:
    data = json.loads(json_path.read_text(encoding='utf-8'))
    blocks = data.get('blocks') if isinstance(data, dict) else data
    if not isinstance(blocks, list):
        raise SystemExit(json.dumps({'ok': False, 'error': 'blocks JSON 형식이 올바르지 않습니다.'}, ensure_ascii=False))

    doc = fitz.open(str(source_path))
    by_page: Dict[int, List[Dict[str, Any]]] = {}
    for block in blocks:
        if not isinstance(block, dict) or block.get('source') != 'pdf-line':
            continue
        bbox = block.get('bbox')
        if not isinstance(bbox, list) or len(bbox) != 4:
            continue
        page_no = int(block.get('page', 1) or 1) - 1
        if 0 <= page_no < len(doc):
            by_page.setdefault(page_no, []).append(block)

    for page_no, page_blocks in by_page.items():
        page = doc[page_no]
        placements = prepare_pdf_placements(page, page_blocks)

        for placement in placements:
            rect = placement['original']
            redact_rect = fitz.Rect(rect.x0 - 0.3, rect.y0 - 0.2, rect.x1 + 0.3, rect.y1 + 0.2)
            page.add_redact_annot(redact_rect, fill=False, cross_out=False)
        page.apply_redactions(
            images=fitz.PDF_REDACT_IMAGE_NONE,
            graphics=fitz.PDF_REDACT_LINE_ART_NONE,
            text=fitz.PDF_REDACT_TEXT_REMOVE,
        )

        registered_fonts: Dict[str, fitz.Font] = {}
        for placement in placements:
            insert_pdf_translation(page, placement, registered_fonts)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(output_path), garbage=4, deflate=True)
    doc.close()


def get_pdf_table_cells(page) -> List[fitz.Rect]:
    cells: List[fitz.Rect] = []
    seen = set()
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            finder = page.find_tables()
        for table in finder.tables:
            for row in table.rows:
                for cell in row.cells:
                    if not cell:
                        continue
                    rect = fitz.Rect(cell)
                    key = tuple(round(v, 2) for v in (rect.x0, rect.y0, rect.x1, rect.y1))
                    if key in seen:
                        continue
                    seen.add(key)
                    cells.append(rect)
        for rect in detect_pdf_graphic_rectangles(page):
            key = tuple(round(v, 2) for v in (rect.x0, rect.y0, rect.x1, rect.y1))
            if key in seen:
                continue
            seen.add(key)
            cells.append(rect)
    except Exception:
        return []
    return cells


def detect_pdf_graphic_rectangles(page) -> List[fitz.Rect]:
    horizontal = []
    vertical = []
    for drawing in page.get_drawings():
        for item in drawing.get('items', []):
            if not item or item[0] != 'l':
                continue
            p1, p2 = item[1], item[2]
            if abs(p1.y - p2.y) <= 0.5:
                horizontal.append((min(p1.x, p2.x), max(p1.x, p2.x), (p1.y + p2.y) / 2))
            elif abs(p1.x - p2.x) <= 0.5:
                vertical.append(((p1.x + p2.x) / 2, min(p1.y, p2.y), max(p1.y, p2.y)))

    rectangles: List[fitz.Rect] = []
    for i, top in enumerate(horizontal):
        for bottom in horizontal[i + 1:]:
            if abs(top[0] - bottom[0]) > 1.0 or abs(top[1] - bottom[1]) > 1.0:
                continue
            y0, y1 = sorted((top[2], bottom[2]))
            if y1 - y0 < 8:
                continue
            left_ok = any(abs(v[0] - top[0]) <= 1.0 and v[1] <= y0 + 1 and v[2] >= y1 - 1 for v in vertical)
            right_ok = any(abs(v[0] - top[1]) <= 1.0 and v[1] <= y0 + 1 and v[2] >= y1 - 1 for v in vertical)
            if left_ok and right_ok:
                rectangles.append(fitz.Rect(top[0], y0, top[1], y1))
    return rectangles


def choose_pdf_container(page, original: fitz.Rect, cells: List[fitz.Rect]) -> fitz.Rect:
    center = fitz.Point((original.x0 + original.x1) / 2, (original.y0 + original.y1) / 2)
    candidates = [cell for cell in cells if cell.contains(center) and cell.get_area() >= original.get_area() * 1.02]
    if candidates:
        return min(candidates, key=lambda rect: rect.get_area())
    margin = max(18.0, page.rect.width * 0.04)
    return fitz.Rect(margin, 0, page.rect.width - margin, page.rect.height)


def merge_pdf_line_items(page, items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    cells = get_pdf_table_cells(page)
    grouped: Dict[tuple, List[Dict[str, Any]]] = {}

    for item in items:
        current = dict(item)
        current_rect = fitz.Rect(current['bbox'])
        current_container = choose_pdf_container(page, current_rect, cells)
        current_key = tuple(round(v, 2) for v in (current_container.x0, current_container.y0, current_container.x1, current_container.y1))
        current['_container_key'] = current_key
        current['_container_width'] = current_container.width
        grouped.setdefault(current_key, []).append(current)

    merged: List[Dict[str, Any]] = []
    for group in grouped.values():
        group.sort(key=lambda item: (item['bbox'][1], item['bbox'][0]))
        local: List[Dict[str, Any]] = []
        for current in group:
            current_rect = fitz.Rect(current['bbox'])
            if local:
                previous = local[-1]
                previous_rect = fitz.Rect(previous['bbox'])
                font_size = max(float(previous.get('font_size', 11) or 11), float(current.get('font_size', 11) or 11))
                vertical_gap = current_rect.y0 - previous_rect.y1
                container_width = float(current.get('_container_width', page.rect.width))
                similar_indent = abs(current_rect.x0 - previous_rect.x0) <= max(20.0, container_width * 0.08)
                same_weight = bool(int(previous.get('font_flags', 0) or 0) & 16) == bool(int(current.get('font_flags', 0) or 0) & 16)
                separate_bullets = previous.get('text', '').lstrip().startswith('-') or current.get('text', '').lstrip().startswith('-')
                same_visual_line = abs(current_rect.y0 - previous_rect.y0) <= 1.5 and 0 <= current_rect.x0 - previous_rect.x1 <= max(font_size * 2.5, container_width * 0.15)
                vertical_follow = 0.5 <= vertical_gap <= font_size * 0.8

                if same_visual_line:
                    previous['text'] = previous.get('text', '').rstrip() + ' ' + current.get('text', '').lstrip()
                    previous['bbox'] = [
                        min(previous_rect.x0, current_rect.x0),
                        min(previous_rect.y0, current_rect.y0),
                        max(previous_rect.x1, current_rect.x1),
                        max(previous_rect.y1, current_rect.y1),
                    ]
                    previous['order'] = [previous['bbox'][1], previous['bbox'][0]]
                    continue

                if similar_indent and same_weight and vertical_follow and not separate_bullets:
                    previous['text'] = previous.get('text', '').rstrip() + '\n' + current.get('text', '').lstrip()
                    previous['bbox'] = [
                        min(previous_rect.x0, current_rect.x0),
                        min(previous_rect.y0, current_rect.y0),
                        max(previous_rect.x1, current_rect.x1),
                        max(previous_rect.y1, current_rect.y1),
                    ]
                    previous['order'] = [previous['bbox'][1], previous['bbox'][0]]
                    previous['line_count'] = int(previous.get('line_count', 1)) + 1
                    continue

            current['line_count'] = 1
            local.append(current)
        merged.extend(local)

    for item in merged:
        item.pop('_container_key', None)
        item.pop('_container_width', None)
    return sorted(merged, key=lambda item: (item['order'][0], item['order'][1]))


def prepare_pdf_placements(page, blocks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    cells = get_pdf_table_cells(page)
    placements: List[Dict[str, Any]] = []
    groups: Dict[tuple, List[Dict[str, Any]]] = {}

    for block in blocks:
        original = fitz.Rect(block['bbox'])
        container = choose_pdf_container(page, original, cells)
        key = tuple(round(v, 2) for v in (container.x0, container.y0, container.x1, container.y1))
        placement = {'block': block, 'original': original, 'container': container, 'container_key': key}
        placements.append(placement)
        groups.setdefault(key, []).append(placement)

    for group in groups.values():
        group.sort(key=lambda item: (item['original'].y0, item['original'].x0))
        for index, placement in enumerate(group):
            original = placement['original']
            container = placement['container']
            font_size = float(placement['block'].get('font_size', 11) or 11)
            next_y = group[index + 1]['original'].y0 - 0.5 if index + 1 < len(group) else container.y1 - 1

            left_gap = original.x0 - container.x0
            right_gap = container.x1 - original.x1
            edge_limit = max(5.0, container.width * 0.04)
            if left_gap <= edge_limit:
                align = fitz.TEXT_ALIGN_LEFT
            elif right_gap <= edge_limit:
                align = fitz.TEXT_ALIGN_RIGHT
            elif abs((original.x0 + original.x1) / 2 - (container.x0 + container.x1) / 2) <= max(6.0, container.width * 0.1):
                align = fitz.TEXT_ALIGN_CENTER
            else:
                align = fitz.TEXT_ALIGN_LEFT

            is_compact_cell = container.get_area() < page.rect.get_area() * 0.12 and len(group) == 1
            if is_compact_cell:
                target = fitz.Rect(container.x0 + 2, container.y0 + 1, container.x1 - 2, container.y1 - 1)
            else:
                x0 = container.x0 + 2 if align != fitz.TEXT_ALIGN_LEFT else max(container.x0 + 2, original.x0)
                x1 = container.x1 - 2
                max_y1 = original.y0 + max(original.height * 2.4, font_size * 2.0)
                y1 = min(container.y1 - 1, next_y, max_y1)
                if y1 <= original.y0 + font_size * 0.9:
                    y1 = min(container.y1 - 1, original.y0 + font_size * 1.4)
                target = fitz.Rect(x0, max(container.y0 + 0.5, original.y0 - 0.8), x1, y1)

            placement['target'] = target
            placement['align'] = align

    return placements


def pdf_font_key(block: Dict[str, Any]) -> str:
    original_name = str(block.get('font_name', '')).lower()
    flags = int(block.get('font_flags', 0) or 0)
    family = 'sans' if ('dotum' in original_name or 'sans' in original_name) else 'serif'
    is_bold = bool(flags & 16) or 'bold' in original_name
    return family + ('-bold' if is_bold else '')


def pdf_color(value: Any) -> tuple:
    try:
        color = int(value)
        return (((color >> 16) & 255) / 255.0, ((color >> 8) & 255) / 255.0, (color & 255) / 255.0)
    except Exception:
        return (0, 0, 0)


def insert_pdf_translation(page, placement: Dict[str, Any], registered_fonts: Dict[str, fitz.Font]) -> None:
    block = placement['block']
    text = re.sub(r'\s*\n\s*', ' ', clean_text(block.get('text', ''))).strip()
    if not text:
        return

    key = pdf_font_key(block)
    font_path = PDF_FONT_FILES[key]
    font_name = 'TR_' + key.replace('-', '_')
    if key not in registered_fonts:
        page.insert_font(fontname=font_name, fontfile=font_path)
        registered_fonts[key] = fitz.Font(fontfile=font_path)
    font = registered_fonts[key]

    rect = placement['target']
    original_size = float(block.get('font_size', 11) or 11)
    font_size = original_size

    while font_size >= 3.8:
        shape = page.new_shape()
        spare = shape.insert_textbox(
            rect,
            text,
            fontname=font_name,
            fontsize=font_size,
            lineheight=1.0,
            color=pdf_color(block.get('color', 0)),
            align=int(placement['align']),
        )
        if spare >= 0:
            shape.commit(overlay=True)
            return
        font_size *= 0.9

    page.insert_textbox(
        rect,
        text,
        fontname=font_name,
        fontsize=3.8,
        lineheight=0.95,
        color=pdf_color(block.get('color', 0)),
        align=int(placement['align']),
        overlay=True,
    )


def build_image_hwpx_from_pdf(pdf_path: Path, template_path: Path, output_path: Path) -> None:
    pdf = fitz.open(str(pdf_path))
    page_images: List[bytes] = []
    page_sizes: List[tuple] = []
    for page in pdf:
        pix = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
        page_images.append(pix.tobytes('png'))
        page_sizes.append((float(page.rect.width), float(page.rect.height)))
    pdf.close()
    if not page_images:
        raise SystemExit(json.dumps({'ok': False, 'error': 'PDF에 페이지가 없습니다.'}, ensure_ascii=False))

    with zipfile.ZipFile(template_path, 'r') as src:
        entries = {info.filename: (info, src.read(info.filename)) for info in src.infolist()}

    if 'Contents/section0.xml' not in entries or 'Contents/content.hpf' not in entries:
        raise SystemExit(json.dumps({'ok': False, 'error': 'HWPX 템플릿 구조가 올바르지 않습니다.'}, ensure_ascii=False))

    section_xml = entries['Contents/section0.xml'][1].decode('utf-8', errors='replace')
    hpf_xml = entries['Contents/content.hpf'][1].decode('utf-8', errors='replace')
    section_bytes = build_image_hwpx_section(section_xml, page_sizes).encode('utf-8')
    hpf_bytes = add_hwpx_image_manifest_items(hpf_xml, len(page_images)).encode('utf-8')

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output_path, 'w', compression=zipfile.ZIP_DEFLATED) as dst:
        for name, (info, data_bytes) in entries.items():
            if name == 'Contents/section0.xml':
                data_bytes = section_bytes
            elif name == 'Contents/content.hpf':
                data_bytes = hpf_bytes
            elif name == 'Preview/PrvText.txt':
                data_bytes = '원본 레이아웃 보존 번역본'.encode('utf-8')
            elif name == 'Preview/PrvImage.png':
                data_bytes = page_images[0]
            dst.writestr(info, data_bytes)
        for index, image_bytes in enumerate(page_images, start=1):
            dst.writestr(f'BinData/page{index}.png', image_bytes)


def add_hwpx_image_manifest_items(hpf_xml: str, page_count: int) -> str:
    root = etree.fromstring(hpf_xml.encode('utf-8'))
    manifest = next((node for node in root.iter() if etree.QName(node).localname == 'manifest'), None)
    if manifest is None:
        return hpf_xml
    opf_ns = root.nsmap.get('opf', 'http://www.idpf.org/2007/opf/')
    for index in range(1, page_count + 1):
        item = etree.Element(f'{{{opf_ns}}}item')
        item.set('id', f'page_image_{index}')
        item.set('href', f'BinData/page{index}.png')
        item.set('media-type', 'image/png')
        item.set('isEmbeded', '1')
        manifest.append(item)
    return etree.tostring(root, encoding='unicode', xml_declaration=False)


def build_image_hwpx_section(section_xml: str, page_sizes: List[tuple]) -> str:
    root = etree.fromstring(section_xml.encode('utf-8'))
    page_pr = next((node for node in root.iter() if etree.QName(node).localname == 'pagePr'), None)
    page_width = int(page_pr.get('width', '59528')) if page_pr is not None else 59528
    page_height = int(page_pr.get('height', '84186')) if page_pr is not None else 84186
    margin = next((node for node in page_pr if etree.QName(node).localname == 'margin'), None) if page_pr is not None else None
    margin_left = int(margin.get('left', '8504')) if margin is not None else 8504
    margin_right = int(margin.get('right', '8504')) if margin is not None else 8504
    margin_top = int(margin.get('top', '5668')) if margin is not None else 5668
    margin_bottom = int(margin.get('bottom', '4252')) if margin is not None else 4252
    printable_width = max(1000, page_width - margin_left - margin_right)
    printable_height = max(1000, page_height - margin_top - margin_bottom)

    if len(root):
        section_para = root[0]
        for child in list(section_para)[1:]:
            section_para.remove(child)
        for child in list(root)[1:]:
            root.remove(child)

    hp_ns = root.nsmap.get('hp', NS['hp'])
    hc_ns = root.nsmap.get('hc', 'http://www.hancom.co.kr/hwpml/2011/core')
    wrapper_ns = f'xmlns:hp="{hp_ns}" xmlns:hc="{hc_ns}"'
    for index, pdf_size in enumerate(page_sizes, start=1):
        page_break = '1' if index > 1 else '0'
        pdf_width = max(float(pdf_size[0]), 1.0)
        pdf_height = max(float(pdf_size[1]), 1.0)
        scale = min(printable_width / pdf_width, printable_height / pdf_height)
        image_width = max(1000, int(round(pdf_width * scale)))
        image_height = max(1000, int(round(pdf_height * scale)))
        pic_xml = f'''<hp:p {wrapper_ns} id="{700000000 + index}" paraPrIDRef="0" styleIDRef="0" pageBreak="{page_break}" columnBreak="0" merged="0"><hp:run charPrIDRef="0"><hp:pic id="{710000000 + index}" zOrder="0" numberingType="PICTURE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="{720000000 + index}" reverse="0"><hp:offset x="0" y="0"/><hp:orgSz width="{image_width}" height="{image_height}"/><hp:curSz width="{image_width}" height="{image_height}"/><hp:flip horizontal="0" vertical="0"/><hp:rotationInfo angle="0" centerX="0" centerY="0" rotateimage="1"/><hp:imgRect><hc:pt0 x="0" y="0"/><hc:pt1 x="{image_width}" y="0"/><hc:pt2 x="{image_width}" y="{image_height}"/><hc:pt3 x="0" y="{image_height}"/></hp:imgRect><hp:imgClip left="0" right="{image_width}" top="0" bottom="{image_height}"/><hp:inMargin left="0" right="0" top="0" bottom="0"/><hp:imgDim dimwidth="{image_width}" dimheight="{image_height}"/><hc:img binaryItemIDRef="page_image_{index}" bright="0" contrast="0" effect="REAL_PIC" alpha="0"/><hp:effects/><hp:sz width="{image_width}" widthRelTo="ABSOLUTE" height="{image_height}" heightRelTo="ABSOLUTE" protect="0"/><hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="PARA" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/><hp:outMargin left="0" right="0" top="0" bottom="0"/><hp:caption side="LEFT" fullSz="0" width="0" gap="0" lastWidth="{image_width}"/></hp:pic></hp:run></hp:p>'''
        wrapper = etree.fromstring(f'<root {wrapper_ns}>{pic_xml}</root>'.encode('utf-8'))
        root.append(wrapper[0])
    return etree.tostring(root, encoding='unicode')


def build_hwpx(json_path: Path, template_path: Path, output_path: Path) -> None:
    data = json.loads(json_path.read_text(encoding='utf-8'))
    blocks = data.get('blocks') if isinstance(data, dict) else data
    if not isinstance(blocks, list):
        raise SystemExit(json.dumps({'ok': False, 'error': 'blocks JSON 형식이 올바르지 않습니다.'}, ensure_ascii=False))

    has_original_hwpx_runs = any(
        isinstance(block, dict) and block.get('source') == 'hwpx-run'
        for block in blocks
    )
    if template_path.suffix.lower() == '.hwpx' and has_original_hwpx_runs:
        build_hwpx_preserve_template(template_path, blocks, output_path)
        return

    text_lines: List[str] = []
    for block in blocks:
        if not isinstance(block, dict):
            continue
        t = block.get('type')
        if t == 'paragraph':
            text = clean_text(block.get('text', ''))
            if text:
                text_lines.extend(text.splitlines())
            else:
                text_lines.append('')
        elif t == 'table':
            for row in block.get('rows') or []:
                row_text = ' | '.join(clean_text(c) for c in row)
                text_lines.append(row_text)
            text_lines.append('')
        elif t == 'page_break':
            text_lines.append('')
            text_lines.append('')

    while text_lines and not text_lines[-1].strip():
        text_lines.pop()

    if not text_lines:
        text_lines = ['']

    with zipfile.ZipFile(template_path, 'r') as src, zipfile.ZipFile(output_path, 'w', compression=zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            data_bytes = src.read(info.filename)
            if info.filename == 'Contents/section0.xml':
                data_bytes = build_hwpx_section_xml(data_bytes.decode('utf-8', errors='replace'), text_lines).encode('utf-8')
            elif info.filename == 'Preview/PrvText.txt':
                data_bytes = ('\n'.join(text_lines)).encode('utf-8')
            dst.writestr(info, data_bytes)


def build_hwpx_preserve_template(template_path: Path, blocks: List[Dict[str, Any]], output_path: Path) -> None:
    with zipfile.ZipFile(template_path, 'r') as src, zipfile.ZipFile(output_path, 'w', compression=zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            data_bytes = src.read(info.filename)
            if re.fullmatch(r'Contents/section\d+\.xml', info.filename, re.I):
                data_bytes = build_hwpx_section_xml_from_blocks(
                    data_bytes.decode('utf-8', errors='replace'),
                    blocks,
                    info.filename,
                ).encode('utf-8')
            elif info.filename == 'Preview/PrvText.txt':
                data_bytes = blocks_to_plain_text(blocks).encode('utf-8')
            dst.writestr(info, data_bytes)


def build_hwpx_section_xml_from_blocks(template_xml: str, blocks: List[Dict[str, Any]], section_name: str = '') -> str:
    try:
        root = etree.fromstring(template_xml.encode('utf-8'))
    except Exception:
        return template_xml

    run_blocks = [
        b for b in blocks
        if isinstance(b, dict)
        and b.get('source') == 'hwpx-run'
        and (not section_name or b.get('section') == section_name)
    ]
    if run_blocks:
        text_nodes = root.findall('.//{*}t')
        for block in run_blocks:
            try:
                text_index = int(block.get('text_index'))
            except Exception:
                continue
            if 0 <= text_index < len(text_nodes):
                text_nodes[text_index].text = clean_text(block.get('text', ''))
        return etree.tostring(root, encoding='unicode')

    table_blocks = [b for b in blocks if isinstance(b, dict) and b.get('type') == 'table']
    para_blocks = [b for b in blocks if isinstance(b, dict) and b.get('type') == 'paragraph']

    if table_blocks:
        tbl_nodes = root.findall('.//{*}tbl')
        if tbl_nodes:
            largest_tbl = max(tbl_nodes, key=lambda tbl: (len(tbl.findall('.//{*}tr')), sum(len(tr.findall('./{*}tc')) for tr in tbl.findall('.//{*}tr'))))
            set_hwpx_table_text(largest_tbl, table_blocks[0].get('rows') or [])

    if para_blocks:
        p_nodes = root.findall('.//{*}p')
        for p_el, block in zip(p_nodes, para_blocks):
            set_hwpx_paragraph_text(p_el, clean_text(block.get('text', '')))

    return etree.tostring(root, encoding='unicode')


def set_hwpx_paragraph_text(p_el, text: str) -> None:
    t_nodes = []
    for node in p_el.iter():
        if etree.QName(node).localname == 't':
            t_nodes.append(node)
    if not t_nodes:
        return
    t_nodes[0].text = clean_text(text)
    for node in t_nodes[1:]:
        node.text = ''


def set_hwpx_table_text(tbl_el, rows: List[List[str]]) -> None:
    tr_nodes = [node for node in tbl_el if etree.QName(node).localname == 'tr']
    for r_idx, tr in enumerate(tr_nodes):
        if r_idx >= len(rows):
            break
        row = rows[r_idx] if isinstance(rows[r_idx], list) else []
        tc_nodes = [node for node in tr if etree.QName(node).localname == 'tc']
        for c_idx, tc in enumerate(tc_nodes):
            if c_idx >= len(row):
                break
            set_hwpx_table_cell_text(tc, clean_text(row[c_idx]))


def set_hwpx_table_cell_text(tc_el, text: str) -> None:
    t_nodes = []
    for node in tc_el.iter():
        if etree.QName(node).localname == 't':
            t_nodes.append(node)
    if not t_nodes:
        return
    t_nodes[0].text = clean_text(text)
    for node in t_nodes[1:]:
        node.text = ''


def build_hwpx_section_xml(template_xml: str, lines: List[str]) -> str:
    try:
        root = etree.fromstring(template_xml.encode('utf-8'))
    except Exception:
        return template_xml

    hp_ns = root.nsmap.get('hp', NS['hp'])
    existing = list(root)
    section_para = existing[0] if existing else None
    if section_para is not None:
        for child in existing[1:]:
            root.remove(child)
    else:
        section_para = etree.SubElement(root, f'{{{hp_ns}}}p')
        section_para.set('id', '0')
        section_para.set('paraPrIDRef', '0')
        section_para.set('styleIDRef', '0')
        section_para.set('pageBreak', '0')
        section_para.set('columnBreak', '0')
        section_para.set('merged', '0')

    for index, text in enumerate(lines, start=1):
        p_el = etree.SubElement(root, f'{{{hp_ns}}}p')
        p_el.set('id', str(800000000 + index))
        p_el.set('paraPrIDRef', '0')
        p_el.set('styleIDRef', '0')
        p_el.set('pageBreak', '0')
        p_el.set('columnBreak', '0')
        p_el.set('merged', '0')
        run_el = etree.SubElement(p_el, f'{{{hp_ns}}}run')
        run_el.set('charPrIDRef', '0')
        t_el = etree.SubElement(run_el, f'{{{hp_ns}}}t')
        t_el.text = clean_text(text)

    return etree.tostring(root, encoding='unicode', xml_declaration=False)


def xml_escape(text: str) -> str:
    return (
        str(text)
        .replace('&', '&amp;')
        .replace('<', '&lt;')
        .replace('>', '&gt;')
        .replace('"', '&quot;')
        .replace("'", '&apos;')
    )


def xml_unescape(text: str) -> str:
    return (
        str(text)
        .replace('&lt;', '<')
        .replace('&gt;', '>')
        .replace('&quot;', '"')
        .replace('&apos;', "'")
        .replace('&amp;', '&')
    )


def escape_html(text: str) -> str:
    return html.escape(str(text), quote=True)


if __name__ == '__main__':
    main()
