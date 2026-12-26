"""PDF Studio 路径、格式与限制配置。

默认数据位于项目（工作目录）下的 ``data/``。可通过环境变量覆盖，便于测试与便携部署：

* ``PDF_STUDIO_HOME``：工作根目录；
* ``PDF_STUDIO_DATA_DIR``：直接指定 data 目录；
* ``PDF_STUDIO_MAX_UPLOAD_MB``：单个上传文件大小上限（MB）。

冻结态（PyInstaller 打包）的数据目录：

* macOS 默认使用 ~/Library/Application Support/PDF Studio/data。
* Windows 默认跟随可执行文件所在目录（便携式，如 ``%LOCALAPPDATA%\\Programs\\PDF Studio\\data``）；
* 若既没有设置 ``PDF_STUDIO_HOME`` / ``PDF_STUDIO_DATA_DIR``，安装目录又不可写
  （例如安装到 ``C:\\Program Files\\PDF Studio``），自动回退到
  ``%LOCALAPPDATA%\\PDF Studio\\data``，避免运行时权限报错；
* 显式设置了上述环境变量时始终以用户指定的路径为准（即使目录当前不可写）。
"""

from __future__ import annotations

import os
import sys
import uuid
from pathlib import Path
from typing import Callable

APP_NAME = "PDF Studio"
APP_SUBTITLE = "全能 PDF 转换与阅读器"
APP_VERSION = "1.0.3"

_PROJECT_DIR = Path(__file__).resolve().parent.parent
IS_FROZEN = bool(getattr(sys, "frozen", False))
RESOURCE_DIR = Path(getattr(sys, "_MEIPASS", _PROJECT_DIR))
FRONTEND_DIR = RESOURCE_DIR / "frontend"

_DEFAULT_HOME = Path(sys.executable).resolve().parent if IS_FROZEN else _PROJECT_DIR


def _local_appdata_dir() -> Path:
    """当前用户的本地应用数据根目录（Windows 下为 ``%LOCALAPPDATA%``）。"""

    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support"
    if sys.platform == "win32":
        raw = os.environ.get("LOCALAPPDATA", "").strip()
        return Path(raw).expanduser() if raw else Path.home() / "AppData" / "Local"
    return Path.home() / ".local" / "share"


def _path_is_writable(directory: Path) -> bool:
    """尝试在 ``directory`` 中创建再删除一个探测文件，判断当前用户是否可写。

    不创建目录、不修改已有文件；任何 OSError（包括 PermissionError）都视为不可写。

    注意：这里刻意不使用 :func:`tempfile.mkstemp` —— 在 Windows 上遇到 ACL 拒绝写入
    的目录时，Python 3.12 的 ``mkstemp`` 会因 ``os.access(dir, os.W_OK)`` 仍返回 True
    而在内部循环重试上万次（表现为启动卡顿 / CPU 空转）。单次 ``os.open`` 的
    ``O_CREAT | O_EXCL`` 失败即立刻判定不可写。
    """

    if not directory.is_dir():
        return False
    probe = directory / f".pdfstudio-write-test-{os.getpid()}-{uuid.uuid4().hex}.tmp"
    created = False
    try:
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
        fd = os.open(probe, flags, 0o600)
        created = True
        os.close(fd)
        return True
    except OSError:
        return False
    finally:
        if created:
            try:
                probe.unlink(missing_ok=True)
            except OSError:
                pass


def _resolve_data_paths(
    *,
    frozen: bool,
    default_home: Path,
    env_home: str | None,
    env_data_dir: str | None,
    fallback_home: Path,
    writable: Callable[[Path], bool] = _path_is_writable,
) -> tuple[Path, Path, bool]:
    """决定 ``(WORK_DIR, DATA_DIR, 是否回退)``；纯函数，便于单元测试。

    * 设置了 ``PDF_STUDIO_HOME``：工作根目录为它，数据在其下 ``data/``（除非另设 DATA_DIR）；
    * 只设置了 ``PDF_STUDIO_DATA_DIR``：数据用指定目录，工作根目录保持默认；
    * 两者都未设置且处于冻结态，在 macOS 或默认安装目录不可写时：回退到
      ``<fallback_home>/data``（即 ``%LOCALAPPDATA%\\PDF Studio\\data``）。
    """

    home_override = (env_home or "").strip()
    data_override = (env_data_dir or "").strip()
    default_home = default_home.expanduser().resolve()
    if home_override:
        home = Path(home_override).expanduser().resolve()
        data = Path(data_override).expanduser().resolve() if data_override else home / "data"
        return home, data, False
    if data_override:
        return default_home, Path(data_override).expanduser().resolve(), False
    # 即使用户可以写入 .app，也不要修改应用包内容。
    if frozen and (sys.platform == "darwin" or not writable(default_home)):
        fallback = fallback_home.expanduser().resolve()
        return fallback, fallback / "data", True
    return default_home, default_home / "data", False


#: 冻结态安装目录不可写时的数据回退根目录：``%LOCALAPPDATA%\PDF Studio``。
FALLBACK_HOME = (_local_appdata_dir() / "PDF Studio").resolve()

WORK_DIR, DATA_DIR, USING_FALLBACK_DATA_DIR = _resolve_data_paths(
    frozen=IS_FROZEN,
    default_home=_DEFAULT_HOME,
    env_home=os.environ.get("PDF_STUDIO_HOME"),
    env_data_dir=os.environ.get("PDF_STUDIO_DATA_DIR"),
    fallback_home=FALLBACK_HOME,
)
UPLOAD_DIR = DATA_DIR / "uploads"
READER_UPLOAD_DIR = UPLOAD_DIR / "readers"
OUTPUT_DIR = DATA_DIR / "outputs"
HISTORY_FILE = DATA_DIR / "history.json"
AI_SETTINGS_FILE = DATA_DIR / "ai_settings.json"
#: AI 文档总结与多轮问答的本机历史会话（按文档内容指纹持久化）。
AI_SESSIONS_FILE = DATA_DIR / "ai_sessions.json"
# 界面偏好（如是否已完成入门教程）。不依赖浏览器 localStorage 的 origin（随机端口
# 会让 localStorage 失效），因此持久化到数据目录，跨端口/跨重启保持一致。
UI_SETTINGS_FILE = DATA_DIR / "ui_settings.json"
OCR_JOB_DIR = DATA_DIR / "ocr_jobs"
UPDATE_SETTINGS_FILE = DATA_DIR / "update_settings.json"
UPDATE_STATE_FILE = DATA_DIR / "update_state.json"
UPDATES_DIR = DATA_DIR / "updates"
#: 单实例运行登记（pid / port / 本机一次性校验 token）；主实例退出时仅清理自身记录。
INSTANCE_FILE = DATA_DIR / "instance.json"

# GitHub 自动更新的默认仓库；用户可在设置中覆盖或显式清空。
DEFAULT_UPDATE_REPO = "zhangyifanscu-dotcom/PDF-Studio"

# GitHub 自动更新的下载与解压上限，避免误操作或恶意压缩包耗尽磁盘/内存。
UPDATE_MAX_DOWNLOAD_BYTES = int(os.environ.get("PDF_STUDIO_UPDATE_MAX_DOWNLOAD_MB", "300")) * 1024 * 1024
UPDATE_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024
UPDATE_MAX_FILES = 5000
UPDATE_HTTP_TIMEOUT_SECONDS = 15.0

PDF_EXTENSIONS = {".pdf"}
WORD_EXTENSIONS = {".doc", ".docx"}
PPT_EXTENSIONS = {".ppt", ".pptx"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tiff", ".tif", ".gif"}

MAX_UPLOAD_MB = int(os.environ.get("PDF_STUDIO_MAX_UPLOAD_MB", "300"))
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
MAX_IMAGES = 200
MAX_HISTORY_ITEMS = 500
MAX_AI_SESSIONS = 100
MAX_READER_SESSIONS = 6
MAX_SEARCH_RESULTS = 300

ALLOWED_DPI = (100, 150, 200, 300)
DEFAULT_LONG_IMAGE_DPI = 150
IMAGE_DPI = 96

# JPG 规范单边最大 65535px；同时限制总像素，避免超长画布占用过多内存。
LONG_IMAGE_MAX_SIDE = 65535
LONG_IMAGE_MAX_PIXELS = int(os.environ.get("PDF_STUDIO_MAX_CANVAS_PIXELS", str(60_000_000)))
MAX_RENDER_PIXELS = 36_000_000

# 阅读器默认背景主题（仅影响界面）。
READER_THEMES = ("paper", "eye", "dark")

OCR_DPI_DEFAULT = 200
OCR_DPI_OPTIONS = (150, 200, 300)
OCR_TEXT_PAGE_MIN_CHARS = 20
OCR_JOB_TTL_SECONDS = 12 * 3600
OCR_MAX_JOBS = 16
OCR_MAX_IMAGES = 80

AI_DEFAULT_MAX_CHUNK_CHARS = 12000
AI_MIN_CHUNK_CHARS = 500
AI_MAX_CHUNK_CHARS = 30000


def ensure_dirs() -> None:
    """确保运行所需目录存在。"""

    for directory in (DATA_DIR, UPLOAD_DIR, READER_UPLOAD_DIR, OUTPUT_DIR, OCR_JOB_DIR, UPDATES_DIR):
        directory.mkdir(parents=True, exist_ok=True)


def is_path_within(path: Path, parent: Path) -> bool:
    """判断 path 是否位于 parent 目录内（用于防止路径穿越）。"""

    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except (ValueError, OSError):
        return False
