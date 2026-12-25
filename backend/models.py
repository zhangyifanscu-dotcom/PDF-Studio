"""Pydantic 数据结构与转换历史记录读写工具。"""

from __future__ import annotations

import json
import os
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from . import config


def now_iso() -> str:
    """带本地时区信息的 ISO 时间字符串。"""

    return datetime.now().astimezone().isoformat(timespec="seconds")


class FileInfo(BaseModel):
    file_id: str
    name: str
    size_bytes: int
    mime: str
    kind: Literal["pdf", "docx", "pptx", "image", "zip", "other"]
    previewable: bool = False
    created_at: str
    download_url: str
    preview_url: str


class HistoryItem(BaseModel):
    id: str
    operation: str
    source_names: list[str] = Field(default_factory=list)
    output_name: str
    file_id: str
    output_kind: str
    mime: str
    size_bytes: int
    created_at: str
    params: dict[str, Any] = Field(default_factory=dict)


class ReaderPageSize(BaseModel):
    page: int
    width: float
    height: float


class ReaderTocItem(BaseModel):
    level: int
    title: str
    page: int | None


class ReaderInfo(BaseModel):
    doc_id: str
    filename: str
    size_bytes: int
    page_count: int
    fingerprint: str = ""
    pages: list[ReaderPageSize]
    width: float
    height: float
    toc: list[ReaderTocItem]
    metadata: dict[str, str] = Field(default_factory=dict)


class SearchResult(BaseModel):
    index: int
    page: int
    snippet: str
    rects: list[list[float]]


class SearchResponse(BaseModel):
    query: str
    total: int
    truncated: bool = False
    results: list[SearchResult] = Field(default_factory=list)


class HistoryResponse(BaseModel):
    items: list[HistoryItem]
    total: int


_history_lock = threading.RLock()


def _history_path() -> Path:
    return config.HISTORY_FILE


def _load_unlocked() -> list[dict[str, Any]]:
    path = _history_path()
    if not path.exists():
        return []
    try:
        with path.open("r", encoding="utf-8") as fh:
            payload = json.load(fh)
        if isinstance(payload, dict):
            items = payload.get("items", [])
        elif isinstance(payload, list):
            items = payload
        else:
            items = []
        return [item for item in items if isinstance(item, dict)]
    except (OSError, json.JSONDecodeError):
        # 历史文件损坏不应影响转换功能，保留损坏文件并从空历史开始。
        return []


def _write_unlocked(items: list[dict[str, Any]]) -> None:
    path = _history_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump({"items": items}, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def load_history(limit: int | None = None) -> list[dict[str, Any]]:
    with _history_lock:
        items = _load_unlocked()
    if limit is not None:
        return items[:limit]
    return items


def add_history(
    *,
    operation: str,
    source_names: list[str],
    output_name: str,
    file_id: str,
    output_kind: str,
    mime: str,
    size_bytes: int,
    params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    item = {
        "id": uuid.uuid4().hex,
        "operation": operation,
        "source_names": source_names,
        "output_name": output_name,
        "file_id": file_id,
        "output_kind": output_kind,
        "mime": mime,
        "size_bytes": int(size_bytes),
        "created_at": now_iso(),
        "params": params or {},
    }
    with _history_lock:
        config.ensure_dirs()
        items = _load_unlocked()
        items.insert(0, item)
        if len(items) > config.MAX_HISTORY_ITEMS:
            items = items[: config.MAX_HISTORY_ITEMS]
        _write_unlocked(items)
    return item


def delete_history(item_id: str) -> bool:
    with _history_lock:
        items = _load_unlocked()
        kept = [item for item in items if item.get("id") != item_id]
        if len(kept) == len(items):
            return False
        _write_unlocked(kept)
        return True


def clear_history() -> None:
    """测试清理用。"""

    with _history_lock:
        _write_unlocked([])
