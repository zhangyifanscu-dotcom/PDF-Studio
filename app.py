"""PDF Studio 桌面入口。

默认流程：后台线程启动本地 FastAPI（随机空闲端口）→ 等待 /api/health 就绪 →
pywebview 使用 Edge WebView2 打开原生 Windows 桌面窗口。

调试流程：``python app.py --web`` 仅启动本地服务，并自动用默认浏览器打开；
配合 ``--no-browser`` 可用于自动化或手动访问控制台打印的地址。
"""

from __future__ import annotations

import argparse
import multiprocessing
import os
import shutil
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any

import uvicorn

from backend import config, storage
from backend.errors import PDFStudioError
from backend.main import app as fastapi_app

APP_TITLE = f"{config.APP_NAME} · {config.APP_SUBTITLE}"


def ensure_windowed_stdio() -> None:
    """为无控制台的窗口态启动补齐 stdout / stderr。

    PyInstaller ``--windowed`` 打包后在资源管理器中双击（无重定向、无控制台）时，
    ``sys.stdout`` 与 ``sys.stderr`` 为 ``None``。Uvicorn 的日志配置会调用
    ``sys.stderr.isatty()``，从而抛出 ``Unable to configure formatter 'default'``
    并导致应用启动失败。这里在有需要时把它们指向数据目录下的日志文件，既避免
    崩溃，也方便排查启动问题（失败则退回 os.devnull）。
    """

    if sys.stdout is not None and sys.stderr is not None:
        return

    def _open_log(name: str):
        log_dir = config.DATA_DIR / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        stream = open(log_dir / name, "a", encoding="utf-8", errors="replace", buffering=1)
        stream.write(
            f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')} {config.APP_NAME} {config.APP_VERSION} "
            f"{'windowed' if config.IS_FROZEN else 'source'} =====\n"
        )
        return stream

    try:
        if sys.stdout is None:
            sys.stdout = _open_log("app.log")
        if sys.stderr is None:
            sys.stderr = _open_log("app-error.log")
    except Exception:
        # 数据目录不可写等极端情况下仍要保证不是 None，避免 Uvicorn 日志初始化失败。
        if sys.stdout is None:
            sys.stdout = open(os.devnull, "w", encoding="utf-8")
        if sys.stderr is None:
            sys.stderr = open(os.devnull, "w", encoding="utf-8")


def find_free_port(host: str = "127.0.0.1") -> int:
    """让系统分配一个本地空闲端口。"""

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


class LocalServer:
    """在后台线程中运行 Uvicorn，并提供可等待的就绪状态与优雅停止。"""

    def __init__(self, host: str = "127.0.0.1", port: int = 0, *, debug: bool = False) -> None:
        self.host = host
        self.port = port or find_free_port(host)
        self.url = f"http://{host}:{self.port}"
        self.server = uvicorn.Server(
            uvicorn.Config(
                fastapi_app,
                host=host,
                port=self.port,
                log_level="info" if debug else "warning",
                access_log=debug,
                loop="asyncio",
            )
        )
        # Uvicorn 的 Server 在非主线程中安装信号处理器会失败，这里禁用其信号接管。
        self.server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        self.thread: threading.Thread | None = None
        self.error: BaseException | None = None

    def _run(self) -> None:
        try:
            self.server.run()
        except BaseException as exc:  # 保存启动异常供主线程报告
            self.error = exc

    def start(self) -> None:
        if self.thread is not None:
            return
        self.thread = threading.Thread(target=self._run, name="pdfstudio-uvicorn", daemon=True)
        self.thread.start()

    def wait_until_ready(self, timeout: float = 30.0) -> None:
        deadline = time.monotonic() + timeout
        last_error: Exception | None = None
        health_url = f"{self.url}/api/health"
        while time.monotonic() < deadline:
            if self.error is not None:
                raise RuntimeError(f"本地服务启动失败：{self.error}") from self.error
            if self.thread is not None and not self.thread.is_alive():
                raise RuntimeError("本地服务线程提前退出")
            try:
                with urllib.request.urlopen(health_url, timeout=1.5) as response:
                    if response.status == 200:
                        return
            except (urllib.error.URLError, OSError, TimeoutError) as exc:
                last_error = exc
            time.sleep(0.1)
        raise RuntimeError(f"等待本地服务就绪超时：{last_error or health_url}")

    def stop(self, timeout: float = 5.0) -> None:
        try:
            self.server.should_exit = True
        except Exception:
            pass
        if self.thread is not None:
            self.thread.join(timeout)


class DesktopApi:
    """暴露给前端的 pywebview JS API。

    方法名会被 pywebview 映射为 ``window.pywebview.api.<method>``。
    """

    def __init__(self) -> None:
        # 必须以下划线开头：pywebview 暴露 js_api 时会递归反射公开属性；
        # 名为 window 的属性会继续深入 window.native.AccessibilityObject / CoreWebView2，
        # 在控制台产生大量递归反射报错。
        self._window: Any = None

    def bind(self, window: Any) -> None:
        self._window = window

    def open_output_folder(self) -> dict[str, Any]:
        """打开 data/outputs；不弹出任何终端窗口。"""

        try:
            config.ensure_dirs()
            storage.reveal_path(config.OUTPUT_DIR)
            return {"ok": True, "path": str(config.OUTPUT_DIR)}
        except PDFStudioError as exc:
            return {"ok": False, "message": exc.message}
        except Exception as exc:
            return {"ok": False, "message": f"无法打开输出目录：{exc}"}

    def reveal_output(self, file_id: str) -> dict[str, Any]:
        """在资源管理器中选中某个输出文件。"""

        try:
            path = storage.find_output(str(file_id))
            storage.reveal_path(path)
            return {"ok": True, "path": str(path)}
        except PDFStudioError as exc:
            return {"ok": False, "message": exc.message}
        except Exception as exc:
            return {"ok": False, "message": f"无法打开所在文件夹：{exc}"}

    def pick_files(self, file_types: list[str] | None = None, allow_multiple: bool = False) -> dict[str, Any]:
        if self._window is None:
            return {"ok": False, "message": "桌面窗口尚未就绪"}
        try:
            import webview

            dialog_type = getattr(getattr(webview, "FileDialog", None), "OPEN", None)
            if dialog_type is None:
                dialog_type = webview.OPEN_DIALOG
            selected = self._window.create_file_dialog(
                dialog_type,
                allow_multiple=bool(allow_multiple),
                file_types=tuple(file_types or ["所有文件 (*.*)"]),
            )
            if not selected:
                return {"ok": False, "canceled": True}
            if isinstance(selected, (str, Path)):
                selected = [selected]
            files = storage.stage_desktop_files([Path(path) for path in selected])
            return {"ok": True, "files": files}
        except Exception as exc:
            return {"ok": False, "message": f"选择文件失败：{exc}"}

    def copy_text(self, text: str) -> dict[str, Any]:
        if not isinstance(text, str) or not text or "\x00" in text:
            return {"ok": False, "message": "剪贴板文本无效"}
        try:
            import win32clipboard

            win32clipboard.OpenClipboard()
            try:
                win32clipboard.EmptyClipboard()
                win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, text)
            finally:
                win32clipboard.CloseClipboard()
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "message": f"复制失败：{exc}"}

    def save_as(self, file_id: str, suggested_name: str = "") -> dict[str, Any]:
        """弹出系统原生“另存为”对话框，将输出文件复制到用户选择的位置。"""

        try:
            source = storage.find_output(str(file_id))
        except PDFStudioError as exc:
            return {"ok": False, "message": exc.message}
        except Exception as exc:
            return {"ok": False, "message": f"读取输出文件失败：{exc}"}
        if self._window is None:
            return {"ok": False, "message": "桌面窗口尚未就绪"}

        original_name = storage.display_name_for(source)
        suggested = storage.sanitize_filename(suggested_name or original_name)
        if not Path(suggested).suffix:
            suggested += source.suffix
        suffix = source.suffix.lower()
        label = {
            ".pdf": "PDF 文档",
            ".docx": "Word 文档",
            ".pptx": "PowerPoint 演示文稿",
            ".jpg": "JPG 图片",
            ".jpeg": "JPEG 图片",
            ".png": "PNG 图片",
            ".zip": "ZIP 压缩包",
            ".txt": "纯文本文件",
            ".md": "Markdown 文档",
        }.get(suffix, "输出文件")
        try:
            import webview

            dialog_type = getattr(getattr(webview, "FileDialog", None), "SAVE", None)
            if dialog_type is None:
                dialog_type = webview.SAVE_DIALOG
            selected = self._window.create_file_dialog(
                dialog_type,
                save_filename=suggested,
                file_types=(f"{label} (*{source.suffix})", "所有文件 (*.*)"),
            )
        except Exception as exc:
            return {"ok": False, "message": f"无法打开另存为对话框：{exc}"}
        if not selected:
            return {"ok": False, "canceled": True}
        if isinstance(selected, (list, tuple)):
            selected = selected[0] if selected else None
        if not selected:
            return {"ok": False, "canceled": True}
        target = Path(str(selected))
        try:
            if target.is_dir():
                target = target / original_name
            if not target.suffix:
                target = target.with_suffix(source.suffix)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
            return {"ok": True, "path": str(target)}
        except OSError as exc:
            return {"ok": False, "message": f"保存文件失败：{exc}"}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="PDF Studio — 全能 PDF 转换与阅读器")
    parser.add_argument("--web", action="store_true", help="不打开桌面窗口，仅启动本地 Web 服务供浏览器调试")
    parser.add_argument("--no-browser", action="store_true", help="与 --web 配合：不自动打开默认浏览器")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1，仅本机访问）")
    parser.add_argument("--port", type=int, default=0, help="监听端口（默认 0：自动分配随机空闲端口）")
    parser.add_argument("--debug", action="store_true", help="开启调试日志（Web 模式下同时显示访问日志；桌面模式启用 WebView 开发者工具）")
    return parser


def _run_web_mode(server: LocalServer, args: argparse.Namespace) -> int:
    server.start()
    server.wait_until_ready()
    print(f"[PDF Studio] Web 调试地址：{server.url}", flush=True)
    print("[PDF Studio] 按 Ctrl+C 结束服务。", flush=True)
    if not args.no_browser:
        timer = threading.Timer(0.6, lambda: webbrowser.open(server.url))
        timer.daemon = True
        timer.start()
    try:
        while server.thread is not None and server.thread.is_alive():
            server.thread.join(0.5)
        if server.error is not None:
            print(f"[PDF Studio] 服务异常退出：{server.error}", file=sys.stderr, flush=True)
            return 1
    except KeyboardInterrupt:
        print("\n[PDF Studio] 正在停止服务…", flush=True)
    finally:
        server.stop()
    return 0


def _run_desktop_mode(server: LocalServer, args: argparse.Namespace) -> int:
    server.start()
    try:
        server.wait_until_ready()
    except Exception:
        server.stop()
        raise
    try:
        import webview
    except Exception as exc:
        server.stop()
        print(f"[PDF Studio] 无法加载 pywebview：{exc}", file=sys.stderr, flush=True)
        print("[PDF Studio] 可改用 `python app.py --web` 在浏览器中访问。", file=sys.stderr, flush=True)
        return 1

    api = DesktopApi()
    storage_path = config.DATA_DIR / "webview"
    storage_path.mkdir(parents=True, exist_ok=True)
    window = webview.create_window(
        APP_TITLE,
        url=server.url,
        js_api=api,
        width=1420,
        height=900,
        min_size=(1060, 680),
        resizable=True,
        background_color="#F3F5FA",
        text_select=False,
        zoomable=True,
        confirm_close=False,
    )
    if window is None:
        server.stop()
        print("[PDF Studio] 创建桌面窗口失败。", file=sys.stderr, flush=True)
        return 1
    api.bind(window)
    try:
        webview.start(
            gui="edgechromium",
            debug=bool(args.debug),
            private_mode=False,
            storage_path=str(storage_path),
        )
    except Exception as exc:
        print(f"[PDF Studio] 无法启动 Edge WebView2 桌面窗口：{exc}", file=sys.stderr, flush=True)
        print(
            "[PDF Studio] 请确认已安装 Microsoft Edge WebView2 Runtime，"
            "或改用 `python app.py --web` 在浏览器中访问。",
            file=sys.stderr,
            flush=True,
        )
        if args.debug:
            import traceback

            traceback.print_exc()
        return 1
    finally:
        server.stop()
    return 0


def main(argv: list[str] | None = None) -> int:
    # 必须先于日志 / Uvicorn 初始化：窗口态双击时 sys.stdout / sys.stderr 可能为 None。
    ensure_windowed_stdio()
    # Windows 控制台默认可能不是 UTF-8，尽量让中文日志可读（失败时保持原状）。
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    multiprocessing.freeze_support()
    args = build_parser().parse_args(argv)
    if args.port < 0 or args.port > 65535:
        print("[PDF Studio] --port 必须在 0–65535 之间。", file=sys.stderr)
        return 2
    try:
        server = LocalServer(host=args.host, port=args.port, debug=args.debug)
        if args.web:
            return _run_web_mode(server, args)
        return _run_desktop_mode(server, args)
    except KeyboardInterrupt:
        return 130
    except Exception as exc:
        print(f"[PDF Studio] 启动失败：{exc}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
