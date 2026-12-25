"""离线 PDF 阅读器后端：会话缓存、高清渲染、缩略图与全文搜索。"""

from __future__ import annotations

import atexit
import hashlib
import math
import re
import threading
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import Any

import pymupdf as fitz
from PIL import Image

from .. import config
from ..errors import NotFoundError, PDFStudioError
from ..models import now_iso
from .pdf_utils import clamp01, normalize_rotation, rotate_normalized_rect


@dataclass
class PDFSession:
    doc_id: str
    path: Path
    filename: str
    size_bytes: int
    doc: fitz.Document
    created_at: str
    fingerprint: str = ""
    lock: threading.RLock = field(default_factory=threading.RLock)
    cache: "OrderedDict[tuple[Any, ...], bytes]" = field(default_factory=OrderedDict)


def file_fingerprint(path: Path | str) -> str:
    """文档内容 SHA-256 前 16 位，用作跨会话稳定的 AI 历史会话键。"""

    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()[:16]


def _fitz_open(path: Path) -> fitz.Document:
    try:
        doc = fitz.open(str(path))
    except Exception as exc:  # PyMuPDF 的异常类型随版本略有差异
        raise PDFStudioError(
            "无法打开该 PDF：文件可能已损坏或不是有效的 PDF 文档",
            code="invalid_pdf",
        ) from exc
    if not getattr(doc, "is_pdf", False):
        doc.close()
        raise PDFStudioError("该文件不是有效的 PDF 文档", code="invalid_pdf")
    if getattr(doc, "needs_pass", False):
        doc.close()
        raise PDFStudioError("暂不支持加密或需要密码的 PDF，请先解除密码后再打开", code="pdf_encrypted")
    if doc.page_count < 1:
        doc.close()
        raise PDFStudioError("该 PDF 没有任何页面", code="empty_pdf")
    return doc


class PDFReaderService:
    """线程安全的 PDF 会话管理器。

    阅读器以只读方式使用 PyMuPDF 的本地渲染能力，不依赖浏览器 PDF 插件或网络字体。
    """

    def __init__(self, max_sessions: int | None = None, cache_size: int = 18) -> None:
        self._sessions: "OrderedDict[str, PDFSession]" = OrderedDict()
        self._lock = threading.RLock()
        self._max_sessions = max_sessions or config.MAX_READER_SESSIONS
        self._cache_size = cache_size

    def open_pdf(self, path: Path | str, filename: str | None = None) -> dict[str, Any]:
        pdf_path = Path(path).resolve()
        doc = _fitz_open(pdf_path)
        doc_id = uuid.uuid4().hex
        try:
            fingerprint = file_fingerprint(pdf_path)
        except OSError:
            fingerprint = ""
        session = PDFSession(
            doc_id=doc_id,
            path=pdf_path,
            filename=filename or pdf_path.name,
            size_bytes=pdf_path.stat().st_size,
            doc=doc,
            created_at=now_iso(),
            fingerprint=fingerprint,
        )
        victim: PDFSession | None = None
        with self._lock:
            self._sessions[doc_id] = session
            while len(self._sessions) > self._max_sessions:
                _, victim = self._sessions.popitem(last=False)
        if victim is not None and victim is not session:
            self._close_session(victim)
        return self.get_info(doc_id)

    def _get(self, doc_id: str) -> PDFSession:
        with self._lock:
            session = self._sessions.get(doc_id)
            if session is None:
                raise NotFoundError("阅读会话不存在或已过期，请重新打开 PDF", code="reader_session_not_found")
            self._sessions.move_to_end(doc_id)
            return session

    @staticmethod
    def _close_session(session: PDFSession) -> None:
        try:
            with session.lock:
                try:
                    session.doc.close()
                except Exception:
                    pass
                session.cache.clear()
        except Exception:
            pass

    def close(self, doc_id: str) -> bool:
        with self._lock:
            session = self._sessions.pop(doc_id, None)
        if session is None:
            return False
        self._close_session(session)
        return True

    def close_all(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for session in sessions:
            self._close_session(session)

    def get_info(self, doc_id: str) -> dict[str, Any]:
        session = self._get(doc_id)
        with session.lock:
            doc = session.doc
            pages: list[dict[str, Any]] = []
            for index in range(doc.page_count):
                page = doc.load_page(index)
                rect = page.rect
                pages.append(
                    {
                        "page": index + 1,
                        "width": round(float(rect.width), 3),
                        "height": round(float(rect.height), 3),
                    }
                )
            toc: list[dict[str, Any]] = []
            try:
                raw_toc = doc.get_toc(simple=True)
            except Exception:
                raw_toc = []
            for entry in raw_toc:
                if not entry or len(entry) < 3:
                    continue
                level, title, page = entry[0], entry[1], entry[2]
                try:
                    page_num = int(page)
                except (TypeError, ValueError):
                    page_num = -1
                if page_num < 1 or page_num > doc.page_count:
                    page_num = None
                toc.append({"level": int(level), "title": str(title), "page": page_num})
            metadata: dict[str, str] = {}
            try:
                raw_meta = doc.metadata or {}
                for key in ("title", "author", "subject", "keywords", "creator", "producer", "creationDate", "modDate"):
                    value = raw_meta.get(key)
                    if isinstance(value, str) and value.strip():
                        metadata[key] = value.strip()
            except Exception:
                metadata = {}
            first = pages[0]
            return {
                "doc_id": doc_id,
                "filename": session.filename,
                "size_bytes": session.size_bytes,
                "page_count": doc.page_count,
                "fingerprint": session.fingerprint,
                "pages": pages,
                "width": first["width"],
                "height": first["height"],
                "toc": toc,
                "metadata": metadata,
            }

    def get_source(self, doc_id: str) -> tuple[Path, str]:
        """返回已打开文档的本地路径与原始文件名（供从阅读器直接转换使用）。"""

        session = self._get(doc_id)
        return session.path, session.filename

    def page_rect(self, doc_id: str, page_num: int) -> tuple[float, float, int]:
        session = self._get(doc_id)
        with session.lock:
            self._validate_page(session, page_num)
            page = session.doc.load_page(page_num - 1)
            return float(page.rect.width), float(page.rect.height), session.doc.page_count

    @staticmethod
    def _validate_page(session: PDFSession, page_num: int) -> None:
        if page_num < 1 or page_num > session.doc.page_count:
            raise PDFStudioError(
                f"页码超出范围，应为 1–{session.doc.page_count}",
                code="page_out_of_range",
                status_code=404,
            )

    def _cache_put(self, session: PDFSession, key: tuple[Any, ...], value: bytes) -> None:
        session.cache[key] = value
        session.cache.move_to_end(key)
        while len(session.cache) > self._cache_size:
            session.cache.popitem(last=False)

    def render_page(
        self,
        doc_id: str,
        page_num: int,
        *,
        zoom: float | None = None,
        dpi: int | None = None,
        rotation: int | str | None = 0,
        fmt: str = "png",
    ) -> tuple[bytes, str, int, int]:
        """渲染单页，返回 (图片字节, MIME, 像素宽, 像素高)。"""

        session = self._get(doc_id)
        view_rotation = normalize_rotation(rotation)
        fmt = (fmt or "png").lower()
        if fmt == "jpg":
            fmt = "jpeg"
        if fmt not in {"png", "webp", "jpeg"}:
            raise PDFStudioError("仅支持 PNG、WebP 或 JPEG 格式的页面渲染", code="invalid_image_format")
        if zoom is None:
            zoom = (float(dpi) if dpi is not None else 144.0) / 72.0
        if not math.isfinite(zoom) or zoom < 0.05 or zoom > 8.0:
            raise PDFStudioError("渲染缩放超出允许范围（0.05–8.0）", code="invalid_zoom")

        with session.lock:
            self._validate_page(session, page_num)
            page = session.doc.load_page(page_num - 1)
            page_w, page_h = float(page.rect.width), float(page.rect.height)
            # 超大页面自动限制到安全的像素数内，CSS 显示尺寸不受影响。
            pixel_guard = math.sqrt(config.MAX_RENDER_PIXELS / max(1.0, page_w * page_h))
            effective_zoom = min(zoom, pixel_guard * 0.999)
            effective_zoom = max(0.02, effective_zoom)
            key = (page_num, round(effective_zoom, 5), view_rotation, fmt)
            cached = session.cache.get(key)
            if cached is not None:
                session.cache.move_to_end(key)
                width, height = self._image_dimensions(cached)
                return cached, _mime_for_format(fmt), width, height

            try:
                pix = page.get_pixmap(
                    matrix=fitz.Matrix(effective_zoom, effective_zoom),
                    alpha=False,
                    colorspace=fitz.csRGB,
                )
                image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
                if view_rotation:
                    # PIL 正角度为逆时针；阅读器视图旋转按顺时针处理。
                    image = image.rotate(-view_rotation, expand=True)
                buffer = BytesIO()
                if fmt == "png":
                    image.save(buffer, format="PNG", optimize=False)
                elif fmt == "webp":
                    image.save(buffer, format="WEBP", quality=90, method=4)
                else:
                    image.save(buffer, format="JPEG", quality=90, optimize=True)
                data = buffer.getvalue()
            except PDFStudioError:
                raise
            except Exception as exc:
                raise PDFStudioError(f"渲染第 {page_num} 页失败：{exc}", code="render_failed", status_code=500) from exc
            self._cache_put(session, key, data)
            return data, _mime_for_format(fmt), image.width, image.height

    @staticmethod
    def _image_dimensions(data: bytes) -> tuple[int, int]:
        with Image.open(BytesIO(data)) as image:
            return image.width, image.height

    def render_thumbnail(self, doc_id: str, page_num: int) -> bytes:
        session = self._get(doc_id)
        with session.lock:
            self._validate_page(session, page_num)
            page = session.doc.load_page(page_num - 1)
            longest = max(float(page.rect.width), float(page.rect.height), 1.0)
            zoom = max(0.03, min(1.0, 230.0 / longest))
        data, _, _, _ = self.render_page(doc_id, page_num, zoom=zoom, rotation=0, fmt="png")
        return data

    def search(
        self,
        doc_id: str,
        query: str,
        *,
        rotation: int | str | None = 0,
        limit: int | None = None,
    ) -> dict[str, Any]:
        """全文搜索，返回每处命中的上下文与归一化高亮框。

        高亮框坐标以显示方向（已包含页面自带旋转与视图旋转）为准，范围 0–1，
        原点是页面左上角，前端可直接以百分比覆盖在渲染图上。
        """

        needle = (query or "").strip()
        if not needle:
            raise PDFStudioError("请输入要搜索的关键词", code="empty_search")
        if len(needle) > 200:
            raise PDFStudioError("搜索关键词过长，请控制在 200 个字符以内", code="search_too_long")
        view_rotation = normalize_rotation(rotation)
        max_results = limit if limit is not None else config.MAX_SEARCH_RESULTS
        max_results = max(1, min(int(max_results), config.MAX_SEARCH_RESULTS))
        session = self._get(doc_id)

        all_results: list[dict[str, Any]] = []
        with session.lock:
            for page_index in range(session.doc.page_count):
                page = session.doc.load_page(page_index)
                try:
                    hits = page.search_for(needle)
                except Exception:
                    hits = []
                if not hits:
                    continue
                page_text = page.get_text("text") or ""
                contexts = _build_contexts(page_text, needle)
                page_rect = page.rect
                # search_for 返回未旋转页面坐标，先映射到页面实际显示方向。
                rotation_matrix = getattr(page, "rotation_matrix", None)
                for hit_index, hit in enumerate(hits):
                    rect = fitz.Rect(hit)
                    try:
                        if rotation_matrix is not None:
                            rect = rect * rotation_matrix
                    except Exception:
                        pass
                    nx0 = clamp01((rect.x0 - page_rect.x0) / max(page_rect.width, 1e-6))
                    ny0 = clamp01((rect.y0 - page_rect.y0) / max(page_rect.height, 1e-6))
                    nx1 = clamp01((rect.x1 - page_rect.x0) / max(page_rect.width, 1e-6))
                    ny1 = clamp01((rect.y1 - page_rect.y0) / max(page_rect.height, 1e-6))
                    if nx1 - nx0 <= 1e-6 or ny1 - ny0 <= 1e-6:
                        continue
                    rotated = rotate_normalized_rect((nx0, ny0, nx1, ny1), view_rotation)
                    if contexts:
                        snippet = contexts[min(hit_index, len(contexts) - 1)]
                    else:
                        snippet = _snippet_from_text(page_text, needle)
                    all_results.append(
                        {
                            "index": len(all_results),
                            "page": page_index + 1,
                            "snippet": snippet,
                            "rects": [[round(clamp01(value), 6) for value in rotated]],
                        }
                    )
        total = len(all_results)
        truncated = total > max_results
        return {
            "query": needle,
            "total": total,
            "truncated": truncated,
            "results": all_results[:max_results],
        }


def _mime_for_format(fmt: str) -> str:
    return {"png": "image/png", "webp": "image/webp", "jpeg": "image/jpeg"}[fmt]


def _clean_snippet(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _build_contexts(text: str, needle: str) -> list[str]:
    """按不区分大小写找出文本中的每一处命中，生成带上下文的片段。"""

    if not text:
        return []
    haystack = text.casefold()
    lowered = needle.casefold()
    contexts: list[str] = []
    start = 0
    # 避免特殊 Unicode 大小写折叠后长度变化导致索引错位，逐字符近似处理足够稳定。
    while True:
        pos = haystack.find(lowered, start)
        if pos < 0:
            break
        left = max(0, pos - 28)
        right = min(len(text), pos + len(needle) + 46)
        snippet = _clean_snippet(text[left:right])
        if left > 0:
            snippet = "…" + snippet
        if right < len(text):
            snippet = snippet + "…"
        contexts.append(snippet)
        start = max(pos + max(1, len(needle)), pos + 1)
    return contexts


def _snippet_from_text(text: str, needle: str) -> str:
    contexts = _build_contexts(text or "", needle)
    return contexts[0] if contexts else (needle + "（命中）")


# 模块级共享单例；应用退出时关闭所有 PDF 文档句柄。
reader_service = PDFReaderService()
atexit.register(reader_service.close_all)
