"""上传文件保存、输出文件登记与系统文件夹操作。"""

from __future__ import annotations

import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import config
from .errors import NotFoundError, PDFStudioError
from .models import now_iso

FILE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_WINDOWS_RESERVED = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
_INVALID_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

_MIME_BY_SUFFIX = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/msword",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".gif": "image/gif",
    ".zip": "application/zip",
    ".txt": "text/plain",
    ".md": "text/markdown",
}

_KIND_BY_SUFFIX = {
    ".pdf": "pdf",
    ".docx": "docx",
    ".pptx": "pptx",
    ".jpg": "image",
    ".jpeg": "image",
    ".png": "image",
    ".webp": "image",
    ".bmp": "image",
    ".tif": "image",
    ".tiff": "image",
    ".gif": "image",
    ".zip": "zip",
}


def new_file_id() -> str:
    return secrets.token_hex(16)


_STAGED_TTL = 600
_STAGED_LIMIT = 512
_staged: dict[str, tuple[Path, float]] = {}
_staged_lock = threading.Lock()


def _prune_staged(now: float, reserve: int = 0) -> None:
    # 持锁调用。登记顺序即过期顺序，只移除映射，不删除用户文件。
    while _staged:
        oldest = next(iter(_staged))
        if _staged[oldest][1] > now and len(_staged) + reserve <= _STAGED_LIMIT:
            break
        del _staged[oldest]


def stage_desktop_files(paths: list[Path]) -> list[dict[str, Any]]:
    """仅由原生对话框登记，整批检查通过后再发布 ID。"""
    if len(paths) > _STAGED_LIMIT:
        raise ValueError(f"一次最多选择 {_STAGED_LIMIT} 个文件")
    files = []
    for path in paths:
        if not path.is_file():
            raise ValueError(f"文件不存在：{path.name}")
        files.append({
            "staged_id": new_file_id(), "name": path.name,
            "size": path.stat().st_size, "mime": mime_for(path),
        })
    with _staged_lock:
        now = time.monotonic()
        _prune_staged(now, len(files))
        for item, path in zip(files, paths):
            _staged[item["staged_id"]] = (path, now + _STAGED_TTL)
    return files


def stage_desktop_file(path: Path) -> dict[str, Any]:
    """登记单个本地文件（原生选择对话框 / 桌面“打开方式”启动参数共用）。

    只返回不透明的 staged_id 与展示元数据，前端无法借此读取任意路径；
    实际读取只能通过受控的 ``/api/desktop/staged/{staged_id}`` 接口。
    """

    return stage_desktop_files([Path(path)])[0]


def find_staged(staged_id: str) -> Path:
    with _staged_lock:
        _prune_staged(time.monotonic())
        entry = _staged.get(staged_id)
    if not entry or not entry[0].is_file():
        raise NotFoundError("文件不存在或已过期，请重新选择")
    return entry[0]


def sanitize_filename(name: str, fallback: str = "file") -> str:
    """清理为安全的 Windows 文件名（保留中文与后缀）。"""

    raw = (name or "").replace("\\", "/").split("/")[-1].strip()
    raw = _INVALID_CHARS.sub("_", raw).rstrip(" .")
    if not raw:
        raw = fallback
    stem, suffix = Path(raw).stem, Path(raw).suffix
    if not stem:
        stem = fallback
    if stem.upper() in _WINDOWS_RESERVED:
        stem = f"_{stem}"
    stem = stem[:110].rstrip(" .") or fallback
    suffix = suffix[:20]
    return f"{stem}{suffix}"


def safe_stem(name: str, fallback: str = "document") -> str:
    clean = sanitize_filename(name, fallback)
    return (Path(clean).stem or fallback)[:80].strip(" .") or fallback


def resolve_output_filename(custom_name: str | None, fallback_stem: str, extension: str) -> str:
    """仅使用末级文件名，扩展名由导出格式决定。"""
    suffix = "." + extension.lstrip(".").lower()

    def clean(value: str) -> str:
        leaf = value.replace("\\", "/").split("/")[-1]
        leaf = _INVALID_CHARS.sub("", leaf)
        return re.sub(r"^[\s.]+|[\s.]+$", "", re.sub(r"[\x7f-\x9f]", "", leaf))

    stem = clean(custom_name or "")
    while stem.lower().endswith(suffix):
        stem = clean(stem[:-len(suffix)])
    stem = clean((stem or clean(fallback_stem))[:110]) or "document"
    if stem.split(".", 1)[0].rstrip().upper() in _WINDOWS_RESERVED:
        stem = "_" + stem
    return stem + suffix


def output_path_for(file_id: str, display_name: str) -> Path:
    """生成带 file_id 前缀的输出路径；展示名保存在 ``__`` 之后。"""

    if not FILE_ID_RE.fullmatch(file_id):
        raise ValueError("invalid file id")
    config.OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    return config.OUTPUT_DIR / f"{file_id}__{sanitize_filename(display_name)}"


def find_output(file_id: str) -> Path:
    if not FILE_ID_RE.fullmatch(file_id):
        raise NotFoundError("文件编号格式不正确", code="invalid_file_id")
    config.OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    matches = sorted(path for path in config.OUTPUT_DIR.glob(f"{file_id}__*") if path.is_file())
    if not matches:
        raise NotFoundError("文件不存在或已被移动", code="file_not_found")
    path = matches[0].resolve()
    if not config.is_path_within(path, config.OUTPUT_DIR):
        raise NotFoundError("文件路径不安全", code="file_not_found")
    return path


def display_name_for(path: Path) -> str:
    name = path.name
    if "__" in name:
        return name.split("__", 1)[1]
    return name


def mime_for(path: Path | str) -> str:
    suffix = Path(path).suffix.lower()
    return _MIME_BY_SUFFIX.get(suffix) or mimetypes.guess_type(str(path))[0] or "application/octet-stream"


def output_kind_for(path: Path | str) -> str:
    suffix = Path(path).suffix.lower()
    return _KIND_BY_SUFFIX.get(suffix, "other")


def describe_output(path: Path, *, created_at: str | None = None) -> dict[str, Any]:
    path = path.resolve()
    name = display_name_for(path)
    match = re.match(r"^([0-9a-f]{32})__", path.name)
    file_id = match.group(1) if match else path.stem
    kind = output_kind_for(path)
    return {
        "file_id": file_id,
        "name": name,
        "size_bytes": path.stat().st_size,
        "mime": mime_for(path),
        "kind": kind,
        "previewable": kind in {"pdf", "image"},
        "created_at": created_at or now_iso(),
        "download_url": f"/api/files/{file_id}/download",
        "preview_url": f"/api/files/{file_id}/preview",
    }


async def save_upload(
    upload: Any,
    dest_dir: Path,
    *,
    filename: str | None = None,
    max_bytes: int | None = None,
) -> tuple[Path, str]:
    """将 UploadFile 以分块方式保存到目标目录，返回 (绝对路径, 原始文件名)。"""

    limit = max_bytes if max_bytes is not None else config.MAX_UPLOAD_BYTES
    original = filename or getattr(upload, "filename", None) or "upload"
    safe = sanitize_filename(original)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"{uuid.uuid4().hex}__{safe}"
    total = 0
    try:
        with dest.open("wb") as fh:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise PDFStudioError(
                        f"文件过大，单个文件上限为 {limit // (1024 * 1024)} MB",
                        code="file_too_large",
                        status_code=413,
                    )
                fh.write(chunk)
        if total == 0:
            raise PDFStudioError("上传的文件为空，请重新选择", code="empty_file", status_code=400)
    except Exception:
        remove_quietly(dest)
        raise
    return dest.resolve(), original


def remove_quietly(path: Path | str | None) -> None:
    if not path:
        return
    try:
        candidate = Path(path)
        if candidate.is_file():
            candidate.unlink()
        elif candidate.is_dir():
            shutil.rmtree(candidate, ignore_errors=True)
    except OSError:
        pass


def output_relative_hint() -> str:
    try:
        return str(config.OUTPUT_DIR.relative_to(config.WORK_DIR))
    except ValueError:
        return str(config.OUTPUT_DIR)


def reveal_path(path: Path | str) -> None:
    """在系统文件管理器中显示文件或打开目录。"""

    target = Path(path).resolve()
    try:
        if sys.platform == "win32":
            if target.is_dir():
                os.startfile(str(target))  # type: ignore[attr-defined]
            elif target.exists():
                subprocess.Popen(["explorer.exe", "/select,", str(target)])
            else:
                raise FileNotFoundError(str(target))
        elif sys.platform == "darwin":
            if target.is_dir():
                subprocess.Popen(["open", str(target)])
            else:
                subprocess.Popen(["open", "-R", str(target)])
        else:
            folder = target if target.is_dir() else target.parent
            subprocess.Popen(["xdg-open", str(folder)])
    except OSError as exc:
        raise PDFStudioError(f"无法打开所在文件夹：{exc}", code="reveal_failed", status_code=500) from exc
