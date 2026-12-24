"""GitHub 自动更新：本地设置、版本检查与安全源码更新。

设计要点：

* 只有用户点击“检查更新 / 一键更新”或开启启动自动检查时才会访问 GitHub；
  默认不会产生任何网络请求，界面与资源也全部来自本地。
* 设置保存在 ``data/update_settings.json``，Token 只保存在本机，公开接口仅返回掩码；
* 更新状态保存在 ``data/update_state.json``，用于记录已应用的版本 / commit；
* 源码更新会先把更新包完整读取到临时目录并完成安全校验，再原子替换应用源码；
  ``data/``、``.venv/``、``.git/``、``__pycache__/`` 等目录始终受保护。
"""

from __future__ import annotations

import json
import os
import platform
import sys
import re
import shutil
import stat
import tempfile
import threading
import uuid
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlparse

import httpx

from .. import config, storage
from ..errors import PDFStudioError
from ..models import now_iso

GITHUB_API = "https://api.github.com"
GITHUB_WEB = "https://github.com"
CHANNELS = ("auto", "release", "source")
DEFAULT_CHANNEL = "auto"
DEFAULT_BRANCH = "main"
_USER_AGENT = "PDF-Studio"

_SETTINGS_LOCK = threading.RLock()
_STATE_LOCK = threading.RLock()
_APPLY_LOCK = threading.RLock()

_OWNER_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
_REPO_RE = re.compile(r"^[A-Za-z0-9._-]{1,100}$")
_GITHUB_URL_RE = re.compile(r"^(?:https?://)?(?:www\.)?github\.com/", re.IGNORECASE)
_BRANCH_INVALID_RE = re.compile(r"[\x00-\x20\x7f~^:?*\[\\]")
_VERSION_RE = re.compile(
    r"(?i)(?:^|[^0-9a-z])v?(\d+(?:\.\d+)*)(?:-([0-9a-z][0-9a-z.-]*))?(?:\+[0-9a-z.-]+)?"
)
_WINDOWS_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
# 任何一层目录命中这些名称时，更新包中的对应条目一律跳过（大小写不敏感）。
_PROTECTED_NAMES = {
    "data",
    ".venv",
    "venv",
    ".git",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".cache",
    ".tox",
    ".eggs",
    "node_modules",
    ".idea",
    ".vscode",
}
_INVALID_ZIP_PART_RE = re.compile(r'[<>:"|?*\x00-\x1f]')
_READ_CHUNK = 1024 * 1024


# ---------------------------------------------------------------------------
# 仓库 / 渠道 / 分支 / Token 规范化
# ---------------------------------------------------------------------------


def _invalid_repo(message: str) -> PDFStudioError:
    return PDFStudioError(message, code="invalid_repo", status_code=400)


def normalize_repo(value: Any) -> str:
    """把 ``owner/repo``、GitHub URL、``.git`` 后缀统一规范化为 ``owner/repo``。"""

    raw = str(value or "").strip()
    if not raw:
        raise _invalid_repo("GitHub 仓库地址不能为空，请填写 owner/repo 或仓库 URL")
    if len(raw) > 600:
        raise _invalid_repo("GitHub 仓库地址过长，请检查是否粘贴了多余内容")

    if _GITHUB_URL_RE.match(raw):
        candidate = raw if re.match(r"^https?://", raw, re.IGNORECASE) else f"https://{raw}"
        parsed = urlparse(candidate)
        host = (parsed.hostname or "").lower()
        if host not in {"github.com", "www.github.com"} or parsed.username or parsed.password or parsed.port:
            raise _invalid_repo("仅支持 GitHub 仓库地址（github.com），例如 https://github.com/owner/repo")
        if parsed.query or parsed.fragment:
            raise _invalid_repo("GitHub 仓库地址不应包含查询参数或锚点，请填写仓库主页地址")
        path = parsed.path
    else:
        if "://" in raw:
            raise _invalid_repo("仅支持 GitHub 仓库地址（github.com），例如 https://github.com/owner/repo")
        path = raw

    path = path.strip("/")
    if path.lower().endswith(".git"):
        path = path[:-4]
    parts = [part for part in path.split("/") if part]
    if len(parts) != 2:
        raise _invalid_repo(
            "GitHub 仓库地址格式不正确：请填写 owner/repo，或完整地址 https://github.com/owner/repo（可带 .git 后缀）"
        )
    owner, repo = parts
    if not _OWNER_RE.fullmatch(owner) or not _REPO_RE.fullmatch(repo) or set(repo) == {"."}:
        raise _invalid_repo(
            "GitHub 仓库名不合法：owner 只能包含字母、数字与连字符，repo 只能包含字母、数字、点、下划线与连字符"
        )
    return f"{owner}/{repo}"


def normalize_channel(value: Any) -> str:
    channel = str(value or "").strip().lower() or DEFAULT_CHANNEL
    if channel not in CHANNELS:
        raise PDFStudioError(
            "更新渠道仅支持 auto（自动）、release（Releases 正式版）或 source（源码分支）",
            code="invalid_update_settings",
            status_code=400,
        )
    return channel


def normalize_branch(value: Any) -> str:
    branch = str(value or "").strip() or DEFAULT_BRANCH
    if len(branch) > 200:
        raise PDFStudioError("分支名称过长，请控制在 200 个字符以内", code="invalid_update_settings", status_code=400)
    invalid = (
        branch.startswith("/")
        or branch.endswith("/")
        or branch.startswith(".")
        or branch.endswith(".")
        or branch == "@"
        or ".." in branch
        or "@{" in branch
        or "//" in branch
        or branch.endswith(".lock")
        or bool(_BRANCH_INVALID_RE.search(branch))
    )
    if not invalid:
        for part in branch.split("/"):
            if not part or part.startswith(".") or part.endswith(".lock"):
                invalid = True
                break
    if invalid:
        raise PDFStudioError(
            "分支名称格式不正确，请填写如 main、dev 或 feature/xxx 的分支名",
            code="invalid_update_settings",
            status_code=400,
        )
    return branch


def _normalize_token(value: Any) -> str:
    token = str(value or "").strip()
    if len(token) > 4000:
        raise PDFStudioError("GitHub Token 过长，请检查是否粘贴了多余内容", code="invalid_update_settings", status_code=400)
    if re.search(r"\s", token):
        raise PDFStudioError("GitHub Token 中不能包含空白字符", code="invalid_update_settings", status_code=400)
    return token


def mask_token(token: str | None) -> str:
    """返回脱敏 Token，例如 ``ghp_****abcd``；绝不返回完整 Token。"""

    value = str(token or "").strip()
    if not value:
        return ""
    if len(value) <= 4:
        return "****"
    if len(value) <= 8:
        return f"{value[0]}****{value[-1]}"
    prefix_len = 4 if value.startswith("github_pat_") and len(value) >= 12 else (3 if len(value) >= 12 else 2)
    return f"{value[:prefix_len]}****{value[-4:]}"


# ---------------------------------------------------------------------------
# 语义化版本比较
# ---------------------------------------------------------------------------


def parse_version(value: Any) -> tuple[tuple[int, ...], tuple[int | str, ...] | None] | None:
    """解析 ``v1.2.0`` / ``1.2.0-rc.1`` 等版本；无法解析时返回 ``None``。"""

    match = _VERSION_RE.search(str(value or "").strip())
    if not match:
        return None
    release = tuple(int(part) for part in match.group(1).split("."))
    pre_text = (match.group(2) or "").rstrip(".")
    prerelease: tuple[int | str, ...] | None = None
    if pre_text:
        parts: list[int | str] = []
        for part in pre_text.split("."):
            if not part:
                continue
            parts.append(int(part) if part.isdigit() else part.lower())
        prerelease = tuple(parts) or None
    return release, prerelease


def _compare_parsed(
    left: tuple[tuple[int, ...], tuple[int | str, ...] | None],
    right: tuple[tuple[int, ...], tuple[int | str, ...] | None],
) -> int:
    rel_left, pre_left = left
    rel_right, pre_right = right
    for index in range(max(len(rel_left), len(rel_right))):
        a = rel_left[index] if index < len(rel_left) else 0
        b = rel_right[index] if index < len(rel_right) else 0
        if a != b:
            return 1 if a > b else -1
    if pre_left is None and pre_right is None:
        return 0
    if pre_left is None:
        return 1
    if pre_right is None:
        return -1
    for index in range(max(len(pre_left), len(pre_right))):
        if index >= len(pre_left):
            return -1
        if index >= len(pre_right):
            return 1
        a = pre_left[index]
        b = pre_right[index]
        if a == b:
            continue
        a_num, b_num = isinstance(a, int), isinstance(b, int)
        if a_num and b_num:
            return 1 if a > b else -1
        if a_num:
            return -1
        if b_num:
            return 1
        return 1 if str(a) > str(b) else -1
    return 0


def compare_versions(left: Any, right: Any) -> int:
    """比较两个版本：大于返回 1，等于返回 0，小于返回 -1。

    支持 ``v`` 前缀、任意段数（缺失段补 0）、SemVer 预发布标识与构建元数据；
    两边都无法解析为数字版本时退化为不区分大小写的字符串比较。
    """

    parsed_left = parse_version(left)
    parsed_right = parse_version(right)
    if parsed_left is not None and parsed_right is not None:
        return _compare_parsed(parsed_left, parsed_right)
    if parsed_left is None and parsed_right is None:
        a, b = str(left or "").strip().lower(), str(right or "").strip().lower()
        return (a > b) - (a < b)
    return -1 if parsed_left is None else 1


def is_newer_version(latest: Any, current: Any) -> bool:
    return compare_versions(latest, current) > 0


def version_number(value: Any) -> str:
    """返回去掉 v 前缀的版本展示文本（例如 ``v1.2.0`` → ``1.2.0``）。"""

    parsed = parse_version(value)
    if parsed is None:
        return str(value or "").strip().lstrip("vV")
    release, prerelease = parsed
    text = ".".join(str(part) for part in release)
    if prerelease is not None:
        text += "-" + ".".join(str(part) for part in prerelease)
    return text


# ---------------------------------------------------------------------------
# 设置与更新状态持久化
# ---------------------------------------------------------------------------


def _default_settings() -> dict[str, Any]:
    return {
        "repo": config.DEFAULT_UPDATE_REPO,
        "channel": DEFAULT_CHANNEL,
        "branch": DEFAULT_BRANCH,
        "auto_check": False,
        "token": "",
        "last_checked_at": "",
        "last_result": None,
    }


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    return False


def _load_settings_unlocked() -> dict[str, Any]:
    settings = _default_settings()
    path = config.UPDATE_SETTINGS_FILE
    raw: dict[str, Any] = {}
    if path.exists():
        try:
            with path.open("r", encoding="utf-8") as handle:
                loaded = json.load(handle)
            if isinstance(loaded, dict):
                raw = loaded
        except (OSError, ValueError):
            raw = {}
    # 只有配置文件缺少 repo 字段时才使用默认仓库；显式保存的空字符串表示用户主动清空。
    if "repo" in raw:
        raw_repo = raw.get("repo")
        if isinstance(raw_repo, str) and raw_repo.strip():
            try:
                settings["repo"] = normalize_repo(raw_repo)
            except PDFStudioError:
                settings["repo"] = ""
        else:
            settings["repo"] = ""
    if isinstance(raw.get("channel"), str) and raw["channel"].strip().lower() in CHANNELS:
        settings["channel"] = raw["channel"].strip().lower()
    if isinstance(raw.get("branch"), str):
        try:
            settings["branch"] = normalize_branch(raw["branch"])
        except PDFStudioError:
            pass
    settings["auto_check"] = _as_bool(raw.get("auto_check", False))
    if isinstance(raw.get("token"), str):
        try:
            settings["token"] = _normalize_token(raw["token"])
        except PDFStudioError:
            settings["token"] = ""
    if isinstance(raw.get("last_checked_at"), str):
        settings["last_checked_at"] = raw["last_checked_at"]
    if isinstance(raw.get("last_result"), dict):
        last = raw["last_result"]
        # 升级后忽略旧版遗留的提交提醒及没有安装包判定的缓存。
        if not config.IS_FROZEN or (
            last.get("source") == "release"
            and "can_apply" in last
            and last.get("current_version") == config.APP_VERSION
        ):
            settings["last_result"] = last
    return settings


def _write_json_atomic(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with tmp.open("w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def load_settings(include_secret: bool = False) -> dict[str, Any]:
    """读取配置；默认不含 ``token`` 明文，``include_secret=True`` 仅供服务端使用。"""

    with _SETTINGS_LOCK:
        settings = _load_settings_unlocked()
    if include_secret:
        return settings
    return {key: value for key, value in settings.items() if key != "token"}


def _load_state_unlocked() -> dict[str, Any]:
    path = config.UPDATE_STATE_FILE
    if not path.exists():
        return {}
    try:
        with path.open("r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        return loaded if isinstance(loaded, dict) else {}
    except (OSError, ValueError):
        return {}


def get_update_state() -> dict[str, Any]:
    with _STATE_LOCK:
        return dict(_load_state_unlocked())


def _write_state(state: dict[str, Any]) -> None:
    with _STATE_LOCK:
        _write_json_atomic(config.UPDATE_STATE_FILE, state)


def _read_git_commit(target_dir: Path | str) -> str:
    """只读解析 ``.git/HEAD``（兼容 worktree 的 .git 文件与 packed-refs），返回完整 SHA。"""

    root = Path(target_dir)
    git_path = root / ".git"
    if not git_path.exists():
        return ""
    git_dir = git_path
    if git_path.is_file():
        try:
            text = git_path.read_text(encoding="utf-8").strip()
        except OSError:
            return ""
        if not text.lower().startswith("gitdir:"):
            return ""
        location = text.split(":", 1)[1].strip()
        if not location:
            return ""
        candidate = Path(location)
        git_dir = candidate if candidate.is_absolute() else root / candidate
    if not git_dir.is_dir():
        return ""
    try:
        head = (git_dir / "HEAD").read_text(encoding="utf-8").strip()
    except OSError:
        return ""
    if head.startswith("ref:"):
        ref = head[4:].strip()
        if not ref.startswith("refs/"):
            return ""
        value = ""
        try:
            value = (git_dir / ref).read_text(encoding="utf-8").strip()
        except OSError:
            try:
                for line in (git_dir / "packed-refs").read_text(encoding="utf-8").splitlines():
                    if not line.strip() or line.startswith(("#", "^")):
                        continue
                    sha, _, name = line.partition(" ")
                    if name.strip() == ref:
                        value = sha.strip()
                        break
            except OSError:
                value = ""
        return value.lower() if re.fullmatch(r"[0-9a-fA-F]{40}", value) else ""
    return head.lower() if re.fullmatch(r"[0-9a-fA-F]{40}", head) else ""


def _effective_local_commit(target_dir: Path | str | None = None) -> tuple[str, str]:
    """返回 (本地 commit, 来源)。优先使用上次成功应用的记录，其次读取 .git。"""

    state = get_update_state()
    recorded = state.get("commit")
    if isinstance(recorded, str) and re.fullmatch(r"[0-9a-fA-F]{7,40}", recorded.strip()):
        return recorded.strip().lower(), "recorded"
    git_commit = _read_git_commit(target_dir or config.WORK_DIR)
    if git_commit:
        return git_commit, "git"
    return "", ""


def get_current_version() -> str:
    """当前生效版本（不含 v 前缀）：取 config.APP_VERSION 与已应用状态中较高者。"""

    candidates = [str(config.APP_VERSION or "").strip()]
    state = get_update_state()
    applied_version = state.get("version")
    if isinstance(applied_version, str) and applied_version.strip():
        candidates.append(applied_version.strip())
    best = candidates[0]
    best_parsed = parse_version(best)
    for candidate in candidates[1:]:
        parsed = parse_version(candidate)
        if parsed is None:
            continue
        if best_parsed is None or _compare_parsed(parsed, best_parsed) > 0:
            best, best_parsed = candidate, parsed
    return version_number(best) or str(config.APP_VERSION or "")


def get_public_settings() -> dict[str, Any]:
    """返回给前端的脱敏设置（绝不包含明文 ``token``）。"""

    with _SETTINGS_LOCK:
        settings = _load_settings_unlocked()
    state = get_update_state()
    git_commit = _read_git_commit(config.WORK_DIR)
    local_commit, local_commit_source = _effective_local_commit()
    return {
        "repo": settings["repo"],
        "channel": settings["channel"],
        "branch": settings["branch"],
        "auto_check": settings["auto_check"],
        "has_token": bool(settings["token"]),
        "token_masked": mask_token(settings["token"]),
        "last_checked_at": settings["last_checked_at"],
        "last_result": settings["last_result"],
        "current_version": get_current_version(),
        "app_version": config.APP_VERSION,
        "local_commit": local_commit[:7],
        "local_commit_source": local_commit_source,
        "git_commit": git_commit[:7],
        "applied_version": state.get("version") if isinstance(state.get("version"), str) else "",
        "applied_at": state.get("applied_at") if isinstance(state.get("applied_at"), str) else "",
        "frozen": bool(config.IS_FROZEN),
        "limits": {
            "download_bytes": config.UPDATE_MAX_DOWNLOAD_BYTES,
            "uncompressed_bytes": config.UPDATE_MAX_UNCOMPRESSED_BYTES,
            "max_files": config.UPDATE_MAX_FILES,
        },
    }


def update_settings(payload: dict[str, Any]) -> dict[str, Any]:
    """更新并持久化设置。

    * ``token`` 为空或未提供（且未要求清除）时保留旧 Token；
    * ``clear_token: true`` 明确清除已有 Token；
    * ``repo`` 传空字符串表示清除仓库配置。
    """

    if not isinstance(payload, dict):
        raise PDFStudioError("更新设置内容格式不正确", code="invalid_update_settings", status_code=400)
    with _SETTINGS_LOCK:
        current = _load_settings_unlocked()
        merged = dict(current)

        if "repo" in payload and payload.get("repo") is not None:
            raw_repo = str(payload.get("repo") or "").strip()
            merged["repo"] = normalize_repo(raw_repo) if raw_repo else ""
        if "channel" in payload and payload.get("channel") is not None:
            merged["channel"] = normalize_channel(payload.get("channel"))
        if "branch" in payload and payload.get("branch") is not None:
            merged["branch"] = normalize_branch(payload.get("branch"))
        if "auto_check" in payload and payload.get("auto_check") is not None:
            merged["auto_check"] = _as_bool(payload.get("auto_check"))

        new_token = payload.get("token")
        if payload.get("clear_token") is True:
            merged["token"] = ""
        elif new_token is not None and str(new_token).strip():
            merged["token"] = _normalize_token(new_token)
        else:
            merged["token"] = current["token"]

        merged["last_checked_at"] = current["last_checked_at"]
        merged["last_result"] = current["last_result"]
        _write_json_atomic(config.UPDATE_SETTINGS_FILE, merged)
    return get_public_settings()


def _store_check_summary(summary: dict[str, Any]) -> None:
    with _SETTINGS_LOCK:
        settings = _load_settings_unlocked()
        settings["last_checked_at"] = summary.get("checked_at") or now_iso()
        settings["last_result"] = summary
        _write_json_atomic(config.UPDATE_SETTINGS_FILE, settings)


def _effective_settings(overrides: dict[str, Any] | None) -> dict[str, Any]:
    settings = load_settings(include_secret=True)
    if not overrides:
        return settings
    if "repo" in overrides and overrides.get("repo") is not None:
        raw_repo = str(overrides.get("repo") or "").strip()
        settings["repo"] = normalize_repo(raw_repo) if raw_repo else ""
    if "channel" in overrides and overrides.get("channel") is not None:
        settings["channel"] = normalize_channel(overrides.get("channel"))
    if "branch" in overrides and overrides.get("branch") is not None:
        settings["branch"] = normalize_branch(overrides.get("branch"))
    token = overrides.get("token")
    if token is not None and str(token).strip():
        settings["token"] = _normalize_token(token)
    return settings


# ---------------------------------------------------------------------------
# GitHub API 访问与检查更新
# ---------------------------------------------------------------------------


def _github_headers(token: str, *, accept: str | None = None) -> dict[str, str]:
    headers = {
        "Accept": accept or "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": _USER_AGENT,
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _get_header(headers: Any, name: str) -> str:
    if headers is None:
        return ""
    try:
        value = headers.get(name)
        if value:
            return str(value)
    except Exception:
        pass
    try:
        for key, value in headers.items():
            if str(key).lower() == name.lower():
                return str(value)
    except Exception:
        pass
    return ""


def _github_error(status: int, data: Any, headers: Any, *, token: str, context: str) -> PDFStudioError:
    api_message = ""
    if isinstance(data, dict):
        api_message = str(data.get("message") or "")
    lower_message = api_message.lower()
    remaining = _get_header(headers, "x-ratelimit-remaining")

    if status == 404:
        if context == "release":
            return PDFStudioError(
                "仓库不存在或无权限访问（404），也可能尚未发布 Release：请检查仓库地址与 Token，或改用“自动 / 源码分支”渠道。",
                code="github_not_found",
                status_code=404,
            )
        if context == "download":
            return PDFStudioError(
                "更新文件不存在或下载地址已失效（404）：请重新检查更新后再试。",
                code="github_not_found",
                status_code=404,
            )
        return PDFStudioError(
            "GitHub 仓库或分支不存在（404），也可能没有访问权限：请检查 owner/repo、分支名与 Token。",
            code="github_not_found",
            status_code=404,
        )
    if status == 401:
        return PDFStudioError(
            "GitHub 认证失败（401）：Token 无效或已过期，请检查或清除 Token 后重试。",
            code="github_unauthorized",
            status_code=401,
        )
    if status == 429 or (status == 403 and (
        "rate limit" in lower_message
        or "too many requests" in lower_message
        or remaining == "0"
        or bool(_get_header(headers, "retry-after"))
    )):
        return PDFStudioError(
            "GitHub 访问频率暂时受限，请稍后重试或切换网络环境后再检查。",
            code="github_rate_limited",
            status_code=429,
        )
    if status == 403:
        if token:
            return PDFStudioError(
                "GitHub 拒绝访问（403）：当前 Token 没有读取该仓库的权限，请确认仓库地址与 Token 权限。",
                code="github_forbidden",
                status_code=403,
            )
        return PDFStudioError(
            "GitHub 拒绝访问（403）：仓库可能是私有的，请在设置中填写有读取权限的 GitHub Token 后重试。",
            code="github_forbidden",
            status_code=403,
        )
    if status >= 500:
        return PDFStudioError(
            f"GitHub API 暂时不可用（HTTP {status}），请稍后重试。",
            code="github_unavailable",
            status_code=502,
        )
    suffix = f"：{api_message[:200]}" if api_message else ""
    return PDFStudioError(
        f"GitHub API 请求失败（HTTP {status}）{suffix}",
        code="github_api_error",
        status_code=502,
    )


def _api_get_json(
    client: httpx.Client, url: str, token: str
) -> tuple[int, Any, Any]:
    try:
        response = client.get(
            url,
            headers=_github_headers(token),
            timeout=config.UPDATE_HTTP_TIMEOUT_SECONDS,
        )
    except httpx.TimeoutException as exc:
        raise PDFStudioError(
            "连接 GitHub 超时（15 秒）：请检查网络或代理设置后重试。",
            code="github_timeout",
            status_code=504,
        ) from exc
    except httpx.HTTPError as exc:
        raise PDFStudioError(
            "无法连接 GitHub：请检查本机网络连接后重试。",
            code="github_unreachable",
            status_code=502,
        ) from exc
    if response.status_code == 403 and "rate limit" in response.text.lower():
        return 403, {"message": "rate limit"}, response.headers
    try:
        data = response.json()
    except ValueError:
        data = None
    return response.status_code, data, response.headers


def _public_get(client: httpx.Client, url: str, *, redirect: bool = False) -> httpx.Response:
    response = client.get(
        url, headers={"User-Agent": _USER_AGENT}, follow_redirects=False,
        timeout=config.UPDATE_HTTP_TIMEOUT_SECONDS,
    )
    if not (redirect and response.status_code == 302):
        response.raise_for_status()
    return response


_INSTALLERS = {"win32": ("exe", "msi", "zip"), "darwin": ("dmg", "pkg", "zip")}
_SUFFIXES = tuple({f".{kind}" for kinds in _INSTALLERS.values() for kind in kinds})


class _AssetParser(HTMLParser):
    def __init__(self, repo: str, tag: str):
        super().__init__()
        self.prefix = f"/{repo}/releases/download/"
        self.tag_path = tag + "/"
        self.assets: list[dict[str, str]] = []

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        href = dict(attrs).get("href") or ""
        link = urlparse(href)
        if link.netloc and link.netloc.lower() != "github.com":
            return
        path = unquote(link.path)
        if not path.lower().startswith(self.prefix.lower()):
            return
        asset_path = path[len(self.prefix):]
        if not asset_path.startswith(self.tag_path):
            return
        name = asset_path[len(self.tag_path):]
        if "/" in name or "\\" in name or not name.lower().endswith(_SUFFIXES):
            return
        self.assets.append({"name": name, "browser_download_url": GITHUB_WEB + quote(path)})


class _ReleaseNotesParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts: list[str] = []

    def handle_data(self, data):
        self.parts.append(data)

    def handle_starttag(self, tag, attrs):
        if tag in {"p", "li", "br", "div", "h1", "h2", "h3", "pre"}:
            self.parts.append("\n")


def _atom_text(entry: ET.Element, field: str) -> str:
    return entry.findtext(f"{{*}}{field}", default="").strip()


def _release_metadata(client: httpx.Client, base: str, tag: str) -> dict[str, str]:
    try:
        feed = ET.fromstring(_public_get(client, f"{base}/releases.atom").content)
        for entry in feed.findall("{*}entry"):
            links = [link.get("href", "") for link in entry.findall("{*}link")]
            links.append(_atom_text(entry, "id"))
            if not any(unquote(urlparse(link).path).endswith(f"/releases/tag/{tag}") for link in links):
                continue
            body = _atom_text(entry, "content") or _atom_text(entry, "summary")
            parser = _ReleaseNotesParser()
            parser.feed(body)
            parser.close()
            return {
                "name": _atom_text(entry, "title"),
                "published_at": _atom_text(entry, "published") or _atom_text(entry, "updated"),
                "body": "".join(parser.parts).strip(),
            }
    except (httpx.HTTPError, ET.ParseError, ValueError, LookupError):
        pass  # 更新说明缺失不影响安装包与版本检查。
    return {}


def _public_release(client: httpx.Client, repo: str) -> dict[str, Any] | None:
    base = f"{GITHUB_WEB}/{repo}"
    response = _public_get(client, f"{base}/releases/latest", redirect=True)
    location = urlparse(response.headers.get("location", ""))
    releases = f"/{repo}/releases"
    path = location.path.rstrip("/")
    if response.status_code != 302 or location.netloc.lower() not in {"", "github.com"}:
        raise ValueError("Invalid release redirect")
    if path.lower() == releases.lower():
        return None
    prefix = releases + "/tag/"
    if not path.lower().startswith(prefix.lower()):
        raise ValueError("Missing release tag")
    tag = unquote(path[len(prefix):])
    if not tag or any(part in {"", ".", ".."} for part in tag.split("/")):
        raise ValueError("Invalid release tag")
    ref = quote(tag, safe="")
    parser = _AssetParser(repo, tag)
    parser.feed(_public_get(client, f"{base}/releases/expanded_assets/{ref}").text)
    parser.close()
    return {
        "tag_name": tag,
        "zipball_url": f"{base}/archive/refs/tags/{ref}.zip",
        "assets": parser.assets,
        **_release_metadata(client, base, tag),
    }


def _public_commit(client: httpx.Client, repo: str, branch: str) -> dict[str, Any]:
    base = f"{GITHUB_WEB}/{repo}"
    ref = quote(branch)
    feed = ET.fromstring(_public_get(client, f"{base}/commits/{ref}.atom").content)
    entry = feed.find("{*}entry")
    if entry is None:
        raise ValueError("Empty commit feed")
    identifiers = [_atom_text(entry, "id"), *(node.get("href", "") for node in entry.findall("{*}link"))]
    for identifier in identifiers:
        match = re.search(r"(?:^|/)([0-9a-fA-F]{40})$", identifier)
        if match:
            break
    else:
        raise ValueError("Missing commit SHA")
    return {
        "sha": match.group(1),
        "commit": {
            "message": _atom_text(entry, "title"),
            "author": {"name": entry.findtext("{*}author/{*}name", default="").strip()},
            "committer": {"date": _atom_text(entry, "updated") or _atom_text(entry, "published")},
        },
        "zipball_url": f"{base}/archive/refs/heads/{ref}.zip",
    }


def _fetch_update(client: httpx.Client, repo: str, channel: str, branch: str, token: str) -> tuple[str, Any]:
    """优先查询 API。遇到限流后，本轮剩余请求均走公开页面。"""
    source = "commit" if channel == "source" else "release"
    api = f"{GITHUB_API}/repos/{repo}"
    if source == "release":
        status, data, headers = _api_get_json(client, f"{api}/releases/latest", token)
        if status == 404 and config.IS_FROZEN:
            return "no_release", None
        if status == 404 and channel == "auto":
            source = "commit"
    if source == "commit":
        status, data, headers = _api_get_json(client, f"{api}/commits/{quote(branch, safe='')}", token)
    if status == 200:
        return source, data
    error = _github_error(status, data, headers, token=token, context=source)
    if channel == "auto" and error.code == "github_not_found":
        raise PDFStudioError(
            "GitHub 仓库不存在或没有访问权限（404），且未找到可用的 Release 或分支：请检查 owner/repo、分支名与 Token。",
            code="github_not_found", status_code=404,
        ) from error
    if error.code != "github_rate_limited":
        raise error
    try:
        if source == "release":
            release = _public_release(client, repo)
            if release is not None:
                return "release", release
            if config.IS_FROZEN:
                return "no_release", None
            if channel == "release":
                raise PDFStudioError(
                    "仓库尚未发布正式 Release，请改用自动或源码分支渠道。",
                    code="github_not_found", status_code=404,
                )
        return "commit", _public_commit(client, repo, branch)
    except (httpx.HTTPError, ET.ParseError, ValueError, LookupError) as exc:
        raise error from exc


def _parse_assets(raw_assets: Any) -> list[dict[str, Any]]:
    assets: list[dict[str, Any]] = []
    if not isinstance(raw_assets, list):
        return assets
    for raw in raw_assets:
        if not isinstance(raw, dict):
            continue
        name = str(raw.get("name") or "").strip()
        browser_url = str(raw.get("browser_download_url") or "").strip()
        if not name or not browser_url:
            continue
        lower = name.lower()
        kind = lower.rpartition(".")[2] if lower.endswith(_SUFFIXES) else "other"
        try:
            size = int(raw.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        assets.append(
            {
                "name": name,
                "size": size,
                "content_type": str(raw.get("content_type") or ""),
                "kind": kind,
                "browser_download_url": browser_url,
                "api_url": str(raw.get("url") or ""),
            }
        )
    return assets


def _preferred_asset(assets: list[dict[str, Any]]) -> dict[str, Any] | None:
    kinds = _INSTALLERS.get(sys.platform, ("zip",))
    machine = platform.machine().lower()
    arm = {"arm64", "aarch64"}
    intel = {"x86_64", "amd64", "x64"}
    native = arm if machine in arm else intel if machine in intel else {machine}
    ranked = []
    for asset in assets:
        kind = asset["kind"]
        if kind not in kinds:
            continue
        name = asset["name"].lower()
        if kind == "zip":
            if re.search(r"linux|source|src[.-]", name):
                continue
            if sys.platform != "darwin" and re.search(r"macos|darwin|osx|(?<![a-z])mac(?![a-z])", name):
                continue
            if sys.platform != "win32" and re.search(r"(?<![a-z])win(?:dows|32|64)?(?![a-z])", name):
                continue
        arches = {arch for arch in arm | intel if arch in name}
        if arches and not arches & native and "universal" not in name:
            continue
        ranked.append(((kinds.index(kind), not bool(arches & native)), asset))
    return min(ranked, key=lambda item: item[0])[1] if ranked else None


def _commit_short(sha: str) -> str:
    return sha[:7] if sha else ""


def _build_commit_result(
    *,
    repo: str,
    branch: str,
    channel: str,
    data: dict[str, Any],
    token: bool,
    current_version: str,
    local_commit: str,
) -> dict[str, Any]:
    sha = str(data.get("sha") or "").strip()
    if not sha:
        raise PDFStudioError("GitHub 返回的提交信息缺少 sha，请稍后重试。", code="github_bad_response", status_code=502)
    commit_info = data.get("commit") if isinstance(data.get("commit"), dict) else {}
    author_info = commit_info.get("author") if isinstance(commit_info.get("author"), dict) else {}
    committer_info = commit_info.get("committer") if isinstance(commit_info.get("committer"), dict) else {}
    message = str(commit_info.get("message") or "").strip()
    title = message.splitlines()[0].strip() if message else _commit_short(sha)
    published_at = str(committer_info.get("date") or author_info.get("date") or "")
    author = str((data.get("author") or {}).get("login") if isinstance(data.get("author"), dict) else "")
    if not author:
        author = str(author_info.get("name") or "")
    html_url = str(data.get("html_url") or f"{GITHUB_WEB}/{repo}/commit/{sha}")
    zipball_url = data.get("zipball_url") or f"{GITHUB_API}/repos/{repo}/zipball/{quote(sha, safe='')}"
    checked_at = now_iso()

    if local_commit:
        normalized_local = local_commit.lower()
        normalized_remote = sha.lower()
        update_available = not (
            normalized_remote == normalized_local
            or normalized_remote.startswith(normalized_local)
            or normalized_local.startswith(normalized_remote)
        )
    else:
        update_available = True

    summary = {
        "status": "update_available" if update_available else "up_to_date",
        "update_available": update_available,
        "has_update": update_available,
        "source": "commit",
        "repo": repo,
        "channel": channel,
        "branch": branch,
        "checked_at": checked_at,
        "current_version": current_version,
        "app_version": str(config.APP_VERSION or ""),
        "local_commit": _commit_short(local_commit),
        "latest_version": None,
        "latest_name": title,
        "latest_commit": sha,
        "latest_commit_short": _commit_short(sha),
        "target_version": current_version,
        "target_commit": sha,
        "published_at": published_at,
        "html_url": html_url,
        "notes": message[:2000],
    }
    result: dict[str, Any] = {
        "ok": True,
        "status": summary["status"],
        "update_available": update_available,
        "has_update": update_available,
        "source": "commit",
        "channel": channel,
        "repo": repo,
        "branch": branch,
        "token_configured": bool(token),
        "checked_at": checked_at,
        "current_version": current_version,
        "app_version": str(config.APP_VERSION or ""),
        "local_commit": _commit_short(local_commit),
        "latest_version": None,
        "latest_name": title,
        "latest_commit": sha,
        "latest_commit_short": _commit_short(sha),
        "commit": {
            "sha": sha,
            "short_sha": _commit_short(sha),
            "message": message,
            "title": title,
            "date": published_at,
            "html_url": html_url,
            "author": author,
        },
        "release": None,
        "notes": message,
        "published_at": published_at,
        "html_url": html_url,
        "zipball_url": zipball_url,
        "assets": [],
        "preferred_asset": None,
        "target_version": current_version,
        "target_commit": sha,
        "frozen": bool(config.IS_FROZEN),
        "message": (
            f"发现新的源码提交 {_commit_short(sha)}（{title}）"
            if update_available
            else f"当前源码已是最新提交 {_commit_short(sha)}"
        ),
        "last_result": summary,
    }
    if update_available and not local_commit:
        result["note"] = "未检测到本地 commit 记录，将按最新提交处理。"
    return result


def _missing_installer(tag: str) -> str:
    return f"发现新版本 {tag}，但尚未上传当前系统的安装包，请点击“前往 GitHub 发布页”手动查看。"


def _build_release_result(
    *, repo: str, channel: str, branch: str, token: bool, current_version: str, local_commit: str, data: dict[str, Any]
) -> dict[str, Any]:
    tag = str(data.get("tag_name") or data.get("name") or "").strip()
    if not tag:
        raise PDFStudioError(
            "GitHub Release 缺少版本号（tag_name），无法比较版本。",
            code="github_bad_response",
            status_code=502,
        )
    name = str(data.get("name") or tag).strip()
    body = str(data.get("body") or "").strip()
    published_at = str(data.get("published_at") or data.get("created_at") or "")
    html_url = str(data.get("html_url") or f"{GITHUB_WEB}/{repo}/releases/tag/{quote(tag, safe='')}")
    zipball_url = str(data.get("zipball_url") or f"{GITHUB_API}/repos/{repo}/zipball/{quote(tag, safe='')}")
    assets = _parse_assets(data.get("assets"))
    preferred = _preferred_asset(assets)
    update_available = is_newer_version(tag, current_version)
    checked_at = now_iso()
    normalized = version_number(tag)

    release = {
        "tag_name": tag,
        "version": normalized,
        "name": name,
        "body": body,
        "published_at": published_at,
        "html_url": html_url,
        "zipball_url": zipball_url,
        "prerelease": bool(data.get("prerelease", False)),
        "draft": bool(data.get("draft", False)),
        "assets": assets,
        "preferred_asset": preferred,
    }
    summary = {
        "status": "update_available" if update_available else "up_to_date",
        "update_available": update_available,
        "has_update": update_available,
        "source": "release",
        "repo": repo,
        "channel": channel,
        "branch": branch,
        "checked_at": checked_at,
        "current_version": current_version,
        "app_version": str(config.APP_VERSION or ""),
        "local_commit": _commit_short(local_commit),
        "latest_version": tag,
        "latest_version_number": normalized,
        "latest_name": name,
        "latest_commit": None,
        "latest_commit_short": None,
        "target_version": tag,
        "target_commit": None,
        "published_at": published_at,
        "html_url": html_url,
        "notes": body[:2000],
    }
    result: dict[str, Any] = {
        "ok": True,
        "status": summary["status"],
        "update_available": update_available,
        "has_update": update_available,
        "source": "release",
        "channel": channel,
        "repo": repo,
        "branch": branch,
        "token_configured": bool(token),
        "checked_at": checked_at,
        "current_version": current_version,
        "app_version": str(config.APP_VERSION or ""),
        "local_commit": _commit_short(local_commit),
        "latest_version": tag,
        "latest_version_number": normalized,
        "latest_name": name,
        "release": release,
        "commit": None,
        "notes": body,
        "published_at": published_at,
        "html_url": html_url,
        "zipball_url": zipball_url,
        "assets": assets,
        "preferred_asset": preferred,
        "target_version": tag,
        "target_commit": None,
        "frozen": bool(config.IS_FROZEN),
        "message": (
            f"发现新版本 {tag}（当前 {current_version}）"
            if update_available
            else f"当前已是最新版本（{current_version}）"
        ),
        "last_result": summary,
    }
    result["can_apply"] = update_available and (not config.IS_FROZEN or preferred is not None)
    if config.IS_FROZEN and update_available and preferred is None:
        result["message"] = _missing_installer(tag)
    summary.update(can_apply=result["can_apply"], message=result["message"], preferred_asset=preferred)
    return result


def check_for_update(
    overrides: dict[str, Any] | None = None,
    *,
    client: httpx.Client | None = None,
    persist: bool = True,
) -> dict[str, Any]:
    """检查更新；支持传入未保存的草稿参数（repo/channel/branch/token）。

    ``client`` 仅供测试注入（如 ``httpx.MockTransport``）。
    """

    settings = _effective_settings(overrides)
    repo = settings["repo"]
    channel = "release" if config.IS_FROZEN else normalize_channel(settings["channel"])
    branch = normalize_branch(settings["branch"])
    token = settings["token"]
    if not repo:
        raise PDFStudioError(
            "尚未配置 GitHub 仓库：请填写 owner/repo 或仓库地址，再点击“立即检查更新”。",
            code="update_not_configured",
            status_code=400,
        )

    current_version = get_current_version()
    local_commit, _ = _effective_local_commit()
    own_client = client is None
    if own_client:
        client = httpx.Client(follow_redirects=True)
    assert client is not None
    try:
        source, data = _fetch_update(client, repo, channel, branch, token)
        if source == "no_release":
            summary = {
                "status": "up_to_date", "source": "release", "repo": repo,
                "channel": channel, "branch": branch, "checked_at": now_iso(),
                "current_version": current_version, "latest_version": None,
                "has_update": False, "update_available": False, "can_apply": False,
                "message": "当前已是最新版本（仓库尚未发布正式安装包）",
            }
            if persist:
                _store_check_summary(summary)
            return {
                **summary, "ok": True, "frozen": True, "last_result": summary,
                "assets": [], "preferred_asset": None, "release": None,
            }
        if not isinstance(data, dict):
            label = "Release" if source == "release" else "提交"
            raise PDFStudioError(
                f"GitHub API 返回了无法解析的{label}数据，请稍后重试。",
                code="github_bad_response",
                status_code=502,
            )
        build = _build_release_result if source == "release" else _build_commit_result
        result = build(
            repo=repo, branch=branch, channel=channel, data=data,
            token=bool(token), current_version=current_version, local_commit=local_commit,
        )

        if persist:
            _store_check_summary(result["last_result"])
        return result
    finally:
        if own_client:
            client.close()


check_update = check_for_update
check_for_updates = check_for_update


# ---------------------------------------------------------------------------
# 下载与安装包处理
# ---------------------------------------------------------------------------


def _unique_download_path(dest_dir: Path, filename_hint: str | None) -> Path:
    safe = storage.sanitize_filename(filename_hint or "update.zip", "update.zip")
    suffix = Path(safe).suffix[:20]
    stem = (Path(safe).stem or "update")[:80].rstrip(" .") or "update"
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    base = f"{stem}-{stamp}"
    candidate = dest_dir / f"{base}{suffix}"
    index = 2
    while candidate.exists():
        candidate = dest_dir / f"{base}-{index}{suffix}"
        index += 1
    return candidate


def _download_to_file(
    client: httpx.Client,
    url: str,
    token: str,
    *,
    dest_dir: Path,
    filename_hint: str | None,
    api_asset: bool = False,
) -> Path:
    """流式下载到 ``data/updates``，限制大小并先写临时文件再原子改名。"""

    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    final_path = _unique_download_path(dest_dir, filename_hint)
    tmp_path = dest_dir / f".{uuid.uuid4().hex}.download"
    if urlparse(url).hostname != "api.github.com":
        token = ""
    headers = _github_headers(token, accept="application/octet-stream" if api_asset else "*/*")
    try:
        with client.stream(
            "GET",
            url,
            headers=headers,
            timeout=httpx.Timeout(60.0, connect=config.UPDATE_HTTP_TIMEOUT_SECONDS),
            follow_redirects=True,
        ) as response:
            if response.status_code != 200:
                try:
                    response.read()
                    payload: Any = response.json()
                except Exception:
                    payload = None
                raise _github_error(
                    response.status_code, payload, response.headers, token=token, context="download"
                )
            total = 0
            with tmp_path.open("wb") as handle:
                for chunk in response.iter_bytes(_READ_CHUNK):
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > config.UPDATE_MAX_DOWNLOAD_BYTES:
                        limit_mb = config.UPDATE_MAX_DOWNLOAD_BYTES // (1024 * 1024)
                        raise PDFStudioError(
                            f"更新包过大（超过 {limit_mb} MB），已取消下载。",
                            code="update_too_large",
                            status_code=413,
                        )
                    handle.write(chunk)
            if total == 0:
                raise PDFStudioError(
                    "下载到的更新包为空，请稍后重试。",
                    code="update_empty_download",
                    status_code=502,
                )
        os.replace(tmp_path, final_path)
        return final_path
    except httpx.TimeoutException as exc:
        raise PDFStudioError(
            "下载更新包超时，请检查网络后重试。",
            code="github_timeout",
            status_code=504,
        ) from exc
    except httpx.HTTPError as exc:
        raise PDFStudioError(
            "下载更新包失败：无法连接 GitHub，请检查网络后重试。",
            code="github_unreachable",
            status_code=502,
        ) from exc
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass


def _merge_state(fields: dict[str, Any]) -> None:
    with _STATE_LOCK:
        state = _load_state_unlocked()
        state.update(fields)
        _write_json_atomic(config.UPDATE_STATE_FILE, state)


def get_last_installer_path() -> Path | None:
    """返回最近一次下载且仍存在的安装包路径（仅允许 data/updates 下的文件）。"""

    state = get_update_state()
    raw = state.get("last_installer_path")
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        candidate = Path(raw).expanduser().resolve()
    except OSError:
        return None
    if not config.is_path_within(candidate, config.UPDATES_DIR):
        return None
    return candidate if candidate.is_file() else None


# ---------------------------------------------------------------------------
# 源码 ZIP 安全应用
# ---------------------------------------------------------------------------


def _zip_slip_error(name: str) -> PDFStudioError:
    display = name if name else "（空路径）"
    return PDFStudioError(
        f"检测到不安全的压缩包条目（Zip Slip 路径穿越或绝对路径）：{display}；已拒绝本次更新，未修改任何文件。",
        code="zip_slip_detected",
        status_code=400,
    )


def _validated_zip_parts(name: str) -> tuple[str, ...]:
    """把 ZIP 条目名拆成安全的相对路径分段；绝对路径、盘符与 ``..`` 一律拒绝。"""

    text = str(name or "").replace("\\", "/")
    if not text.strip():
        raise PDFStudioError("更新包包含空文件名条目，已拒绝本次更新。", code="invalid_update_zip", status_code=400)
    if text.startswith("/") or text.startswith("//") or re.match(r"^[A-Za-z]:", text):
        raise _zip_slip_error(name)
    parts: list[str] = []
    for raw_part in text.split("/"):
        if raw_part in {"", "."}:
            continue
        if raw_part == "..":
            raise _zip_slip_error(name)
        if _INVALID_ZIP_PART_RE.search(raw_part) or raw_part.endswith((" ", ".")):
            raise PDFStudioError(
                f"更新包包含不合法的文件名：{name}；已拒绝本次更新。",
                code="invalid_update_zip",
                status_code=400,
            )
        if raw_part.split(".")[0].strip().upper() in _WINDOWS_RESERVED_NAMES:
            raise PDFStudioError(
                f"更新包包含 Windows 保留文件名：{name}；已拒绝本次更新。",
                code="invalid_update_zip",
                status_code=400,
            )
        parts.append(raw_part)
    return tuple(parts)


def _build_zip_plan(
    archive: zipfile.ZipFile, target_root: Path
) -> tuple[list[tuple[zipfile.ZipInfo, tuple[str, ...]]], int]:
    """第一遍纯校验：剥离 GitHub zipball 顶层目录、过滤受保护目录并校验所有落点。"""

    infos = archive.infolist()
    if not infos:
        raise PDFStudioError("更新包为空或已损坏，已取消更新。", code="invalid_update_zip", status_code=400)
    scanned: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
    for info in infos:
        parts = _validated_zip_parts(info.filename)
        if parts:
            scanned.append((info, parts))
    if not scanned:
        raise PDFStudioError("更新包为空或已损坏，已取消更新。", code="invalid_update_zip", status_code=400)

    top_levels = {parts[0] for _, parts in scanned}
    strip_root = len(top_levels) == 1 and any(len(parts) > 1 for _, parts in scanned)

    deferred: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
    seen: set[str] = set()
    skipped_protected = 0
    declared_total = 0
    for info, parts in scanned:
        rel = parts[1:] if strip_root else parts
        normalized_name = str(info.filename or "").replace("\\", "/")
        is_dir = info.is_dir() or normalized_name.endswith("/")
        if any(part.casefold() in _PROTECTED_NAMES for part in rel):
            skipped_protected += 1
            continue
        if not rel:
            if is_dir:
                continue
            raise PDFStudioError(
                f"更新包包含无效路径条目：{info.filename}；已拒绝本次更新。",
                code="invalid_update_zip",
                status_code=400,
            )
        if is_dir:
            continue
        mode = (info.external_attr >> 16) & 0xFFFF
        if stat.S_ISLNK(mode):
            raise PDFStudioError(
                "更新包包含符号链接条目，已拒绝本次更新。",
                code="zip_symlink_rejected",
                status_code=400,
            )
        file_type = stat.S_IFMT(mode)
        if file_type not in (0, stat.S_IFREG):
            raise PDFStudioError(
                f"更新包包含不支持的文件类型：{info.filename}；已拒绝本次更新。",
                code="invalid_update_zip",
                status_code=400,
            )
        if info.flag_bits & 0x1:
            raise PDFStudioError(
                "不支持加密的更新压缩包，已取消更新。",
                code="invalid_update_zip",
                status_code=400,
            )
        key = "/".join(rel).casefold()
        if key in seen:
            raise PDFStudioError(
                f"更新包包含重复条目：{'/'.join(rel)}；已拒绝本次更新。",
                code="invalid_update_zip",
                status_code=400,
            )
        seen.add(key)
        if len(deferred) >= config.UPDATE_MAX_FILES:
            raise PDFStudioError(
                f"更新包文件数量超过上限（{config.UPDATE_MAX_FILES} 个），已取消更新。",
                code="update_too_large",
                status_code=413,
            )
        try:
            entry_size = max(int(info.file_size or 0), 0)
        except (TypeError, ValueError):
            entry_size = 0
        declared_total += entry_size
        if declared_total > config.UPDATE_MAX_UNCOMPRESSED_BYTES:
            raise PDFStudioError(
                "更新包解压后体积过大，已取消更新。",
                code="update_too_large",
                status_code=413,
            )
        target = target_root.joinpath(*rel)
        if not config.is_path_within(target, target_root):
            raise _zip_slip_error(info.filename)
        deferred.append((info, rel))

    if not deferred:
        if skipped_protected:
            raise PDFStudioError(
                "更新包中没有可应用的源码文件（data/、.venv/ 等受保护目录不会被写入）。",
                code="no_update_files",
                status_code=400,
            )
        raise PDFStudioError("更新包中没有可应用的源码文件。", code="no_update_files", status_code=400)
    return deferred, skipped_protected


def _stage_zip(
    archive: zipfile.ZipFile,
    plans: list[tuple[zipfile.ZipInfo, tuple[str, ...]]],
    stage_root: Path,
) -> dict[str, Path]:
    """第二遍：完整读取并校验 CRC，写到临时目录，不触碰应用目录。"""

    staged: dict[str, Path] = {}
    actual_total = 0
    for info, rel in plans:
        rel_text = "/".join(rel)
        destination = stage_root.joinpath(*rel)
        destination.parent.mkdir(parents=True, exist_ok=True)
        try:
            with archive.open(info, "r") as source, destination.open("wb") as sink:
                while True:
                    chunk = source.read(_READ_CHUNK)
                    if not chunk:
                        break
                    actual_total += len(chunk)
                    if actual_total > config.UPDATE_MAX_UNCOMPRESSED_BYTES:
                        raise PDFStudioError(
                            "更新包解压后体积过大，已取消更新。",
                            code="update_too_large",
                            status_code=413,
                        )
                    sink.write(chunk)
        except PDFStudioError:
            raise
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError, OSError) as exc:
            raise PDFStudioError(
                f"更新包损坏、被加密或无法读取（{info.filename}）：{exc}",
                code="invalid_update_zip",
                status_code=400,
            ) from exc
        staged[rel_text] = destination
    return staged


def _normalize_requirements(data: bytes) -> bytes:
    text = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    lines = [line.rstrip() for line in text.split(b"\n")]
    return b"\n".join(lines).strip()


def _detect_staged_app_version(staged: dict[str, Path]) -> str:
    """从更新包内的 backend/config.py 读取 APP_VERSION（未显式传入版本号时使用）。"""

    candidate = staged.get("backend/config.py")
    if candidate is None or not candidate.is_file():
        return ""
    try:
        text = candidate.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    match = re.search(r"""APP_VERSION\s*=\s*["']([^"']+)["']""", text)
    return match.group(1).strip() if match else ""


def _rollback_applied(applied: list[tuple[Path, Path | None]], created_dirs: list[Path]) -> None:
    for target, backup in reversed(applied):
        try:
            if backup is not None and backup.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(backup, target)
            elif backup is None and target.exists():
                target.unlink()
        except OSError:
            pass
    for directory in reversed(created_dirs):
        try:
            directory.rmdir()
        except OSError:
            pass


def _apply_staged(
    staged: dict[str, Path], target_root: Path, backup_root: Path
) -> dict[str, Any]:
    applied: list[tuple[Path, Path | None]] = []
    created_dirs: list[Path] = []
    updated_files: list[str] = []
    added = 0
    replaced = 0
    try:
        for rel_text, staged_file in staged.items():
            rel = Path(*rel_text.split("/"))
            target = target_root / rel
            if not config.is_path_within(target, target_root):
                raise _zip_slip_error(rel_text)
            if target.exists() and target.is_dir():
                raise PDFStudioError(
                    f"无法覆盖已存在的目录：{rel_text}；更新已安全中止。",
                    code="update_path_conflict",
                    status_code=400,
                )
            missing_parents: list[Path] = []
            parent = target.parent
            while not parent.exists():
                missing_parents.append(parent)
                if parent == parent.parent:
                    break
                parent = parent.parent
            for directory in reversed(missing_parents):
                try:
                    directory.mkdir()
                    created_dirs.append(directory)
                except FileExistsError:
                    pass
                except OSError as exc:
                    raise PDFStudioError(
                        f"无法创建更新目录 {directory}：{exc}",
                        code="update_apply_failed",
                        status_code=500,
                    ) from exc
            if not config.is_path_within(target, target_root):
                raise _zip_slip_error(rel_text)
            backup: Path | None = None
            if target.exists():
                backup = backup_root / rel
                backup.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(target, backup)
            tmp_target = target.with_name(f".{target.name}.{uuid.uuid4().hex[:8]}.updating")
            try:
                shutil.copyfile(staged_file, tmp_target)
                os.replace(tmp_target, target)
            except OSError as exc:
                raise PDFStudioError(
                    f"写入更新文件失败（{rel_text}）：{exc}",
                    code="update_apply_failed",
                    status_code=500,
                ) from exc
            finally:
                try:
                    if tmp_target.exists():
                        tmp_target.unlink()
                except OSError:
                    pass
            applied.append((target, backup))
            updated_files.append(rel_text)
            if backup is None:
                added += 1
            else:
                replaced += 1
    except Exception:
        # 任一文件失败时尽力回滚已覆盖的文件，并清理本次新建的文件与空目录。
        _rollback_applied(applied, created_dirs)
        raise
    return {
        "files_updated": len(updated_files),
        "files_added": added,
        "files_replaced": replaced,
        "updated_files": updated_files,
    }


def apply_zip_update(
    zip_path: Path | str,
    target_dir: Path | str | None = None,
    *,
    app_dir: Path | str | None = None,
    version: str = "",
    commit: str = "",
    source: str = "zipball",
    repo: str = "",
    branch: str = "",
    write_state: bool = True,
) -> dict[str, Any]:
    """安全地把源码 ZIP（GitHub zipball / 源码包）应用到应用目录。

    * 完整校验在前、写入在后：Zip Slip（绝对路径 / 盘符 / ``..``）、符号链接、
      加密条目、重复条目与超限压缩包都会在修改任何文件之前被拒绝；
    * 顶层单一目录（GitHub zipball 的随机前缀）会被剥离；
    * 任何一层命中受保护目录名的条目都会被跳过，绝不覆盖或删除；
    * 写入失败时回滚已覆盖的文件；成功后将版本 / commit 写入
      ``data/update_state.json``。
    """

    zip_file = Path(zip_path).expanduser()
    if not zip_file.is_file():
        raise PDFStudioError(f"更新包不存在：{zip_file}", code="update_zip_missing", status_code=400)
    try:
        zip_size = zip_file.stat().st_size
    except OSError as exc:
        raise PDFStudioError(f"无法读取更新包：{exc}", code="update_zip_missing", status_code=400) from exc
    if zip_size > config.UPDATE_MAX_DOWNLOAD_BYTES:
        raise PDFStudioError("更新包体积超过上限，已取消更新。", code="update_too_large", status_code=413)
    if zip_size <= 0:
        raise PDFStudioError("更新包为空，已取消更新。", code="invalid_update_zip", status_code=400)

    root = Path(target_dir or app_dir or config.WORK_DIR).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)

    with _APPLY_LOCK:
        with tempfile.TemporaryDirectory(prefix="pdfstudio-update-stage-") as stage_tmp, tempfile.TemporaryDirectory(
            prefix="pdfstudio-update-backup-"
        ) as backup_tmp:
            stage_root = Path(stage_tmp)
            backup_root = Path(backup_tmp)
            try:
                with zipfile.ZipFile(zip_file) as archive:
                    plans, skipped_protected = _build_zip_plan(archive, root)
                    staged = _stage_zip(archive, plans, stage_root)
            except PDFStudioError:
                raise
            except zipfile.BadZipFile as exc:
                raise PDFStudioError(
                    "更新包不是有效的 ZIP 文件或已损坏，已取消更新。",
                    code="invalid_update_zip",
                    status_code=400,
                ) from exc

            old_requirements = root / "requirements.txt"
            new_requirements = staged.get("requirements.txt")
            dependencies_changed = False
            if new_requirements is not None and new_requirements.is_file():
                if not old_requirements.is_file():
                    dependencies_changed = True
                else:
                    try:
                        dependencies_changed = _normalize_requirements(
                            old_requirements.read_bytes()
                        ) != _normalize_requirements(new_requirements.read_bytes())
                    except OSError:
                        dependencies_changed = True

            stats = _apply_staged(staged, root, backup_root)
            applied_at = now_iso()
            existing_state = get_update_state()
            detected_version = _detect_staged_app_version(staged) if not str(version).strip() else ""
            state_version = (
                str(version).strip()
                or detected_version
                or str(existing_state.get("version") or "").strip()
                or get_current_version()
            )
            resolved_commit = str(commit or "").strip() or _read_git_commit(root)
            state_fields = {
                "version": state_version,
                "commit": resolved_commit or "",
                "commit_short": resolved_commit[:7] if resolved_commit else "",
                "applied_at": applied_at,
                "source": str(source or "zipball"),
                "repo": str(repo or existing_state.get("repo") or ""),
                "branch": str(branch or existing_state.get("branch") or ""),
                "files_updated": stats["files_updated"],
                "dependencies_changed": bool(dependencies_changed),
            }
            if write_state:
                _merge_state(state_fields)

            if dependencies_changed:
                restart_hint = (
                    "requirements.txt 已变更：请关闭 PDF Studio，重新运行 run.bat 同步依赖并重启，更新才会生效。"
                )
                message = (
                    f"更新已应用：共更新 {stats['files_updated']} 个文件。"
                    "requirements.txt 有变更，请重新运行 run.bat 同步依赖并重启软件生效。"
                )
            else:
                restart_hint = "请关闭 PDF Studio 后重新运行 run.bat 重启，更新才会生效。"
                message = f"更新已应用：共更新 {stats['files_updated']} 个文件。请重启软件后生效。"
            return {
                "ok": True,
                "mode": "source",
                "target_version": state_version,
                "commit": resolved_commit or "",
                "commit_short": resolved_commit[:7] if resolved_commit else "",
                "applied_at": applied_at,
                "files_updated": stats["files_updated"],
                "files_added": stats["files_added"],
                "files_replaced": stats["files_replaced"],
                "updated_files": sorted(stats["updated_files"]),
                "skipped_protected": skipped_protected,
                "dependencies_changed": bool(dependencies_changed),
                "requirements_changed": bool(dependencies_changed),
                "requires_restart": True,
                "restart_required": True,
                "restart_hint": restart_hint,
                "message": message,
                "target_dir": str(root),
                "state": state_fields,
            }


# ---------------------------------------------------------------------------
# 一键更新（源码更新 / 安装包下载）
# ---------------------------------------------------------------------------


def _mark_applied_in_settings(result: dict[str, Any], apply_result: dict[str, Any], settings: dict[str, Any]) -> None:
    with _SETTINGS_LOCK:
        current = _load_settings_unlocked()
        summary = dict(current.get("last_result") or {})
        summary.update(
            {
                "status": "up_to_date",
                "update_available": False,
                "has_update": False,
                "source": result.get("source"),
                "repo": settings["repo"],
                "channel": result.get("channel"),
                "branch": settings["branch"],
                "checked_at": result.get("checked_at") or now_iso(),
                "current_version": get_current_version(),
                "latest_version": result.get("latest_version"),
                "latest_name": result.get("latest_name"),
                "latest_commit": result.get("latest_commit_short"),
                "target_version": result.get("target_version"),
                "applied": True,
                "applied_at": apply_result.get("applied_at"),
            }
        )
        current["last_checked_at"] = summary["checked_at"]
        current["last_result"] = summary
        _write_json_atomic(config.UPDATE_SETTINGS_FILE, current)


def _apply_source_update(
    client: httpx.Client, result: dict[str, Any], settings: dict[str, Any]
) -> dict[str, Any]:
    repo = settings["repo"]
    branch = settings["branch"]
    token = settings["token"]
    zipball_url = str(result.get("zipball_url") or "").strip()
    if not zipball_url:
        raise PDFStudioError(
            "未找到可用的源码下载地址（zipball_url），请重新检查更新后再试。",
            code="update_missing_source",
            status_code=502,
        )
    latest_commit = str(result.get("latest_commit") or result.get("target_commit") or "").strip()
    if result.get("source") == "commit":
        label = latest_commit[:7] or branch.replace("/", "-")
    else:
        label = str(result.get("latest_version") or "release").strip()
    hint = f"{repo.replace('/', '-')}-{label}.zip"
    downloaded = _download_to_file(
        client,
        zipball_url,
        token,
        dest_dir=config.UPDATES_DIR,
        filename_hint=hint,
        api_asset=False,
    )
    apply_result = apply_zip_update(
        downloaded,
        config.WORK_DIR,
        version=str(result.get("target_version") or ""),
        commit=latest_commit,
        source=str(result.get("source") or "zipball"),
        repo=repo,
        branch=branch,
    )
    _mark_applied_in_settings(result, apply_result, settings)
    output = dict(apply_result)
    output.update(
        {
            "ok": True,
            "mode": "source",
            "repo": repo,
            "branch": branch,
            "channel": result.get("channel"),
            "latest_version": result.get("latest_version"),
            "latest_commit": result.get("latest_commit"),
            "html_url": result.get("html_url"),
            "zip_path": str(downloaded),
            "zip_name": downloaded.name,
        }
    )
    return output


def _apply_installer_update(
    client: httpx.Client, result: dict[str, Any], settings: dict[str, Any]
) -> dict[str, Any]:
    token = settings["token"]
    asset = result.get("preferred_asset")
    if result.get("source") != "release" or not isinstance(asset, dict):
        raise PDFStudioError(
            _missing_installer(result.get("latest_version") or ""),
            code="installer_not_available",
            status_code=400,
        )
    api_url = str(asset.get("api_url") or "").strip()
    browser_url = str(asset.get("browser_download_url") or "").strip()
    use_api = bool(token and api_url)
    download_url = api_url if use_api else browser_url
    if not download_url:
        raise PDFStudioError(
            "该 Release 附件缺少下载地址，请到 GitHub 页面手动下载。",
            code="installer_not_available",
            status_code=400,
        )
    downloaded = _download_to_file(
        client,
        download_url,
        token,
        dest_dir=config.UPDATES_DIR,
        filename_hint=str(asset.get("name") or "PDF-Studio-update.exe"),
        api_asset=use_api,
    )
    downloaded_at = now_iso()
    target_version = str(result.get("target_version") or "").strip()
    _merge_state(
        {
            "last_installer_path": str(downloaded.resolve()),
            "last_installer_name": downloaded.name,
            "last_installer_version": target_version,
            "last_installer_at": downloaded_at,
            "last_installer_repo": settings["repo"],
        }
    )
    kind = str(asset.get("kind") or "")
    label = "更新附件" if kind == "zip" else "安装包"
    hint = {
        "dmg": "请打开磁盘映像，将 PDF Studio 拖入应用程序文件夹。",
        "zip": "请解压后按包内说明更新。",
    }.get(kind, "请运行安装程序完成更新。")
    return {
        "ok": True,
        "mode": "installer",
        "target_version": target_version,
        "installer_path": str(downloaded),
        "installer_name": downloaded.name,
        "asset_name": asset.get("name"),
        "asset_kind": kind,
        "file_size": downloaded.stat().st_size,
        "downloaded_at": downloaded_at,
        "files_updated": 0,
        "dependencies_changed": False,
        "requirements_changed": False,
        "requires_restart": False,
        "restart_required": False,
        "html_url": result.get("html_url"),
        "latest_version": result.get("latest_version"),
        "repo": settings["repo"],
        "mode_label": label,
        "message": f"{label}已下载：{downloaded.name}。点击“打开所在目录”后，{hint}",
    }


def apply_update(
    overrides: dict[str, Any] | None = None,
    *,
    mode: str = "auto",
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    """执行下载并应用更新。

    ``mode``：
    * ``auto``（默认）：普通源码运行形态应用源码更新；PyInstaller 打包态下载安装包；
    * ``source``：下载 GitHub zipball 并安全覆盖应用源码；
    * ``installer``：仅下载 Release 中优先匹配的 当前系统的安装包到
      ``data/updates``，不覆盖任何文件，由用户手动运行。
    """

    mode_value = str(mode or "auto").strip().lower()
    if mode_value not in {"auto", "source", "installer"}:
        raise PDFStudioError(
            "更新方式仅支持 auto、source 或 installer。",
            code="invalid_update_mode",
            status_code=400,
        )
    with _APPLY_LOCK:
        settings = _effective_settings(overrides)
        if not settings["repo"]:
            raise PDFStudioError(
                "尚未配置 GitHub 仓库，无法执行更新。",
                code="update_not_configured",
                status_code=400,
            )
        own_client = client is None
        if own_client:
            client = httpx.Client(follow_redirects=True)
        assert client is not None
        try:
            result = check_for_update(overrides, client=client)
            if not result.get("update_available"):
                raise PDFStudioError(
                    "当前已是最新版本，无需更新。",
                    code="update_not_available",
                    status_code=400,
                )
            actual_mode = mode_value
            if actual_mode == "auto":
                actual_mode = "installer" if config.IS_FROZEN else "source"
            if actual_mode == "installer":
                return _apply_installer_update(client, result, settings)
            if config.IS_FROZEN:
                raise PDFStudioError(
                    "当前是 PyInstaller 打包版，无法就地覆盖源码；请选择“下载安装包”更新。",
                    code="frozen_source_unsupported",
                    status_code=400,
                )
            return _apply_source_update(client, result, settings)
        finally:
            if own_client:
                client.close()


def safe_github_url(value: Any) -> str:
    """校验“在浏览器查看”链接：只允许 https://github.com/... 的仓库页面。"""

    raw = str(value or "").strip()
    if not raw or len(raw) > 800:
        raise PDFStudioError("外部链接无效。", code="invalid_external_url", status_code=400)
    parsed = urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme.lower() != "https" or host not in {"github.com", "www.github.com"}:
        raise PDFStudioError(
            "仅支持打开 GitHub（https://github.com）页面链接。",
            code="invalid_external_url",
            status_code=400,
        )
    if parsed.username or parsed.password or parsed.port:
        raise PDFStudioError("外部链接格式不正确。", code="invalid_external_url", status_code=400)
    return raw


__all__ = [
    "CHANNELS",
    "apply_update",
    "apply_zip_update",
    "check_for_update",
    "check_update",
    "compare_versions",
    "get_current_version",
    "get_last_installer_path",
    "get_public_settings",
    "get_update_state",
    "is_newer_version",
    "load_settings",
    "mask_token",
    "normalize_branch",
    "normalize_channel",
    "normalize_repo",
    "parse_version",
    "safe_github_url",
    "update_settings",
    "version_number",
]
