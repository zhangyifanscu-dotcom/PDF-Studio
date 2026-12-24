"""本地离线 OCR 服务（RapidOCR ONNX Runtime）。

职责：

* 懒加载、线程安全的 RapidOCR 单实例；
* PDF 文本画像（文本型 / 混合型 / 扫描图片型）；
* PDF 页面与多张图片的 OCR，按页返回文本、置信度与识别框；
* OCR 结果导出 TXT / Markdown / Word；
* 生成保留原页面外观、带不可见文字层的可搜索双层 PDF。
"""

from __future__ import annotations

import atexit
import io
import os
import queue
import re
import shutil
import sys
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator, Sequence

import pymupdf as fitz
from PIL import Image

from .. import config
from ..errors import NotFoundError, PDFStudioError
from ..models import now_iso
from .image_service import load_normalized_image
from .pdf_utils import parse_page_range

# ---------------------------------------------------------------------------
# 懒加载 OCR 引擎
# ---------------------------------------------------------------------------

_ENGINE: Any = None
_ENGINE_CREATION_LOCK = threading.Lock()
_INFER_LOCK = threading.Lock()


def get_ocr_engine() -> Any:
    """首次调用时才导入并初始化 RapidOCR；之后复用同一实例。"""

    global _ENGINE
    if _ENGINE is None:
        with _ENGINE_CREATION_LOCK:
            if _ENGINE is None:
                try:
                    from rapidocr_onnxruntime import RapidOCR
                except Exception as exc:
                    raise PDFStudioError(
                        "本地 OCR 组件 rapidocr-onnxruntime 未安装或加载失败，请重新安装 requirements.txt。",
                        code="ocr_engine_unavailable",
                        status_code=500,
                    ) from exc
                try:
                    _ENGINE = RapidOCR()
                except Exception as exc:
                    raise PDFStudioError(
                        f"初始化本地 RapidOCR 引擎失败：{exc}",
                        code="ocr_engine_init_failed",
                        status_code=500,
                    ) from exc
    return _ENGINE


def is_ocr_engine_loaded() -> bool:
    return _ENGINE is not None


def reset_ocr_engine() -> None:
    """释放单例（测试或显存清理使用）。"""

    global _ENGINE
    with _ENGINE_CREATION_LOCK:
        _ENGINE = None


# ---------------------------------------------------------------------------
# PDF 画像与格式校验
# ---------------------------------------------------------------------------


def _open_pdf(pdf_path: Path | str) -> fitz.Document:
    path = Path(pdf_path)
    if not path.exists() or not path.is_file():
        raise PDFStudioError("找不到 OCR 所需的 PDF 文件", code="input_missing")
    try:
        doc = fitz.open(str(path))
    except Exception as exc:
        raise PDFStudioError("无法打开 PDF：文件可能已损坏或格式不正确", code="invalid_pdf") from exc
    if not getattr(doc, "is_pdf", False):
        doc.close()
        raise PDFStudioError("该文件不是有效的 PDF 文档", code="invalid_pdf")
    if getattr(doc, "needs_pass", False):
        doc.close()
        raise PDFStudioError("暂不支持加密或需要密码的 PDF，请先解除密码后再进行 OCR", code="pdf_encrypted")
    if doc.page_count < 1:
        doc.close()
        raise PDFStudioError("该 PDF 没有任何页面", code="empty_pdf")
    return doc


def _validate_ocr_dpi(dpi: int | str | None) -> int:
    try:
        value = int(dpi if dpi is not None else config.OCR_DPI_DEFAULT)
    except (TypeError, ValueError) as exc:
        raise PDFStudioError("OCR 清晰度 DPI 必须为整数", code="invalid_dpi") from exc
    if value < 100 or value > 300:
        raise PDFStudioError("OCR 清晰度 DPI 应在 100–300 之间（推荐 200）", code="invalid_dpi")
    return value


def detect_pdf_text_profile(pdf_path: Path | str) -> dict[str, Any]:
    """分析每页可提取文本字符数，返回 text / mixed / scanned 画像。"""

    doc = _open_pdf(pdf_path)
    try:
        pages: list[dict[str, Any]] = []
        for index in range(doc.page_count):
            page = doc.load_page(index)
            try:
                raw_text = page.get_text("text") or ""
            except Exception:
                raw_text = ""
            compact = re.sub(r"\s+", "", raw_text)
            char_count = len(compact)
            try:
                image_count = len(page.get_images(full=True))
            except Exception:
                image_count = 0
            pages.append(
                {
                    "page": index + 1,
                    "char_count": char_count,
                    "has_text": char_count >= config.OCR_TEXT_PAGE_MIN_CHARS,
                    "needs_ocr": char_count < config.OCR_TEXT_PAGE_MIN_CHARS,
                    "image_count": image_count,
                }
            )
        text_count = sum(1 for page in pages if page["has_text"])
        scanned_count = len(pages) - text_count
        if scanned_count == 0:
            profile, label = "text", "文本型 PDF"
        elif text_count == 0:
            profile, label = "scanned", "扫描图片型 PDF"
        else:
            profile, label = "mixed", "混合型 PDF"
        return {
            "profile": profile,
            "label": label,
            "page_count": doc.page_count,
            "text_page_count": text_count,
            "scanned_page_count": scanned_count,
            "total_chars": sum(page["char_count"] for page in pages),
            "threshold": config.OCR_TEXT_PAGE_MIN_CHARS,
            "pages": pages,
        }
    finally:
        doc.close()


def _render_pdf_page(doc: fitz.Document, page_num: int, dpi: int) -> tuple[Image.Image, float]:
    page = doc.load_page(page_num - 1)
    width_pt = max(1.0, float(page.rect.width))
    height_pt = max(1.0, float(page.rect.height))
    zoom = float(dpi) / 72.0
    # 超大页面限制像素，避免 OCR 渲染消耗过多内存。
    guard = (28_000_000.0 / (width_pt * height_pt)) ** 0.5
    effective_zoom = max(0.2, min(zoom, guard))
    try:
        pix = page.get_pixmap(
            matrix=fitz.Matrix(effective_zoom, effective_zoom),
            alpha=False,
            colorspace=fitz.csRGB,
        )
        image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    except Exception as exc:
        raise PDFStudioError(f"渲染第 {page_num} 页用于 OCR 失败：{exc}", code="render_failed") from exc
    return image, effective_zoom


# ---------------------------------------------------------------------------
# RapidOCR 识别
# ---------------------------------------------------------------------------


def _coerce_box(raw_box: Any) -> list[list[float]]:
    try:
        if hasattr(raw_box, "tolist"):
            raw_box = raw_box.tolist()
        points: list[list[float]] = []
        for point in raw_box:
            if len(point) < 2:
                continue
            x, y = float(point[0]), float(point[1])
            if abs(x) > 1e7 or abs(y) > 1e7:
                continue
            points.append([round(x, 2), round(y, 2)])
        return points if len(points) >= 3 else []
    except Exception:
        return []


def _parse_engine_result(result: Any) -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = []
    for item in result or []:
        try:
            if not isinstance(item, (list, tuple)) or len(item) < 3:
                continue
            box = _coerce_box(item[0])
            text = re.sub(r"[\r\n]+", " ", str(item[1] or "")).strip()
            if not box or not text:
                continue
            try:
                score = float(item[2])
            except (TypeError, ValueError):
                score = 0.0
            lines.append(
                {
                    "text": text,
                    "score": round(max(0.0, min(1.0, score)), 4),
                    "box": box,
                }
            )
        except Exception:
            continue
    return lines


def _run_ocr(image: Image.Image) -> list[dict[str, Any]]:
    engine = get_ocr_engine()
    # RapidOCR 的 ONNX Runtime 会话复用同一实例；串行推理避免后处理状态竞争。
    with _INFER_LOCK:
        try:
            output = engine(image)
        except Exception as exc:
            raise PDFStudioError(f"本地 OCR 识别失败：{exc}", code="ocr_failed", status_code=500) from exc
    result = output[0] if isinstance(output, tuple) else output
    return _parse_engine_result(result)


def _build_page_result(
    *,
    page_number: int,
    index: int,
    source_name: str,
    image: Image.Image,
    lines: list[dict[str, Any]],
    dpi: int,
) -> dict[str, Any]:
    text = "\n".join(line["text"] for line in lines).strip()
    scores = [float(line.get("score", 0.0)) for line in lines]
    return {
        "page": int(page_number),
        "index": int(index),
        "source_name": source_name,
        "text": text,
        "lines": lines,
        "line_count": len(lines),
        "char_count": len(re.sub(r"\s+", "", text)),
        "avg_confidence": round(sum(scores) / len(scores), 4) if scores else 0.0,
        "min_confidence": round(min(scores), 4) if scores else 0.0,
        "width": int(image.width),
        "height": int(image.height),
        "dpi": int(dpi),
    }


def _aggregate_confidence(pages: Sequence[dict[str, Any]]) -> dict[str, Any]:
    scores: list[float] = []
    for page in pages:
        for line in page.get("lines", []):
            try:
                scores.append(float(line.get("score", 0.0)))
            except (TypeError, ValueError):
                continue
    total_lines = len(scores)
    avg = round(sum(scores) / total_lines, 4) if total_lines else 0.0
    return {
        "avg_confidence": avg,
        "avg_confidence_percent": round(avg * 100, 1),
        "min_confidence": round(min(scores), 4) if scores else 0.0,
        "total_lines": total_lines,
        "page_count": len(pages),
    }


def _merge_page_text(pages: Sequence[dict[str, Any]]) -> str:
    blocks: list[str] = []
    for page in pages:
        text = str(page.get("text") or "").strip() or "（本页未识别到文字）"
        blocks.append(f"--- 第 {page['page']} 页 ---\n{text}")
    return "\n\n".join(blocks).strip()


def _job_label(source_names: Sequence[str], source_type: str) -> str:
    first = Path(source_names[0]).stem if source_names else "document"
    if source_type == "images" and len(source_names) > 1:
        return f"{first}_等{len(source_names)}张图片"
    return first


@dataclass
class OCRJob:
    job_id: str
    job_dir: Path
    source_type: str
    source_names: list[str]
    source_label: str
    page_numbers: list[int]
    dpi: int
    created_at: str
    created_ts: float
    profile: dict[str, Any] | None
    pdf_path: Path | None
    image_paths: list[Path]
    pages: list[dict[str, Any]]
    text: str
    confidence: dict[str, Any] = field(default_factory=dict)

    def public(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "source_type": self.source_type,
            "source_names": list(self.source_names),
            "source_label": self.source_label,
            "page_count": len(self.pages),
            "page_numbers": list(self.page_numbers),
            "dpi": self.dpi,
            "created_at": self.created_at,
            "profile": self.profile,
            "pages": self.pages,
            "text": self.text,
            "confidence": self.confidence,
            "total_chars": len(re.sub(r"\s+", "", self.text)),
        }


# ---------------------------------------------------------------------------
# 字体与导出辅助
# ---------------------------------------------------------------------------


def _system_font_candidates() -> list[Path]:
    windir = Path(os.environ.get("WINDIR", r"C:\Windows"))
    candidates: list[Path] = []
    override = os.environ.get("PDF_STUDIO_OCR_FONT")
    if override:
        candidates.append(Path(override))
    # SimHei / SimSun 在 PyMuPDF 抽取时保留普通空格，优先于 msyh.ttc。
    candidates.extend(
        [
            windir / "Fonts" / "simhei.ttf",
            windir / "Fonts" / "simsun.ttc",
            windir / "Fonts" / "msyh.ttc",
            windir / "Fonts" / "msyhbd.ttc",
            windir / "Fonts" / "simkai.ttf",
        ]
    )
    return [candidate for candidate in candidates if candidate.exists() and candidate.is_file()]


def _font_spec() -> tuple[Path | None, str, str]:
    """返回 (fontfile, fontname, 可读字体名)。没有系统中文字体时回退到 PyMuPDF 内置 china-s。"""

    candidates = _system_font_candidates()
    if candidates:
        chosen = candidates[0]
        return chosen, "OCRF0", chosen.name
    return None, "china-s", "PyMuPDF built-in china-s"


def _set_east_asia_font(style: Any, font_name: str = "Microsoft YaHei") -> None:
    try:
        from docx.oxml.ns import qn

        style.font.name = font_name
        rpr = style.element.get_or_add_rPr()
        rfonts = rpr.get_or_add_rFonts()
        rfonts.set(qn("w:eastAsia"), font_name)
    except Exception:
        pass


def _safe_remove(path: Path | None) -> None:
    if not path:
        return
    try:
        if path.is_dir():
            shutil.rmtree(path, ignore_errors=True)
        elif path.exists():
            path.unlink()
    except OSError:
        pass


# ---------------------------------------------------------------------------
# OCR 服务
# ---------------------------------------------------------------------------


class OCRService:
    """持有识别任务的内存缓存，并负责结果导出与双层 PDF。"""

    def __init__(self) -> None:
        self._jobs: "OrderedDict[str, OCRJob]" = OrderedDict()
        self._lock = threading.RLock()
        self._purged = False

    def _purge_stale_dirs_once(self) -> None:
        if self._purged:
            return
        self._purged = True
        base = config.OCR_JOB_DIR
        try:
            if not base.exists():
                return
            now = time.time()
            for child in base.iterdir():
                if not child.is_dir():
                    continue
                try:
                    if now - child.stat().st_mtime > config.OCR_JOB_TTL_SECONDS:
                        shutil.rmtree(child, ignore_errors=True)
                except OSError:
                    continue
        except OSError:
            pass

    def _register(self, job: OCRJob) -> None:
        evicted: list[OCRJob] = []
        with self._lock:
            self._jobs[job.job_id] = job
            self._jobs.move_to_end(job.job_id)
            while len(self._jobs) > config.OCR_MAX_JOBS:
                _, victim = self._jobs.popitem(last=False)
                evicted.append(victim)
        for victim in evicted:
            _safe_remove(victim.job_dir)

    def get_job(self, job_id: str) -> OCRJob:
        with self._lock:
            job = self._jobs.get(str(job_id))
            if job is None:
                raise NotFoundError("OCR 识别任务不存在或已过期，请重新识别", code="ocr_job_not_found")
            if time.time() - job.created_ts > config.OCR_JOB_TTL_SECONDS:
                self._jobs.pop(job.job_id, None)
                _safe_remove(job.job_dir)
                raise NotFoundError("OCR 识别结果已过期，请重新识别", code="ocr_job_expired")
            self._jobs.move_to_end(job.job_id)
            return job

    def recognize(
        self,
        *,
        pdf_path: Path | str | None = None,
        image_paths: Sequence[Path | str] | None = None,
        source_names: Sequence[str] | None = None,
        page_range: str | None = None,
        dpi: int = config.OCR_DPI_DEFAULT,
        progress: Callable[[int, int, int], None] | None = None,
    ) -> dict[str, Any]:
        """识别 PDF（可选页码范围）或多张图片，返回可序列化的 OCR 任务结果。"""

        self._purge_stale_dirs_once()
        dpi = _validate_ocr_dpi(dpi)
        has_pdf = pdf_path is not None
        image_list = [Path(p) for p in (image_paths or [])]
        has_images = bool(image_list)
        if has_pdf == has_images:
            raise PDFStudioError("请选择单个 PDF 文件，或多张图片（二者选其一）", code="invalid_ocr_source")
        if has_images and len(image_list) > config.OCR_MAX_IMAGES:
            raise PDFStudioError(
                f"一次最多识别 {config.OCR_MAX_IMAGES} 张图片，请分批处理", code="too_many_images"
            )

        job_id = uuid.uuid4().hex
        job_dir = config.OCR_JOB_DIR / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        try:
            if has_pdf:
                source = Path(pdf_path).resolve()  # type: ignore[arg-type]
                doc = _open_pdf(source)
                try:
                    stored_pdf = job_dir / "source.pdf"
                    shutil.copyfile(source, stored_pdf)
                    names = [str(source_names[0])] if source_names else [source.name]
                    selected_pages = parse_page_range(page_range, doc.page_count)
                    profile = detect_pdf_text_profile(stored_pdf)
                    pages: list[dict[str, Any]] = []
                    total = len(selected_pages)
                    for index, page_num in enumerate(selected_pages, start=1):
                        if progress is not None:
                            progress(index, total, page_num)
                        page_image, _ = _render_pdf_page(doc, page_num, dpi)
                        lines = _run_ocr(page_image)
                        pages.append(
                            _build_page_result(
                                page_number=page_num,
                                index=index,
                                source_name=names[0],
                                image=page_image,
                                lines=lines,
                                dpi=dpi,
                            )
                        )
                    job = OCRJob(
                        job_id=job_id,
                        job_dir=job_dir,
                        source_type="pdf",
                        source_names=names,
                        source_label=_job_label(names, "pdf"),
                        page_numbers=list(selected_pages),
                        dpi=dpi,
                        created_at=now_iso(),
                        created_ts=time.time(),
                        profile=profile,
                        pdf_path=stored_pdf,
                        image_paths=[],
                        pages=pages,
                        text=_merge_page_text(pages),
                        confidence={},
                    )
                finally:
                    doc.close()
            else:
                names = list(source_names or [path.name for path in image_list])
                normalized_paths: list[Path] = []
                pages = []
                total = len(image_list)
                for index, path in enumerate(image_list, start=1):
                    try:
                        normalized = load_normalized_image(path)
                    except PDFStudioError:
                        raise
                    except Exception as exc:
                        raise PDFStudioError(
                            f"无法读取待识别图片“{names[index - 1] if index - 1 < len(names) else path.name}”：{exc}",
                            code="invalid_image",
                        ) from exc
                    page_path = job_dir / f"page_{index:04d}.png"
                    normalized.save(page_path, format="PNG")
                    normalized_paths.append(page_path)
                    if progress is not None:
                        progress(index, total, index)
                    lines = _run_ocr(normalized)
                    pages.append(
                        _build_page_result(
                            page_number=index,
                            index=index,
                            source_name=names[index - 1] if index - 1 < len(names) else path.name,
                            image=normalized,
                            lines=lines,
                            dpi=dpi,
                        )
                    )
                job = OCRJob(
                    job_id=job_id,
                    job_dir=job_dir,
                    source_type="images",
                    source_names=names,
                    source_label=_job_label(names, "images"),
                    page_numbers=list(range(1, len(pages) + 1)),
                    dpi=dpi,
                    created_at=now_iso(),
                    created_ts=time.time(),
                    profile=None,
                    pdf_path=None,
                    image_paths=normalized_paths,
                    pages=pages,
                    text=_merge_page_text(pages),
                    confidence={},
                )
            job.confidence = _aggregate_confidence(job.pages)
            self._register(job)
            return job.public()
        except Exception:
            _safe_remove(job_dir)
            raise

    def stream_recognize(
        self,
        *,
        pdf_path: Path | str | None = None,
        image_paths: Sequence[Path | str] | None = None,
        source_names: Sequence[str] | None = None,
        page_range: str | None = None,
        dpi: int = config.OCR_DPI_DEFAULT,
    ) -> Iterator[dict[str, Any]]:
        """同步生成器：逐页产出 progress 事件，最后产出 result 或 error 事件。"""

        events: "queue.Queue[dict[str, Any] | None]" = queue.Queue()
        total_pages = 0

        def emit_progress(current: int, total: int, page_num: int) -> None:
            nonlocal total_pages
            total_pages = total
            events.put(
                {
                    "type": "progress",
                    "stage": "ocr",
                    "current": current,
                    "total": total,
                    "page": page_num,
                    "message": f"正在本地 OCR 识别第 {current} / {total} 页（原第 {page_num} 页）…",
                }
            )

        def worker() -> None:
            try:
                result = self.recognize(
                    pdf_path=pdf_path,
                    image_paths=image_paths,
                    source_names=source_names,
                    page_range=page_range,
                    dpi=dpi,
                    progress=emit_progress,
                )
                events.put({"type": "result", **result})
            except PDFStudioError as exc:
                events.put({"type": "error", "message": exc.message, "code": exc.code})
            except Exception as exc:
                events.put({"type": "error", "message": f"OCR 识别失败：{exc}", "code": "ocr_failed"})
            finally:
                events.put(None)

        thread = threading.Thread(target=worker, name="pdfstudio-ocr-stream", daemon=True)
        thread.start()
        while True:
            item = events.get()
            if item is None:
                break
            yield item
        thread.join(timeout=2)

    def recognize_pdf_pages(
        self,
        pdf_path: Path | str,
        pages: Sequence[int],
        *,
        dpi: int = config.OCR_DPI_DEFAULT,
        progress: Callable[[int, int, int], None] | None = None,
    ) -> list[dict[str, Any]]:
        """只识别指定 PDF 页并返回页结果，不建立可导出任务（AI 自动 OCR 使用）。"""

        dpi = _validate_ocr_dpi(dpi)
        source = Path(pdf_path)
        doc = _open_pdf(source)
        total = len(pages)
        results: list[dict[str, Any]] = []
        try:
            for index, page_num in enumerate(pages, start=1):
                if progress is not None:
                    progress(index, total, int(page_num))
                page_image, _ = _render_pdf_page(doc, int(page_num), dpi)
                lines = _run_ocr(page_image)
                results.append(
                    _build_page_result(
                        page_number=int(page_num),
                        index=index,
                        source_name=source.name,
                        image=page_image,
                        lines=lines,
                        dpi=dpi,
                    )
                )
        finally:
            doc.close()
        return results

    # ------------------------------------------------------------------
    # 导出
    # ------------------------------------------------------------------

    def export_job(self, job_id_or_job: str | OCRJob, fmt: str, output_path: Path | str) -> dict[str, Any]:
        job = job_id_or_job if isinstance(job_id_or_job, OCRJob) else self.get_job(str(job_id_or_job))
        normalized = (fmt or "").lower().lstrip(".")
        if normalized not in {"txt", "md", "docx"}:
            raise PDFStudioError("OCR 导出格式仅支持 txt、md 或 docx", code="invalid_export_format")
        target = Path(output_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            if normalized == "txt":
                target.write_text(self._render_txt(job), encoding="utf-8")
            elif normalized == "md":
                target.write_text(self._render_markdown(job), encoding="utf-8")
            else:
                self._write_docx(job, target)
        except PDFStudioError:
            _safe_remove(target)
            raise
        except Exception as exc:
            _safe_remove(target)
            raise PDFStudioError(f"OCR 结果导出失败：{exc}", code="ocr_export_failed") from exc
        if not target.exists() or target.stat().st_size == 0:
            raise PDFStudioError("OCR 结果导出失败：输出文件为空", code="ocr_export_failed")
        return {
            "format": normalized,
            "page_count": len(job.pages),
            "chars": len(job.text),
            "avg_confidence": job.confidence.get("avg_confidence", 0.0),
        }

    @staticmethod
    def _render_txt(job: OCRJob) -> str:
        lines = [
            "OCR 识别结果",
            f"来源：{'、'.join(job.source_names)}",
            f"页数：{len(job.pages)}｜平均置信度：{job.confidence.get('avg_confidence_percent', 0.0)}%",
            f"引擎：RapidOCR（本地离线）｜DPI：{job.dpi}",
            "=" * 56,
            "",
            job.text,
            "",
        ]
        return "\n".join(lines)

    @staticmethod
    def _render_markdown(job: OCRJob) -> str:
        lines = [
            "# OCR 识别结果",
            "",
            f"- 来源：{'、'.join(job.source_names)}",
            f"- 页数：{len(job.pages)}",
            f"- 平均置信度：{job.confidence.get('avg_confidence_percent', 0.0)}%",
            f"- 引擎：RapidOCR（本地离线）｜DPI：{job.dpi}",
            "",
        ]
        for page in job.pages:
            text = page.get("text") or "（本页未识别到文字）"
            lines.extend(
                [
                    f"## 第 {page['page']} 页",
                    "",
                    f"> 平均置信度 {round(page.get('avg_confidence', 0.0) * 100, 1)}%｜{page.get('line_count', 0)} 行",
                    "",
                    text,
                    "",
                ]
            )
        return "\n".join(lines).rstrip() + "\n"

    @staticmethod
    def _write_docx(job: OCRJob, target: Path) -> None:
        from docx import Document
        from docx.shared import Pt

        document = Document()
        _set_east_asia_font(document.styles["Normal"])
        document.add_heading("OCR 识别结果", level=0)
        meta = document.add_paragraph()
        meta.add_run(f"来源：{'、'.join(job.source_names)}\n")
        meta.add_run(
            f"页数：{len(job.pages)}｜平均置信度：{job.confidence.get('avg_confidence_percent', 0.0)}%｜"
            f"引擎：RapidOCR（本地离线）｜DPI：{job.dpi}"
        )
        for page in job.pages:
            document.add_heading(f"第 {page['page']} 页", level=1)
            confidence = document.add_paragraph()
            confidence_run = confidence.add_run(
                f"平均置信度 {round(page.get('avg_confidence', 0.0) * 100, 1)}%｜"
                f"识别 {page.get('line_count', 0)} 行"
            )
            confidence_run.italic = True
            confidence_run.font.size = Pt(9)
            text = page.get("text") or "（本页未识别到文字）"
            for line in text.splitlines():
                document.add_paragraph(line)
        document.save(str(target))

    # ------------------------------------------------------------------
    # 可搜索双层 PDF
    # ------------------------------------------------------------------

    @staticmethod
    def _insert_invisible_lines(
        page: fitz.Page,
        lines: Sequence[dict[str, Any]],
        *,
        scale_x: float,
        scale_y: float,
        offset_x: float,
        offset_y: float,
        font_file: Path | None,
        font_name: str,
    ) -> int:
        inserted = 0
        for line in lines:
            text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", str(line.get("text") or "")).strip()
            box = line.get("box") or []
            if not text or len(box) < 3:
                continue
            try:
                xs = [float(point[0]) for point in box]
                ys = [float(point[1]) for point in box]
                x0 = min(xs) * scale_x + offset_x
                x1 = max(xs) * scale_x + offset_x
                y0 = min(ys) * scale_y + offset_y
                y1 = max(ys) * scale_y + offset_y
                box_h = max(1.0, y1 - y0)
                font_size = max(4.0, min(96.0, box_h * 0.88))
                # 让文字基线接近 OCR 识别框底部；不可见文字仅用于搜索与复制。
                baseline = y1 - box_h * 0.14
                kwargs: dict[str, Any] = {
                    "fontsize": font_size,
                    "render_mode": 3,
                    "color": (0, 0, 0),
                    "overlay": True,
                }
                if font_file is not None:
                    kwargs["fontname"] = font_name
                    kwargs["fontfile"] = str(font_file)
                else:
                    kwargs["fontname"] = "china-s"
                try:
                    page.insert_text((x0, baseline), text, **kwargs)
                    inserted += 1
                except Exception:
                    # 某个系统字体无法写入时，逐行回退到 PyMuPDF 内置中文字体。
                    if font_file is None:
                        raise
                    page.insert_text(
                        (x0, baseline),
                        text,
                        fontname="china-s",
                        fontsize=font_size,
                        render_mode=3,
                        color=(0, 0, 0),
                        overlay=True,
                    )
                    inserted += 1
            except Exception:
                continue
        return inserted

    def build_searchable_pdf(self, job_id_or_job: str | OCRJob, output_path: Path | str) -> dict[str, Any]:
        """生成可搜索双层 PDF。

        对于原始 PDF 页面：优先复制原始页（完整保留外观），再仅对没有足够文本层的扫描页写入
        ``render_mode=3`` 的不可见文字；已有文本层的页面不重复添加 OCR 文本。
        对于旋转页面或图片源：使用渲染图作为背景重建页面后再叠加不可见文字层。
        """

        job = job_id_or_job if isinstance(job_id_or_job, OCRJob) else self.get_job(str(job_id_or_job))
        target = Path(output_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        font_file, font_name, font_label = _font_spec()
        out = fitz.open()
        layered_pages = 0
        preserved_pages = 0
        raster_pages = 0
        inserted_lines = 0
        try:
            if job.source_type == "pdf":
                if job.pdf_path is None or not job.pdf_path.exists():
                    raise PDFStudioError("OCR 任务的源 PDF 已不存在，请重新识别", code="ocr_source_missing")
                source = _open_pdf(job.pdf_path)
                try:
                    for page_data in job.pages:
                        source_page = source.load_page(page_data["page"] - 1)
                        original_text = re.sub(r"\s+", "", source_page.get_text("text") or "")
                        needs_layer = len(original_text) < config.OCR_TEXT_PAGE_MIN_CHARS
                        can_overlay = (
                            source_page.rotation % 360 == 0
                            and abs(source_page.rect.x0) < 0.5
                            and abs(source_page.rect.y0) < 0.5
                        )
                        if can_overlay:
                            out.insert_pdf(
                                source,
                                from_page=page_data["page"] - 1,
                                to_page=page_data["page"] - 1,
                                links=True,
                                annots=True,
                            )
                            target_page = out.load_page(out.page_count - 1)
                            preserved_pages += 1
                            if needs_layer:
                                inserted_lines += self._insert_invisible_lines(
                                    target_page,
                                    page_data.get("lines", []),
                                    scale_x=target_page.rect.width / max(1, page_data["width"]),
                                    scale_y=target_page.rect.height / max(1, page_data["height"]),
                                    offset_x=0.0,
                                    offset_y=0.0,
                                    font_file=font_file,
                                    font_name=font_name,
                                )
                                layered_pages += 1
                        else:
                            # 旋转/偏移页面：栅格化为当前显示方向，保证 OCR 坐标可正确映射。
                            page_image, _ = _render_pdf_page(source, page_data["page"], job.dpi)
                            new_page = out.new_page(width=source_page.rect.width, height=source_page.rect.height)
                            image_buffer = io.BytesIO()
                            page_image.save(image_buffer, format="PNG")
                            new_page.insert_image(new_page.rect, stream=image_buffer.getvalue())
                            raster_pages += 1
                            if needs_layer:
                                inserted_lines += self._insert_invisible_lines(
                                    new_page,
                                    page_data.get("lines", []),
                                    scale_x=new_page.rect.width / max(1, page_image.width),
                                    scale_y=new_page.rect.height / max(1, page_image.height),
                                    offset_x=0.0,
                                    offset_y=0.0,
                                    font_file=font_file,
                                    font_name=font_name,
                                )
                                layered_pages += 1
                finally:
                    source.close()
            else:
                for page_data in job.pages:
                    index = int(page_data.get("index", 1)) - 1
                    if index < 0 or index >= len(job.image_paths):
                        raise PDFStudioError("OCR 任务的页面图片已丢失，请重新识别", code="ocr_source_missing")
                    image_path = job.image_paths[index]
                    try:
                        with Image.open(image_path) as source_image:
                            source_image.load()
                            width_px, height_px = source_image.size
                            image_rgb = source_image.convert("RGB")
                    except Exception as exc:
                        raise PDFStudioError(f"无法读取 OCR 页面图片：{exc}", code="ocr_source_missing") from exc
                    scale = 72.0 / config.IMAGE_DPI
                    longest = max(width_px, height_px) * scale
                    if longest > 14400:
                        scale *= 14400.0 / longest
                    page_width, page_height = width_px * scale, height_px * scale
                    new_page = out.new_page(width=page_width, height=page_height)
                    image_buffer = io.BytesIO()
                    image_rgb.save(image_buffer, format="JPEG", quality=95)
                    new_page.insert_image(new_page.rect, stream=image_buffer.getvalue())
                    inserted_lines += self._insert_invisible_lines(
                        new_page,
                        page_data.get("lines", []),
                        scale_x=new_page.rect.width / max(1, width_px),
                        scale_y=new_page.rect.height / max(1, height_px),
                        offset_x=0.0,
                        offset_y=0.0,
                        font_file=font_file,
                        font_name=font_name,
                    )
                    layered_pages += 1
                    raster_pages += 1
            if out.page_count < 1:
                raise PDFStudioError("没有可用于生成可搜索 PDF 的页面", code="empty_pdf")
            try:
                out.set_metadata(
                    {
                        "title": f"{job.source_label} - 可搜索双层 PDF",
                        "creator": "PDF Studio OCR",
                        "producer": "PDF Studio / PyMuPDF",
                        "subject": "由本地 RapidOCR 添加不可见文字层",
                    }
                )
            except Exception:
                pass
            try:
                out.subset_fonts()
            except Exception:
                pass
            out.save(str(target), garbage=4, deflate=True, clean=True)
            page_count = out.page_count
        except PDFStudioError:
            _safe_remove(target)
            raise
        except Exception as exc:
            _safe_remove(target)
            raise PDFStudioError(f"生成可搜索双层 PDF 失败：{exc}", code="searchable_pdf_failed") from exc
        finally:
            out.close()
        if not target.exists() or target.stat().st_size == 0:
            _safe_remove(target)
            raise PDFStudioError("生成可搜索双层 PDF 失败：输出文件为空", code="searchable_pdf_failed")
        return {
            "page_count": page_count,
            "layer_pages": layered_pages,
            "preserved_pages": preserved_pages,
            "raster_pages": raster_pages,
            "inserted_lines": inserted_lines,
            "ocr_font": font_label,
            "source_type": job.source_type,
        }


ocr_service = OCRService()


def ocr_runtime_info() -> dict[str, Any]:
    """给健康检查/设置页用的轻量状态，不初始化 OCR 引擎。"""

    font_file, font_name, font_label = _font_spec()
    return {
        "engine": "RapidOCR (ONNX Runtime)",
        "loaded": is_ocr_engine_loaded(),
        "lazy": True,
        "font": font_label,
        "font_available": font_file is not None,
        "font_name": font_name,
        "dpi_default": config.OCR_DPI_DEFAULT,
        "dpi_options": list(config.OCR_DPI_OPTIONS),
    }


def close_ocr_service() -> None:
    """进程退出时清理任务缓存与临时目录（不影响用户输出文件）。"""

    with ocr_service._lock:
        jobs = list(ocr_service._jobs.values())
        ocr_service._jobs.clear()
    for job in jobs:
        _safe_remove(job.job_dir)


atexit.register(close_ocr_service)
