#!/usr/bin/env python3
"""Bounded, local document extraction. Stdout is one JSON result, never logs.

Source bytes arrive on stdin. This worker never extracts ZIP paths to disk,
evaluates spreadsheet formulas, downloads models, or follows document links.
"""

import argparse
import base64
import importlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import warnings
import zipfile


MAX_INPUT_BYTES = 25 * 1024 * 1024
MAX_TEXT_CHARACTERS = 250_000
MAX_PDF_PAGES = 80
MAX_PAGE_STRUCTURE_BLOCKS = 128
MAX_VISIBILITY_PATHS = 10_000
MAX_VISIBILITY_SPANS = 10_000
MAX_VISIBILITY_CHARACTERS = 250_000
MAX_VISIBILITY_COMPARISONS = 500_000
MAX_PAGE_RENDER_EDGE = 1600
MAX_PAGE_RENDER_BYTES = 2 * 1024 * 1024
# Leave time for the final OCR call and serialization before the outer watchdog.
PDF_OCR_START_BUDGET_SECONDS = 115
MAX_PDF_OCR_PIXELS = 350_000_000
MAX_IMAGE_PIXELS = 25_000_000
MAX_IMAGE_FRAMES = 20
MAX_TOTAL_IMAGE_PIXELS = 50_000_000
MAX_ZIP_BYTES = 100 * 1024 * 1024
MAX_ZIP_ENTRIES = 3_000
MAX_ZIP_ENTRY_BYTES = 40 * 1024 * 1024
MAX_ZIP_RATIO = 500
MAX_SHEETS = 30
MAX_ROWS = 10_000
MAX_COLUMNS = 256
MAX_CELLS = 100_000
MAX_SEGMENTS = 10_000
OCR_TIMEOUT_SECONDS = 20
OCR_OUTPUT_BYTES = 2 * 1024 * 1024


class ParseFailure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Extractor:
    def __init__(self, language):
        self.result = {
            "status": "ready", "segments": [], "warnings": [],
            "missing_processors": [],
        }
        self.language = language
        self.characters = 0
        self.incomplete = False
        self.ocr_checked = False
        self.tesseract = None

    def warn(self, code, message, incomplete=False):
        warning = {"code": code, "message": message}
        if warning not in self.result["warnings"]:
            self.result["warnings"].append(warning)
        self.incomplete = self.incomplete or incomplete

    def missing(self, processor, message):
        if processor not in self.result["missing_processors"]:
            self.result["missing_processors"].append(processor)
        self.warn("PROCESSOR_UNAVAILABLE", message, incomplete=True)

    def dependency(self, name, processor):
        try:
            return importlib.import_module(name)
        except ImportError:
            self.missing(processor, f"Install the Python dependency for {processor} from collection/agent/requirements.txt.")
            return None

    def add(self, segment_id, text, locator, method, structure=None):
        if not text or not text.strip():
            return
        self.characters += len(text)
        if self.characters > MAX_TEXT_CHARACTERS:
            raise ParseFailure("TEXT_LIMIT", f"Extracted text exceeds {MAX_TEXT_CHARACTERS} characters; split the source. No truncated result was accepted.")
        if len(self.result["segments"]) >= MAX_SEGMENTS:
            raise ParseFailure("SEGMENT_LIMIT", f"Source exceeds {MAX_SEGMENTS} text segments; split the source.")
        segment = {
            "id": segment_id, "text": text, "locator": locator, "method": method,
        }
        if structure is not None:
            segment["structure"] = structure
        self.result["segments"].append(segment)

    def finish(self):
        if not self.result["segments"]:
            self.warn("NO_TEXT", "No readable text was extracted from this source.", incomplete=True)
        if self.result["missing_processors"] and not self.result["segments"]:
            self.result["status"] = "needs_processor"
        elif self.incomplete:
            self.result["status"] = "partial"
        return self.result

    def check_ocr(self):
        if self.ocr_checked:
            return bool(self.tesseract)
        self.ocr_checked = True
        executable = shutil.which("tesseract")
        if not executable:
            self.missing("tesseract", "Tesseract OCR is unavailable; install Tesseract and the source languages.")
            return False
        try:
            output, _, code = bounded_process([executable, "--list-langs"], timeout=5, output_limit=64 * 1024)
        except ParseFailure as error:
            self.missing("tesseract", f"Tesseract language detection failed: {error}")
            return False
        if code != 0:
            self.missing("tesseract", "Tesseract could not list its installed OCR languages.")
            return False
        installed = set(output.decode("utf-8", errors="replace").splitlines()[1:])
        unavailable = [language for language in self.language.split("+") if language not in installed]
        if unavailable:
            for language in unavailable:
                self.missing(f"tesseract:{language}", f"The Tesseract OCR language '{language}' is not installed. Supply a text-based source or install that language.")
            return False
        self.tesseract = executable
        return True

    def ocr(self, image, location):
        if not self.check_ocr():
            return None
        check_pixels(image.width, image.height)
        with tempfile.TemporaryDirectory(prefix="buyersite-ocr-") as directory:
            image_path = os.path.join(directory, "source.png")
            image.convert("RGB").save(image_path, format="PNG")
            try:
                output, errors, code = bounded_process(
                    [self.tesseract, image_path, "stdout", "-l", self.language, "--psm", "3"],
                    timeout=OCR_TIMEOUT_SECONDS, output_limit=OCR_OUTPUT_BYTES,
                )
            except ParseFailure as error:
                self.warn(error.code, f"{location}: {error}", incomplete=True)
                return None
            if code != 0:
                detail = errors.decode("utf-8", errors="replace").strip()[:500]
                self.warn("OCR_FAILED", f"{location}: OCR failed.{(' ' + detail) if detail else ''}", incomplete=True)
                return None
            try:
                text = output.decode("utf-8", errors="strict")
            except UnicodeDecodeError:
                self.warn("OCR_INVALID_UTF8", f"{location}: OCR returned invalid UTF-8.", incomplete=True)
                return None
            if not text.strip():
                self.warn("OCR_NO_TEXT", f"{location}: OCR found no readable text; visual content may still be present.", incomplete=True)
            return text


def bounded_process(arguments, timeout, output_limit):
    """Bound time, stdout, and stderr without retaining unbounded pipe buffers."""
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        try:
            child = subprocess.Popen(arguments, stdin=subprocess.DEVNULL, stdout=output, stderr=errors, shell=False)
        except OSError as error:
            raise ParseFailure("PROCESSOR_START_FAILED", f"Could not start processor: {error}") from error
        deadline = time.monotonic() + timeout
        try:
            while True:
                if os.fstat(output.fileno()).st_size > output_limit or os.fstat(errors.fileno()).st_size > 64 * 1024:
                    raise ParseFailure("OCR_OUTPUT_LIMIT", "OCR output exceeded its byte limit.")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ParseFailure("OCR_TIMEOUT", f"OCR exceeded {timeout} seconds.")
                try:
                    code = child.wait(timeout=min(0.05, remaining))
                    break
                except subprocess.TimeoutExpired:
                    continue
            if os.fstat(output.fileno()).st_size > output_limit or os.fstat(errors.fileno()).st_size > 64 * 1024:
                raise ParseFailure("OCR_OUTPUT_LIMIT", "OCR output exceeded its byte limit.")
            output.seek(0)
            errors.seek(0)
            return output.read(output_limit), errors.read(64 * 1024), code
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


def check_pixels(width, height):
    if width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
        raise ParseFailure("IMAGE_PIXEL_LIMIT", f"Images must have between 1 and {MAX_IMAGE_PIXELS} pixels.")


def check_office_zip(data):
    """Inspect expansion before Office libraries parse any document XML."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = archive.infolist()
            if len(entries) > MAX_ZIP_ENTRIES:
                raise ParseFailure("ZIP_ENTRY_LIMIT", f"Office archive exceeds {MAX_ZIP_ENTRIES} entries.")
            if sum(entry.file_size for entry in entries) > MAX_ZIP_BYTES:
                raise ParseFailure("ZIP_EXPANSION_LIMIT", f"Expanded Office archive exceeds {MAX_ZIP_BYTES} bytes.")
            names = set()
            for entry in entries:
                if entry.filename in names:
                    raise ParseFailure("ZIP_DUPLICATE_ENTRY", "Office archive contains duplicate paths.")
                names.add(entry.filename)
                if entry.flag_bits & 1:
                    raise ParseFailure("ENCRYPTED_DOCUMENT", "Encrypted Office archives require an unencrypted copy.")
                if entry.file_size > MAX_ZIP_ENTRY_BYTES or entry.file_size > max(entry.compress_size, 1024) * MAX_ZIP_RATIO:
                    raise ParseFailure("ZIP_EXPANSION_LIMIT", "An Office archive entry exceeds the expansion or compression-ratio limit.")
                if entry.filename.lower().endswith((".xml", ".rels")):
                    # Check declarations even when defusedxml is not installed.
                    # Reject UTF-16/32 XML as well, so NUL bytes cannot hide a DTD.
                    with archive.open(entry) as xml:
                        tail = b""
                        while block := xml.read(64 * 1024):
                            probe = (tail + block).upper()
                            if b"<!DOCTYPE" in probe or b"<!ENTITY" in probe or b"\x00" in probe:
                                raise ParseFailure("UNSAFE_XML", "Office XML contains an unsupported DTD, entity declaration, or non-UTF-8 encoding.")
                            tail = probe[-16:]
            return names
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError) as error:
        raise ParseFailure("INVALID_OFFICE_ARCHIVE", f"The Office document is not a readable ZIP package: {error}") from error


def rect_contains(outer, inner):
    return outer[0] <= inner[0] and outer[1] <= inner[1] and outer[2] >= inner[2] and outer[3] >= inner[3]


def rect_overlaps(left, right):
    return left[0] < right[2] and left[2] > right[0] and left[1] < right[3] and left[3] > right[1]


def visible_pdf_text(page, extractor, page_number):
    """Remove only characters proven covered by a later opaque plain rectangle.

    PDF text extraction includes painted-over template text. Drawing sequence
    numbers establish paint order; a path bounding box alone does not establish
    coverage. Extended drawing levels keep clips and transparency groups in
    scope. Complex paths, masks, images and partial glyph coverage are never
    treated as opaque rectangles. Their overlaps require source review.

    Character origins link texttrace paint order to rawdict reading order. A
    duplicate origin with both visible and hidden text is deliberately retained.
    This is a bounded safeguard, not a general PDF visibility renderer.
    """
    text = page.get_text("text", sort=True)
    blocks = page.get_text("blocks", sort=True)
    visibility = {"method": "opaque_rectangle_paint_order", "status": "checked",
                  "filtered_characters": 0, "uncertain_overlaps": 0}
    if not text.strip():
        return text, blocks, visibility
    try:
        paths = page.get_cdrawings(extended=True)
        traces = page.get_texttrace()
        if len(paths) > MAX_VISIBILITY_PATHS or len(traces) > MAX_VISIBILITY_SPANS:
            raise ValueError("Visibility inspection exceeds its path or text span budget.")
        if sum(len(span["chars"]) for span in traces) > MAX_VISIBILITY_CHARACTERS:
            raise ValueError("Visibility inspection exceeds its character budget.")
        covers = []
        uncertain = []
        hierarchy = []
        for path in paths:
            level = path["level"]
            hierarchy = [entry for entry in hierarchy if entry["level"] < level]
            if path["type"] in ("clip", "group"):
                hierarchy.append(path)
                continue
            if "f" not in path["type"] or path.get("fill") is None:
                continue
            items = path.get("items", [])
            safe = (len(items) == 1 and items[0][0] == "re"
                    and path.get("fill_opacity") == 1.0 and not path.get("layer")
                    and all(entry["type"] == "group" and entry.get("opacity") == 1.0
                            and entry.get("blendmode") == "Normal" and not entry.get("knockout")
                            and not entry.get("layer") for entry in hierarchy))
            record = (path["seqno"], tuple(items[0][1] if safe else path["rect"]))
            (covers if safe else uncertain).append(record)
        # Images may have transparent regions; only flag an overlap, never infer
        # that an image's bounding box paints every enclosed pixel.
        for seqno, entry in enumerate(page.get_bboxlog()):
            if entry[0] in ("fill-image", "fill-shade"):
                uncertain.append((seqno, tuple(entry[1])))
        if (len(covers) + len(uncertain)) * len(traces) > MAX_VISIBILITY_COMPARISONS:
            raise ValueError("Visibility inspection exceeds its overlap budget.")
        by_origin = {}
        hidden_keys = set()
        comparisons = 0
        for span in traces:
            seqno, bbox = span["seqno"], span["bbox"]
            later_covers = [rect for order, rect in covers if order > seqno and rect_overlaps(rect, bbox)]
            if any(order > seqno and rect_overlaps(rect, bbox) for order, rect in uncertain):
                visibility["uncertain_overlaps"] += 1
            for codepoint, _, origin, char_bbox in span["chars"]:
                comparisons += len(later_covers)
                if comparisons > MAX_VISIBILITY_COMPARISONS:
                    raise ValueError("Visibility inspection exceeds its character overlap budget.")
                hidden = any(rect_contains(rect, char_bbox) for rect in later_covers)
                if not hidden and any(rect_overlaps(rect, char_bbox) for rect in later_covers):
                    visibility["uncertain_overlaps"] += 1
                key = (chr(codepoint), round(origin[0], 3), round(origin[1], 3))
                by_origin.setdefault(key, set()).add(hidden)
                if hidden:
                    hidden_keys.add(key)
        ambiguous = {key for key in hidden_keys if len(by_origin[key]) != 1}
        visibility["uncertain_overlaps"] += len(ambiguous)
        hidden_keys -= ambiguous
        if hidden_keys:
            # Preserve ligatures and spaces, without copying embedded images
            # into the raw character representation.
            raw = page.get_text("rawdict", sort=True, flags=3)
            filtered_blocks = []
            mapped_keys = set()
            for block in raw["blocks"]:
                if block.get("type") != 0:
                    continue
                lines = []
                kept_bounds = []
                for line in block["lines"]:
                    content = []
                    removed_run = False
                    for span in line["spans"]:
                        for char in span["chars"]:
                            origin = char["origin"]
                            key = (char["c"], round(origin[0], 3), round(origin[1], 3))
                            if key in hidden_keys:
                                mapped_keys.add(key)
                                visibility["filtered_characters"] += 1
                                removed_run = True
                                continue
                            # A deleted run must not join two previously
                            # separate words or model fragments into a new fact.
                            if removed_run and content and not content[-1].isspace() and not char["c"].isspace():
                                content.append(" ")
                            removed_run = False
                            content.append(char["c"])
                            kept_bounds.append(char["bbox"])
                    line_text = "".join(content).strip()
                    if line_text:
                        lines.append(line_text)
                if lines:
                    bounds = [min(box[0] for box in kept_bounds), min(box[1] for box in kept_bounds),
                              max(box[2] for box in kept_bounds), max(box[3] for box in kept_bounds)]
                    filtered_blocks.append((*bounds, "\n".join(lines) + "\n", len(filtered_blocks), 0))
            visibility["uncertain_overlaps"] += len(hidden_keys - mapped_keys)
            if visibility["filtered_characters"]:
                text = "\n".join(block[4] for block in filtered_blocks)
                blocks = filtered_blocks
                visibility["status"] = "filtered"
                extractor.warn("PAGE_TEXT_OCCLUDED", f"Page {page_number}: removed {visibility['filtered_characters']} text characters covered by later opaque rectangles; verify the visible original page.", incomplete=True)
        if visibility["uncertain_overlaps"]:
            visibility["status"] = "needs_review"
            extractor.warn("PAGE_TEXT_VISIBILITY_UNCERTAIN", f"Page {page_number}: {visibility['uncertain_overlaps']} text overlaps could not be resolved conservatively; retained text requires visible-page verification.", incomplete=True)
    except Exception:
        visibility["status"] = "unavailable"
        extractor.warn("PAGE_TEXT_VISIBILITY_UNAVAILABLE", f"Page {page_number}: paint-order visibility inspection was unavailable or exceeded its bound; embedded text requires visible-page verification.", incomplete=True)
    return text, blocks, visibility


def parse_pdf(data, extractor):
    fitz = extractor.dependency("fitz", "pymupdf")
    if fitz is None:
        return
    try:
        document = fitz.open(stream=data, filetype="pdf")
    except Exception as error:
        raise ParseFailure("INVALID_PDF", "The PDF cannot be opened.") from error
    with document:
        if document.needs_pass:
            raise ParseFailure("ENCRYPTED_DOCUMENT", "The PDF requires a password; supply an unencrypted copy.")
        if document.page_count > MAX_PDF_PAGES:
            raise ParseFailure("PDF_PAGE_LIMIT", f"PDF has {document.page_count} pages; the limit is {MAX_PDF_PAGES}. Split it before import.")
        image_module = None
        extractor.result["pages"] = []
        ocr_deadline = time.monotonic() + PDF_OCR_START_BUDGET_SECONDS
        ocr_pixels = 0
        for page_number, page in enumerate(document, start=1):
            locator = {"kind": "page", "page": page_number}
            try:
                text, blocks, visibility = visible_pdf_text(page, extractor, page_number)
            except Exception as error:
                extractor.warn("PDF_PAGE_FAILED", f"Page {page_number}: embedded text extraction failed ({type(error).__name__}).", incomplete=True)
                text = ""
                blocks = []
                visibility = {"method": "opaque_rectangle_paint_order", "status": "unavailable"}
            structure = {
                "kind": "page", "region_id": f"page:{page_number}", "page": page_number,
                "width_points": round(page.rect.width, 2), "height_points": round(page.rect.height, 2),
                "text_blocks": [],
                "text_visibility": visibility,
            }
            try:
                for block in blocks[:MAX_PAGE_STRUCTURE_BLOCKS]:
                    if len(block) >= 7 and block[6] == 0 and block[4].strip():
                        structure["text_blocks"].append({
                            "bbox": [round(value, 2) for value in block[:4]], "text": block[4],
                        })
                if len(blocks) > MAX_PAGE_STRUCTURE_BLOCKS:
                    extractor.warn("PAGE_STRUCTURE_LIMIT", f"Page {page_number}: only the first {MAX_PAGE_STRUCTURE_BLOCKS} layout blocks were retained; the full extracted page text is still present.")
                images = page.get_image_info()
                drawings = page.get_cdrawings()
                has_images = bool(images)
                has_drawings = bool(drawings)
                structure["image_regions"] = [{"bbox": [round(value, 2) for value in image["bbox"]]}
                                              for image in images[:MAX_PAGE_STRUCTURE_BLOCKS]]
                structure["drawing_regions"] = [{"bbox": [round(value, 2) for value in drawing["rect"]]}
                                                for drawing in drawings[:MAX_PAGE_STRUCTURE_BLOCKS] if "rect" in drawing]
                if len(images) > MAX_PAGE_STRUCTURE_BLOCKS or len(drawings) > MAX_PAGE_STRUCTURE_BLOCKS:
                    extractor.warn("PAGE_STRUCTURE_LIMIT", f"Page {page_number}: visual layout bounds were limited to {MAX_PAGE_STRUCTURE_BLOCKS} regions; full-page visual rendering remains available.")
            except Exception:
                has_images = True
                has_drawings = False
                extractor.warn("PDF_LAYOUT_UNAVAILABLE", f"Page {page_number}: layout inspection was incomplete; review the original page.", incomplete=True)
            page_info = {
                "page": page_number, "region_id": f"page:{page_number}", "text_segment_ids": [],
                "has_embedded_text": bool(text.strip()), "has_images": has_images,
                "has_vector_graphics": has_drawings,
                "needs_visual_review": has_images or has_drawings or not text.strip(),
                "visual_status": "not_requested",
                "text_visibility": visibility,
            }
            extractor.result["pages"].append(page_info)
            if text.strip():
                extractor.add(f"p{page_number}", text, locator, "embedded-text", structure)
                page_info["text_segment_ids"].append(f"p{page_number}")
                # An embedded text layer does not prove captions inside a raster
                # picture were read. Surface this limitation instead of claiming
                # the full visual page has been understood.
                if has_images:
                    extractor.warn("PDF_IMAGES_NOT_OCRD", f"Page {page_number}: embedded text was read; text inside separate images and visual meaning were not analyzed.", incomplete=True)
                continue
            if not extractor.check_ocr():
                extractor.warn("PDF_PAGE_NEEDS_OCR", f"Page {page_number}: no embedded text; OCR is required.", incomplete=True)
                continue
            if image_module is None:
                image_module = extractor.dependency("PIL.Image", "pillow")
            if image_module is None:
                continue
            # Render at 150 dpi. Reject pathological page sizes before allocating.
            scale = 150 / 72
            width = max(1, int(page.rect.width * scale) + 1)
            height = max(1, int(page.rect.height * scale) + 1)
            check_pixels(width, height)
            pixels = width * height
            if time.monotonic() >= ocr_deadline or ocr_pixels + pixels > MAX_PDF_OCR_PIXELS:
                extractor.warn("PDF_OCR_BUDGET", f"Page {page_number}: skipped OCR because the document budget was exhausted. Supply a smaller excerpt or a text-based copy.", incomplete=True)
                continue
            ocr_pixels += pixels
            try:
                bitmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csRGB, alpha=False)
                image = image_module.frombytes("RGB", (bitmap.width, bitmap.height), bitmap.samples)
                text = extractor.ocr(image, f"Page {page_number}")
            except ParseFailure:
                raise
            except Exception as error:
                extractor.warn("PDF_RENDER_FAILED", f"Page {page_number}: rendering failed ({type(error).__name__}).", incomplete=True)
                continue
            if text:
                extractor.add(f"p{page_number}", text, locator, "ocr", structure)
                if text.strip():
                    page_info["text_segment_ids"].append(f"p{page_number}")
                extractor.warn("OCR_UNVERIFIED", f"Page {page_number}: OCR output needs source verification for names, numbers, and tables.")


def render_pdf_page(data, extractor, page_number):
    """Return one bounded PNG; callers never persist its base64 in parsed evidence."""
    fitz = extractor.dependency("fitz", "pymupdf")
    if fitz is None:
        return
    try:
        document = fitz.open(stream=data, filetype="pdf")
    except Exception as error:
        raise ParseFailure("INVALID_PDF", "The PDF cannot be opened.") from error
    with document:
        if document.needs_pass:
            raise ParseFailure("ENCRYPTED_DOCUMENT", "The PDF requires an unencrypted copy.")
        if document.page_count > MAX_PDF_PAGES or not 1 <= page_number <= document.page_count:
            raise ParseFailure("PDF_PAGE_LIMIT", "The requested PDF page is outside the bounded document range.")
        page = document[page_number - 1]
        edge = max(page.rect.width, page.rect.height)
        if edge <= 0:
            raise ParseFailure("INVALID_PDF_PAGE", "The PDF page has no renderable dimensions.")
        scale = min(150 / 72, MAX_PAGE_RENDER_EDGE / edge)
        for _ in range(4):
            bitmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csRGB, alpha=False)
            data_png = bitmap.tobytes("png")
            if len(data_png) <= MAX_PAGE_RENDER_BYTES:
                extractor.result["render"] = {
                    "page": page_number, "media_type": "image/png", "width": bitmap.width,
                    "height": bitmap.height, "base64": base64.b64encode(data_png).decode("ascii"),
                }
                return
            scale *= 0.7
        raise ParseFailure("PDF_RENDER_LIMIT", "The rendered PDF page exceeds its image byte limit.")


def parse_docx(data, extractor):
    names = check_office_zip(data)
    if "word/document.xml" not in names:
        raise ParseFailure("INVALID_DOCX", "The package has no Word document body.")
    docx = extractor.dependency("docx", "python-docx")
    if docx is None:
        return
    try:
        document = docx.Document(io.BytesIO(data))
    except Exception as error:
        raise ParseFailure("INVALID_DOCX", "The DOCX cannot be opened.") from error
    namespace = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    line = 1
    paragraph = 0
    table = 0
    for block in document.element.body:
        if block.tag == namespace + "p":
            paragraph += 1
            paragraph_object = docx.text.paragraph.Paragraph(block, document)
            value = paragraph_object.text
            count = max(1, len(value.splitlines()))
            extractor.add(
                f"paragraph{paragraph}", value,
                {"kind": "lines", "start_line": line, "end_line": line + count - 1, "paragraph": paragraph},
                "embedded-text",
                {"kind": "paragraph", "region_id": f"paragraph:{paragraph}", "paragraph": paragraph,
                 "style": paragraph_object.style.name if paragraph_object.style else None},
            )
            line += count
        elif block.tag == namespace + "tbl":
            table += 1
            table_object = docx.table.Table(block, document)
            for row_number, row in enumerate(table_object.rows, start=1):
                # Merged cells can repeat the same underlying XML object.
                cells = []
                structured_cells = []
                seen = set()
                for column_number, cell in enumerate(row.cells, start=1):
                    if cell._tc not in seen:
                        cells.append(cell.text.replace("\n", " / "))
                        structured_cells.append({"column": column_number, "text": cell.text.replace("\n", " / ")})
                        seen.add(cell._tc)
                    if cell.tables:
                        extractor.warn("DOCX_NESTED_TABLE", f"Table {table}, row {row_number}: a nested table was not flattened; supply it as a spreadsheet or text.", incomplete=True)
                extractor.add(
                    f"table{table}-r{row_number}", "\t".join(cells),
                    {"kind": "lines", "start_line": line, "end_line": line, "table": table, "row": row_number},
                    "embedded-text",
                    {"kind": "table", "region_id": f"table:{table}", "table": table,
                     "row": row_number, "cells": structured_cells},
                )
                line += 1
        elif isinstance(block.tag, str) and block.tag != namespace + "sectPr":
            block_name = block.tag.rsplit("}", 1)[-1]
            extractor.warn("DOCX_UNSUPPORTED_BLOCK", f"Body block '{block_name}' was not interpreted; supply its contents as ordinary paragraphs, a spreadsheet, or text.", incomplete=True)
    extras = []
    if any(name.startswith("word/media/") for name in names):
        extras.append("embedded images")
    if any(name.startswith(("word/header", "word/footer")) for name in names):
        extras.append("headers/footers")
    if any(name in names for name in ["word/footnotes.xml", "word/endnotes.xml", "word/comments.xml"]):
        extras.append("notes/comments")
    xml = document.element.xml
    if "txbxContent" in xml or "<w:ins" in xml or "<w:del" in xml:
        extras.append("text boxes or tracked changes")
    if extras:
        extractor.warn("DOCX_EXTRA_CONTENT", "Body paragraphs and tables were read. Additional content was not interpreted: " + ", ".join(extras) + ".", incomplete=True)
    extractor.warn("DOCX_LINE_LOCATORS", "DOCX line locators refer to extraction order, not printed page layout; paragraph/table identifiers identify the original body elements.")


def cell_text(value):
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def parse_xlsx(data, extractor):
    names = check_office_zip(data)
    if "xl/workbook.xml" not in names:
        raise ParseFailure("INVALID_XLSX", "The package has no Excel workbook.")
    openpyxl = extractor.dependency("openpyxl", "openpyxl")
    if openpyxl is None:
        return
    try:
        document = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
        cached = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False)
    except Exception as error:
        raise ParseFailure("INVALID_XLSX", "The XLSX cannot be opened.") from error
    cells = 0
    try:
        if len(document.worksheets) > MAX_SHEETS:
            raise ParseFailure("SHEET_LIMIT", f"Workbook exceeds {MAX_SHEETS} sheets.")
        for sheet_number, sheet in enumerate(document.worksheets, start=1):
            if (sheet.max_row or 0) > MAX_ROWS or (sheet.max_column or 0) > MAX_COLUMNS:
                raise ParseFailure("SHEET_DIMENSION_LIMIT", f"Sheet '{sheet.title}' exceeds {MAX_ROWS} rows or {MAX_COLUMNS} columns; split the source.")
            if (sheet.max_row or 0) * (sheet.max_column or 0) + cells > MAX_CELLS:
                raise ParseFailure("CELL_LIMIT", f"Workbook exceeds the {MAX_CELLS}-cell processing limit.")
            values = cached[sheet.title].iter_rows()
            for row_number, row in enumerate(sheet.iter_rows(), start=1):
                cached_row = next(values, ())
                cells += len(row)
                if len(row) > MAX_COLUMNS:
                    raise ParseFailure("SHEET_DIMENSION_LIMIT", f"Sheet '{sheet.title}' exceeds {MAX_COLUMNS} columns; split the source.")
                if cells > MAX_CELLS or row_number > MAX_ROWS:
                    raise ParseFailure("CELL_LIMIT", f"Workbook exceeds {MAX_CELLS} cells or {MAX_ROWS} rows per sheet.")
                parts = []
                structured_cells = []
                for column_index, cell in enumerate(row):
                    if cell.value is None:
                        continue
                    value = cell.value
                    if cell.data_type == "f":
                        cached_value = cached_row[column_index].value if column_index < len(cached_row) else None
                        if cached_value is None:
                            value = "[formula result unavailable; formula=" + str(value) + "]"
                            extractor.warn("FORMULA_VALUE_MISSING", f"{sheet.title}!{cell.coordinate}: the formula has no cached result and was not evaluated.", incomplete=True)
                        else:
                            value = "[cached formula result=" + cell_text(cached_value) + "; formula=" + str(value) + "]"
                            extractor.warn("FORMULA_CACHE_UNVERIFIED", f"{sheet.title}!{cell.coordinate}: the saved formula result was used without recalculation; it may be stale.", incomplete=True)
                    parts.append(f"{cell.coordinate}: {cell_text(value)}")
                    structured_cells.append({"cell": cell.coordinate, "text": cell_text(value),
                                             "is_formula": cell.data_type == "f"})
                if parts:
                    extractor.add(
                        f"s{sheet_number}-r{row_number}", "\t".join(parts),
                        {"kind": "sheet", "sheet": sheet.title, "start_line": row_number, "end_line": row_number},
                        "embedded-text",
                        {"kind": "sheet", "region_id": f"sheet:{sheet_number}", "sheet": sheet.title,
                         "row": row_number, "cells": structured_cells},
                    )
            if sheet.sheet_state != "visible":
                extractor.warn("HIDDEN_SHEET_INCLUDED", f"Hidden sheet '{sheet.title}' was included with its original sheet name.")
        if any(name.startswith(("xl/media/", "xl/charts/", "xl/drawings/")) for name in names):
            extractor.warn("XLSX_VISUAL_CONTENT", "Cell values were read; embedded images, charts, and drawing text were not interpreted.", incomplete=True)
    finally:
        document.close()
        cached.close()


def parse_image(data, extractor):
    image_module = extractor.dependency("PIL.Image", "pillow")
    image_ops = extractor.dependency("PIL.ImageOps", "pillow")
    if image_module is None or image_ops is None:
        return
    image_module.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    total_pixels = 0
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", image_module.DecompressionBombWarning)
            with image_module.open(io.BytesIO(data)) as source:
                media_types = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp",
                               "GIF": "image/gif", "TIFF": "image/tiff", "BMP": "image/bmp"}
                if source.format in media_types:
                    extractor.result["media_type"] = media_types[source.format]
                frames = getattr(source, "n_frames", 1)
                if frames > MAX_IMAGE_FRAMES:
                    raise ParseFailure("IMAGE_FRAME_LIMIT", f"Image exceeds {MAX_IMAGE_FRAMES} frames; supply separate still images.")
                for frame in range(frames):
                    source.seek(frame)
                    check_pixels(source.width, source.height)
                    total_pixels += source.width * source.height
                    if total_pixels > MAX_TOTAL_IMAGE_PIXELS:
                        raise ParseFailure("IMAGE_PIXEL_LIMIT", f"Image frames exceed {MAX_TOTAL_IMAGE_PIXELS} total pixels.")
                    source.load()
                    oriented = image_ops.exif_transpose(source)
                    if oriented.mode in ("RGBA", "LA") or "transparency" in oriented.info:
                        rgba = oriented.convert("RGBA")
                        image = image_module.new("RGB", rgba.size, "white")
                        image.paste(rgba, mask=rgba.getchannel("A"))
                    else:
                        image = oriented.convert("RGB")
                    text = extractor.ocr(image, f"Image frame {frame + 1}")
                    locator = {"kind": "image"}
                    if frames > 1:
                        locator["frame"] = frame + 1
                    if text:
                        extractor.add(f"image{frame + 1}", text, locator, "ocr")
                        extractor.warn("OCR_UNVERIFIED", "OCR output needs source verification for names, numbers, and tables.")
    except (image_module.DecompressionBombError, image_module.DecompressionBombWarning) as error:
        raise ParseFailure("IMAGE_PIXEL_LIMIT", f"Image exceeds {MAX_IMAGE_PIXELS} pixels.") from error
    except ParseFailure:
        raise
    except Exception as error:
        raise ParseFailure("INVALID_IMAGE", f"The raster image could not be decoded ({type(error).__name__}).") from error


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--format", choices=["pdf", "pdf-page", "docx", "xlsx", "image", "diagnostics"], required=True)
    parser.add_argument("--ocr-language", default="eng")
    parser.add_argument("--page", type=int, default=1)
    arguments = parser.parse_args()
    if arguments.format == "diagnostics":
        return processor_diagnostics(arguments.ocr_language)
    data = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if not data:
        raise ParseFailure("EMPTY_ASSET", "The source file is empty.")
    if len(data) > MAX_INPUT_BYTES:
        raise ParseFailure("INPUT_TOO_LARGE", f"Input exceeds {MAX_INPUT_BYTES} bytes.")
    extractor = Extractor(arguments.ocr_language)
    if arguments.format == "pdf-page":
        render_pdf_page(data, extractor, arguments.page)
        return extractor.result
    {"pdf": parse_pdf, "docx": parse_docx, "xlsx": parse_xlsx, "image": parse_image}[arguments.format](data, extractor)
    return extractor.finish()


def processor_diagnostics(language):
    """Inspect installed dependencies; imports do not certify document accuracy."""
    checks = []
    for module, capability in [("fitz", "pdf"), ("docx", "docx"), ("openpyxl", "xlsx"), ("PIL.Image", "image")]:
        try:
            importlib.import_module(module)
            checks.append({"capability": capability, "configured": True, "reachable": True,
                           "capability_verified": False, "verification": "dependency_import"})
        except ImportError:
            checks.append({"capability": capability, "configured": False, "reachable": False,
                           "capability_verified": False, "verification": "not_installed"})
    executable = shutil.which("tesseract")
    installed = []
    reachable = False
    if executable:
        try:
            output, _, code = bounded_process([executable, "--list-langs"], timeout=5, output_limit=64 * 1024)
            reachable = code == 0
            if reachable:
                installed = sorted(set(output.decode("utf-8", errors="replace").splitlines()[1:]))[:100]
        except ParseFailure:
            pass
    missing_languages = [part for part in language.split("+") if part not in installed]
    checks.append({"capability": "ocr", "configured": bool(executable) and not missing_languages,
                   "reachable": reachable, "capability_verified": False, "verification": "language_inventory" if reachable else "unavailable",
                   "requested_languages": language.split("+"), "installed_languages": installed, "missing_languages": missing_languages})
    return {"checks": checks}


if __name__ == "__main__":
    try:
        response = main()
        exit_code = 0
    except ParseFailure as error:
        response = {"error": {"code": error.code, "message": str(error)}}
        exit_code = 1
    except Exception as error:
        response = {"error": {"code": "DOCUMENT_PARSE_FAILED", "message": f"Document extraction failed ({type(error).__name__}). Supply a readable copy."}}
        exit_code = 1
    sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")))
    sys.stdout.flush()
    sys.exit(exit_code)
