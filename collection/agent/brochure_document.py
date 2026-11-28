"""Bounded, local PDF excerpt preparation. All file I/O uses inherited handles.

This is a private host tool, not an HTTP upload endpoint. It keeps the original
bytes and produces deterministic excerpts so a reopened manifest can be verified
against its original instead of merely trusting editable provenance metadata.
"""

import hashlib
import json
import math
import os
import re
import stat
import sys

MAX_ORIGINAL_BYTES = 128 * 1024 * 1024
MAX_PART_BYTES = 25 * 1024 * 1024
MAX_OUTPUT_BYTES = 512 * 1024 * 1024
MAX_PAGES = 1000
MAX_BATCH_PAGES = 20
MAX_MANIFEST_BYTES = 1024 * 1024
COPY_BYTES = 1024 * 1024
SNAPSHOT = "original.snapshot.pdf"
MANIFEST = "manifest.json"


class BrochureFailure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def fail(code, message):
    raise BrochureFailure(code, message)


def signature(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def regular(fd, limit):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        fail("INVALID_FILE", "Only regular files are accepted.")
    if info.st_size <= 0 or info.st_size > limit:
        fail("BROCHURE_SIZE_LIMIT", "The file is empty or exceeds its byte limit.")
    return info


def open_read(directory, name, limit):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except OSError:
        fail("INVALID_FILE", "A required regular file could not be opened safely.")
    try:
        regular(fd, limit)
    except BaseException:
        os.close(fd)
        raise
    return fd


def digest(fd, limit):
    before = regular(fd, limit)
    os.lseek(fd, 0, os.SEEK_SET)
    hasher = hashlib.sha256()
    count = 0
    while True:
        chunk = os.read(fd, COPY_BYTES)
        if not chunk:
            break
        count += len(chunk)
        if count > limit:
            fail("BROCHURE_SIZE_LIMIT", "The file exceeded its byte limit while reading.")
        hasher.update(chunk)
    if signature(before) != signature(os.fstat(fd)) or count != before.st_size:
        fail("SOURCE_CHANGED", "The file changed while it was being read.")
    return hasher.hexdigest(), count


def write_bytes(directory, name, data):
    fd = os.open(
        name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600, dir_fd=directory,
    )
    try:
        view = memoryview(data)
        while view:
            count = os.write(fd, view)
            if count <= 0:
                fail("WRITE_FAILED", "An excerpt could not be written completely.")
            view = view[count:]
        os.fsync(fd)
    finally:
        os.close(fd)


def snapshot(source, directory):
    before = regular(source, MAX_ORIGINAL_BYTES)
    os.lseek(source, 0, os.SEEK_SET)
    target = os.open(
        SNAPSHOT, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600, dir_fd=directory,
    )
    hasher = hashlib.sha256()
    count = 0
    try:
        while True:
            chunk = os.read(source, COPY_BYTES)
            if not chunk:
                break
            count += len(chunk)
            if count > MAX_ORIGINAL_BYTES:
                fail("BROCHURE_SIZE_LIMIT", "The original exceeded its byte limit while reading.")
            hasher.update(chunk)
            view = memoryview(chunk)
            while view:
                written = os.write(target, view)
                if written <= 0:
                    fail("WRITE_FAILED", "The original snapshot could not be written completely.")
                view = view[written:]
        os.fsync(target)
    finally:
        os.close(target)
    # A second streaming pass checks the opened original rather than its path.
    # The immutable snapshot is the exact version used for all excerpts.
    second_hash, second_size = digest(source, MAX_ORIGINAL_BYTES)
    if (signature(before) != signature(os.fstat(source)) or count != before.st_size
            or second_size != count or second_hash != hasher.hexdigest()):
        fail("SOURCE_CHANGED", "The original changed during snapshot preparation.")
    return hasher.hexdigest(), count


def open_pdf(fd):
    try:
        import fitz
    except ImportError:
        fail("PROCESSOR_UNAVAILABLE", "PyMuPDF is required to prepare PDF brochures.")
    # PyMuPDF opens an already secured descriptor, never an untrusted PDF path.
    fd_path = f"/proc/self/fd/{fd}"
    if not os.path.exists(fd_path):
        fd_path = f"/dev/fd/{fd}"
    try:
        document = fitz.open(filename=fd_path, filetype="pdf")
    except Exception:
        fail("INVALID_PDF", "The original is not a readable PDF.")
    if document.needs_pass:
        document.close()
        fail("ENCRYPTED_PDF", "Password-protected PDFs must be unlocked before preparation.")
    if not 1 <= document.page_count <= MAX_PAGES:
        document.close()
        fail("BROCHURE_PAGE_LIMIT", f"PDF brochures must contain 1 to {MAX_PAGES} pages.")
    return document


def excerpt(document, start, end):
    import fitz
    with fitz.open() as part:
        # Keep the page's visible content and annotations. Links pointing outside
        # this excerpt cannot be retained as navigable excerpt-internal links.
        part.insert_pdf(document, from_page=start - 1, to_page=end - 1)
        return part.tobytes(garbage=4, deflate=True, no_new_id=True)


def filename(start, end):
    return f"pages-{start:04d}-{end:04d}.pdf"


def canonical(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            + "\n").encode("utf-8")


def serializer():
    try:
        import fitz
    except ImportError:
        fail("PROCESSOR_UNAVAILABLE", "PyMuPDF is required to prepare PDF brochures.")
    return {"name": "PyMuPDF", "version": fitz.VersionBind,
            "policy": "insert-pdf-garbage4-deflate-no-new-id-v1"}


def valid_name(value):
    return (isinstance(value, str) and 1 <= len(value) <= 256
            and value not in (".", "..") and not re.search(r"[/\\\x00-\x1f\x7f]", value))


def prepare(config, source, directory):
    name = config.get("filename")
    batch = config.get("batch_pages")
    if (not valid_name(name) or type(batch) is not int
            or not 1 <= batch <= MAX_BATCH_PAGES):
        fail("INVALID_OPTIONS", "A valid source filename and bounded page batch are required.")
    original_hash, original_bytes = snapshot(source, directory)
    snapshot_fd = open_read(directory, SNAPSHOT, MAX_ORIGINAL_BYTES)
    try:
        with open_pdf(snapshot_fd) as document:
            parts = []
            output_bytes = original_bytes

            def emit(start, end):
                nonlocal output_bytes
                data = excerpt(document, start, end)
                if len(data) > MAX_PART_BYTES:
                    if start == end:
                        fail("BROCHURE_PAGE_TOO_LARGE", "One PDF page exceeds the 25 MiB excerpt limit.")
                    midpoint = (start + end) // 2
                    del data
                    emit(start, midpoint)
                    emit(midpoint + 1, end)
                    return
                output_bytes += len(data)
                if output_bytes > MAX_OUTPUT_BYTES:
                    fail("BROCHURE_OUTPUT_LIMIT", "The original and excerpts exceed their combined byte limit.")
                name = filename(start, end)
                write_bytes(directory, name, data)
                parts.append({
                    "filename": name, "sha256": hashlib.sha256(data).hexdigest(),
                    "bytes": len(data), "start_page": start, "end_page": end,
                    "pages": end - start + 1,
                })

            for start in range(1, document.page_count + 1, batch):
                emit(start, min(start + batch - 1, document.page_count))
            manifest = {
                "schema_version": "1.0", "kind": "pdf-brochure", "batch_pages": batch,
                "serializer": serializer(),
                "original": {"filename": name, "sha256": original_hash,
                             "bytes": original_bytes, "pages": document.page_count},
                "parts": parts,
                "coverage": {"complete": True, "pages": document.page_count,
                             "parts": len(parts)},
            }
        if digest(snapshot_fd, MAX_ORIGINAL_BYTES) != (original_hash, original_bytes):
            fail("SOURCE_CHANGED", "The original snapshot changed during excerpt preparation.")
        write_bytes(directory, MANIFEST, canonical(manifest))
        os.fsync(directory)
        return manifest
    finally:
        os.close(snapshot_fd)


def exact_keys(value, keys):
    return isinstance(value, dict) and set(value) == set(keys)


def verify(directory):
    manifest_fd = open_read(directory, MANIFEST, MAX_MANIFEST_BYTES)
    try:
        before = os.fstat(manifest_fd)
        raw = b""
        while len(raw) <= MAX_MANIFEST_BYTES:
            chunk = os.read(manifest_fd, COPY_BYTES)
            if not chunk:
                break
            raw += chunk
        if len(raw) > MAX_MANIFEST_BYTES or signature(before) != signature(os.fstat(manifest_fd)):
            fail("INVALID_MANIFEST", "The manifest is too large or changed while reading.")
        try:
            manifest = json.loads(raw)
        except Exception:
            fail("INVALID_MANIFEST", "The brochure manifest is not valid JSON.")
    finally:
        os.close(manifest_fd)
    if (not exact_keys(manifest, ("schema_version", "kind", "batch_pages", "serializer", "original", "parts", "coverage"))
            or manifest["schema_version"] != "1.0" or manifest["kind"] != "pdf-brochure"
            or type(manifest["batch_pages"]) is not int
            or not 1 <= manifest["batch_pages"] <= MAX_BATCH_PAGES):
        fail("INVALID_MANIFEST", "The brochure manifest schema or batch bounds are invalid.")
    if manifest["serializer"] != serializer():
        fail("BROCHURE_SERIALIZER_CHANGED", "The PDF serializer differs from preparation; prepare a new directory from the original snapshot using this runtime.")
    original = manifest["original"]
    if (not exact_keys(original, ("filename", "sha256", "bytes", "pages"))
            or not valid_name(original["filename"])
            or not isinstance(original["sha256"], str)
            or not re.fullmatch(r"[a-f0-9]{64}", original["sha256"])
            or type(original["bytes"]) is not int
            or not 1 <= original["bytes"] <= MAX_ORIGINAL_BYTES
            or type(original["pages"]) is not int or not 1 <= original["pages"] <= MAX_PAGES):
        fail("INVALID_MANIFEST", "The original PDF identity is invalid.")
    parts = manifest["parts"]
    if not isinstance(parts, list) or not 1 <= len(parts) <= MAX_PAGES:
        fail("INVALID_MANIFEST", "The manifest must contain a bounded complete part list.")
    if (not exact_keys(manifest["coverage"], ("complete", "pages", "parts"))
            or manifest["coverage"]["complete"] is not True
            or type(manifest["coverage"]["pages"]) is not int
            or type(manifest["coverage"]["parts"]) is not int
            or manifest["coverage"] != {"complete": True, "pages": original["pages"], "parts": len(parts)}):
        fail("INVALID_MANIFEST", "The manifest does not declare complete page coverage.")
    next_page = 1
    total_bytes = original["bytes"]
    for part in parts:
        if (not exact_keys(part, ("filename", "sha256", "bytes", "start_page", "end_page", "pages"))
                or any(type(part.get(key)) is not int for key in ("bytes", "start_page", "end_page", "pages"))
                or part["start_page"] != next_page
                or not next_page <= part["end_page"] <= original["pages"]
                or part["pages"] != part["end_page"] - part["start_page"] + 1
                or not 1 <= part["pages"] <= manifest["batch_pages"]
                or not 1 <= part["bytes"] <= MAX_PART_BYTES
                or part["filename"] != filename(part["start_page"], part["end_page"])
                or not isinstance(part["sha256"], str)
                or not re.fullmatch(r"[a-f0-9]{64}", part["sha256"])):
            fail("INVALID_MANIFEST", "The manifest contains an invalid, overlapping or missing page range.")
        next_page = part["end_page"] + 1
        total_bytes += part["bytes"]
    if next_page != original["pages"] + 1 or total_bytes > MAX_OUTPUT_BYTES:
        fail("INVALID_MANIFEST", "The manifest does not cover the complete bounded original.")
    snapshot_fd = open_read(directory, SNAPSHOT, MAX_ORIGINAL_BYTES)
    try:
        if digest(snapshot_fd, MAX_ORIGINAL_BYTES) != (original["sha256"], original["bytes"]):
            fail("ORIGINAL_HASH_MISMATCH", "The original snapshot does not match its recorded identity.")
        with open_pdf(snapshot_fd) as document:
            if document.page_count != original["pages"]:
                fail("INVALID_MANIFEST", "The recorded page count does not match the original PDF.")
            for part in parts:
                # Regeneration proves this excerpt came from this exact page
                # range. Matching only a mutable manifest's hashes would not.
                data = excerpt(document, part["start_page"], part["end_page"])
                expected = (hashlib.sha256(data).hexdigest(), len(data))
                if expected != (part["sha256"], part["bytes"]):
                    fail("EXCERPT_ORIGIN_MISMATCH", "An excerpt does not match its claimed original page range.")
                del data
                part_fd = open_read(directory, part["filename"], MAX_PART_BYTES)
                try:
                    if digest(part_fd, MAX_PART_BYTES) != expected:
                        fail("EXCERPT_HASH_MISMATCH", "An excerpt changed after preparation.")
                finally:
                    os.close(part_fd)
        if digest(snapshot_fd, MAX_ORIGINAL_BYTES) != (original["sha256"], original["bytes"]):
            fail("SOURCE_CHANGED", "The original snapshot changed during verification.")
        return manifest
    finally:
        os.close(snapshot_fd)


def main():
    if not hasattr(os, "O_NOFOLLOW"):
        fail("UNSUPPORTED_PLATFORM", "Secure descriptor-based PDF preparation requires O_NOFOLLOW.")
    raw = sys.stdin.buffer.read(8193)
    if len(raw) > 8192:
        fail("INVALID_OPTIONS", "The brochure processor options exceed their limit.")
    config = json.loads(raw)
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024, 1024 * 1024 * 1024))
        cpu = math.ceil(config.get("timeout_ms", 120000) / 1000) + 1
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_ORIGINAL_BYTES, MAX_ORIGINAL_BYTES))
    except (ImportError, ValueError, OSError):
        # Wall time, input/output bounds and secured descriptors still apply.
        pass
    if config.get("mode") == "prepare":
        result = prepare(config, 3, 4)
    elif config.get("mode") == "verify":
        result = verify(4)
    else:
        fail("INVALID_OPTIONS", "Unknown brochure processor operation.")
    sys.stdout.write(json.dumps({"ok": True, "manifest": result}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except BrochureFailure as error:
        sys.stdout.write(json.dumps({"ok": False, "code": error.code, "message": str(error)}))
        sys.exit(1)
    except MemoryError:
        sys.stdout.write(json.dumps({"ok": False, "code": "BROCHURE_MEMORY_LIMIT",
                                    "message": "The PDF exceeded its memory budget."}))
        sys.exit(1)
    except Exception:
        sys.stdout.write(json.dumps({"ok": False, "code": "BROCHURE_PROCESS_FAILED",
                                    "message": "The PDF processor could not complete the operation."}))
        sys.exit(1)
