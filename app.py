"""PDF Studio 桌面入口。

默认流程：后台线程启动本地 FastAPI（随机空闲端口）→ 等待 /api/health 就绪 →
pywebview 在 Windows 使用 Edge WebView2，在 macOS 使用 WKWebView。

调试流程：``python app.py --web`` 仅启动本地服务，并自动用默认浏览器打开；
配合 ``--no-browser`` 可用于自动化或手动访问控制台打印的地址。

桌面关联：``PDFStudio.exe "C:\\path\\to\\文档.pdf"``（Windows“打开方式”/双击关联）
会把首个存在的 `.pdf` 参数暂存为不透明的 ``staged_id``，通过启动 URL 的
``startup_file`` 参数交给阅读器自动打开，前端只能按 ID 读取，无法指定任意路径。
"""

from __future__ import annotations

import argparse
import ctypes
import json
import multiprocessing
import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import webbrowser
from collections import deque
from pathlib import Path
from typing import Any
from urllib.parse import quote

import uvicorn

from backend import config, main as backend_main, storage
from backend.errors import PDFStudioError
from backend.main import app as fastapi_app

APP_TITLE = f"{config.APP_NAME} · {config.APP_SUBTITLE}"

#: Windows 内核级单实例互斥体名；安装程序 pdf_studio.iss 的 AppMutex 与此保持一致。
SINGLE_INSTANCE_MUTEX_NAME = r"Local\PDFStudio_SingleInstance_Mutex"
ERROR_ALREADY_EXISTS = 183
#: 第二个实例等待主实例写入 instance.json / 启动本地服务的总时长（秒）。
SECOND_INSTANCE_WAIT_SECONDS = 2.0
SECOND_INSTANCE_RETRY_INTERVAL = 0.1
WINDOW_TITLE_KEYWORD = "PDF Studio"
SW_RESTORE = 9

_win32_dll_lock = threading.Lock()
_kernel32_dll: Any = None
_user32_dll: Any = None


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


# ---------------------------------------------------------------------------
# Windows 单实例：命名互斥体、instance.json 登记、激活转发与窗口兜底
# ---------------------------------------------------------------------------


def single_instance_mutex_name() -> str:
    """返回当前使用的单实例互斥体名；自动化测试可用环境变量隔离。"""

    override = (os.environ.get("PDF_STUDIO_SINGLE_INSTANCE_KEY") or "").strip()
    if override:
        return override if "\\" in override else f"Local\\{override}"
    return SINGLE_INSTANCE_MUTEX_NAME


def multi_instance_allowed() -> bool:
    """``PDF_STUDIO_ALLOW_MULTI_INSTANCE=1`` 时跳过单实例锁（供冒烟测试使用）。"""

    return (os.environ.get("PDF_STUDIO_ALLOW_MULTI_INSTANCE") or "").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


def single_instance_enabled(args: argparse.Namespace) -> bool:
    """仅 Windows 桌面模式启用单实例；``--web`` 与显式放行环境变量除外。"""

    if sys.platform != "win32":
        return False
    if bool(getattr(args, "web", False)):
        return False
    return not multi_instance_allowed()


def _load_kernel32() -> Any:
    global _kernel32_dll
    if _kernel32_dll is None:
        with _win32_dll_lock:
            if _kernel32_dll is None:
                dll = ctypes.WinDLL("kernel32", use_last_error=True)
                dll.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
                dll.CreateMutexW.restype = ctypes.c_void_p
                dll.CloseHandle.argtypes = [ctypes.c_void_p]
                dll.CloseHandle.restype = ctypes.c_bool
                _kernel32_dll = dll
    return _kernel32_dll


def _load_user32() -> Any:
    global _user32_dll
    if _user32_dll is None:
        with _win32_dll_lock:
            if _user32_dll is None:
                dll = ctypes.WinDLL("user32", use_last_error=True)
                dll.FindWindowW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p]
                dll.FindWindowW.restype = ctypes.c_void_p
                dll.EnumWindows.restype = ctypes.c_bool
                dll.IsWindowVisible.argtypes = [ctypes.c_void_p]
                dll.IsWindowVisible.restype = ctypes.c_bool
                dll.GetWindowTextLengthW.argtypes = [ctypes.c_void_p]
                dll.GetWindowTextLengthW.restype = ctypes.c_int
                dll.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
                dll.GetWindowTextW.restype = ctypes.c_int
                dll.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
                dll.ShowWindow.restype = ctypes.c_bool
                dll.SetForegroundWindow.argtypes = [ctypes.c_void_p]
                dll.SetForegroundWindow.restype = ctypes.c_bool
                dll.BringWindowToTop.argtypes = [ctypes.c_void_p]
                dll.BringWindowToTop.restype = ctypes.c_bool
                _user32_dll = dll
    return _user32_dll


class SingleInstanceMutex:
    """Windows 内核级命名互斥体（``CreateMutexW``）。

    ``acquire()`` 在互斥体已存在（``ERROR_ALREADY_EXISTS``）时返回 ``False``，并立即关闭
    自己打开的句柄；只有首个成功创建的实例持有句柄，并在退出时通过 ``CloseHandle`` 释放。
    """

    def __init__(self, name: str | None = None) -> None:
        self.name = name or single_instance_mutex_name()
        self.handle: int | None = None
        self.already_exists = False

    def acquire(self) -> bool:
        if sys.platform != "win32":
            return True
        kernel32 = _load_kernel32()
        ctypes.set_last_error(0)
        handle = kernel32.CreateMutexW(None, False, self.name)
        last_error = ctypes.get_last_error()
        if not handle:
            self.already_exists = False
            raise OSError(last_error, f"CreateMutexW 失败（错误码 {last_error}）：{self.name}")
        if last_error == ERROR_ALREADY_EXISTS:
            self.already_exists = True
            self.handle = None
            try:
                kernel32.CloseHandle(handle)
            except Exception:
                pass
            return False
        self.already_exists = False
        self.handle = int(handle)
        return True

    def release(self) -> None:
        handle, self.handle = self.handle, None
        if not handle:
            return
        try:
            _load_kernel32().CloseHandle(handle)
        except Exception:
            pass

    def __enter__(self) -> "SingleInstanceMutex":
        self.acquire()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.release()


def read_instance_record(path: Path | None = None) -> dict[str, Any] | None:
    """读取并校验 ``data/instance.json``；缺失或内容无效时返回 ``None``。"""

    target = Path(path) if path is not None else config.INSTANCE_FILE
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    pid = raw.get("pid")
    port = raw.get("port")
    token = raw.get("token")
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return None
    if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
        return None
    if not isinstance(token, str) or not token:
        return None
    return {"pid": pid, "port": port, "token": token}


def write_instance_record(
    port: int,
    token: str,
    *,
    pid: int | None = None,
    path: Path | None = None,
) -> Path:
    """原子写入主实例登记（先写同目录临时文件再 ``os.replace``）。"""

    target = Path(path) if path is not None else config.INSTANCE_FILE
    target_pid = os.getpid() if pid is None else int(pid)
    payload = {"pid": target_pid, "port": int(port), "token": str(token)}
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    try:
        with tmp.open("w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, target)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return target


def remove_instance_record(pid: int | None = None, path: Path | None = None) -> bool:
    """仅当 ``instance.json`` 中的 ``pid`` 与目标 pid 一致时才删除。"""

    target = Path(path) if path is not None else config.INSTANCE_FILE
    target_pid = os.getpid() if pid is None else int(pid)
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(raw, dict):
        return False
    recorded_pid = raw.get("pid")
    if isinstance(recorded_pid, bool) or not isinstance(recorded_pid, int) or recorded_pid != target_pid:
        return False
    try:
        target.unlink()
    except OSError:
        return False
    return True


def forward_to_existing_instance(
    pdf_path: Path | None,
    *,
    timeout: float | None = None,
    retry_interval: float | None = None,
    instance_file: Path | None = None,
) -> bool:
    """向已运行主实例发送 ``POST /api/desktop/activate``，短时间内重试等待其登记完成。"""

    wait_seconds = SECOND_INSTANCE_WAIT_SECONDS if timeout is None else max(0.0, float(timeout))
    interval = (
        SECOND_INSTANCE_RETRY_INTERVAL if retry_interval is None else max(0.01, float(retry_interval))
    )
    deadline = time.monotonic() + wait_seconds
    last_error = "尚未找到主实例登记文件"
    while True:
        record = read_instance_record(instance_file)
        if record is None:
            last_error = "instance.json 不存在或内容无效"
        else:
            url = f"http://127.0.0.1:{record['port']}/api/desktop/activate"
            body: dict[str, Any] = {"token": record["token"]}
            if pdf_path is not None:
                body["pdf_path"] = str(pdf_path)
            request = urllib.request.Request(
                url,
                data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json", "Accept": "application/json"},
                method="POST",
            )
            remaining = max(0.2, deadline - time.monotonic())
            try:
                with urllib.request.urlopen(request, timeout=min(1.5, remaining)) as response:
                    status = int(getattr(response, "status", 200))
                    if 200 <= status < 300:
                        return True
                    last_error = f"HTTP {status}"
            except urllib.error.HTTPError as exc:
                last_error = f"HTTP {exc.code}"
                try:
                    exc.close()
                except Exception:
                    pass
            except (urllib.error.URLError, OSError, TimeoutError) as exc:
                last_error = str(exc)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _log_startup(f"无法通知已运行实例（{last_error}）", error=True)
            return False
        time.sleep(min(interval, remaining))


def find_pdf_studio_window(keyword: str = WINDOW_TITLE_KEYWORD) -> int | None:
    """查找标题含 ``PDF Studio`` 的可见顶层窗口（精确标题优先，其次 EnumWindows）。"""

    if sys.platform != "win32":
        return None
    try:
        user32 = _load_user32()
        exact = user32.FindWindowW(None, APP_TITLE)
        if exact:
            return int(exact)
        needle = keyword.lower()
        matches: list[int] = []
        wnd_enum_proc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        user32.EnumWindows.argtypes = [wnd_enum_proc, ctypes.c_void_p]
        user32.EnumWindows.restype = ctypes.c_bool

        def _collect(hwnd: int, _lparam: int) -> bool:
            try:
                if not user32.IsWindowVisible(hwnd):
                    return True
                length = user32.GetWindowTextLengthW(hwnd)
                if length <= 0:
                    return True
                buffer = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buffer, length + 1)
                if needle in buffer.value.lower():
                    matches.append(int(hwnd))
                    return False
            except Exception:
                pass
            return True

        user32.EnumWindows(wnd_enum_proc(_collect), None)
        return matches[0] if matches else None
    except Exception:
        return None


def bring_window_to_front(hwnd: int) -> bool:
    """恢复最小化窗口并尝试置顶到前台。"""

    if sys.platform != "win32" or not hwnd:
        return False
    try:
        user32 = _load_user32()
        user32.ShowWindow(hwnd, SW_RESTORE)
        user32.SetForegroundWindow(hwnd)
        user32.BringWindowToTop(hwnd)
        return True
    except Exception:
        return False


def focus_existing_window() -> bool:
    """第二个实例的窗口兜底：按标题找到主窗口并恢复前置。"""

    hwnd = find_pdf_studio_window()
    if not hwnd:
        return False
    return bring_window_to_front(hwnd)


def _window_handle(window: Any) -> int | None:
    """从 pywebview 窗口（``window.native.Handle``）提取原生 HWND。"""

    if window is None:
        return None
    for holder in (getattr(window, "native", None), window):
        handle = getattr(holder, "Handle", None)
        if handle is None:
            continue
        for method_name in ("ToInt64", "ToInt32"):
            method = getattr(handle, method_name, None)
            if callable(method):
                try:
                    value = int(method())
                except Exception:
                    continue
                if value:
                    return value
        try:
            value = int(handle)
        except Exception:
            continue
        if value:
            return value
    return None


class DesktopInstanceSession:
    """主实例的单实例会话：写登记、校验 token、恢复窗口并让前端打开转发来的 PDF。"""

    def __init__(self, window: Any) -> None:
        self.window = window
        self.token = secrets.token_urlsafe(32)
        self._lock = threading.Lock()
        self._pending_staged_ids: deque[str] = deque()
        self._ready = False
        self._closed = False
        self._ready_thread: threading.Thread | None = None

    def start(self, port: int) -> None:
        backend_main.register_desktop_activation(self.token, self.activate)
        try:
            write_instance_record(port, self.token)
        except Exception:
            backend_main.clear_desktop_activation(self.token)
            raise
        self._ready_thread = threading.Thread(
            target=self._watch_window_ready, name="pdfstudio-window-ready", daemon=True
        )
        self._ready_thread.start()

    def _watch_window_ready(self) -> None:
        wait: Any = None
        try:
            events = getattr(self.window, "events", None)
            event = getattr(events, "_pywebviewready", None)
            if event is None:
                event = getattr(events, "loaded", None)
            wait = getattr(event, "wait", None)
        except Exception:
            wait = None
        if callable(wait):
            try:
                wait(30.0)
            except Exception:
                pass
        self.mark_ready()

    def mark_ready(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._ready = True
        self._flush_pending_staged()

    def activate(self, payload: dict[str, Any] | None = None) -> None:
        """供 ``/api/desktop/activate`` 调用：恢复并置顶窗口，再转发新 PDF。"""

        payload = payload or {}
        with self._lock:
            if self._closed:
                return
        self.bring_to_front()
        staged_id = payload.get("staged_id")
        if not isinstance(staged_id, str) or not staged_id.strip():
            return
        with self._lock:
            if self._closed:
                return
            self._pending_staged_ids.append(staged_id.strip())
        self._flush_pending_staged()

    def bring_to_front(self) -> None:
        window = self.window
        with self._lock:
            ready = self._ready and not self._closed
        if window is not None and ready:
            for method_name in ("restore", "show"):
                method = getattr(window, method_name, None)
                if callable(method):
                    try:
                        method()
                    except Exception:
                        pass
        hwnd = _window_handle(window) or find_pdf_studio_window()
        if hwnd:
            bring_window_to_front(hwnd)

    def _flush_pending_staged(self) -> None:
        while True:
            with self._lock:
                if self._closed or not self._ready or not self._pending_staged_ids:
                    return
                staged_id = self._pending_staged_ids[0]
            if not self._deliver_staged_id(staged_id):
                return
            with self._lock:
                if self._pending_staged_ids and self._pending_staged_ids[0] == staged_id:
                    self._pending_staged_ids.popleft()

    def _deliver_staged_id(self, staged_id: str) -> bool:
        window = self.window
        if window is None:
            return False
        script = (
            "(() => { try {"
            " if (typeof window.__pdfStudioOpenStagedFile === 'function') {"
            f" window.__pdfStudioOpenStagedFile({json.dumps(staged_id)}); return true;"
            " } return false;"
            " } catch (error) { return false; } })()"
        )
        try:
            result = window.evaluate_js(script)
        except Exception:
            return False
        return result is not False

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._pending_staged_ids.clear()
        backend_main.clear_desktop_activation(self.token)
        remove_instance_record(pid=os.getpid())


def handle_second_instance(
    files: list[str] | tuple[str, ...] | None,
    *,
    timeout: float | None = None,
) -> int:
    """第二个实例的完整收尾：转发激活请求 → 窗口兜底恢复 → 以退出码 0 退出。"""

    pdf_path, notes = resolve_startup_pdf(files)
    for note in notes:
        _log_startup(note, error=True)
    forwarded = False
    focused = False
    try:
        forwarded = forward_to_existing_instance(pdf_path, timeout=timeout)
    except Exception as exc:
        _log_startup(f"通知已运行实例失败：{exc}", error=True)
    try:
        focused = focus_existing_window()
    except Exception as exc:
        _log_startup(f"恢复已运行窗口失败：{exc}", error=True)
    if forwarded:
        if pdf_path is not None:
            _log_startup(f"PDF Studio 已在运行，已转发文件：{pdf_path.name}")
        else:
            _log_startup("PDF Studio 已在运行，已激活现有窗口。")
    elif focused:
        _log_startup("PDF Studio 已在运行，已恢复现有窗口。")
    else:
        _log_startup("PDF Studio 已在运行，未启动新的实例。")
    return 0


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
            if sys.platform == "darwin":
                subprocess.run(["pbcopy"], input=text.encode("utf-8"), check=True,
                               env={**os.environ, "LC_ALL": "en_US.UTF-8"})
                return {"ok": True}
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
            ".dmg": "macOS 磁盘映像",
            ".pkg": "macOS 安装包",
            ".exe": "Windows 应用程序",
            ".msi": "Windows 安装包",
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
    parser.add_argument(
        "files",
        nargs="*",
        help="启动后自动打开的 PDF 文件（支持一个或多个；依次选择首个存在的 .pdf）",
    )
    parser.add_argument("--web", action="store_true", help="不打开桌面窗口，仅启动本地 Web 服务供浏览器调试")
    parser.add_argument("--no-browser", action="store_true", help="与 --web 配合：不自动打开默认浏览器")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1，仅本机访问）")
    parser.add_argument("--port", type=int, default=0, help="监听端口（默认 0：自动分配随机空闲端口）")
    parser.add_argument("--debug", action="store_true", help="开启调试日志（Web 模式下同时显示访问日志；桌面模式启用 WebView 开发者工具）")
    return parser


def _log_startup(message: str, *, error: bool = False) -> None:
    print(f"[PDF Studio] {message}", file=sys.stderr if error else sys.stdout, flush=True)


def resolve_startup_pdf(files: list[str] | tuple[str, ...] | None) -> tuple[Path | None, list[str]]:
    """从命令行参数里选出首个存在的 ``.pdf`` 文件。

    不存在的路径、目录与非 PDF 文件只产生提示文本，不抛异常 —— Windows
    “打开方式”传入坏路径时也应正常打开主窗口。Windows/macOS 的 shell 已经
    去掉了参数外层引号；这里再兜底剥离一次，兼容被直接拼成带引号的参数。
    """

    notes: list[str] = []
    for raw in files or []:
        text = str(raw or "").strip()
        if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
            text = text[1:-1].strip()
        if not text:
            continue
        candidate = Path(text).expanduser()
        try:
            is_file = candidate.is_file()
        except OSError:
            is_file = False
        if not is_file:
            notes.append(f"忽略启动参数（文件不存在）：{text}")
            continue
        if candidate.suffix.lower() != ".pdf":
            notes.append(f"忽略启动参数（不是 PDF 文件）：{text}")
            continue
        try:
            return candidate.resolve(), notes
        except OSError:
            return candidate.absolute(), notes
    return None, notes


def prepare_startup_file(files: list[str] | tuple[str, ...] | None) -> str | None:
    """解析并暂存首个有效 PDF 启动参数，返回不透明的 ``staged_id``。"""

    path, notes = resolve_startup_pdf(files)
    for note in notes:
        _log_startup(note, error=True)
    if path is None:
        return None
    try:
        staged = storage.stage_desktop_file(path)
    except Exception as exc:  # 暂存失败也不能阻止主窗口正常启动
        _log_startup(f"无法暂存启动文件“{path.name}”：{exc}", error=True)
        return None
    _log_startup(f"已登记启动文件：{path.name}")
    return str(staged["staged_id"])


def build_launch_url(base_url: str, staged_id: str | None = None) -> str:
    """给本地服务地址附加受控的暂存文件 ID（永不暴露真实文件路径）。"""

    if not staged_id:
        return base_url
    separator = "&" if "?" in base_url else "?"
    return f"{base_url}{separator}startup_file={quote(str(staged_id), safe='')}"


def _run_web_mode(server: LocalServer, args: argparse.Namespace) -> int:
    server.start()
    server.wait_until_ready()
    launch_url = build_launch_url(server.url, getattr(args, "startup_staged_id", None))
    print(f"[PDF Studio] Web 调试地址：{launch_url}", flush=True)
    print("[PDF Studio] 按 Ctrl+C 结束服务。", flush=True)
    if not args.no_browser:
        timer = threading.Timer(0.6, lambda: webbrowser.open(launch_url))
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
        url=build_launch_url(server.url, getattr(args, "startup_staged_id", None)),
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

    # 仅启用单实例的 Windows 桌面模式登记 token 与 data/instance.json。
    mutex: SingleInstanceMutex | None = getattr(args, "single_instance_mutex", None)
    session: DesktopInstanceSession | None = None
    if mutex is not None:
        session = DesktopInstanceSession(window)
        try:
            session.start(server.port)
        except Exception as exc:
            print(f"[PDF Studio] 无法登记单实例状态：{exc}", file=sys.stderr, flush=True)
    try:
        gui = {"win32": "edgechromium", "darwin": "cocoa"}.get(sys.platform)
        webview.start(
            **({"gui": gui} if gui else {}),
            debug=bool(args.debug),
            private_mode=False,
            storage_path=str(storage_path),
        )
    except Exception as exc:
        print(f"[PDF Studio] 无法启动桌面窗口：{exc}", file=sys.stderr, flush=True)
        print(
            "[PDF Studio] " + ("请确认已安装 Microsoft Edge WebView2 Runtime，或" if sys.platform == "win32" else "")
            + "改用 `python app.py --web` 在浏览器中访问。",
            file=sys.stderr,
            flush=True,
        )
        if args.debug:
            import traceback

            traceback.print_exc()
        return 1
    finally:
        # 关闭窗口后按顺序：停止本地服务 → 清理 instance.json / 注册 → 释放互斥体。
        server.stop()
        if session is not None:
            session.close()
        if mutex is not None:
            mutex.release()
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
    # Windows 桌面模式：在启动 LocalServer 与 pywebview 之前先抢占内核级单实例互斥体。
    mutex: SingleInstanceMutex | None = None
    if single_instance_enabled(args):
        candidate = SingleInstanceMutex()
        try:
            acquired = candidate.acquire()
        except Exception as exc:
            print(f"[PDF Studio] 无法创建单实例互斥体：{exc}", file=sys.stderr, flush=True)
            acquired = True
            candidate = None
        if not acquired:
            # 绝不启动第二个 Uvicorn / 窗口：通知主实例并立即干净退出。
            return handle_second_instance(args.files)
        mutex = candidate
    try:
        # 在启动本地服务之前解析并暂存，确保窗口创建时 URL 已携带 startup_file。
        args.startup_staged_id = prepare_startup_file(args.files)
        args.single_instance_mutex = mutex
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
    finally:
        if mutex is not None:
            mutex.release()


if __name__ == "__main__":
    raise SystemExit(main())
