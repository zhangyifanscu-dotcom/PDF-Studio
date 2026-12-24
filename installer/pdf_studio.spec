# -*- mode: python ; coding: utf-8 -*-
"""PDF Studio · PyInstaller onedir / windowed 打包脚本。

用法（在项目根目录执行）::

    .venv\\Scripts\\pyinstaller.exe --noconfirm --clean ^
        --distpath dist --workpath build\\pyinstaller installer\\pdf_studio.spec

产物：``dist/PDFStudio/PDFStudio.exe`` 以及同级 ``_internal/`` 目录（整体分发）。
``installer/build_installer.ps1`` 会调用同一个 spec，并自动传入一致的版本号。

收集策略：
* ``frontend/`` 全量静态资源与 ``assets/pdf_studio.ico`` 作为 datas 打入包内；
* RapidOCR 的 ONNX 模型 / config.yaml、ONNX Runtime 原生 DLL、PyMuPDF 的原生库与
  附带资源、pywebview 的 WebView2 / WinForms DLL、pywin32 的 pythoncom/pywintypes
  DLL、pythonnet / clr_loader、OpenCV / Shapely / pyclipper 等全部显式收集；
* uvicorn、win32com、webview、Office 文档库等带动态导入的包用 collect_submodules
  补齐隐式导入；
* 版本号与文件元数据从 ``backend/config.py`` 的 ``APP_VERSION`` 读取，保证与
  安装程序、GitHub Release 标签一致。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_submodules, copy_metadata

# ---------------------------------------------------------------------------
# 路径与版本（单一事实来源：backend/config.py 的 APP_VERSION）
# ---------------------------------------------------------------------------
ROOT = Path(SPECPATH).resolve().parent
CONFIG_PY = ROOT / "backend" / "config.py"
APP_NAME = "PDFStudio"
APP_DISPLAY_NAME = "PDF Studio"
APP_PUBLISHER = "Yifan Zhang & Gemini Neon"
APP_URL = "https://github.com/zhangyifanscu-dotcom/PDF-Studio"
MACOS = sys.platform == "darwin"
ICON_FILE = ROOT / "assets" / ("pdf_studio.icns" if MACOS else "pdf_studio.ico")


def read_app_version() -> str:
    match = re.search(r'^APP_VERSION\s*=\s*["\']([^"\']+)["\']', CONFIG_PY.read_text(encoding="utf-8"), re.M)
    return match.group(1).strip() if match else "0.0.0"


APP_VERSION = read_app_version()
if not ICON_FILE.is_file():
    raise SystemExit(f"缺少应用图标：{ICON_FILE}；请先运行 installer/generate_icon.py")


def version_quad(version: str) -> tuple[int, int, int, int]:
    parts: list[int] = []
    for piece in version.split("-", 1)[0].split("."):
        digits = re.match(r"\d+", piece)
        parts.append(int(digits.group(0)) if digits else 0)
    parts = (parts + [0, 0, 0, 0])[:4]
    return tuple(parts)  # type: ignore[return-value]


VERSION_QUAD = version_quad(APP_VERSION)

# ---------------------------------------------------------------------------
# 资源与隐式依赖
# ---------------------------------------------------------------------------
datas: list[tuple[str, str]] = [
    # 前端全部静态文件（index.html / styles.css / app.js ...）
    (str(ROOT / "frontend"), "frontend"),
    # 安装程序 / 卸载入口显示用的图标副本
    (str(ICON_FILE), "assets"),
]

binaries: list[tuple[str, str]] = []
hiddenimports: list[str] = []


def add_collect_all(package: str) -> None:
    """收集一个包的全部子模块、数据文件与动态库（若该包存在）。"""

    try:
        pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
    except Exception as exc:  # pragma: no cover - 仅构建期诊断
        print(f"[pdf_studio.spec] collect_all({package!r}) 失败：{exc}")
        return
    datas.extend(pkg_datas)
    binaries.extend(pkg_binaries)
    hiddenimports.extend(pkg_hidden)


def add_submodules(package: str) -> None:
    try:
        hiddenimports.extend(collect_submodules(package))
    except Exception as exc:  # pragma: no cover
        print(f"[pdf_studio.spec] collect_submodules({package!r}) 失败：{exc}")


def add_metadata(dist_name: str) -> None:
    """保留 dist-info，供 importlib.metadata / 版本自检使用。"""

    try:
        datas.extend(copy_metadata(dist_name))
    except Exception as exc:  # pragma: no cover
        print(f"[pdf_studio.spec] copy_metadata({dist_name!r}) 跳过：{exc}")


# 1) 带模型 / 原生库 / 配置文件的重量级依赖：整包收集。
for _package in (
    "rapidocr_onnxruntime",   # 含 models/*.onnx 与 config.yaml
    "onnxruntime",            # capi/*.dll
    "pymupdf",                # PyMuPDF 原生库与附带数据（fitz 为其兼容别名）
    "pdf2docx",
    "pptx",
    "docx",
    "PIL",
    "cv2",                    # RapidOCR 图像预处理
    "shapely",
    "pyclipper",
    "webview",                # webview/lib 下的 WebView2 / WinForms DLL 与 runtimes
):
    add_collect_all(_package)

if not MACOS:
    for _package in ("pythonnet", "clr_loader", "win32com", "pywin32_system32"):
        add_collect_all(_package)

# 2) 纯 Python / 动态导入较多的依赖：补齐子模块隐式导入。
for _package in ("uvicorn", "webview", "pdf2docx"):
    add_submodules(_package)

# 3) 明确列出被 try/except、条件分支或字符串动态导入的模块。
hiddenimports += [
    # --web 服务栈
    "uvicorn.logging",
    "uvicorn.loops.asyncio",
    "uvicorn.loops.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan.on",
    "uvicorn.lifespan.off",
    "fastapi",
    "starlette",
    "pydantic",
    "pydantic_core",
    "anyio",
    "httpx",
    "httpcore",
    "h11",
    "multipart",
    "python_multipart",
    "python_multipart.multipart",
    # -- 图片 / PDF 基础库
    "img2pdf",
    "pikepdf",
    "fitz",
    "PIL",
]
if not MACOS:
    add_submodules("win32com")
    add_metadata("pywin32")
hiddenimports += ["webview.platforms.cocoa", "WebKit", "AppKit", "Foundation"] if MACOS else [
    # -- pywin32 / COM（桌面桥接与 Office 自动化）
    "pythoncom",
    "pywintypes",
    "win32timezone",
    "win32api",
    "win32con",
    "win32event",
    "win32process",
    "win32clipboard",
    "win32gui",
    "winreg",
    "win32com.client",
    "win32com.server.util",
    "win32com.client.util",
    # -- pywebview WinForms / Edge WebView2 后端
    "webview.platforms.edgechromium",
    "webview.platforms.winforms",
    "clr",
    "pythonnet",
]
hiddenimports += [
    # -- 第三方小依赖（均被上面的大包在运行时导入）
    "yaml",
    "six",
    "tqdm",
    "fontTools",
    "networkx",
    "psutil",
    "tabulate",
    "flatbuffers",
    "google.protobuf",
    "packaging",
    "proxy_tools",
    "bottle",
    "fire",
]

# 4) 保留 dist-info（安装包自检版本、importlib.metadata 查询）。
for _dist in (
    "pywebview",
    "rapidocr-onnxruntime",
    "onnxruntime",
    "PyMuPDF",
    "pdf2docx",
    "python-pptx",
    "python-docx",
    "Pillow",
    "img2pdf",
    "uvicorn",
    "fastapi",
    "httpx",
):
    add_metadata(_dist)

# 仅排除确定用不到的大件（tkinter 由 Inno Setup 安装向导承担，不在主程序内）。
excludes = [
    "tkinter",
    "_tkinter",
    "matplotlib",
    "IPython",
    "jupyter",
    "notebook",
    "PyQt5",
    "PyQt6",
    "PySide6",
    "wx",
    "pytest",
    "_pytest",
    "sphinx",
    "pip",
]

# ---------------------------------------------------------------------------
# Windows 版本资源（FileVersion / ProductVersion / 公司 / 版权）
# ---------------------------------------------------------------------------
if not MACOS:
    VERSION_FILE = ROOT / "build" / "pdfstudio_version_info.txt"
    VERSION_FILE.parent.mkdir(parents=True, exist_ok=True)
    _v = VERSION_QUAD
    VERSION_FILE.write_text(
        "VSVersionInfo(\n"
        "  ffi=FixedFileInfo(\n"
        f"    filevers={_v},\n"
        f"    prodvers={_v},\n"
        "    mask=0x3f,\n"
        "    flags=0x0,\n"
        "    OS=0x40004,\n"
        "    fileType=0x1,\n"
        "    subtype=0x0,\n"
        "    date=(0, 0)\n"
        "  ),\n"
        "  kids=[\n"
        "    StringFileInfo([\n"
        "      StringTable('080404B0', [\n"
        f"        StringStruct('CompanyName', {APP_PUBLISHER!r}),\n"
        f"        StringStruct('FileDescription', {'PDF Studio — 全能 PDF 转换与阅读器'!r}),\n"
        f"        StringStruct('FileVersion', {'.'.join(str(x) for x in _v)!r}),\n"
        "        StringStruct('InternalName', 'PDFStudio'),\n"
        f"        StringStruct('LegalCopyright', {'Copyright © 2026 ' + APP_PUBLISHER!r}),\n"
        "        StringStruct('OriginalFilename', 'PDFStudio.exe'),\n"
        "        StringStruct('ProductName', 'PDF Studio'),\n"
        f"        StringStruct('ProductVersion', {'.'.join(str(x) for x in _v)!r}),\n"
        f"        StringStruct('Comments', {'PDF Studio ' + APP_VERSION + ' · ' + APP_URL!r}),\n"
        "      ])\n"
        "    ]),\n"
        "    VarFileInfo([VarStruct('Translation', [2052, 1200])])\n"
        "  ]\n"
        ")\n",
        encoding="utf-8",
    )

print(f"[pdf_studio.spec] PDF Studio {APP_VERSION} -> {sys.platform} (windowed)")

# ---------------------------------------------------------------------------
# Analysis / PYZ / EXE / COLLECT
# ---------------------------------------------------------------------------
a = Analysis(
    [str(ROOT / "app.py")],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name=APP_NAME,
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,  # windowed：无黑色控制台窗口
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=str(ICON_FILE),
    version=None if MACOS else str(VERSION_FILE),
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name=APP_NAME,
)

if MACOS:
    app = BUNDLE(
        coll,
        name="PDF Studio.app",
        icon=str(ICON_FILE),
        bundle_identifier="com.github.zhangyifanscu-dotcom.pdfstudio",
        version=APP_VERSION,
        info_plist={
            "CFBundleDisplayName": APP_DISPLAY_NAME,
            "CFBundleShortVersionString": APP_VERSION,
            "NSHighResolutionCapable": True,
        },
    )
