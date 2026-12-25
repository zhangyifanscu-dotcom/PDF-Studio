"""AI 文档总结与问答服务（OpenAI 兼容接口 / 本地 Ollama）。

设计要点：

* 配置持久化到 ``data/ai_settings.json``，对外接口永远不返回明文 API Key；
* 文档提取支持文本层、混合型与扫描型 PDF（自动 OCR 可选），并生成 ``--- 第 N 页 ---`` 页码标记；
* 长文档总结采用 Map-Reduce：按页边界分段提炼，再合并为最终结构化总结；
* 文档问答在长文档中按问题关键词给页面打分，选取最相关页面片段并加入摘要；
* 对外提供同步生成器，由 FastAPI 包装成 SSE；工作在线程中执行，状态与增量实时产出。
"""

from __future__ import annotations

import json
import math
import os
import queue
import re
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterator, Sequence
from urllib.parse import urlparse

import httpx
import pymupdf as fitz

from .. import config
from ..errors import NotFoundError, PDFStudioError
from ..models import now_iso
from .ocr_service import detect_pdf_text_profile, ocr_service
from .pdf_utils import format_page_range, parse_page_range

# ---------------------------------------------------------------------------
# 预设与默认配置
# ---------------------------------------------------------------------------

PRESET_ORDER = ("deepseek", "qwen", "zhipu", "kimi", "openai", "ollama")

PRESETS: dict[str, dict[str, Any]] = {
    "deepseek": {
        "id": "deepseek",
        "name": "DeepSeek",
        "base_url": "https://api.deepseek.com/v1",
        "default_model": "deepseek-chat",
        "requires_api_key": True,
        "description": "DeepSeek 官方 API，中文总结与问答性价比高",
        "key_placeholder": "sk-...",
    },
    "qwen": {
        "id": "qwen",
        "name": "通义千问 Qwen",
        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "default_model": "qwen-plus",
        "requires_api_key": True,
        "description": "阿里云百炼 OpenAI 兼容模式，支持 Qwen 系列模型",
        "key_placeholder": "sk-...",
    },
    "zhipu": {
        "id": "zhipu",
        "name": "智谱 GLM",
        "base_url": "https://open.bigmodel.cn/api/paas/v4",
        "default_model": "glm-4-flash",
        "requires_api_key": True,
        "description": "智谱开放平台 OpenAI 兼容接口（GLM-4 系列）",
        "key_placeholder": "API Key",
    },
    "kimi": {
        "id": "kimi",
        "name": "Kimi（月之暗面）",
        "base_url": "https://api.moonshot.cn/v1",
        "default_model": "moonshot-v1-8k",
        "requires_api_key": True,
        "description": "Moonshot Kimi 开放平台，长上下文文本理解",
        "key_placeholder": "sk-...",
    },
    "openai": {
        "id": "openai",
        "name": "OpenAI",
        "base_url": "https://api.openai.com/v1",
        "default_model": "gpt-4o-mini",
        "requires_api_key": True,
        "description": "OpenAI 官方 API，或兼容其协议的其他中转地址",
        "key_placeholder": "sk-...",
    },
    "ollama": {
        "id": "ollama",
        "name": "本地 Ollama",
        "base_url": "http://127.0.0.1:11434/v1",
        "default_model": "qwen2.5:7b",
        "requires_api_key": False,
        "description": "本机 Ollama（OpenAI 兼容模式），无需 API Key，完全本地推理",
        "key_placeholder": "可留空（本地 Ollama 默认不校验 Key）",
    },
}

_SETTINGS_LOCK = threading.RLock()
_AI_SESSIONS_LOCK = threading.RLock()
_AI_SESSION_KEY_RE = re.compile(r"^[\w.:-]{1,128}$")
_AI_SUMMARY_MAX_CHARS = 500_000
_AI_CHAT_MESSAGE_MAX_CHARS = 100_000
_AI_CHAT_MAX_MESSAGES = 500

_CJK_STOP_TERMS = {
    "什么",
    "怎么",
    "如何",
    "哪些",
    "哪个",
    "是否",
    "请问",
    "文档",
    "文中",
    "关于",
    "以及",
    "这个",
    "那个",
    "我们",
    "可以",
    "请帮",
    "帮我",
    "一下",
    "的是",
    "是什",
    "么样",
    "怎样",
    "能否",
    "告诉",
    "原文",
    "页码",
    "引用",
}
_EN_STOP_WORDS = {
    "the",
    "and",
    "for",
    "with",
    "what",
    "how",
    "why",
    "who",
    "when",
    "where",
    "which",
    "this",
    "that",
    "from",
    "about",
    "does",
    "did",
    "was",
    "were",
    "are",
    "is",
    "of",
    "to",
    "in",
    "on",
    "an",
    "a",
}

SUMMARY_MODES: dict[str, dict[str, str]] = {
    "summary": {
        "label": "核心速览",
        "instruction": "请先给出文档主题与 2–4 句总体概述，再用要点列出最重要的信息、关键数字、结论与行动建议（如有）。适合快速了解全文。",
    },
    "outline": {
        "label": "章节大纲",
        "instruction": "请按文档原有逻辑生成分层级的 Markdown 章节大纲（标题 / 子项），概括每个章节的核心内容，并为每个章节标注来源页码。",
    },
    "contract": {
        "label": "合同审查",
        "instruction": "请从合同与条款审查角度输出：1）文档性质、当事方与标的；2）核心权利义务及关键条款（付款、交付、期限、违约、解除、争议解决、保密等，以实际出现为准）；3）潜在风险、表述不明确或缺失之处；4）建议重点关注或核实的条款。仅做信息提炼，不构成法律意见。",
    },
    "paper": {
        "label": "论文精读",
        "instruction": "请按以下结构输出论文精读：研究问题与背景、数据与方法、主要发现、创新与贡献、局限与未来方向。重点保留方法名称、样本、指标与结论，并附来源页码。",
    },
}

ALLOWED_SETTINGS_FIELDS = (
    "provider_preset",
    "base_url",
    "model",
    "temperature",
    "max_chunk_chars",
    "auto_ocr_for_scan",
)


def _default_settings() -> dict[str, Any]:
    preset = PRESETS["deepseek"]
    return {
        "provider_preset": "deepseek",
        "base_url": preset["base_url"],
        "api_key": "",
        "model": preset["default_model"],
        "temperature": 0.3,
        "max_chunk_chars": config.AI_DEFAULT_MAX_CHUNK_CHARS,
        "auto_ocr_for_scan": True,
    }


def mask_api_key(api_key: str | None) -> str:
    """返回脱敏掩码，例如 ``sk-****1234``；绝不返回完整 Key。"""

    value = str(api_key or "").strip()
    if not value:
        return ""
    if len(value) <= 4:
        return "****"
    if len(value) <= 8:
        return f"{value[0]}****{value[-1]}"
    prefix_len = 3 if len(value) >= 12 else 2
    return f"{value[:prefix_len]}****{value[-4:]}"


def public_presets() -> list[dict[str, Any]]:
    return [
        {
            "id": preset["id"],
            "name": preset["name"],
            "base_url": preset["base_url"],
            "default_model": preset["default_model"],
            "requires_api_key": bool(preset["requires_api_key"]),
            "description": preset["description"],
            "key_placeholder": preset["key_placeholder"],
        }
        for preset in (PRESETS[key] for key in PRESET_ORDER)
    ]


def _normalize_base_url(value: Any) -> str:
    url = str(value or "").strip().rstrip("/")
    if not url:
        raise PDFStudioError("Base URL 不能为空", code="invalid_ai_settings")
    if url.endswith("/chat/completions"):
        url = url[: -len("/chat/completions")].rstrip("/")
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise PDFStudioError(
            "Base URL 格式不正确，应类似 https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1",
            code="invalid_ai_settings",
        )
    if len(url) > 500:
        raise PDFStudioError("Base URL 过长", code="invalid_ai_settings")
    return url


def _normalize_settings(raw: dict[str, Any]) -> dict[str, Any]:
    settings = _default_settings()
    for key in ALLOWED_SETTINGS_FIELDS:
        if key in raw and raw[key] is not None:
            settings[key] = raw[key]
    if "api_key" in raw and raw["api_key"] is not None:
        settings["api_key"] = str(raw["api_key"])

    preset_id = str(settings.get("provider_preset") or "deepseek").strip().lower()
    if preset_id not in PRESETS and preset_id != "custom":
        raise PDFStudioError(
            f"不支持的 AI 服务预设“{preset_id}”，可选：{', '.join(PRESET_ORDER)} 或 custom",
            code="invalid_ai_settings",
        )
    settings["provider_preset"] = preset_id
    settings["base_url"] = _normalize_base_url(settings.get("base_url"))

    model = str(settings.get("model") or "").strip()
    if not model:
        raise PDFStudioError("模型名称不能为空，例如 deepseek-chat 或 qwen-plus", code="invalid_ai_settings")
    if len(model) > 200:
        raise PDFStudioError("模型名称过长，请控制在 200 个字符以内", code="invalid_ai_settings")
    settings["model"] = model

    try:
        temperature = float(settings.get("temperature", 0.3))
    except (TypeError, ValueError) as exc:
        raise PDFStudioError("温度（temperature）必须为 0–2 的数字", code="invalid_ai_settings") from exc
    if not math.isfinite(temperature) or temperature < 0 or temperature > 2:
        raise PDFStudioError("温度（temperature）应在 0–2 之间", code="invalid_ai_settings")
    settings["temperature"] = round(temperature, 2)

    try:
        chunk_chars = int(settings.get("max_chunk_chars", config.AI_DEFAULT_MAX_CHUNK_CHARS))
    except (TypeError, ValueError) as exc:
        raise PDFStudioError("分段长度（max_chunk_chars）必须为整数", code="invalid_ai_settings") from exc
    if chunk_chars < config.AI_MIN_CHUNK_CHARS or chunk_chars > config.AI_MAX_CHUNK_CHARS:
        raise PDFStudioError(
            f"分段长度应在 {config.AI_MIN_CHUNK_CHARS}–{config.AI_MAX_CHUNK_CHARS} 字符之间",
            code="invalid_ai_settings",
        )
    settings["max_chunk_chars"] = chunk_chars
    settings["auto_ocr_for_scan"] = bool(settings.get("auto_ocr_for_scan", True))
    settings["api_key"] = str(settings.get("api_key") or "").strip()
    if len(settings["api_key"]) > 2000:
        raise PDFStudioError("API Key 过长，请检查是否粘贴了多余内容", code="invalid_ai_settings")
    return settings


def _load_unlocked() -> dict[str, Any]:
    path = config.AI_SETTINGS_FILE
    raw: dict[str, Any] = {}
    if path.exists():
        try:
            with path.open("r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            if isinstance(loaded, dict):
                raw = loaded
        except (OSError, json.JSONDecodeError):
            raw = {}
    try:
        return _normalize_settings(raw)
    except PDFStudioError:
        # 手工编辑损坏的配置不应让服务无法启动：损坏字段回退默认值，但保留可读取的 api_key。
        fallback = _default_settings()
        if isinstance(raw, dict) and isinstance(raw.get("api_key"), str):
            fallback["api_key"] = raw["api_key"]
        return fallback


def _write_unlocked(settings: dict[str, Any]) -> None:
    path = config.AI_SETTINGS_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(settings, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def load_settings(include_secret: bool = False) -> dict[str, Any]:
    """读取配置；默认不包含 api_key 明文，include_secret=True 仅供服务端调用。"""

    with _SETTINGS_LOCK:
        settings = _load_unlocked()
    if include_secret:
        return dict(settings)
    return {key: value for key, value in settings.items() if key != "api_key"}


def get_public_settings() -> dict[str, Any]:
    """返回给前端的脱敏配置（绝不包含明文 api_key）。"""

    with _SETTINGS_LOCK:
        settings = _load_unlocked()
        preset = PRESETS.get(settings["provider_preset"], {})
        return {
            "provider_preset": settings["provider_preset"],
            "provider_name": preset.get("name", "自定义服务"),
            "base_url": settings["base_url"],
            "model": settings["model"],
            "temperature": settings["temperature"],
            "max_chunk_chars": settings["max_chunk_chars"],
            "auto_ocr_for_scan": settings["auto_ocr_for_scan"],
            "has_api_key": bool(settings["api_key"]),
            "api_key_masked": mask_api_key(settings["api_key"]),
            "requires_api_key": bool(preset.get("requires_api_key", not _is_local_url(settings["base_url"]))),
            "presets": public_presets(),
            "limits": {
                "temperature": [0, 2],
                "max_chunk_chars": [config.AI_MIN_CHUNK_CHARS, config.AI_MAX_CHUNK_CHARS],
                "default_max_chunk_chars": config.AI_DEFAULT_MAX_CHUNK_CHARS,
            },
        }


def update_settings(payload: dict[str, Any]) -> dict[str, Any]:
    """更新并持久化配置。

    * ``api_key`` 为空或未提供且未要求清空时，保留已有密钥；
    * ``clear_api_key: true`` 明确清除已有密钥。
    """

    if not isinstance(payload, dict):
        raise PDFStudioError("AI 配置内容格式不正确", code="invalid_ai_settings")
    with _SETTINGS_LOCK:
        current = _load_unlocked()
        merged = dict(current)
        preset_changed = (
            "provider_preset" in payload
            and payload.get("provider_preset") is not None
            and str(payload.get("provider_preset")).strip().lower() != current["provider_preset"]
        )
        for key in ALLOWED_SETTINGS_FIELDS:
            if key in payload and payload[key] is not None:
                merged[key] = payload[key]
        new_preset_id = str(merged.get("provider_preset") or "").strip().lower()
        if (
            "provider_preset" in payload
            and new_preset_id in PRESETS
            and "base_url" not in payload
            and "model" not in payload
            and preset_changed
        ):
            # 仅切换预设时，同步带出该预设的默认地址与模型。
            merged["base_url"] = PRESETS[new_preset_id]["base_url"]
            merged["model"] = PRESETS[new_preset_id]["default_model"]
        merged = _normalize_settings(merged)

        if payload.get("clear_api_key") is True:
            merged["api_key"] = ""
        elif payload.get("api_key") is not None and str(payload.get("api_key")).strip():
            merged["api_key"] = str(payload.get("api_key")).strip()
        else:
            # 空字符串 / 未传：保留 current 中的已有密钥（merged 已复制）。
            merged["api_key"] = current["api_key"]
        _write_unlocked(merged)
    return get_public_settings()


# ---------------------------------------------------------------------------
# AI 历史会话（本机 data/ai_sessions.json 持久化）
# ---------------------------------------------------------------------------


def _validate_session_key(session_key: Any) -> str:
    key = str(session_key or "").strip()
    if not key or len(key) > 128 or not _AI_SESSION_KEY_RE.fullmatch(key):
        raise PDFStudioError(
            "历史会话标识格式不正确（仅支持字母、数字、下划线、点、冒号与连字符，最长 128 字符）",
            code="invalid_ai_session",
            status_code=422,
        )
    return key


def _clean_text(value: Any, limit: int) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        value = str(value)
    return value[:limit]


def _normalize_summary_payload(raw: Any) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        return None
    mode = _clean_text(raw.get("mode") or "summary", 40).strip().lower() or "summary"
    mode_label = _clean_text(
        raw.get("mode_label") if raw.get("mode_label") is not None else raw.get("modeLabel"),
        80,
    ).strip()
    if not mode_label:
        mode_label = str(SUMMARY_MODES.get(mode, {}).get("label") or mode)
    page_range = _clean_text(
        raw.get("page_range") if raw.get("page_range") is not None else raw.get("pageRange"),
        200,
    ).strip()
    content = _clean_text(raw.get("content"), _AI_SUMMARY_MAX_CHARS)
    meta_raw = raw.get("meta")
    meta: dict[str, Any] | None = None
    if isinstance(meta_raw, dict):
        try:
            # 只保留可 JSON 序列化的内容，避免损坏的数据导致整份会话文件无法写入。
            meta = json.loads(json.dumps(meta_raw, ensure_ascii=False))
        except (TypeError, ValueError):
            meta = None
    updated_at = _clean_text(
        raw.get("updated_at") if raw.get("updated_at") is not None else raw.get("updatedAt"),
        80,
    ).strip() or now_iso()
    return {
        "mode": mode,
        "mode_label": mode_label,
        "page_range": page_range,
        "content": content,
        "meta": meta,
        "updated_at": updated_at,
    }


def _normalize_chat_messages(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    cleaned: list[dict[str, Any]] = []
    for item in raw[:_AI_CHAT_MAX_MESSAGES]:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "").strip().lower()
        if role not in {"user", "assistant"}:
            continue
        content = _clean_text(item.get("content"), _AI_CHAT_MESSAGE_MAX_CHARS)
        if not content.strip():
            continue
        message: dict[str, Any] = {"role": role, "content": content}
        created_at = _clean_text(item.get("created_at"), 80).strip()
        if created_at:
            message["created_at"] = created_at
        cleaned.append(message)
    return cleaned


def _normalize_session_record(raw: Any, fallback_key: str = "") -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    key = str(raw.get("session_key") or fallback_key or "").strip()
    if not key or len(key) > 128 or not _AI_SESSION_KEY_RE.fullmatch(key):
        return None
    try:
        page_count = max(0, int(raw.get("page_count") or 0))
    except (TypeError, ValueError):
        page_count = 0
    summary = _normalize_summary_payload(raw.get("summary"))
    updated_at = _clean_text(raw.get("updated_at"), 80).strip()
    if not updated_at:
        updated_at = summary["updated_at"] if summary else now_iso()
    doc_name = _clean_text(
        raw.get("doc_name") if raw.get("doc_name") is not None else raw.get("docName"),
        260,
    ).strip() or "未命名.pdf"
    return {
        "session_key": key,
        "doc_name": doc_name,
        "page_count": page_count,
        "updated_at": updated_at,
        "summary": summary,
        "chat_messages": _normalize_chat_messages(raw.get("chat_messages")),
    }


def _session_timestamp(record: dict[str, Any]) -> float:
    raw = str(record.get("updated_at") or "").strip()
    if not raw:
        return 0.0
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError, OverflowError):
        return 0.0


def _load_sessions_unlocked() -> dict[str, dict[str, Any]]:
    path = config.AI_SESSIONS_FILE
    try:
        with path.open("r", encoding="utf-8") as fh:
            payload = json.load(fh)
    except (OSError, ValueError):
        return {}
    raw_sessions: Any = []
    if isinstance(payload, dict):
        raw_sessions = payload.get("sessions", payload)
    elif isinstance(payload, list):
        raw_sessions = payload
    if isinstance(raw_sessions, dict):
        candidates = [
            _normalize_session_record(value, fallback_key=str(key))
            for key, value in raw_sessions.items()
        ]
    elif isinstance(raw_sessions, list):
        candidates = [_normalize_session_record(value) for value in raw_sessions]
    else:
        candidates = []
    sessions: dict[str, dict[str, Any]] = {}
    for record in candidates:
        if record is not None:
            sessions[record["session_key"]] = record
    return sessions


def _write_sessions_unlocked(sessions: dict[str, dict[str, Any]]) -> None:
    path = config.AI_SESSIONS_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    payload = {
        "version": 1,
        "sessions": {key: sessions[key] for key in sorted(sessions, key=lambda item: _session_timestamp(sessions[item]))},
    }
    try:
        with tmp.open("w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except OSError as exc:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise PDFStudioError(f"无法保存 AI 历史会话：{exc}", code="ai_sessions_write_failed", status_code=500) from exc


def _session_list_item(record: dict[str, Any]) -> dict[str, Any]:
    summary = record.get("summary")
    chat_messages = record.get("chat_messages") or []
    preview = ""
    if summary and summary.get("content"):
        preview = str(summary["content"]).strip()[:160]
    elif chat_messages:
        preview = str(chat_messages[-1].get("content") or "").strip()[:160]
    return {
        "session_key": record["session_key"],
        "doc_name": record["doc_name"],
        "page_count": record["page_count"],
        "updated_at": record["updated_at"],
        "summary": summary,
        "has_summary": bool(summary and str(summary.get("content") or "").strip()),
        "summary_mode": summary.get("mode") if summary else None,
        "summary_mode_label": summary.get("mode_label") if summary else None,
        "summary_chars": len(str(summary.get("content") or "")) if summary else 0,
        "chat_count": len(chat_messages),
        "preview": preview,
    }


def list_ai_sessions() -> list[dict[str, Any]]:
    """列出历史会话摘要，按 updated_at 倒序。"""

    with _AI_SESSIONS_LOCK:
        sessions = _load_sessions_unlocked()
    ordered = sorted(
        sessions.values(),
        key=lambda record: (_session_timestamp(record), str(record.get("updated_at") or "")),
        reverse=True,
    )
    return [_session_list_item(record) for record in ordered]


def get_ai_session(session_key: str) -> dict[str, Any]:
    key = _validate_session_key(session_key)
    with _AI_SESSIONS_LOCK:
        sessions = _load_sessions_unlocked()
        record = sessions.get(key)
    if record is None:
        raise NotFoundError("未找到对应的 AI 历史会话", code="ai_session_not_found")
    return record


def save_ai_session(session_key: str, payload: dict[str, Any]) -> dict[str, Any]:
    """保存或更新一个文档的总结与会话记录（线程安全原子写入，保留最近 N 个会话）。"""

    key = _validate_session_key(session_key)
    if not isinstance(payload, dict):
        raise PDFStudioError("AI 历史会话内容格式不正确", code="invalid_ai_session")
    with _AI_SESSIONS_LOCK:
        sessions = _load_sessions_unlocked()
        existing = sessions.get(key) or {
            "session_key": key,
            "doc_name": "未命名.pdf",
            "page_count": 0,
            "updated_at": now_iso(),
            "summary": None,
            "chat_messages": [],
        }
        record = dict(existing)
        record["session_key"] = key
        if "doc_name" in payload and payload.get("doc_name") is not None:
            doc_name = _clean_text(payload.get("doc_name"), 260).strip()
            if doc_name:
                record["doc_name"] = doc_name
        if "page_count" in payload and payload.get("page_count") is not None:
            try:
                record["page_count"] = max(0, int(payload.get("page_count")))
            except (TypeError, ValueError) as exc:
                raise PDFStudioError("page_count 必须为非负整数", code="invalid_ai_session") from exc
        if "summary" in payload:
            record["summary"] = _normalize_summary_payload(payload.get("summary"))
        else:
            record["summary"] = _normalize_summary_payload(existing.get("summary"))
        if "chat_messages" in payload:
            record["chat_messages"] = _normalize_chat_messages(payload.get("chat_messages"))
        else:
            record["chat_messages"] = _normalize_chat_messages(existing.get("chat_messages"))
        updated_at = _clean_text(payload.get("updated_at"), 80).strip()
        record["updated_at"] = updated_at or now_iso()
        sessions[key] = record

        limit = max(1, int(getattr(config, "MAX_AI_SESSIONS", 100)))
        if len(sessions) > limit:
            oldest_first = sorted(
                (item for item in sessions.keys() if item != key),
                key=lambda item: (_session_timestamp(sessions[item]), str(sessions[item].get("updated_at") or "")),
            )
            # 刚写入的会话始终保留；只淘汰其他最旧的会话。
            while len(sessions) > limit and oldest_first:
                sessions.pop(oldest_first.pop(0), None)
        _write_sessions_unlocked(sessions)
    return record


def delete_ai_session(session_key: str) -> bool:
    key = _validate_session_key(session_key)
    with _AI_SESSIONS_LOCK:
        sessions = _load_sessions_unlocked()
        removed = sessions.pop(key, None)
        if removed is None:
            raise NotFoundError("未找到对应的 AI 历史会话", code="ai_session_not_found")
        _write_sessions_unlocked(sessions)
    return True


def _is_local_url(base_url: str) -> bool:
    try:
        host = (urlparse(base_url).hostname or "").lower()
    except Exception:
        return False
    return host in {"127.0.0.1", "localhost", "::1"}


def _effective_settings(overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    with _SETTINGS_LOCK:
        settings = _load_unlocked()
    if overrides:
        for key in ALLOWED_SETTINGS_FIELDS:
            if key in overrides and overrides[key] is not None:
                settings[key] = overrides[key]
        if overrides.get("api_key") is not None and str(overrides.get("api_key")).strip():
            settings["api_key"] = str(overrides.get("api_key")).strip()
        # test connection 不使用 clear_api_key；若上游误传则忽略，避免 accidentally clear。
        settings = _normalize_settings(settings)
    return settings


def validate_ai_ready(settings: dict[str, Any] | None = None) -> dict[str, Any]:
    """校验配置可用于真实请求；不满足时抛出清晰中文错误。"""

    active = settings if settings is not None else _effective_settings()
    if not active.get("base_url"):
        raise PDFStudioError("尚未配置 AI 服务地址，请打开“AI 设置”完成配置。", code="ai_not_configured")
    if not active.get("model"):
        raise PDFStudioError("尚未配置 AI 模型，请打开“AI 设置”完成配置。", code="ai_not_configured")
    if not active.get("api_key") and not _is_local_url(active["base_url"]):
        raise PDFStudioError(
            "尚未配置 AI API Key，请打开左下角“AI 设置”填写并保存；若使用本地 Ollama 请选择本地预设或将 Base URL 指向本机地址。",
            code="ai_not_configured",
            status_code=400,
        )
    return active


# ---------------------------------------------------------------------------
# OpenAI 兼容 HTTP 客户端
# ---------------------------------------------------------------------------


def _chat_completions_url(base_url: str) -> str:
    base = _normalize_base_url(base_url)
    if base.endswith("/chat/completions"):
        return base
    return f"{base}/chat/completions"


def _headers(settings: dict[str, Any]) -> dict[str, str]:
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    key = str(settings.get("api_key") or "").strip()
    if key:
        headers["Authorization"] = f"Bearer {key}"
    return headers


def _friendly_http_error(status: int, body_text: str) -> PDFStudioError:
    provider_message = ""
    try:
        parsed = json.loads(body_text or "{}")
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                provider_message = str(err.get("message") or err.get("code") or "")
            elif isinstance(err, str):
                provider_message = err
            provider_message = provider_message or str(parsed.get("message") or parsed.get("detail") or "")
    except (json.JSONDecodeError, TypeError):
        provider_message = re.sub(r"\s+", " ", body_text or "").strip()
    provider_message = provider_message[:240]
    if status == 401:
        message = "API Key 无效或已过期（HTTP 401），请在“AI 设置”中检查密钥。"
    elif status == 403:
        message = "当前 API Key 无权访问该模型或接口（HTTP 403），请检查模型名称与账户权限。"
    elif status == 404:
        message = "接口地址或模型不存在（HTTP 404），请检查 Base URL 与模型名称是否正确。"
    elif status == 429:
        message = "AI 服务提示请求过于频繁或额度不足（HTTP 429），请稍后重试。"
    elif status >= 500:
        message = f"AI 服务暂时不可用（HTTP {status}），请稍后重试。"
    else:
        message = f"AI 服务返回错误（HTTP {status}）。"
    if provider_message:
        message = f"{message} 服务端信息：{provider_message}"
    return PDFStudioError(message, code="ai_request_failed", status_code=502)


def _network_error(base_url: str, exc: BaseException) -> PDFStudioError:
    local = _is_local_url(base_url)
    if isinstance(exc, httpx.TimeoutException):
        return PDFStudioError("AI 服务响应超时，请稍后重试或检查网络/模型状态。", code="ai_timeout", status_code=504)
    if local:
        return PDFStudioError(
            f"无法连接本地 AI 服务（{base_url}）。如果使用 Ollama，请先启动 Ollama 并执行 `ollama pull <模型>` 拉取模型。",
            code="ai_network_error",
            status_code=502,
        )
    return PDFStudioError(
        f"无法连接 AI 服务（{base_url}）：{str(exc)[:180] or exc.__class__.__name__}。请检查网络、Base URL 或代理设置。",
        code="ai_network_error",
        status_code=502,
    )


def _content_to_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        pieces: list[str] = []
        for item in value:
            if isinstance(item, str):
                pieces.append(item)
            elif isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str):
                    pieces.append(text)
                elif isinstance(text, dict) and isinstance(text.get("value"), str):
                    pieces.append(text["value"])
        return "".join(pieces)
    return str(value)


def _extract_message_content(payload: Any) -> str:
    if not isinstance(payload, dict):
        return ""
    if payload.get("error"):
        err = payload["error"]
        message = err.get("message") if isinstance(err, dict) else str(err)
        raise PDFStudioError(f"AI 服务返回错误：{str(message)[:240]}", code="ai_request_failed", status_code=502)
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    first = choices[0] if isinstance(choices[0], dict) else {}
    message = first.get("message") or first.get("delta") or {}
    if not isinstance(message, dict):
        return ""
    return _content_to_text(message.get("content"))


def call_chat_completion(
    settings: dict[str, Any],
    messages: Sequence[dict[str, str]],
    *,
    temperature: float | None = None,
    max_tokens: int = 800,
    timeout_seconds: float = 90.0,
) -> str:
    """非流式请求（用于连通性测试与 Map 阶段分段提炼）。"""

    active = validate_ai_ready(settings)
    payload = {
        "model": active["model"],
        "messages": list(messages),
        "temperature": float(active["temperature"] if temperature is None else temperature),
        "max_tokens": int(max_tokens),
        "stream": False,
    }
    url = _chat_completions_url(active["base_url"])
    timeout = httpx.Timeout(connect=10.0, read=timeout_seconds, write=60.0, pool=10.0)
    try:
        with httpx.Client(trust_env=False, timeout=timeout) as client:
            response = client.post(url, headers=_headers(active), json=payload)
        if response.status_code >= 400:
            raise _friendly_http_error(response.status_code, response.text)
        try:
            data = response.json()
        except Exception as exc:
            raise PDFStudioError("AI 服务返回了无法解析的 JSON 响应。", code="ai_bad_response", status_code=502) from exc
        return _extract_message_content(data).strip()
    except PDFStudioError:
        raise
    except Exception as exc:
        raise _network_error(active["base_url"], exc) from exc


def _parse_sse_payload(data: str) -> Any | None:
    data = data.strip()
    if not data or data == "[DONE]":
        return None
    try:
        return json.loads(data)
    except (json.JSONDecodeError, TypeError):
        return None


def _stream_chat_completion(
    settings: dict[str, Any],
    messages: Sequence[dict[str, str]],
    *,
    temperature: float | None = None,
    max_tokens: int = 2400,
    timeout_seconds: float = 180.0,
) -> Iterator[str]:
    """OpenAI 兼容 SSE 流式请求，逐段产出文本增量。"""

    active = validate_ai_ready(settings)
    payload = {
        "model": active["model"],
        "messages": list(messages),
        "temperature": float(active["temperature"] if temperature is None else temperature),
        "max_tokens": int(max_tokens),
        "stream": True,
    }
    url = _chat_completions_url(active["base_url"])
    timeout = httpx.Timeout(connect=10.0, read=timeout_seconds, write=60.0, pool=10.0)
    try:
        with httpx.Client(trust_env=False, timeout=timeout) as client:
            with client.stream("POST", url, headers=_headers(active), json=payload) as response:
                if response.status_code >= 400:
                    body = response.read().decode("utf-8", errors="replace")
                    raise _friendly_http_error(response.status_code, body)
                content_type = (response.headers.get("content-type") or "").lower()
                if "text/event-stream" in content_type:
                    saw_done = False
                    for raw_line in response.iter_lines():
                        line = raw_line.strip()
                        if not line or line.startswith(":"):
                            continue
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            saw_done = True
                            break
                        parsed = _parse_sse_payload(data)
                        if parsed is None:
                            continue
                        if isinstance(parsed, dict) and parsed.get("error"):
                            err = parsed["error"]
                            message = err.get("message") if isinstance(err, dict) else str(err)
                            raise PDFStudioError(
                                f"AI 服务返回错误：{str(message)[:240]}", code="ai_request_failed", status_code=502
                            )
                        for choice in parsed.get("choices", []) if isinstance(parsed, dict) else []:
                            delta = choice.get("delta") if isinstance(choice, dict) else None
                            if not isinstance(delta, dict):
                                continue
                            chunk = _content_to_text(delta.get("content"))
                            if chunk:
                                yield chunk
                    _ = saw_done
                else:
                    raw = response.read().decode("utf-8", errors="replace").strip()
                    # 某些兼容服务忽略 stream=true 直接返回 JSON；也有极少数以 text/plain 返回 SSE。
                    if raw.startswith("data:"):
                        for raw_line in raw.splitlines():
                            line = raw_line.strip()
                            if not line.startswith("data:"):
                                continue
                            data = line[5:].strip()
                            if data == "[DONE]":
                                break
                            parsed = _parse_sse_payload(data)
                            if not isinstance(parsed, dict):
                                continue
                            for choice in parsed.get("choices", []):
                                delta = choice.get("delta") if isinstance(choice, dict) else None
                                if isinstance(delta, dict):
                                    chunk = _content_to_text(delta.get("content"))
                                    if chunk:
                                        yield chunk
                    else:
                        try:
                            parsed = json.loads(raw)
                        except Exception as exc:
                            raise PDFStudioError(
                                "AI 服务返回了无法解析的响应。", code="ai_bad_response", status_code=502
                            ) from exc
                        content = _extract_message_content(parsed)
                        if content:
                            yield content
    except PDFStudioError:
        raise
    except Exception as exc:
        raise _network_error(active["base_url"], exc) from exc


def test_connection(overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """使用轻量 chat completion 测试配置是否可用。"""

    try:
        settings = _effective_settings(overrides)
        validate_ai_ready(settings)
    except PDFStudioError as exc:
        raise PDFStudioError(f"连接测试失败：{exc.message}", code=exc.code, status_code=exc.status_code) from exc
    started = time.perf_counter()
    try:
        reply = call_chat_completion(
            settings,
            [
                {"role": "system", "content": "你是一个 API 连通性测试助手。"},
                {"role": "user", "content": "请仅回复 OK"},
            ],
            temperature=0,
            max_tokens=16,
            timeout_seconds=45.0,
        )
    except PDFStudioError as exc:
        raise PDFStudioError(f"连接测试失败：{exc.message}", code=exc.code, status_code=exc.status_code) from exc
    elapsed_ms = int(round((time.perf_counter() - started) * 1000))
    preset = PRESETS.get(settings["provider_preset"], {})
    provider_name = preset.get("name", "自定义服务")
    if not reply.strip():
        raise PDFStudioError("连接测试失败：模型返回了空响应，请检查模型名称或服务状态。", code="ai_empty_response", status_code=502)
    return {
        "ok": True,
        "message": f"连接成功：{provider_name} / {settings['model']} 可正常响应。",
        "provider_preset": settings["provider_preset"],
        "provider_name": provider_name,
        "model": settings["model"],
        "latency_ms": elapsed_ms,
        "reply_preview": reply.strip()[:80],
    }


# ---------------------------------------------------------------------------
# 文本提取、OCR 与分块
# ---------------------------------------------------------------------------


def _open_pdf_for_ai(pdf_path: Path | str) -> fitz.Document:
    path = Path(pdf_path)
    if not path.exists():
        raise PDFStudioError("找不到用于 AI 分析的 PDF 文件", code="input_missing")
    try:
        doc = fitz.open(str(path))
    except Exception as exc:
        raise PDFStudioError("无法打开 PDF：文件可能已损坏或格式不正确", code="invalid_pdf") from exc
    if not getattr(doc, "is_pdf", False):
        doc.close()
        raise PDFStudioError("该文件不是有效的 PDF 文档", code="invalid_pdf")
    if getattr(doc, "needs_pass", False):
        doc.close()
        raise PDFStudioError("暂不支持加密或需要密码的 PDF，请先解除密码后再使用 AI 功能", code="pdf_encrypted")
    if doc.page_count < 1:
        doc.close()
        raise PDFStudioError("该 PDF 没有任何页面", code="empty_pdf")
    return doc


def _clean_page_text(text: str) -> str:
    text = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = [re.sub(r"[ \t]+", " ", line).rstrip() for line in text.splitlines()]
    cleaned = "\n".join(lines)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip()


def format_page_block(page_number: int, text: str) -> str:
    body = _clean_page_text(text) or "（本页无可提取文字）"
    return f"--- 第 {page_number} 页 ---\n{body}"


def format_pages_text(pages: Sequence[dict[str, Any]]) -> str:
    return "\n\n".join(format_page_block(int(page["page"]), str(page.get("text") or "")) for page in pages).strip()


def extract_document_text(
    pdf_path: Path | str,
    *,
    page_range: str | None = None,
    auto_ocr: bool = True,
    progress: Callable[[int, int, int], None] | None = None,
    ocr_dpi: int = config.OCR_DPI_DEFAULT,
) -> dict[str, Any]:
    """提取带页码标记的文档文本；低文本页在 auto_ocr=True 时自动使用本地 OCR。"""

    source = Path(pdf_path)
    profile = detect_pdf_text_profile(source)
    doc = _open_pdf_for_ai(source)
    try:
        selected = parse_page_range(page_range, doc.page_count)
        page_info = {int(item["page"]): item for item in profile["pages"]}
        raw_text: dict[int, str] = {}
        for page_num in selected:
            raw_text[page_num] = _clean_page_text(doc.load_page(page_num - 1).get_text("text") or "")
    finally:
        doc.close()

    needs_ocr = [page for page in selected if page_info.get(page, {}).get("needs_ocr", False)]
    ocr_results: dict[int, dict[str, Any]] = {}
    if needs_ocr and auto_ocr:
        results = ocr_service.recognize_pdf_pages(
            source, needs_ocr, dpi=ocr_dpi, progress=progress
        )
        ocr_results = {int(item["page"]): item for item in results}
    elif needs_ocr and not auto_ocr and len(needs_ocr) == len(selected):
        raise PDFStudioError(
            "该 PDF 为扫描图片型，当前未启用“扫描件自动 OCR”。请打开左下角“AI 设置”开启自动 OCR，"
            "或先到“OCR 识别”页生成可搜索双层 PDF 后再试。",
            code="scanned_pdf_needs_ocr",
            status_code=422,
        )

    pages: list[dict[str, Any]] = []
    skipped_pages: list[int] = []
    for page_num in selected:
        info = page_info.get(page_num, {})
        needs = bool(info.get("needs_ocr", False))
        if needs:
            if not auto_ocr:
                skipped_pages.append(page_num)
                continue
            ocr_page = ocr_results.get(page_num)
            if ocr_page is None:
                skipped_pages.append(page_num)
                continue
            text = _clean_page_text(str(ocr_page.get("text") or ""))
            pages.append(
                {
                    "page": page_num,
                    "text": text,
                    "source": "ocr",
                    "avg_confidence": ocr_page.get("avg_confidence", 0.0),
                    "ocr_image_width": ocr_page.get("width"),
                    "ocr_image_height": ocr_page.get("height"),
                }
            )
        else:
            pages.append({"page": page_num, "text": raw_text.get(page_num, ""), "source": "text"})

    if not pages:
        raise PDFStudioError("所选页面没有可用于分析的文本", code="empty_document_text", status_code=422)
    full_text = format_pages_text(pages)
    return {
        "pages": pages,
        "page_numbers": [int(page["page"]) for page in pages],
        "text": full_text,
        "char_count": len(full_text),
        "profile": profile,
        "profile_type": profile["profile"],
        "profile_label": profile["label"],
        "selected_pages": selected,
        "used_ocr": bool(needs_ocr and auto_ocr and ocr_results),
        "ocr_pages": list(needs_ocr) if auto_ocr else [],
        "skipped_pages": skipped_pages,
        "auto_ocr": bool(auto_ocr),
    }


def _split_text_pieces(text: str, limit: int) -> list[str]:
    pieces: list[str] = []
    rest = (text or "").strip()
    limit = max(100, int(limit))
    while len(rest) > limit:
        cut = rest.rfind("\n", 0, limit + 1)
        if cut < limit * 0.45:
            cut = rest.rfind("。", 0, limit + 1) + 1
        if cut < limit * 0.45:
            cut = limit
        piece = rest[:cut].strip()
        if piece:
            pieces.append(piece)
        rest = rest[cut:].lstrip("\n ")
    if rest.strip():
        pieces.append(rest.strip())
    return pieces


def chunk_pages(pages: Sequence[dict[str, Any]], max_chars: int = config.AI_DEFAULT_MAX_CHUNK_CHARS) -> list[dict[str, Any]]:
    """优先按页边界切分文本；单页超长时再按段落/字符切分并保留同页码标记。"""

    limit = max(200, int(max_chars))
    blocks: list[tuple[int, str, list[int]]] = []
    for page in pages:
        page_num = int(page["page"])
        block = format_page_block(page_num, str(page.get("text") or ""))
        if len(block) <= limit:
            blocks.append((page_num, block, [page_num]))
            continue
        header = f"--- 第 {page_num} 页 ---\n"
        budget = max(80, limit - len(header))
        for piece in _split_text_pieces(str(page.get("text") or ""), budget):
            blocks.append((page_num, f"{header}{piece}", [page_num]))

    chunks: list[dict[str, Any]] = []
    current: list[str] = []
    current_pages: list[int] = []
    current_len = 0

    def flush() -> None:
        nonlocal current, current_pages, current_len
        if not current:
            return
        pages_unique: list[int] = []
        for page_num in current_pages:
            if page_num not in pages_unique:
                pages_unique.append(page_num)
        chunks.append(
            {
                "index": len(chunks) + 1,
                "text": "\n\n".join(current),
                "pages": pages_unique,
                "page_start": min(pages_unique),
                "page_end": max(pages_unique),
                "char_count": len("\n\n".join(current)),
            }
        )
        current = []
        current_pages = []
        current_len = 0

    for page_num, block, page_list in blocks:
        extra = 2 if current else 0
        if current and current_len + extra + len(block) > limit:
            flush()
        current.append(block)
        current_pages.extend(page_list)
        current_len += (2 if len(current) > 1 else 0) + len(block)
    flush()
    return chunks


# ---------------------------------------------------------------------------
# 提示词
# ---------------------------------------------------------------------------

CITATION_RULE = (
    "引用来源时必须使用页码标记，统一写成 [第N页]（例如 [第3页]），方括号中不要添加空格、斜杠或其他格式；"
    "只能引用上下文中实际出现的页码，不得编造来源、页码、数字或事实。"
)

MAP_SYSTEM_PROMPT = (
    "你是 PDF Studio 的文档分段精炼助手。请仅依据所给分段用简体中文提炼要点，"
    "输出 4–8 条简洁、信息密度高的 Markdown 列表项，保留关键数字、主体、条款、方法与结论。"
    "每条或每组要点应附上来源页码，格式必须为 [第N页]。不要重复整段原文，不要输出与分段无关的内容。"
)


def _normalize_mode(mode: str | None) -> tuple[str, dict[str, str]]:
    key = (mode or "summary").strip().lower()
    if key not in SUMMARY_MODES:
        raise PDFStudioError(
            "总结模式仅支持 summary（核心速览）、outline（章节大纲）、contract（合同审查）或 paper（论文精读）",
            code="invalid_summary_mode",
        )
    return key, SUMMARY_MODES[key]


def _clean_custom_prompt(custom_prompt: str | None) -> str:
    text = str(custom_prompt or "").strip()
    if len(text) > 2000:
        raise PDFStudioError("补充要求过长，请控制在 2000 个字符以内", code="custom_prompt_too_long")
    return text


def _summary_system_prompt(mode: str, custom_prompt: str | None = None) -> str:
    key, info = _normalize_mode(mode)
    custom = _clean_custom_prompt(custom_prompt)
    prompt = (
        f"你是 PDF Studio 的专业文档分析助手。请使用简体中文输出结构清晰、可直接使用的 Markdown。"
        f"严格依据用户提供的文档内容，不虚构事实。{CITATION_RULE}\n\n"
        f"当前总结模式：{info['label']}。{info['instruction']}"
    )
    if custom:
        prompt += f"\n\n用户补充要求（在不违背事实与引用规则的前提下优先满足）：{custom}"
    return prompt


def build_summary_messages(mode: str, doc_text: str, custom_prompt: str | None = None) -> list[dict[str, str]]:
    key, info = _normalize_mode(mode)
    return [
        {"role": "system", "content": _summary_system_prompt(key, custom_prompt)},
        {
            "role": "user",
            "content": (
                f"请阅读以下文档并生成「{info['label']}」。请让每个重要结论 / 要点都附上对应来源页码，"
                f"统一写作 [第N页]。\n\n<document>\n{doc_text}\n</document>"
            ),
        },
    ]


def build_map_messages(chunk: dict[str, Any], total_chunks: int, custom_prompt: str | None = None) -> list[dict[str, str]]:
    custom = _clean_custom_prompt(custom_prompt)
    system = MAP_SYSTEM_PROMPT
    if custom:
        system += f"\n用户关注点（提炼时请适当侧重）：{custom}"
    return [
        {"role": "system", "content": system},
        {
            "role": "user",
            "content": (
                f"这是文档的第 {chunk['index']} / {total_chunks} 个分段，"
                f"涉及原第 {format_page_range(chunk['pages'])} 页。\n\n"
                f"<chunk>\n{chunk['text']}\n</chunk>"
            ),
        },
    ]


def build_reduce_messages(
    mode: str,
    map_notes: Sequence[dict[str, Any]],
    custom_prompt: str | None = None,
) -> list[dict[str, str]]:
    key, info = _normalize_mode(mode)
    custom = _clean_custom_prompt(custom_prompt)
    notes_text = "\n\n".join(
        f"【分段 {item['index']}｜第 {format_page_range(item['pages'])} 页】\n{item['text']}"
        for item in map_notes
    )
    user = (
        f"请将以下按顺序排列的分段提炼结果合并成一份完整、去重后的「{info['label']}」最终稿。"
        f"不要提及“分段”“上文”“模型”等内部流程词；保留关键结论及其 [第N页] 来源标记。"
    )
    if custom:
        user += f"\n补充要求：{custom}"
    user += f"\n\n<分段提炼>\n{notes_text}\n</分段提炼>"
    return [
        {"role": "system", "content": _summary_system_prompt(key, custom_prompt)},
        {"role": "user", "content": user},
    ]


# ---------------------------------------------------------------------------
# 流式工作线程封装
# ---------------------------------------------------------------------------


def _stream_with_worker(worker: Callable[[Callable[[dict[str, Any]], None]], None]) -> Iterator[dict[str, Any]]:
    events: "queue.Queue[dict[str, Any] | None]" = queue.Queue()

    def emit(event: dict[str, Any]) -> None:
        events.put(event)

    def runner() -> None:
        try:
            worker(emit)
        except PDFStudioError as exc:
            emit({"type": "error", "message": exc.message, "code": exc.code})
        except Exception as exc:
            emit({"type": "error", "message": f"AI 处理失败：{str(exc)[:300]}", "code": "ai_failed"})
        finally:
            events.put(None)

    thread = threading.Thread(target=runner, name="pdfstudio-ai-stream", daemon=True)
    thread.start()
    while True:
        item = events.get()
        if item is None:
            break
        yield item
    thread.join(timeout=2)


def _emit_status(emit: Callable[[dict[str, Any]], None], stage: str, message: str, **extra: Any) -> None:
    emit({"type": "status", "stage": stage, "message": message, **extra})


def _stream_final_text(
    emit: Callable[[dict[str, Any]], None],
    settings: dict[str, Any],
    messages: Sequence[dict[str, str]],
    *,
    max_tokens: int = 3000,
) -> str:
    chunks: list[str] = []
    for delta in _stream_chat_completion(
        settings,
        messages,
        temperature=float(settings.get("temperature", 0.3)),
        max_tokens=max_tokens,
    ):
        if not delta:
            continue
        chunks.append(delta)
        emit({"type": "delta", "text": delta})
    full = "".join(chunks).strip()
    if not full:
        raise PDFStudioError("AI 返回了空内容，请稍后重试或检查模型名称与服务状态。", code="ai_empty_response", status_code=502)
    return full


# ---------------------------------------------------------------------------
# 总结（短文档直出 + 长文档 Map-Reduce）
# ---------------------------------------------------------------------------


def _run_summary(
    pdf_path: Path,
    *,
    settings: dict[str, Any],
    mode: str,
    custom_prompt: str | None,
    page_range: str | None,
    max_chunk_chars: int | None,
    emit: Callable[[dict[str, Any]], None],
) -> None:
    key, info = _normalize_mode(mode)
    settings = validate_ai_ready(settings)
    chunk_chars = int(max_chunk_chars if max_chunk_chars is not None else settings["max_chunk_chars"])
    if chunk_chars < config.AI_MIN_CHUNK_CHARS or chunk_chars > config.AI_MAX_CHUNK_CHARS:
        raise PDFStudioError(
            f"分段长度应在 {config.AI_MIN_CHUNK_CHARS}–{config.AI_MAX_CHUNK_CHARS} 字符之间",
            code="invalid_ai_settings",
        )
    custom = _clean_custom_prompt(custom_prompt)
    auto_ocr = bool(settings.get("auto_ocr_for_scan", True))

    def on_ocr_progress(current: int, total: int, page_num: int) -> None:
        emit(
            {
                "type": "status",
                "stage": "ocr",
                "current": current,
                "total": total,
                "page": page_num,
                "message": f"检测到扫描页，正在本地 OCR 识别第 {current} / {total} 页（原第 {page_num} 页）…",
            }
        )

    _emit_status(emit, "extract", "正在分析 PDF 文本层与页面结构…")
    prepared = extract_document_text(
        pdf_path,
        page_range=page_range,
        auto_ocr=auto_ocr,
        progress=on_ocr_progress,
    )
    pages = prepared["pages"]
    doc_text = prepared["text"]
    chunks = chunk_pages(pages, chunk_chars)
    map_reduce = len(chunks) > 1 and len(doc_text) > chunk_chars
    meta = {
        "type": "meta",
        "operation": "ai-summarize",
        "mode": key,
        "mode_label": info["label"],
        "profile": prepared["profile_type"],
        "profile_label": prepared["profile_label"],
        "page_count": len(pages),
        "pages": [int(page["page"]) for page in pages],
        "chars": len(doc_text),
        "used_ocr": prepared["used_ocr"],
        "ocr_pages": prepared["ocr_pages"],
        "skipped_pages": prepared["skipped_pages"],
        "map_reduce": map_reduce,
        "chunk_count": len(chunks),
        "max_chunk_chars": chunk_chars,
        "auto_ocr_for_scan": auto_ocr,
    }
    emit(meta)
    _emit_status(
        emit,
        "generate",
        f"已提取 {len(pages)} 页 / {len(doc_text)} 字符，正在生成「{info['label']}」…",
    )

    map_notes: list[dict[str, Any]] = []
    if map_reduce:
        for chunk in chunks:
            _emit_status(
                emit,
                "map",
                f"正在分段提炼 {chunk['index']} / {len(chunks)}（第 {format_page_range(chunk['pages'])} 页）…",
                current=chunk["index"],
                total=len(chunks),
            )
            note = call_chat_completion(
                settings,
                build_map_messages(chunk, len(chunks), custom),
                temperature=min(0.3, float(settings.get("temperature", 0.3))),
                max_tokens=1100,
                timeout_seconds=120.0,
            )
            map_notes.append(
                {
                    "index": chunk["index"],
                    "pages": list(chunk["pages"]),
                    "text": note.strip() or f"（第 {format_page_range(chunk['pages'])} 页分段未返回要点）",
                }
            )
        _emit_status(emit, "reduce", f"正在合并 {len(map_notes)} 个分段要点并生成最终总结…")
        messages = build_reduce_messages(key, map_notes, custom)
        meta["map_notes_count"] = len(map_notes)
    else:
        messages = build_summary_messages(key, doc_text, custom)
        meta["map_notes_count"] = 0
    full = _stream_final_text(emit, settings, messages, max_tokens=3200)
    emit(
        {
            "type": "done",
            "operation": "ai-summarize",
            "content": full,
            "mode": key,
            "mode_label": info["label"],
            "map_reduce": map_reduce,
            "chunk_count": len(chunks),
            "page_count": len(pages),
            "pages": [int(page["page"]) for page in pages],
            "chars": len(doc_text),
            "used_ocr": prepared["used_ocr"],
            "profile": prepared["profile_type"],
            "model": settings["model"],
            "provider_preset": settings["provider_preset"],
        }
    )


def stream_summary(
    pdf_path: Path | str,
    *,
    settings: dict[str, Any],
    mode: str = "summary",
    custom_prompt: str | None = None,
    page_range: str | None = None,
    max_chunk_chars: int | None = None,
) -> Iterator[dict[str, Any]]:
    """同步事件生成器：status / meta / delta / done / error。"""

    path = Path(pdf_path)

    def worker(emit: Callable[[dict[str, Any]], None]) -> None:
        _run_summary(
            path,
            settings=settings,
            mode=mode,
            custom_prompt=custom_prompt,
            page_range=page_range,
            max_chunk_chars=max_chunk_chars,
            emit=emit,
        )

    return _stream_with_worker(worker)


# ---------------------------------------------------------------------------
# 文档问答（关键词选页 + 摘要上下文）
# ---------------------------------------------------------------------------


def question_terms(question: str) -> dict[str, float]:
    """从问题中抽取英文词与中文 2/3-gram 关键词及权重（不依赖分词库）。"""

    terms: dict[str, float] = {}
    for word in re.findall(r"[A-Za-z0-9_]{2,}", question or ""):
        lowered = word.lower()
        if lowered in _EN_STOP_WORDS:
            continue
        terms[lowered] = max(terms.get(lowered, 0.0), 2.0 + min(len(lowered), 8) * 0.15)
    for chunk in re.findall(r"[\u3400-\u9fff]+", question or ""):
        for size, weight in ((2, 1.0), (3, 1.9)):
            for index in range(0, max(0, len(chunk) - size + 1)):
                term = chunk[index : index + size]
                if term in _CJK_STOP_TERMS:
                    continue
                terms[term] = max(terms.get(term, 0.0), weight)
    return terms


def score_text_against_question(text: str, terms: dict[str, float]) -> float:
    if not terms or not text:
        return 0.0
    lowered = text.lower()
    return sum(lowered.count(term) * weight for term, weight in terms.items())


def _first_snippet(text: str, limit: int) -> str:
    compact = re.sub(r"\s+", " ", text or "").strip()
    if len(compact) <= limit:
        return compact
    return compact[: max(1, limit - 1)].rstrip() + "…"


def extractive_digest(pages: Sequence[dict[str, Any]], max_chars: int = 1200) -> str:
    """无额外模型调用时的本地抽取式摘要：每页取开头关键句并保留页码标记。"""

    lines: list[str] = []
    used = 0
    per_page = max(60, min(220, int(max_chars // max(1, min(len(pages), 6)))))
    for page in pages:
        page_num = int(page["page"])
        text = _clean_page_text(str(page.get("text") or ""))
        if not text:
            continue
        snippet = _first_snippet(text, per_page)
        if not snippet:
            continue
        entry = f"[第{page_num}页] {snippet}"
        if used + len(entry) + 1 > max_chars:
            remaining = max_chars - used - 1
            if remaining >= 16:
                lines.append(entry[:remaining])
            break
        lines.append(entry)
        used += len(entry) + 1
    return "\n".join(lines) if lines else "（文档没有可用于摘要的文本）"


def _split_sentences(text: str) -> list[str]:
    raw = _clean_page_text(text)
    if not raw:
        return []
    parts = re.split(r"(?<=[。！？!?；;])|\n+", raw)
    return [part.strip() for part in parts if part and part.strip()]


def _select_relevant_snippet(text: str, terms: dict[str, float], budget: int) -> str:
    """在页面内优先挑选与问题关键词最相关的句子；不足部分用前文补齐。"""

    cleaned = _clean_page_text(text)
    if budget <= 0 or not cleaned:
        return ""
    if len(cleaned) <= budget:
        return cleaned
    sentences = _split_sentences(cleaned)
    if not sentences:
        return cleaned[:budget].rstrip()
    scored = [(score_text_against_question(sentence, terms), index, sentence) for index, sentence in enumerate(sentences)]
    chosen: set[int] = set()
    used = 0
    for score, index, sentence in sorted(scored, key=lambda item: (-item[0], item[1])):
        if score <= 0:
            break
        cost = len(sentence) + 1
        if used + cost > budget:
            continue
        chosen.add(index)
        used += cost
    for _, index, sentence in scored:
        if len(chosen) >= 1 and used >= budget * 0.72:
            break
        cost = len(sentence) + 1
        if used + cost > budget:
            continue
        chosen.add(index)
        used += cost
    if not chosen:
        return cleaned[:budget].rstrip()
    result = "\n".join(sentences[index] for index in sorted(chosen))
    if len(result) > budget:
        result = result[:budget].rstrip()
    return result


def build_chat_context(
    pages: Sequence[dict[str, Any]],
    question: str,
    *,
    max_chars: int = config.AI_DEFAULT_MAX_CHUNK_CHARS,
    summary: str | None = None,
) -> dict[str, Any]:
    """为问答构造上下文。

    短文档（全文不超过 max_chars）直接提供全文；长文档给每页按问题关键词打分，选择最相关的
    页面片段，并加入摘要（优先使用调用方传入的 AI 总结，否则使用本地抽取式摘要）。
    """

    budget = max(500, int(max_chars))
    full_text = format_pages_text(pages)
    page_numbers = [int(page["page"]) for page in pages]
    if len(full_text) <= budget:
        return {
            "context": f"【文档全文】\n{full_text}",
            "selected_pages": page_numbers,
            "long_document": False,
            "summary_used": False,
            "full_text_chars": len(full_text),
            "context_chars": len(full_text),
            "page_scores": {str(page): 0.0 for page in page_numbers},
        }

    terms = question_terms(question)
    scores: dict[int, float] = {}
    for page in pages:
        page_num = int(page["page"])
        scores[page_num] = round(score_text_against_question(str(page.get("text") or ""), terms), 2)

    digest_limit = max(180, min(1400, int(budget * 0.2)))
    if summary and str(summary).strip():
        digest = _clean_page_text(str(summary))
        digest_cap = max(800, min(2800, int(budget * 0.35)))
        if len(digest) > digest_cap:
            digest = digest[: digest_cap - 1].rstrip() + "…"
        summary_used = True
    else:
        digest = extractive_digest(pages, digest_limit)
        summary_used = False

    header_estimate = 80
    snippets_budget = max(260, budget - len(digest) - header_estimate)
    ranked = sorted(pages, key=lambda item: (-scores.get(int(item["page"]), 0.0), int(item["page"])))
    selected: list[dict[str, Any]] = []
    remaining = snippets_budget
    for page in ranked:
        if remaining < 90:
            break
        page_num = int(page["page"])
        marker = f"--- 第 {page_num} 页 ---\n"
        text_budget = remaining - len(marker)
        if text_budget < 60:
            continue
        snippet = _select_relevant_snippet(str(page.get("text") or ""), terms, text_budget)
        if not snippet:
            continue
        block_len = len(marker) + len(snippet) + 2
        selected.append(
            {
                "page": page_num,
                "text": snippet,
                "score": scores.get(page_num, 0.0),
            }
        )
        remaining -= block_len
    if not selected:
        first = pages[0]
        selected = [{"page": int(first["page"]), "text": _first_snippet(str(first.get("text") or ""), 240), "score": scores.get(int(first["page"]), 0.0)}]
    selected.sort(key=lambda item: int(item["page"]))
    context = (
        f"【文档摘要{'（AI 总结）' if summary_used else '（本地抽取）'}】\n{digest}\n\n"
        f"【与问题最相关的原文片段】\n{format_pages_text(selected)}"
    )
    return {
        "context": context,
        "selected_pages": [item["page"] for item in selected],
        "long_document": True,
        "summary_used": summary_used,
        "full_text_chars": len(full_text),
        "context_chars": len(context),
        "page_scores": {str(page): scores.get(page, 0.0) for page in page_numbers},
        "top_ranked_pages": [int(page["page"]) for page in ranked[: min(5, len(ranked))]],
        "snippet_chars": sum(len(item["text"]) for item in selected),
    }


def _sanitize_history(history: Sequence[dict[str, Any]] | None) -> list[dict[str, str]]:
    cleaned: list[dict[str, str]] = []
    for item in history or []:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role not in {"user", "assistant"} or not isinstance(content, str) or not content.strip():
            continue
        cleaned.append({"role": role, "content": content.strip()[:8000]})
    # 限制多轮上下文长度：保留最近的消息，总字符数不超过约 12000。
    selected: list[dict[str, str]] = []
    total = 0
    for item in reversed(cleaned[-16:]):
        cost = len(item["content"]) + 8
        if selected and total + cost > 12000:
            break
        selected.append(item)
        total += cost
    selected.reverse()
    return selected


def build_chat_messages(context: str, question: str, history: Sequence[dict[str, Any]] | None = None) -> list[dict[str, str]]:
    system = (
        "你是 PDF Studio 的文档问答助手。请只依据【当前文档上下文】回答用户问题，使用简体中文。"
        f"{CITATION_RULE} 如果上下文中没有足够信息，请明确说明“根据当前提供的文档内容无法确定”，不要猜测。"
        "回答要直接、条理清楚；涉及多个要点时使用简短 Markdown 列表，并在相关句末标注 [第N页]。\n\n"
        f"【当前文档上下文】\n{context}"
    )
    messages: list[dict[str, str]] = [{"role": "system", "content": system}]
    messages.extend(_sanitize_history(history))
    messages.append({"role": "user", "content": question.strip()})
    return messages


def _run_chat(
    pdf_path: Path,
    *,
    settings: dict[str, Any],
    question: str,
    history: Sequence[dict[str, Any]] | None,
    summary: str | None,
    page_range: str | None,
    max_chunk_chars: int | None,
    emit: Callable[[dict[str, Any]], None],
) -> None:
    settings = validate_ai_ready(settings)
    text = str(question or "").strip()
    if not text:
        raise PDFStudioError("请输入要追问的问题", code="empty_question", status_code=400)
    if len(text) > 2000:
        raise PDFStudioError("问题过长，请控制在 2000 个字符以内", code="question_too_long")
    chunk_chars = int(max_chunk_chars if max_chunk_chars is not None else settings["max_chunk_chars"])
    if chunk_chars < config.AI_MIN_CHUNK_CHARS or chunk_chars > config.AI_MAX_CHUNK_CHARS:
        raise PDFStudioError(
            f"分段长度应在 {config.AI_MIN_CHUNK_CHARS}–{config.AI_MAX_CHUNK_CHARS} 字符之间",
            code="invalid_ai_settings",
        )
    auto_ocr = bool(settings.get("auto_ocr_for_scan", True))

    def on_ocr_progress(current: int, total: int, page_num: int) -> None:
        emit(
            {
                "type": "status",
                "stage": "ocr",
                "current": current,
                "total": total,
                "page": page_num,
                "message": f"检测到扫描页，正在本地 OCR 识别第 {current} / {total} 页（原第 {page_num} 页）…",
            }
        )

    _emit_status(emit, "extract", "正在分析文档文本层并定位相关页面…")
    prepared = extract_document_text(pdf_path, page_range=page_range, auto_ocr=auto_ocr, progress=on_ocr_progress)
    pages = prepared["pages"]
    built = build_chat_context(pages, text, max_chars=chunk_chars, summary=summary)
    retrieve_message = (
        f"文档较长（{len(prepared['text'])} 字符），已按问题相关性选取第 {format_page_range(built['selected_pages'])} 页片段"
        + ("，并结合摘要作为上下文。" if built["long_document"] else "。")
    )
    _emit_status(emit, "retrieve", retrieve_message)
    emit(
        {
            "type": "meta",
            "operation": "ai-chat",
            "question": text,
            "profile": prepared["profile_type"],
            "profile_label": prepared["profile_label"],
            "page_count": len(pages),
            "pages": [int(page["page"]) for page in pages],
            "chars": len(prepared["text"]),
            "used_ocr": prepared["used_ocr"],
            "ocr_pages": prepared["ocr_pages"],
            "skipped_pages": prepared["skipped_pages"],
            "long_document": built["long_document"],
            "summary_used": built["summary_used"],
            "selected_pages": built["selected_pages"],
            "top_ranked_pages": built.get("top_ranked_pages", built["selected_pages"]),
            "page_scores": built.get("page_scores", {}),
            "context_chars": built["context_chars"],
            "max_chunk_chars": chunk_chars,
            "auto_ocr_for_scan": auto_ocr,
        }
    )
    _emit_status(emit, "generate", "已获取相关上下文，正在思考并生成回答…")
    messages = build_chat_messages(built["context"], text, history)
    full = _stream_final_text(emit, settings, messages, max_tokens=2200)
    emit(
        {
            "type": "done",
            "operation": "ai-chat",
            "content": full,
            "question": text,
            "selected_pages": built["selected_pages"],
            "long_document": built["long_document"],
            "summary_used": built["summary_used"],
            "used_ocr": prepared["used_ocr"],
            "chars": len(prepared["text"]),
            "page_count": len(pages),
            "model": settings["model"],
            "provider_preset": settings["provider_preset"],
        }
    )


def stream_chat_answer(
    pdf_path: Path | str,
    *,
    settings: dict[str, Any],
    question: str,
    history: Sequence[dict[str, Any]] | None = None,
    summary: str | None = None,
    page_range: str | None = None,
    max_chunk_chars: int | None = None,
) -> Iterator[dict[str, Any]]:
    """文档多轮追问事件流（status / meta / delta / done / error）。"""

    path = Path(pdf_path)

    def worker(emit: Callable[[dict[str, Any]], None]) -> None:
        _run_chat(
            path,
            settings=settings,
            question=question,
            history=history,
            summary=summary,
            page_range=page_range,
            max_chunk_chars=max_chunk_chars,
            emit=emit,
        )

    return _stream_with_worker(worker)


# ---------------------------------------------------------------------------
# AI 内容导出（Markdown / Word）
# ---------------------------------------------------------------------------


def _inline_markdown_to_text(text: str) -> str:
    value = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", text)
    value = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r"\1", value)
    value = value.replace("**", "").replace("__", "").replace("`", "")
    value = re.sub(r"(?<!\*)\*(?!\*)", "", value)
    return value.strip()


def _append_markdown_to_docx(document: Any, content: str) -> None:
    in_code = False
    for raw_line in content.splitlines():
        line = raw_line.rstrip()
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code = not in_code
            continue
        if in_code:
            paragraph = document.add_paragraph()
            run = paragraph.add_run(raw_line)
            run.font.name = "Consolas"
            continue
        if not stripped:
            continue
        if re.fullmatch(r"[-*_]{3,}", stripped):
            continue
        heading = re.match(r"^(#{1,4})\s+(.*)$", stripped)
        if heading:
            level = min(4, len(heading.group(1)) + 1)
            document.add_heading(_inline_markdown_to_text(heading.group(2)), level=level)
            continue
        bullet = re.match(r"^[-*+]\s+(.*)$", stripped)
        if bullet:
            document.add_paragraph(_inline_markdown_to_text(bullet.group(1)), style="List Bullet")
            continue
        numbered = re.match(r"^\d+[.)、]\s+(.*)$", stripped)
        if numbered:
            document.add_paragraph(_inline_markdown_to_text(numbered.group(1)), style="List Number")
            continue
        if stripped.startswith(">"):
            paragraph = document.add_paragraph(_inline_markdown_to_text(stripped.lstrip("> ").strip()))
            paragraph.italic = True
            continue
        document.add_paragraph(_inline_markdown_to_text(stripped))


def export_ai_content(
    fmt: str,
    title: str,
    content: str,
    output_path: Path | str,
) -> dict[str, Any]:
    """将 AI 总结或对话记录导出为 Markdown 或 DOCX。"""

    normalized = (fmt or "").lower().lstrip(".")
    if normalized not in {"md", "docx"}:
        raise PDFStudioError("AI 内容仅支持导出为 md 或 docx", code="invalid_export_format")
    clean_title = (title or "").strip()
    if not clean_title:
        raise PDFStudioError("导出标题不能为空", code="invalid_export_title")
    if len(clean_title) > 160:
        raise PDFStudioError("导出标题过长，请控制在 160 个字符以内", code="invalid_export_title")
    text = (content or "").strip()
    if not text:
        raise PDFStudioError("没有可导出的 AI 内容", code="empty_ai_export")
    target = Path(output_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        if normalized == "md":
            target.write_text(f"# {clean_title}\n\n{text}\n", encoding="utf-8")
        else:
            from docx import Document
            from docx.shared import Pt

            document = Document()
            try:
                from .ocr_service import _set_east_asia_font

                _set_east_asia_font(document.styles["Normal"])
                _set_east_asia_font(document.styles["Title"])
                for style_name in ("Heading 1", "Heading 2", "Heading 3", "Heading 4", "List Bullet", "List Number"):
                    try:
                        _set_east_asia_font(document.styles[style_name])
                    except KeyError:
                        pass
            except Exception:
                pass
            document.add_heading(clean_title, level=0)
            meta = document.add_paragraph()
            meta_run = meta.add_run(f"由 PDF Studio AI 助手导出 · {now_iso()}")
            meta_run.italic = True
            meta_run.font.size = Pt(9)
            _append_markdown_to_docx(document, text)
            document.save(str(target))
    except PDFStudioError:
        _remove_quietly(target)
        raise
    except Exception as exc:
        _remove_quietly(target)
        raise PDFStudioError(f"AI 内容导出失败：{exc}", code="ai_export_failed") from exc
    if not target.exists() or target.stat().st_size == 0:
        _remove_quietly(target)
        raise PDFStudioError("AI 内容导出失败：输出文件为空", code="ai_export_failed")
    return {"format": normalized, "title": clean_title, "chars": len(text)}


def _remove_quietly(path: Path) -> None:
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def ai_runtime_info() -> dict[str, Any]:
    """健康检查用：不暴露密钥。"""

    try:
        settings = get_public_settings()
        return {
            "configured": bool(settings["has_api_key"]) or not settings["requires_api_key"],
            "provider_preset": settings["provider_preset"],
            "provider_name": settings["provider_name"],
            "model": settings["model"],
            "has_api_key": settings["has_api_key"],
            "base_url": settings["base_url"],
            "auto_ocr_for_scan": settings["auto_ocr_for_scan"],
        }
    except Exception:
        return {"configured": False}
