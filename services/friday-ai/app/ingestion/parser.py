import csv
import hashlib
import io
import json
import os
import re
import zipfile
from pathlib import PurePosixPath
from typing import Any, Dict, List, Optional, Tuple
from xml.etree import ElementTree

from app.core.config import settings
from app.core.errors import DocumentTooLargeException, FridayAIException, UnsupportedDocumentFormatException


class DocumentParser:
    """Bounded, in-memory text extraction for common office and text documents."""

    EXTENSION_MIME_TYPES = {
        ".txt": "text/plain",
        ".md": "text/markdown",
        ".markdown": "text/markdown",
        ".csv": "text/csv",
        ".json": "application/json",
        ".pdf": "application/pdf",
        ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }
    SUPPORTED_MIME_TYPES = set(EXTENSION_MIME_TYPES.values())
    MAX_EXTRACTED_CHARS = 4 * 1024 * 1024
    MAX_ZIP_MEMBERS = 10_000
    MAX_ZIP_UNCOMPRESSED_BYTES = 10 * 1024 * 1024
    MAX_PDF_PAGES = 100
    MAX_SHEETS = 20
    MAX_SHEET_ROWS = 10_000
    MAX_SHEET_COLUMNS = 200

    def _safe_archive(self, content_bytes: bytes | str) -> zipfile.ZipFile:
        if isinstance(content_bytes, bytes):
            archive_source = io.BytesIO(content_bytes)
            signature = content_bytes[:4]
        else:
            archive_source = content_bytes
            with open(content_bytes, "rb") as source:
                signature = source.read(4)
        if signature != b"PK\x03\x04":
            raise UnsupportedDocumentFormatException("Office document has an invalid ZIP signature.")
        try:
            archive = zipfile.ZipFile(archive_source)
            members = archive.infolist()
            if len(members) > self.MAX_ZIP_MEMBERS:
                archive.close()
                raise UnsupportedDocumentFormatException("Office document contains too many entries.")
            expanded_size = 0
            for item in members:
                member_path = PurePosixPath(item.filename)
                if member_path.is_absolute() or ".." in member_path.parts or "\\" in item.filename:
                    archive.close()
                    raise UnsupportedDocumentFormatException("Office document contains an unsafe archive path.")
                expanded_size += item.file_size
                if expanded_size > self.MAX_ZIP_UNCOMPRESSED_BYTES:
                    archive.close()
                    raise UnsupportedDocumentFormatException("Office document expands beyond the safe parsing limit.")
                if item.compress_size == 0 and item.file_size > 0:
                    archive.close()
                    raise UnsupportedDocumentFormatException("Office document has an invalid compressed entry.")
                if item.compress_size and item.file_size / item.compress_size > 250:
                    archive.close()
                    raise UnsupportedDocumentFormatException("Office document compression ratio exceeds the safe limit.")
            if archive.testzip() is not None:
                archive.close()
                raise UnsupportedDocumentFormatException("Office document archive failed integrity validation.")
            return archive
        except UnsupportedDocumentFormatException:
            raise
        except (OSError, zipfile.BadZipFile, RuntimeError) as exc:
            raise UnsupportedDocumentFormatException("Office document archive is malformed.") from exc

    def _extract_pdf(self, content_bytes: bytes | None = None, source_path: str | None = None) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        try:
            from pypdf import PdfReader
        except ImportError as exc:
            raise FridayAIException(
                "PDF parsing dependency is unavailable. Install the Friday AI service dependencies.",
                503,
                "FILE_PARSER_UNAVAILABLE",
            ) from exc
        try:
            source = open(source_path, "rb") if source_path else io.BytesIO(content_bytes or b"")
            with source:
                if source.read(5) != b"%PDF-":
                    raise UnsupportedDocumentFormatException("PDF signature or end marker is invalid.")
                source.seek(0, 2)
                size = source.tell()
                source.seek(max(0, size - 2048))
                if b"%%EOF" not in source.read():
                    raise UnsupportedDocumentFormatException("PDF signature or end marker is invalid.")
                source.seek(0)
                reader = PdfReader(source, strict=True)
                return self._extract_pdf_reader(reader)
        except UnsupportedDocumentFormatException:
            raise
        except Exception as exc:
            raise UnsupportedDocumentFormatException("PDF could not be parsed safely.") from exc

    def _extract_pdf_reader(self, reader) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        try:
            if reader.is_encrypted:
                raise UnsupportedDocumentFormatException("Encrypted PDFs are not supported.")
            page_count = len(reader.pages)
            if page_count > self.MAX_PDF_PAGES:
                raise UnsupportedDocumentFormatException("PDF exceeds the 100 page parsing limit.")
            segments: List[Dict[str, Any]] = []
            total_chars = 0
            for page_num, page in enumerate(reader.pages, start=1):
                contents = page.get_contents()
                if contents and len(contents.get_data()) > self.MAX_EXTRACTED_CHARS:
                    raise UnsupportedDocumentFormatException("PDF page content stream exceeds the parsing limit.")
                page_text = (page.extract_text() or "").strip()
                total_chars += len(page_text)
                if total_chars > self.MAX_EXTRACTED_CHARS:
                    raise UnsupportedDocumentFormatException("PDF extracted text exceeds the parsing limit.")
                if page_text:
                    segments.append({
                        "text": page_text,
                        "page_number": page_num,
                        "section_label": f"Page {page_num}",
                    })
            if not segments:
                raise UnsupportedDocumentFormatException("PDF contains no extractable text; scanned-image OCR is not enabled.")
            return segments, {"page_count": page_count}
        except UnsupportedDocumentFormatException:
            raise

    def _extract_docx(self, archive: zipfile.ZipFile) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        if "word/document.xml" not in archive.namelist():
            raise UnsupportedDocumentFormatException("DOCX document structure is invalid.")
        try:
            root = ElementTree.fromstring(archive.read("word/document.xml"))
        except (ElementTree.ParseError, KeyError) as exc:
            raise UnsupportedDocumentFormatException("DOCX document XML is malformed.") from exc

        segments: List[Dict[str, Any]] = []
        current_lines: List[str] = []
        current_section: Optional[str] = None
        section_count = 0

        body = next((el for el in root.iter() if el.tag.endswith("}body")), root)
        for child in body:
            tag = child.tag.rsplit("}", 1)[-1]
            if tag == "p":
                p_style = ""
                for ppr in child.iter():
                    if ppr.tag.endswith("}pStyle"):
                        for attr_k, attr_v in ppr.attrib.items():
                            if attr_k.endswith("val") or attr_k == "val":
                                p_style = str(attr_v or "")
                                break
                fragments = [node.text or "" for node in child.iter() if node.tag.endswith("}t")]
                value = "".join(fragments).strip()
                if not value:
                    continue
                if "heading" in p_style.lower() or p_style.lower().startswith("title"):
                    if current_lines:
                        segments.append({
                            "text": "\n".join(current_lines),
                            "page_number": None,
                            "section_label": current_section,
                        })
                        current_lines = []
                    current_section = value[:160]
                    section_count += 1
                current_lines.append(value)
            elif tag == "tbl":
                for row in child.iter():
                    if not row.tag.endswith("}tr"):
                        continue
                    cell_texts = []
                    for tc in row:
                        if not tc.tag.endswith("}tc"):
                            continue
                        cell_frags = [node.text or "" for node in tc.iter() if node.tag.endswith("}t")]
                        cell_val = "".join(cell_frags).strip()
                        if cell_val:
                            cell_texts.append(cell_val)
                    if cell_texts:
                        current_lines.append(" | ".join(cell_texts))

        if current_lines:
            segments.append({
                "text": "\n".join(current_lines),
                "page_number": None,
                "section_label": current_section,
            })

        return segments, {"section_count": section_count}

    def _extract_xlsx(self, content_bytes: bytes | str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        archive = self._safe_archive(content_bytes)
        try:
            if "xl/workbook.xml" not in archive.namelist():
                raise UnsupportedDocumentFormatException("XLSX workbook structure is invalid.")
        finally:
            archive.close()
        try:
            from openpyxl import load_workbook
        except ImportError as exc:
            raise FridayAIException(
                "XLSX parsing dependency is unavailable. Install the Friday AI service dependencies.",
                503,
                "FILE_PARSER_UNAVAILABLE",
            ) from exc
        try:
            workbook_source = io.BytesIO(content_bytes) if isinstance(content_bytes, bytes) else content_bytes
            workbook = load_workbook(workbook_source, read_only=True, data_only=True, keep_links=False)
        except Exception as exc:
            raise UnsupportedDocumentFormatException("XLSX workbook could not be parsed safely.") from exc

        segments: List[Dict[str, Any]] = []
        sheet_names: List[str] = []
        total_chars = 0
        try:
            for sheet_idx, sheet in enumerate(workbook.worksheets[:self.MAX_SHEETS], start=1):
                sheet_names.append(sheet.title)
                lines = [f"[Worksheet: {sheet.title}]"]
                for row_number, row in enumerate(sheet.iter_rows(values_only=True), start=1):
                    if row_number > self.MAX_SHEET_ROWS:
                        break
                    cells = [str(value).strip() if value is not None else "" for value in row[:self.MAX_SHEET_COLUMNS]]
                    rendered = "\t".join(cells).rstrip()
                    if rendered:
                        lines.append(rendered)
                        total_chars += len(rendered)
                        if total_chars > self.MAX_EXTRACTED_CHARS:
                            raise UnsupportedDocumentFormatException("XLSX extracted text exceeds the parsing limit.")
                if len(lines) > 1 or sheet.title:
                    segments.append({
                        "text": "\n".join(lines),
                        "page_number": sheet_idx,
                        "section_label": f"Sheet: {sheet.title[:150]}",
                    })
        finally:
            workbook.close()
        return segments, {"sheet_names": sheet_names, "sheet_count": len(sheet_names)}

    def _split_markdown_segments(self, text: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        segments: List[Dict[str, Any]] = []
        current_lines: List[str] = []
        current_section: Optional[str] = None
        heading_count = 0
        for line in text.splitlines():
            match = re.match(r"^\s{0,3}(#{1,6})\s+(.+?)\s*$", line)
            if match:
                if current_lines:
                    body = "\n".join(current_lines).strip()
                    if body:
                        segments.append({
                            "text": body,
                            "page_number": None,
                            "section_label": current_section,
                        })
                    current_lines = []
                current_section = match.group(2).strip()[:160]
                heading_count += 1
            current_lines.append(line)
        if current_lines:
            body = "\n".join(current_lines).strip()
            if body:
                segments.append({
                    "text": body,
                    "page_number": None,
                    "section_label": current_section,
                })
        return segments or [{"text": text, "page_number": None, "section_label": None}], {"section_count": heading_count}

    def _chunk_segments(
        self,
        segments: List[Dict[str, Any]],
        chunk_size: int = 1200,
        overlap: int = 200,
    ) -> List[Dict[str, Any]]:
        chunks: List[Dict[str, Any]] = []
        global_offset = 0
        for seg in segments:
            seg_text = str(seg.get("text") or "").strip()
            if not seg_text:
                continue
            page_num = seg.get("page_number")
            section_label = seg.get("section_label")
            start = 0
            while start < len(seg_text):
                end = min(start + chunk_size, len(seg_text))
                if end < len(seg_text):
                    boundary = max(
                        seg_text.rfind("\n\n", start, end),
                        seg_text.rfind("\n", start, end),
                        seg_text.rfind(". ", start, end),
                    )
                    if boundary > start + chunk_size // 2:
                        end = boundary + (2 if seg_text[boundary:boundary + 2] == ". " else 1)
                piece = seg_text[start:end].strip()
                if piece:
                    chunks.append({
                        "chunk_index": len(chunks),
                        "text": piece,
                        "char_count": len(piece),
                        "token_count": max(1, (len(piece) + 3) // 4),
                        "page_number": page_num,
                        "section_label": section_label,
                        "char_start": global_offset + start,
                        "char_end": global_offset + end,
                    })
                if end >= len(seg_text):
                    break
                start = max(start + 1, end - overlap)
            global_offset += len(seg_text) + 2
        return chunks

    def _chunk(self, text: str) -> List[Dict[str, Any]]:
        return self._chunk_segments([{"text": text, "page_number": None, "section_label": None}])

    def _decode_text_segments(self, extension: str, content_bytes: bytes) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        if b"\x00" in content_bytes:
            raise UnsupportedDocumentFormatException("Binary or NUL-byte text content is not permitted.")
        try:
            text = content_bytes.decode("utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            raise UnsupportedDocumentFormatException("Document must be valid UTF-8 encoded text.") from exc
        if extension == ".json":
            try:
                json.loads(text)
            except json.JSONDecodeError as exc:
                raise UnsupportedDocumentFormatException("Malformed JSON document content.") from exc
        if extension == ".csv":
            try:
                for _ in csv.reader(io.StringIO(text)):
                    pass
            except csv.Error as exc:
                raise UnsupportedDocumentFormatException("Malformed CSV document content.") from exc
        if extension in {".md", ".markdown"}:
            return self._split_markdown_segments(text)
        return [{"text": text, "page_number": None, "section_label": None}], {}

    def _finalize_parsed(
        self,
        safe_filename: str,
        mime_type: str,
        total_bytes: int,
        content_sha256: str,
        segments: List[Dict[str, Any]],
        doc_meta: Dict[str, Any],
    ) -> Dict[str, Any]:
        combined_text = "\n\n".join(str(s.get("text") or "") for s in segments if str(s.get("text") or "").strip())
        if len(combined_text) > self.MAX_EXTRACTED_CHARS:
            raise UnsupportedDocumentFormatException("Extracted document text exceeds the parsing limit.")
        chunks = self._chunk_segments(segments)
        return {
            "filename": safe_filename,
            "mime_type": mime_type,
            "total_chars": len(combined_text),
            "total_bytes": total_bytes,
            "content_sha256": content_sha256,
            "page_count": doc_meta.get("page_count"),
            "metadata": doc_meta,
            "chunk_count": len(chunks),
            "chunks": chunks,
        }

    def parse_content(self, filename: str, content_bytes: bytes, mime_type: str) -> dict:
        safe_filename = re.sub(r"[\x00-\x1f\x7f]", "", (filename or "").replace("\\", "/").split("/")[-1]).strip()
        extension = PurePosixPath(safe_filename).suffix.lower()
        expected_mime = self.EXTENSION_MIME_TYPES.get(extension)
        if not expected_mime:
            raise UnsupportedDocumentFormatException(f"Unsupported file extension '{extension}'.")
        if mime_type != expected_mime:
            raise UnsupportedDocumentFormatException("Document extension and MIME type do not match.")
        if not content_bytes:
            raise UnsupportedDocumentFormatException("Document content is empty.")
        if len(content_bytes) > settings.MAX_UPLOAD_SIZE_BYTES:
            raise DocumentTooLargeException(settings.MAX_UPLOAD_SIZE_BYTES)

        content_sha256 = hashlib.sha256(content_bytes).hexdigest()
        if extension == ".pdf":
            segments, doc_meta = self._extract_pdf(content_bytes)
        elif extension == ".docx":
            archive = self._safe_archive(content_bytes)
            try:
                segments, doc_meta = self._extract_docx(archive)
            finally:
                archive.close()
        elif extension == ".xlsx":
            segments, doc_meta = self._extract_xlsx(content_bytes)
        else:
            segments, doc_meta = self._decode_text_segments(extension, content_bytes)

        return self._finalize_parsed(safe_filename, mime_type, len(content_bytes), content_sha256, segments, doc_meta)

    def parse_file(self, filename: str, source_path: str, mime_type: str) -> dict:
        """Parse a bounded document from disk without loading the raw upload into memory."""
        safe_filename = re.sub(r"[\x00-\x1f\x7f]", "", (filename or "").replace("\\", "/").split("/")[-1]).strip()
        extension = PurePosixPath(safe_filename).suffix.lower()
        expected_mime = self.EXTENSION_MIME_TYPES.get(extension)
        if not expected_mime:
            raise UnsupportedDocumentFormatException(f"Unsupported file extension '{extension}'.")
        if mime_type != expected_mime:
            raise UnsupportedDocumentFormatException("Document extension and MIME type do not match.")
        total_bytes = os.path.getsize(source_path)
        if total_bytes <= 0:
            raise UnsupportedDocumentFormatException("Document content is empty.")
        if total_bytes > settings.MAX_UPLOAD_SIZE_BYTES:
            raise DocumentTooLargeException(settings.MAX_UPLOAD_SIZE_BYTES)

        sha_hasher = hashlib.sha256()
        with open(source_path, "rb") as hash_source:
            while True:
                buf = hash_source.read(65536)
                if not buf:
                    break
                sha_hasher.update(buf)
        content_sha256 = sha_hasher.hexdigest()

        if extension == ".pdf":
            segments, doc_meta = self._extract_pdf(source_path=source_path)
        elif extension == ".docx":
            archive = self._safe_archive(source_path)
            try:
                segments, doc_meta = self._extract_docx(archive)
            finally:
                archive.close()
        elif extension == ".xlsx":
            segments, doc_meta = self._extract_xlsx(source_path)
        else:
            max_text_bytes = self.MAX_EXTRACTED_CHARS * 4 + 4
            if total_bytes > max_text_bytes:
                raise UnsupportedDocumentFormatException("Extracted document text exceeds the parsing limit.")
            with open(source_path, "rb") as source:
                content_bytes = source.read(max_text_bytes + 1)
            if len(content_bytes) > max_text_bytes:
                raise UnsupportedDocumentFormatException("Extracted document text exceeds the parsing limit.")
            segments, doc_meta = self._decode_text_segments(extension, content_bytes)

        return self._finalize_parsed(safe_filename, mime_type, total_bytes, content_sha256, segments, doc_meta)


document_parser = DocumentParser()
