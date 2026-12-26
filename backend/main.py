"""PDF Studio FastAPI 后端入口。"""

from __future__ import annotations

import json
import logging
import os
import secrets
import shutil
import threading
import uuid
import webbrowser
from collections.abc import Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, File, Form, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import config, storage
from .errors import NotFoundError, PDFStudioError
from .models import add_history, delete_history, load_history
from .services import ai_service, image_service, ocr_service, office_service, update_service
from .services.pdf_service import reader_service


@asynccontextmanager
async def lifespan(_: FastAPI):
    config.ensure_dirs()
    yield
    reader_service.close_all()


app = FastAPI(
    title="PDF Studio API",
    version=config.APP_VERSION,
    description="PDF Studio 本地离线后端：转换、阅读与历史记录。",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition", "X-Image-Width", "X-Image-Height"],
)

config.ensure_dirs()

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 错误处理
# ---------------------------------------------------------------------------


@app.exception_handler(PDFStudioError)
async def pdfstudio_error_handler(_: Request, exc: PDFStudioError) -> JSONResponse:
    content: dict[str, Any] = {"detail": exc.message, "code": exc.code}
    if exc.extra:
        content.update(exc.extra)
    return JSONResponse(status_code=exc.status_code, content=content)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    messages: list[str] = []
    for error in exc.errors():
        location = ".".join(str(part) for part in error.get("loc", []) if part not in {"body", "query", "path"})
        message = error.get("msg", "参数不正确")
        messages.append(f"{location}：{message}" if location else str(message))
    detail = "请求参数不正确：" + "；".join(messages[:4]) if messages else "请求参数不正确"
    return JSONResponse(status_code=422, content={"detail": detail, "code": "validation_error"})


# ---------------------------------------------------------------------------
# 基础信息
# ---------------------------------------------------------------------------


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "app": config.APP_NAME,
        "version": config.APP_VERSION,
        "offline": True,
        "engine": "fastapi",
        "ocr": ocr_service.ocr_runtime_info(),
        "ai": ai_service.ai_runtime_info(),
    }


# ---------------------------------------------------------------------------
# 界面偏好（持久化到 data/ui_settings.json，不依赖浏览器按端口隔离的 localStorage）
# ---------------------------------------------------------------------------


_UI_SETTINGS_LOCK = threading.Lock()


def _default_ui_settings() -> dict[str, Any]:
    return {"onboarding_completed": False}


def _read_ui_settings() -> dict[str, Any]:
    """读取界面偏好；文件缺失、损坏或字段类型异常时回退到安全默认值。"""

    try:
        with config.UI_SETTINGS_FILE.open("r", encoding="utf-8") as fh:
            payload = json.load(fh)
    except (OSError, ValueError):
        return _default_ui_settings()
    if not isinstance(payload, dict):
        return _default_ui_settings()
    return {"onboarding_completed": payload.get("onboarding_completed") is True}


def _write_ui_settings(settings: dict[str, Any]) -> dict[str, Any]:
    """原子写入界面偏好，避免应用异常退出留下半截 JSON。"""

    path = config.UI_SETTINGS_FILE
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tmp.open("w", encoding="utf-8") as fh:
            json.dump(settings, fh, ensure_ascii=False, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except OSError as exc:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise PDFStudioError(
            f"无法保存界面设置：{exc}", code="ui_settings_write_failed", status_code=500
        ) from exc
    return settings


class UISettingsUpdate(BaseModel):
    onboarding_completed: bool | None = None


@app.get("/api/ui/settings")
def ui_get_settings() -> dict[str, Any]:
    with _UI_SETTINGS_LOCK:
        return _read_ui_settings()


@app.put("/api/ui/settings")
def ui_put_settings(payload: UISettingsUpdate) -> dict[str, Any]:
    updates = payload.model_dump(exclude_unset=True)
    with _UI_SETTINGS_LOCK:
        settings = _read_ui_settings()
        if updates.get("onboarding_completed") is not None:
            settings["onboarding_completed"] = bool(updates["onboarding_completed"])
        return _write_ui_settings(settings)


@app.get("/api/desktop/staged/{staged_id}")
def download_staged(staged_id: str) -> FileResponse:
    path = storage.find_staged(staged_id)
    return FileResponse(
        path, filename=path.name, media_type=storage.mime_for(path),
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


# ---------------------------------------------------------------------------
# 桌面单实例激活：主实例登记本机一次性 token 与窗口激活回调；
# 第二个实例（通过“打开方式”再次启动）凭 token 唤起主窗口并转发新 PDF。
# ---------------------------------------------------------------------------


_DESKTOP_ACTIVATION_LOCK = threading.Lock()
_desktop_activation_token: str | None = None
_desktop_activation_callback: Callable[[dict[str, Any]], Any] | None = None


def register_desktop_activation(
    token: str | None,
    callback: Callable[[dict[str, Any]], Any] | None = None,
) -> None:
    """登记（或替换）当前桌面主实例的校验 token 与激活回调。

    未登记 token 时（如 ``--web`` 调试模式）``/api/desktop/activate`` 一律拒绝。
    """

    global _desktop_activation_token, _desktop_activation_callback
    with _DESKTOP_ACTIVATION_LOCK:
        if isinstance(token, str) and token:
            _desktop_activation_token = token
            _desktop_activation_callback = callback
        else:
            _desktop_activation_token = None
            _desktop_activation_callback = None


def clear_desktop_activation(token: str | None = None) -> None:
    """清除激活登记；传入 token 时仅当它仍是当前登记值才清除，避免误清其他实例。"""

    global _desktop_activation_token, _desktop_activation_callback
    with _DESKTOP_ACTIVATION_LOCK:
        if token is not None and _desktop_activation_token != token:
            return
        _desktop_activation_token = None
        _desktop_activation_callback = None


def _desktop_activation_state() -> tuple[str | None, Callable[[dict[str, Any]], Any] | None]:
    with _DESKTOP_ACTIVATION_LOCK:
        return _desktop_activation_token, _desktop_activation_callback


class DesktopActivateRequest(BaseModel):
    token: str = ""
    pdf_path: str | None = None


def _validated_desktop_pdf_path(raw: str | None) -> Path | None:
    """只接受真实存在且后缀为 .pdf 的本机文件路径；其余情况一律忽略。"""

    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        text = text[1:-1].strip()
    if not text or "\x00" in text:
        return None
    try:
        path = Path(text).expanduser()
        if not path.is_file():
            return None
        if path.suffix.lower() not in config.PDF_EXTENSIONS:
            return None
        return path.resolve()
    except (OSError, ValueError):
        return None


@app.post("/api/desktop/activate")
def desktop_activate(payload: DesktopActivateRequest) -> dict[str, Any]:
    """唤起已运行的桌面主窗口，并把本次传入的合法 PDF 暂存后转发给前端。"""

    expected, callback = _desktop_activation_state()
    provided = payload.token if isinstance(payload.token, str) else ""
    if not expected or not provided or not secrets.compare_digest(provided, expected):
        raise PDFStudioError("桌面激活令牌无效", code="desktop_activate_forbidden", status_code=403)

    staged: dict[str, Any] | None = None
    if payload.pdf_path:
        pdf_path = _validated_desktop_pdf_path(payload.pdf_path)
        if pdf_path is not None:
            try:
                staged = storage.stage_desktop_file(pdf_path)
            except Exception as exc:
                logger.warning("无法暂存待激活打开的 PDF：%s", exc)
                staged = None

    activation: dict[str, Any] = {
        "staged_id": staged["staged_id"] if staged else None,
        "name": staged["name"] if staged else None,
        "file": staged,
    }
    if callback is not None:
        try:
            callback(activation)
        except Exception as exc:
            logger.exception("桌面激活回调执行失败：%s", exc)

    return {
        "ok": True,
        "activated": True,
        "staged_id": activation["staged_id"],
        "file": staged,
    }


@app.get("/api/engines")
def engines() -> dict[str, Any]:
    return office_service.detect_office_engines()


# ---------------------------------------------------------------------------
# 上传与 PDF 来源解析
# ---------------------------------------------------------------------------


def _require_suffix(filename: str | None, allowed: set[str], label: str) -> str:
    suffix = Path(filename or "").suffix.lower()
    if suffix not in allowed:
        allowed_text = " / ".join(sorted(ext.lstrip(".") for ext in allowed))
        raise PDFStudioError(
            f"{label} 仅支持 {allowed_text} 格式；当前文件“{filename or '未命名'}”不受支持",
            code="unsupported_format",
        )
    return suffix


async def _new_pdf_source(
    file: UploadFile | None, doc_id: str | None
) -> tuple[Path, str, Path | None]:
    """解析 PDF 来源：优先使用阅读器会话，其次保存本次上传。"""

    if doc_id and doc_id.strip():
        try:
            path, filename = reader_service.get_source(doc_id.strip())
        except NotFoundError as exc:
            raise PDFStudioError(exc.message, code=exc.code, status_code=exc.status_code) from exc
        return path, filename, None
    if file is None or not file.filename:
        raise PDFStudioError("请选择一个 PDF 文件，或先在阅读器中打开文档", code="missing_file")
    _require_suffix(file.filename, config.PDF_EXTENSIONS, "PDF 文档")
    path, original = await storage.save_upload(file, config.UPLOAD_DIR)
    return path, original, path


def _new_output(display_name: str) -> tuple[str, Path]:
    file_id = storage.new_file_id()
    return file_id, storage.output_path_for(file_id, display_name)


def _finish_output(
    output_path: Path,
    *,
    operation: str,
    source_names: list[str],
    params: dict[str, Any] | None = None,
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """登记输出文件、写入历史，返回响应数据。"""

    info = storage.describe_output(output_path)
    history_item = add_history(
        operation=operation,
        source_names=source_names,
        output_name=info["name"],
        file_id=info["file_id"],
        output_kind=info["kind"],
        mime=info["mime"],
        size_bytes=info["size_bytes"],
        params=params or {},
    )
    info.update(extras or {})
    info["operation"] = operation
    info["history_id"] = history_item["id"]
    return info


# ---------------------------------------------------------------------------
# 转换：Word / PPT
# ---------------------------------------------------------------------------


@app.post("/api/convert/word-to-pdf")
async def word_to_pdf(file: UploadFile = File(...), output_name: str = Form("")) -> dict[str, Any]:
    original = file.filename or "document"
    _require_suffix(original, config.WORD_EXTENSIONS, "Word 转 PDF")
    source, original = await storage.save_upload(file, config.UPLOAD_DIR)
    try:
        stem = storage.safe_stem(original)
        file_id, output = _new_output(storage.resolve_output_filename(output_name, stem, ".pdf"))
        result = await run_in_threadpool(office_service.convert_word_to_pdf, source, output)
        if not output.exists():
            raise PDFStudioError("转换完成但未找到输出文件", code="output_missing", status_code=500)
        return _finish_output(
            output,
            operation="word-to-pdf",
            source_names=[original],
            params={"engine": result.get("engine")},
            extras=result,
        )
    finally:
        storage.remove_quietly(source)


@app.post("/api/convert/ppt-to-pdf")
async def ppt_to_pdf(file: UploadFile = File(...), output_name: str = Form("")) -> dict[str, Any]:
    original = file.filename or "presentation"
    _require_suffix(original, config.PPT_EXTENSIONS, "PPT 转 PDF")
    source, original = await storage.save_upload(file, config.UPLOAD_DIR)
    try:
        stem = storage.safe_stem(original)
        file_id, output = _new_output(storage.resolve_output_filename(output_name, stem, ".pdf"))
        result = await run_in_threadpool(office_service.convert_ppt_to_pdf, source, output)
        if not output.exists():
            raise PDFStudioError("转换完成但未找到输出文件", code="output_missing", status_code=500)
        return _finish_output(
            output,
            operation="ppt-to-pdf",
            source_names=[original],
            params={"engine": result.get("engine")},
            extras=result,
        )
    finally:
        storage.remove_quietly(source)


@app.post("/api/convert/pdf-to-word")
async def pdf_to_word(
    file: UploadFile | None = File(None),
    doc_id: str | None = Form(None),
    page_range: str | None = Form(None),
    output_name: str = Form(""),
) -> dict[str, Any]:
    source, original, cleanup = await _new_pdf_source(file, doc_id)
    try:
        stem = storage.safe_stem(original)
        file_id, output = _new_output(storage.resolve_output_filename(output_name, stem, ".docx"))
        result = await run_in_threadpool(office_service.pdf_to_word, source, output, page_range=page_range)
        return _finish_output(
            output,
            operation="pdf-to-word",
            source_names=[original],
            params={"page_range": page_range or "全部", "pages": result.get("pages", [])},
            extras=result,
        )
    finally:
        if cleanup is not None:
            storage.remove_quietly(cleanup)


@app.post("/api/convert/pdf-to-ppt")
async def pdf_to_ppt(
    file: UploadFile | None = File(None),
    doc_id: str | None = Form(None),
    page_range: str | None = Form(None),
    output_name: str = Form(""),
    mode: str = Form("visual"),
    dpi: int = Form(150),
) -> dict[str, Any]:
    normalized_mode = (mode or "visual").lower()
    if normalized_mode not in {"visual", "editable"}:
        raise PDFStudioError("PDF 转 PPT 模式仅支持 visual 或 editable", code="invalid_ppt_mode")
    source, original, cleanup = await _new_pdf_source(file, doc_id)
    try:
        stem = storage.safe_stem(original)
        file_id, output = _new_output(storage.resolve_output_filename(output_name, stem, ".pptx"))
        result = await run_in_threadpool(
            office_service.pdf_to_pptx,
            source,
            output,
            mode=normalized_mode,
            page_range=page_range,
            dpi=dpi,
        )
        return _finish_output(
            output,
            operation="pdf-to-ppt",
            source_names=[original],
            params={"page_range": page_range or "全部", "mode": normalized_mode, "dpi": dpi},
            extras=result,
        )
    finally:
        if cleanup is not None:
            storage.remove_quietly(cleanup)


# ---------------------------------------------------------------------------
# 转换：图片
# ---------------------------------------------------------------------------


@app.post("/api/convert/images-to-pdf")
async def images_to_pdf(
    files: list[UploadFile] = File(...),
    page_mode: str = Form("original"),
    orientation: str = Form("portrait"),
    margin: float = Form(0),
    margin_unit: str = Form("mm"),
    output_name: str = Form(""),
) -> dict[str, Any]:
    if not files:
        raise PDFStudioError("请至少选择一张图片", code="no_images")
    if len(files) > config.MAX_IMAGES:
        raise PDFStudioError(
            f"一次最多合成 {config.MAX_IMAGES} 张图片，请分批处理", code="too_many_images"
        )
    if page_mode not in {"original", "a4"}:
        raise PDFStudioError("页面尺寸仅支持 original 或 a4", code="invalid_page_mode")
    if page_mode == "a4" and orientation not in {"portrait", "landscape"}:
        raise PDFStudioError("A4 方向仅支持 portrait 或 landscape", code="invalid_orientation")
    names = [upload.filename or "image" for upload in files]
    for name in names:
        _require_suffix(name, config.IMAGE_EXTENSIONS, "图片合成 PDF")
    batch_dir = config.UPLOAD_DIR / f"batch_{uuid.uuid4().hex}"
    batch_dir.mkdir(parents=True, exist_ok=True)
    try:
        saved: list[Path] = []
        for upload in files:
            path, _ = await storage.save_upload(upload, batch_dir)
            saved.append(path)
        stem = storage.safe_stem(names[0])
        if len(saved) > 1:
            stem += f"_等{len(saved)}张图片"
        file_id, output = _new_output(storage.resolve_output_filename(output_name, stem, ".pdf"))
        result = await run_in_threadpool(
            image_service.images_to_pdf,
            saved,
            output,
            page_mode=page_mode,
            orientation=orientation,
            margin=margin,
            margin_unit=margin_unit,
        )
        extras = dict(result)
        extras["source_names"] = names
        return _finish_output(
            output,
            operation="images-to-pdf",
            source_names=names,
            params={
                "page_mode": page_mode,
                "orientation": orientation if page_mode == "a4" else "auto",
                "margin": margin if page_mode == "a4" else 0,
                "margin_unit": margin_unit if page_mode == "a4" else "mm",
                "image_count": len(saved),
            },
            extras=extras,
        )
    finally:
        storage.remove_quietly(batch_dir)


@app.post("/api/convert/pdf-to-long-image")
async def pdf_to_long_image(
    file: UploadFile | None = File(None),
    doc_id: str | None = Form(None),
    dpi: int = Form(config.DEFAULT_LONG_IMAGE_DPI),
    page_range: str | None = Form(None),
    output_name: str = Form(""),
    mode: str = Form("long"),
    page_gap: int = Form(16),
    background: str = Form("#FFFFFF"),
    separator_color: str = Form("#D9DEE8"),
    jpg_quality: int = Form(90),
    oversize_strategy: str = Form("downscale"),
) -> dict[str, Any]:
    source, original, cleanup = await _new_pdf_source(file, doc_id)
    try:
        stem = storage.safe_stem(original)
        file_id = storage.new_file_id()
        output_base = config.OUTPUT_DIR / f"{file_id}__{stem}"
        result = await run_in_threadpool(
            image_service.pdf_to_long_image,
            source,
            output_base,
            dpi=dpi,
            page_range=page_range,
            page_gap=page_gap,
            background=background,
            separator_color=separator_color,
            jpg_quality=jpg_quality,
            mode=mode,
            oversize_strategy=oversize_strategy,
        )
        output_path = Path(result["path"])
        if not output_path.exists():
            raise PDFStudioError("转换完成但未找到输出文件", code="output_missing", status_code=500)
        # 超长保护可能将 JPG 改为分段 ZIP，待渲染结束再确定后缀。
        if output_name:
            fallback = Path(storage.display_name_for(output_path)).stem
            name = storage.resolve_output_filename(output_name, fallback, output_path.suffix)
            target = storage.output_path_for(file_id, name)
            if target.name != output_path.name:
                output_path = output_path.rename(target)
        extras = {key: value for key, value in result.items() if key != "path"}
        return _finish_output(
            output_path,
            operation="pdf-to-long-image",
            source_names=[original],
            params={
                "dpi": dpi,
                "page_range": page_range or "全部",
                "mode": mode,
                "page_gap": page_gap,
                "background": background,
                "separator_color": separator_color,
                "jpg_quality": jpg_quality,
                "oversize_strategy": oversize_strategy,
                "notice": result.get("notice"),
            },
            extras=extras,
        )
    finally:
        if cleanup is not None:
            storage.remove_quietly(cleanup)


# ---------------------------------------------------------------------------
# 阅读器
# ---------------------------------------------------------------------------


@app.post("/api/reader/open")
async def reader_open(file: UploadFile = File(...)) -> dict[str, Any]:
    original = file.filename or "document.pdf"
    _require_suffix(original, config.PDF_EXTENSIONS, "PDF 阅读器")
    path, original = await storage.save_upload(file, config.READER_UPLOAD_DIR)
    try:
        info = await run_in_threadpool(reader_service.open_pdf, path, original)
        return info
    except Exception:
        storage.remove_quietly(path)
        raise


@app.get("/api/reader/{doc_id}/info")
def reader_info(doc_id: str) -> dict[str, Any]:
    return reader_service.get_info(doc_id)


@app.get("/api/reader/{doc_id}/page/{page_num}")
def reader_page(
    doc_id: str,
    page_num: int,
    zoom: float | None = Query(None, ge=0.05, le=8.0),
    dpi: int | None = Query(None, ge=36, le=600),
    rotation: int = Query(0, ge=0, le=360),
    fmt: Literal["png", "webp", "jpeg", "jpg"] = Query("png", alias="format"),
) -> Response:
    data, mime, width, height = reader_service.render_page(
        doc_id, page_num, zoom=zoom, dpi=dpi, rotation=rotation, fmt=fmt
    )
    return Response(
        content=data,
        media_type=mime,
        headers={
            "Cache-Control": "private, max-age=3600",
            "X-Image-Width": str(width),
            "X-Image-Height": str(height),
        },
    )


@app.get("/api/reader/{doc_id}/thumb/{page_num}")
def reader_thumb(doc_id: str, page_num: int) -> Response:
    data = reader_service.render_thumbnail(doc_id, page_num)
    return Response(
        content=data,
        media_type="image/png",
        headers={"Cache-Control": "private, max-age=3600"},
    )


@app.get("/api/reader/{doc_id}/search")
def reader_search(
    doc_id: str,
    q: str = Query(..., min_length=1, max_length=200),
    rotation: int = Query(0, ge=0, le=360),
    limit: int = Query(config.MAX_SEARCH_RESULTS, ge=1, le=config.MAX_SEARCH_RESULTS),
) -> dict[str, Any]:
    return reader_service.search(doc_id, q, rotation=rotation, limit=limit)


# ---------------------------------------------------------------------------
# 文件下载、预览、打开所在目录
# ---------------------------------------------------------------------------


@app.get("/api/files/{file_id}/download")
def file_download(file_id: str) -> FileResponse:
    path = storage.find_output(file_id)
    return FileResponse(
        path,
        media_type=storage.mime_for(path),
        filename=storage.display_name_for(path),
        content_disposition_type="attachment",
        headers={"Cache-Control": "private, no-store"},
    )


@app.get("/api/files/{file_id}/preview")
def file_preview(file_id: str) -> FileResponse:
    path = storage.find_output(file_id)
    return FileResponse(
        path,
        media_type=storage.mime_for(path),
        filename=storage.display_name_for(path),
        content_disposition_type="inline",
        headers={"Cache-Control": "private, max-age=1800"},
    )


@app.post("/api/files/{file_id}/reveal")
def file_reveal(file_id: str) -> dict[str, Any]:
    path = storage.find_output(file_id)
    storage.reveal_path(path)
    return {"ok": True, "file_id": file_id}


@app.post("/api/open-output-dir")
def open_output_dir() -> dict[str, Any]:
    """浏览器调试模式下也可打开输出目录（桌面版优先使用 pywebview JS API）。"""

    config.ensure_dirs()
    storage.reveal_path(config.OUTPUT_DIR)
    return {"ok": True}


# ---------------------------------------------------------------------------
# SSE 与本地 OCR
# ---------------------------------------------------------------------------


def _sse_line(event: dict[str, Any]) -> str:
    event_type = "".join(
        char for char in str(event.get("type") or "message") if char.isalnum() or char in "_-"
    ) or "message"
    data = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
    return f"event: {event_type}\ndata: {data}\n\n"


def _sse_response(events: Any, *, cleanup: Any = None) -> StreamingResponse:
    def generate():
        try:
            for event in events:
                yield _sse_line(event)
        finally:
            if cleanup is not None:
                cleanup()

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


async def _prepare_ocr_source(
    file: UploadFile | None,
    files: list[UploadFile] | None,
    doc_id: str | None,
) -> dict[str, Any]:
    """保存 OCR 输入到独立临时目录，返回 pdf_path 或 image_paths 与清理句柄。"""

    if doc_id and doc_id.strip():
        path, filename = reader_service.get_source(doc_id.strip())
        return {
            "pdf_path": path,
            "image_paths": [],
            "source_names": [filename],
            "cleanup": None,
        }
    uploads: list[UploadFile] = []
    if file is not None and file.filename:
        uploads.append(file)
    for upload in files or []:
        if upload is not None and upload.filename:
            uploads.append(upload)
    if not uploads:
        raise PDFStudioError("请选择一个扫描版 PDF，或多张图片", code="no_ocr_input")
    temp_dir = config.UPLOAD_DIR / f"ocr_src_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    try:
        saved: list[tuple[Path, str]] = []
        for upload in uploads:
            path, original = await storage.save_upload(upload, temp_dir)
            saved.append((path, original))
        pdf_items = [(path, name) for path, name in saved if Path(name).suffix.lower() in config.PDF_EXTENSIONS]
        image_items = [(path, name) for path, name in saved if Path(name).suffix.lower() in config.IMAGE_EXTENSIONS]
        unsupported = [name for _, name in saved if not (Path(name).suffix.lower() in config.PDF_EXTENSIONS or Path(name).suffix.lower() in config.IMAGE_EXTENSIONS)]
        if unsupported:
            raise PDFStudioError(
                f"OCR 仅支持 PDF 与常见图片格式，不支持：{'、'.join(unsupported[:3])}",
                code="unsupported_format",
            )
        if pdf_items:
            if len(saved) != 1 or image_items:
                raise PDFStudioError(
                    "OCR 一次仅支持 1 个 PDF；如需识别多张图片，请全选图片，不要混合 PDF 与图片",
                    code="invalid_ocr_source",
                )
            return {
                "pdf_path": pdf_items[0][0],
                "image_paths": [],
                "source_names": [pdf_items[0][1]],
                "cleanup": temp_dir,
            }
        if len(image_items) > config.OCR_MAX_IMAGES:
            raise PDFStudioError(
                f"一次最多识别 {config.OCR_MAX_IMAGES} 张图片，请分批处理", code="too_many_images"
            )
        return {
            "pdf_path": None,
            "image_paths": [path for path, _ in image_items],
            "source_names": [name for _, name in image_items],
            "cleanup": temp_dir,
        }
    except Exception:
        storage.remove_quietly(temp_dir)
        raise


class OCRExportRequest(BaseModel):
    output_name: str = ""
    job_id: str = Field(min_length=1, max_length=80)
    format: Literal["txt", "md", "docx"] = "txt"


class OCRSearchablePdfRequest(BaseModel):
    output_name: str = ""
    job_id: str = Field(min_length=1, max_length=80)


@app.post("/api/ocr/recognize")
async def ocr_recognize(
    file: UploadFile | None = File(None),
    files: list[UploadFile] | None = File(None),
    doc_id: str | None = Form(None),
    page_range: str | None = Form(None),
    dpi: int = Form(config.OCR_DPI_DEFAULT),
) -> dict[str, Any]:
    source = await _prepare_ocr_source(file, files, doc_id)
    try:
        return await run_in_threadpool(
            ocr_service.ocr_service.recognize,
            pdf_path=source["pdf_path"],
            image_paths=source["image_paths"],
            source_names=source["source_names"],
            page_range=page_range,
            dpi=dpi,
        )
    finally:
        storage.remove_quietly(source["cleanup"])


@app.post("/api/ocr/recognize/stream")
async def ocr_recognize_stream(
    file: UploadFile | None = File(None),
    files: list[UploadFile] | None = File(None),
    doc_id: str | None = Form(None),
    page_range: str | None = Form(None),
    dpi: int = Form(config.OCR_DPI_DEFAULT),
) -> StreamingResponse:
    source = await _prepare_ocr_source(file, files, doc_id)
    events = ocr_service.ocr_service.stream_recognize(
        pdf_path=source["pdf_path"],
        image_paths=source["image_paths"],
        source_names=source["source_names"],
        page_range=page_range,
        dpi=dpi,
    )
    return _sse_response(events, cleanup=lambda: storage.remove_quietly(source["cleanup"]))


@app.post("/api/ocr/export")
async def ocr_export(payload: OCRExportRequest) -> dict[str, Any]:
    job = ocr_service.ocr_service.get_job(payload.job_id)
    stem = storage.safe_stem(job.source_label, "ocr")
    file_id, output = _new_output(storage.resolve_output_filename(payload.output_name, f"{stem}_OCR", payload.format))
    result = await run_in_threadpool(ocr_service.ocr_service.export_job, job, payload.format, output)
    return _finish_output(
        output,
        operation="ocr-export",
        source_names=list(job.source_names),
        params={
            "job_id": job.job_id,
            "format": payload.format,
            "pages": list(job.page_numbers),
            "dpi": job.dpi,
            "page_count": len(job.pages),
        },
        extras={**result, "job_id": job.job_id, "page_count": len(job.pages)},
    )


@app.post("/api/ocr/searchable-pdf")
async def ocr_searchable_pdf(payload: OCRSearchablePdfRequest) -> dict[str, Any]:
    job = ocr_service.ocr_service.get_job(payload.job_id)
    stem = storage.safe_stem(job.source_label, "ocr")
    file_id, output = _new_output(storage.resolve_output_filename(payload.output_name, f"{stem}_可搜索双层", ".pdf"))
    result = await run_in_threadpool(ocr_service.ocr_service.build_searchable_pdf, job, output)
    return _finish_output(
        output,
        operation="ocr-searchable-pdf",
        source_names=list(job.source_names),
        params={
            "job_id": job.job_id,
            "pages": list(job.page_numbers),
            "dpi": job.dpi,
            "page_count": len(job.pages),
        },
        extras={**result, "job_id": job.job_id},
    )


# ---------------------------------------------------------------------------
# AI 设置、连通性测试、SSE 总结/问答与导出
# ---------------------------------------------------------------------------


class AISettingsUpdate(BaseModel):
    provider_preset: str | None = Field(None, max_length=40)
    base_url: str | None = Field(None, max_length=600)
    api_key: str | None = Field(None, max_length=4000)
    clear_api_key: bool = False
    model: str | None = Field(None, max_length=200)
    temperature: float | None = Field(None, ge=0, le=2)
    max_chunk_chars: int | None = Field(None, ge=config.AI_MIN_CHUNK_CHARS, le=config.AI_MAX_CHUNK_CHARS)
    auto_ocr_for_scan: bool | None = None


class AITestRequest(BaseModel):
    provider_preset: str | None = Field(None, max_length=40)
    base_url: str | None = Field(None, max_length=600)
    api_key: str | None = Field(None, max_length=4000)
    model: str | None = Field(None, max_length=200)
    temperature: float | None = Field(None, ge=0, le=2)
    max_chunk_chars: int | None = Field(None, ge=config.AI_MIN_CHUNK_CHARS, le=config.AI_MAX_CHUNK_CHARS)
    auto_ocr_for_scan: bool | None = None


class AIExportRequest(BaseModel):
    output_name: str = ""
    format: Literal["md", "docx"]
    title: str = Field(min_length=1, max_length=160)
    content: str = Field(min_length=1)
    kind: Literal["summary", "chat", "other"] = "summary"


class AISessionSummaryPayload(BaseModel):
    mode: str | None = Field(None, max_length=40)
    mode_label: str | None = Field(None, max_length=80)
    page_range: str | None = Field(None, max_length=200)
    content: str | None = Field(None, max_length=500_000)
    meta: dict[str, Any] | None = None
    updated_at: str | None = Field(None, max_length=80)


class AISessionChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=100_000)
    created_at: str | None = Field(None, max_length=80)


class AISessionSaveRequest(BaseModel):
    doc_name: str | None = Field(None, max_length=300)
    page_count: int | None = Field(None, ge=0, le=1_000_000)
    summary: AISessionSummaryPayload | None = None
    chat_messages: list[AISessionChatMessage] | None = Field(None, max_length=500)
    updated_at: str | None = Field(None, max_length=80)


@app.get("/api/ai/settings")
def ai_get_settings() -> dict[str, Any]:
    return ai_service.get_public_settings()


@app.put("/api/ai/settings")
def ai_put_settings(payload: AISettingsUpdate) -> dict[str, Any]:
    data = payload.model_dump(exclude_unset=True)
    return ai_service.update_settings(data)


@app.post("/api/ai/test")
def ai_test(payload: AITestRequest | None = None) -> dict[str, Any]:
    overrides = payload.model_dump(exclude_none=True, exclude_unset=True) if payload is not None else None
    return ai_service.test_connection(overrides)


def _optional_int(value: Any, field_name: str) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise PDFStudioError(f"{field_name} 必须为整数", code="invalid_ai_request")
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise PDFStudioError(f"{field_name} 必须为整数", code="invalid_ai_request") from exc


async def _parse_ai_request(request: Request) -> tuple[dict[str, Any], Path, list[str], Path | None]:
    """同时支持 JSON（doc_id）与 multipart（上传 PDF）的 AI SSE 请求。"""

    content_type = (request.headers.get("content-type") or "").lower()
    data: dict[str, Any] = {}
    upload: UploadFile | None = None
    if content_type.startswith("multipart/form-data"):
        try:
            form = await request.form()
        except Exception as exc:
            raise PDFStudioError(f"无法解析上传表单：{exc}", code="invalid_ai_request") from exc
        for key in (
            "doc_id",
            "mode",
            "custom_prompt",
            "page_range",
            "question",
            "history",
            "summary",
            "max_chunk_chars",
        ):
            value = form.get(key)
            if isinstance(value, str):
                data[key] = value
        history_value = data.get("history")
        if isinstance(history_value, str) and history_value.strip():
            try:
                data["history"] = json.loads(history_value)
            except json.JSONDecodeError as exc:
                raise PDFStudioError("history 参数应为 JSON 数组", code="invalid_ai_request") from exc
        candidate = form.get("file")
        if candidate is not None and getattr(candidate, "filename", None):
            if hasattr(candidate, "read"):
                upload = candidate  # type: ignore[assignment]
    else:
        try:
            payload = await request.json()
        except Exception as exc:
            raise PDFStudioError("请求体应为 JSON 或 multipart/form-data", code="invalid_ai_request") from exc
        if not isinstance(payload, dict):
            raise PDFStudioError("请求体应为 JSON 对象", code="invalid_ai_request")
        data = payload

    doc_id = str(data.get("doc_id") or "").strip()
    pdf_path: Path | None = None
    source_names: list[str] = []
    cleanup: Path | None = None
    if doc_id:
        pdf_path, filename = reader_service.get_source(doc_id)
        source_names = [filename]
    elif upload is not None:
        original = upload.filename or "document.pdf"
        _require_suffix(original, config.PDF_EXTENSIONS, "AI 文档分析")
        pdf_path, original = await storage.save_upload(upload, config.UPLOAD_DIR)
        cleanup = pdf_path
        source_names = [original]
    else:
        raise PDFStudioError("请先在阅读器中打开 PDF，或上传一个 PDF 文件", code="missing_pdf")
    return data, pdf_path, source_names, cleanup


@app.post("/api/ai/summarize")
async def ai_summarize(request: Request) -> StreamingResponse:
    data, pdf_path, _source_names, cleanup = await _parse_ai_request(request)
    try:
        settings = ai_service.load_settings(include_secret=True)
        ai_service.validate_ai_ready(settings)
        mode = str(data.get("mode") or "summary").strip().lower()
        if mode not in ai_service.SUMMARY_MODES:
            raise PDFStudioError(
                "总结模式仅支持 summary（核心速览）、outline（章节大纲）、contract（合同审查）或 paper（论文精读）",
                code="invalid_summary_mode",
            )
        custom_prompt = data.get("custom_prompt")
        if custom_prompt is not None and not isinstance(custom_prompt, str):
            custom_prompt = str(custom_prompt)
        page_range = data.get("page_range")
        if page_range is not None and not isinstance(page_range, str):
            page_range = str(page_range)
        max_chunk_chars = _optional_int(data.get("max_chunk_chars"), "max_chunk_chars")
        events = ai_service.stream_summary(
            pdf_path,
            settings=settings,
            mode=mode,
            custom_prompt=custom_prompt,
            page_range=page_range,
            max_chunk_chars=max_chunk_chars,
        )
        return _sse_response(events, cleanup=lambda: storage.remove_quietly(cleanup))
    except Exception:
        storage.remove_quietly(cleanup)
        raise


@app.post("/api/ai/chat")
async def ai_chat(request: Request) -> StreamingResponse:
    data, pdf_path, _source_names, cleanup = await _parse_ai_request(request)
    try:
        settings = ai_service.load_settings(include_secret=True)
        ai_service.validate_ai_ready(settings)
        question = data.get("question")
        if not isinstance(question, str) or not question.strip():
            raise PDFStudioError("请输入要追问的问题", code="empty_question")
        history = data.get("history")
        if history is None:
            history = []
        if not isinstance(history, list):
            raise PDFStudioError("history 参数应为消息数组", code="invalid_ai_request")
        summary = data.get("summary")
        if summary is not None and not isinstance(summary, str):
            summary = str(summary)
        page_range = data.get("page_range")
        if page_range is not None and not isinstance(page_range, str):
            page_range = str(page_range)
        max_chunk_chars = _optional_int(data.get("max_chunk_chars"), "max_chunk_chars")
        events = ai_service.stream_chat_answer(
            pdf_path,
            settings=settings,
            question=question,
            history=history,
            summary=summary,
            page_range=page_range,
            max_chunk_chars=max_chunk_chars,
        )
        return _sse_response(events, cleanup=lambda: storage.remove_quietly(cleanup))
    except Exception:
        storage.remove_quietly(cleanup)
        raise


@app.post("/api/ai/export")
async def ai_export(payload: AIExportRequest) -> dict[str, Any]:
    title = payload.title.strip()
    content = payload.content.strip()
    if not title or not content:
        raise PDFStudioError("导出标题与内容不能为空", code="empty_ai_export")
    stem = storage.safe_stem(title, "ai_export")
    file_id, output = _new_output(storage.resolve_output_filename(payload.output_name, stem, payload.format))
    result = await run_in_threadpool(ai_service.export_ai_content, payload.format, title, content, output)
    return _finish_output(
        output,
        operation="ai-export",
        source_names=[title],
        params={"format": payload.format, "kind": payload.kind, "chars": len(content), "title": title},
        extras={**result, "content_kind": payload.kind},
    )


@app.get("/api/ai/sessions")
def ai_sessions_list() -> dict[str, Any]:
    items = ai_service.list_ai_sessions()
    return {"items": items, "total": len(items)}


@app.get("/api/ai/sessions/{session_key}")
def ai_sessions_get(session_key: str) -> dict[str, Any]:
    return ai_service.get_ai_session(session_key)


@app.put("/api/ai/sessions/{session_key}")
def ai_sessions_put(session_key: str, payload: AISessionSaveRequest) -> dict[str, Any]:
    return ai_service.save_ai_session(session_key, payload.model_dump(exclude_unset=True))


@app.delete("/api/ai/sessions/{session_key}")
def ai_sessions_delete(session_key: str) -> dict[str, Any]:
    ai_service.delete_ai_session(session_key)
    return {"ok": True, "session_key": session_key}


# ---------------------------------------------------------------------------
# GitHub 自动更新
# ---------------------------------------------------------------------------


class UpdateSettingsUpdate(BaseModel):
    repo: str | None = Field(None, max_length=600)
    channel: Literal["auto", "release", "source"] | None = None
    branch: str | None = Field(None, max_length=200)
    auto_check: bool | None = None
    token: str | None = Field(None, max_length=4000)
    clear_token: bool = False


class UpdateCheckRequest(BaseModel):
    repo: str | None = Field(None, max_length=600)
    channel: Literal["auto", "release", "source"] | None = None
    branch: str | None = Field(None, max_length=200)
    token: str | None = Field(None, max_length=4000)


class UpdateApplyRequest(UpdateCheckRequest):
    mode: Literal["auto", "source", "installer"] = "auto"


class UpdateOpenUrlRequest(BaseModel):
    url: str = Field(min_length=1, max_length=800)


def _update_overrides(payload: UpdateCheckRequest | None) -> dict[str, Any] | None:
    if payload is None:
        return None
    data = payload.model_dump(exclude_unset=True, exclude_none=True)
    data.pop("mode", None)
    return data or None


@app.get("/api/update/settings")
def update_get_settings() -> dict[str, Any]:
    return update_service.get_public_settings()


@app.put("/api/update/settings")
def update_put_settings(payload: UpdateSettingsUpdate) -> dict[str, Any]:
    return update_service.update_settings(payload.model_dump(exclude_unset=True, exclude_none=True))


@app.post("/api/update/check")
def update_check(payload: UpdateCheckRequest | None = None) -> dict[str, Any]:
    """检查更新；body 可携带未保存草稿参数，省略时使用已保存配置。"""

    return update_service.check_for_update(_update_overrides(payload))


@app.post("/api/update/apply")
def update_apply(payload: UpdateApplyRequest | None = None) -> dict[str, Any]:
    """下载并应用更新；``mode`` 支持 auto / source / installer。"""

    overrides = _update_overrides(payload)
    mode = payload.mode if payload is not None else "auto"
    return update_service.apply_update(overrides, mode=mode)


@app.post("/api/update/reveal")
def update_reveal() -> dict[str, Any]:
    """在资源管理器中显示最近下载的安装包；没有安装包时打开 data/updates。"""

    config.ensure_dirs()
    installer = update_service.get_last_installer_path()
    target = installer if installer is not None else config.UPDATES_DIR
    storage.reveal_path(target)
    return {"ok": True, "path": str(target), "is_file": installer is not None}


@app.post("/api/update/open-url")
def update_open_url(payload: UpdateOpenUrlRequest) -> dict[str, Any]:
    """在系统默认浏览器中安全打开 GitHub 页面（仅允许 https://github.com/...）。"""

    url = update_service.safe_github_url(payload.url)
    try:
        opened = bool(webbrowser.open(url, new=2))
    except Exception as exc:  # 浏览器打开失败时由前端回退为复制链接
        raise PDFStudioError(
            f"无法打开系统浏览器：{exc}", code="open_url_failed", status_code=500
        ) from exc
    if not opened:
        raise PDFStudioError(
            "无法打开系统浏览器，请手动复制链接后在浏览器中打开。",
            code="open_url_failed",
            status_code=500,
        )
    return {"ok": True, "opened": True, "url": url}


# ---------------------------------------------------------------------------
# 历史记录
# ---------------------------------------------------------------------------


@app.get("/api/history")
def get_history(limit: int = Query(200, ge=1, le=config.MAX_HISTORY_ITEMS)) -> dict[str, Any]:
    all_items = load_history()
    return {"items": all_items[:limit], "total": len(all_items)}


@app.delete("/api/history/{item_id}")
def remove_history(item_id: str) -> dict[str, Any]:
    if not delete_history(item_id):
        raise NotFoundError("未找到对应的历史记录", code="history_not_found")
    return {"ok": True, "id": item_id}


# ---------------------------------------------------------------------------
# 静态前端（放在 API 路由之后挂载，避免遮挡接口）
# ---------------------------------------------------------------------------


@app.get("/", include_in_schema=False)
def index_page() -> FileResponse:
    index = config.FRONTEND_DIR / "index.html"
    if not index.exists():
        raise NotFoundError("前端资源缺失，请确认 frontend/index.html 存在", code="frontend_missing")
    return FileResponse(
        index,
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


app.mount(
    "/static",
    StaticFiles(directory=str(config.FRONTEND_DIR), check_dir=False),
    name="static",
)


__all__ = ["app"]
