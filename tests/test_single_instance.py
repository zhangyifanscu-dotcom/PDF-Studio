"""PDF Studio Windows 单实例运行机制测试。

覆盖：
* 真实 Windows ``CreateMutexW`` 命名互斥体：首次获取、重复检测与释放后重新获取；
* ``POST /api/desktop/activate``：错误 token 拒绝、正确 token 触发激活回调、PDF 暂存转发；
* 第二个实例启动流程：检测到锁已存在 → 向主实例转发 → 立即以退出码 0 退出且不启动服务；
* 退出清理：``data/instance.json`` 仅在 pid 匹配时删除，不会误删其他实例登记。
"""

from __future__ import annotations

import contextlib
import ctypes
import json
import os
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

import app as desktop_app
from backend import config, main as backend_main, storage
from backend.main import app

WINDOWS_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="仅 Windows 提供内核级命名互斥体")


@pytest.fixture(autouse=True)
def clean_desktop_activation():
    backend_main.clear_desktop_activation()
    yield
    backend_main.clear_desktop_activation()


@pytest.fixture
def instance_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "instance.json"
    monkeypatch.setattr(config, "INSTANCE_FILE", path)
    return path


def _unique_mutex_key() -> str:
    return f"Local\\PDFStudio_Test_{uuid.uuid4().hex}"


class _RecordingHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length)
        body = json.loads(raw.decode("utf-8")) if raw else None
        self.server.requests.append({"path": self.path, "body": body})  # type: ignore[attr-defined]
        payload = json.dumps({"ok": True, "activated": True}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_args) -> None:
        pass


@contextlib.contextmanager
def _recording_server():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _RecordingHandler)
    server.requests = []  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(2)


class _FakeWindowEvent:
    def __init__(self, ready: bool = True) -> None:
        self._event = threading.Event()
        if ready:
            self._event.set()

    def wait(self, timeout: float | None = None) -> bool:
        return self._event.wait(timeout)


class _FakeWindow:
    def __init__(self, handle: int | None = 0x1234) -> None:
        self.restore_calls = 0
        self.show_calls = 0
        self.scripts: list[str] = []
        self.native = SimpleNamespace(Handle=handle) if handle is not None else None
        self.events = SimpleNamespace(_pywebviewready=_FakeWindowEvent(True))

    def restore(self) -> None:
        self.restore_calls += 1

    def show(self) -> None:
        self.show_calls += 1

    def evaluate_js(self, script: str) -> bool:
        self.scripts.append(script)
        return True


class _FakeServer:
    def __init__(self, host: str = "127.0.0.1", port: int = 0, *, debug: bool = False) -> None:
        self.host = host
        self.port = 54321
        self.url = f"http://{host}:{self.port}"
        self.started = False
        self.ready = False
        self.stopped = False

    def start(self) -> None:
        self.started = True

    def wait_until_ready(self, timeout: float = 30.0) -> None:
        self.ready = True

    def stop(self, timeout: float = 5.0) -> None:
        self.stopped = True


# ---------------------------------------------------------------------------
# 1. Windows 内核级 CreateMutexW 单实例锁
# ---------------------------------------------------------------------------


@WINDOWS_ONLY
def test_create_mutex_w_blocks_duplicate_launch_and_releases() -> None:
    name = _unique_mutex_key()
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel32.CloseHandle.restype = ctypes.c_bool

    raw_handles: list[int] = []
    try:
        # 首次获取成功，且不是 ERROR_ALREADY_EXISTS
        ctypes.set_last_error(0)
        first = kernel32.CreateMutexW(None, False, name)
        assert first
        assert ctypes.get_last_error() != desktop_app.ERROR_ALREADY_EXISTS
        raw_handles.append(int(first))

        # 第二次 CreateMutexW 真实返回 ERROR_ALREADY_EXISTS (183)
        ctypes.set_last_error(0)
        duplicate = kernel32.CreateMutexW(None, False, name)
        assert duplicate
        assert ctypes.get_last_error() == 183 == desktop_app.ERROR_ALREADY_EXISTS
        raw_handles.append(int(duplicate))

        # 封装类同样检测到已存在并阻止重复启动
        blocked = desktop_app.SingleInstanceMutex(name)
        assert blocked.acquire() is False
        assert blocked.already_exists is True
        assert blocked.handle is None

        # 释放所有句柄后，同名互斥体可重新成功获取
        for handle in raw_handles:
            kernel32.CloseHandle(handle)
        raw_handles.clear()

        owner = desktop_app.SingleInstanceMutex(name)
        assert owner.acquire() is True
        assert owner.already_exists is False
        assert owner.handle

        second = desktop_app.SingleInstanceMutex(name)
        assert second.acquire() is False
        assert second.already_exists is True
        assert second.handle is None

        owner.release()
        assert owner.handle is None

        again = desktop_app.SingleInstanceMutex(name)
        assert again.acquire() is True
        again.release()
    finally:
        for handle in raw_handles:
            kernel32.CloseHandle(handle)


def test_single_instance_mutex_name_env_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PDF_STUDIO_SINGLE_INSTANCE_KEY", raising=False)
    assert desktop_app.SINGLE_INSTANCE_MUTEX_NAME == r"Local\PDFStudio_SingleInstance_Mutex"
    assert desktop_app.single_instance_mutex_name() == r"Local\PDFStudio_SingleInstance_Mutex"

    monkeypatch.setenv("PDF_STUDIO_SINGLE_INSTANCE_KEY", "case-A")
    assert desktop_app.single_instance_mutex_name() == r"Local\case-A"

    monkeypatch.setenv("PDF_STUDIO_SINGLE_INSTANCE_KEY", r"Local\Case-B")
    assert desktop_app.single_instance_mutex_name() == r"Local\Case-B"


def test_single_instance_skipped_for_web_and_multi_instance_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.delenv("PDF_STUDIO_ALLOW_MULTI_INSTANCE", raising=False)
    desktop_args = desktop_app.build_parser().parse_args([])
    web_args = desktop_app.build_parser().parse_args(["--web"])
    assert desktop_app.single_instance_enabled(desktop_args) is True
    assert desktop_app.single_instance_enabled(web_args) is False

    monkeypatch.setenv("PDF_STUDIO_ALLOW_MULTI_INSTANCE", "1")
    assert desktop_app.single_instance_enabled(desktop_args) is False
    assert desktop_app.single_instance_enabled(web_args) is False


# ---------------------------------------------------------------------------
# 2. POST /api/desktop/activate
# ---------------------------------------------------------------------------


def test_desktop_activate_rejects_wrong_or_missing_token() -> None:
    calls: list[dict] = []
    with TestClient(app) as client:
        # 尚未登记 token（或 --web 模式）时一律 403
        response = client.post("/api/desktop/activate", json={"token": "anything"})
        assert response.status_code == 403

        backend_main.register_desktop_activation("secret-token", calls.append)

        for payload in ({}, {"token": ""}, {"token": "wrong"}, {"token": "secret-token "}):
            response = client.post("/api/desktop/activate", json=payload)
            assert response.status_code == 403, payload
        assert calls == []

        response = client.post("/api/desktop/activate", json={"token": "secret-token"})
        assert response.status_code == 200
        body = response.json()
        assert body["ok"] is True
        assert body["activated"] is True
        assert body["staged_id"] is None
        assert len(calls) == 1
        assert calls[0]["staged_id"] is None


def test_desktop_activate_stages_valid_pdf_and_forwards_to_callback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(storage, "_staged", {})
    calls: list[dict] = []
    pdf_path = tmp_path / "转发 文档.PDF"
    content = b"%PDF-1.4\n% single instance test\n"
    pdf_path.write_bytes(content)

    with TestClient(app) as client:
        backend_main.register_desktop_activation("token-pdf", calls.append)
        response = client.post(
            "/api/desktop/activate",
            json={"token": "token-pdf", "pdf_path": str(pdf_path)},
        )
        assert response.status_code == 200
        body = response.json()
        staged_id = body["staged_id"]
        assert isinstance(staged_id, str) and len(staged_id) == 32
        assert body["file"]["name"] == pdf_path.name
        assert body["file"]["mime"] == "application/pdf"
        assert len(calls) == 1
        assert calls[0]["staged_id"] == staged_id
        assert calls[0]["file"]["staged_id"] == staged_id
        assert storage.find_staged(staged_id) == pdf_path.resolve()

        download = client.get(f"/api/desktop/staged/{staged_id}")
        assert download.status_code == 200
        assert download.content == content


@pytest.mark.parametrize("kind", ["missing", "not_pdf", "directory"])
def test_desktop_activate_ignores_invalid_pdf_path(
    kind: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(storage, "_staged", {})
    calls: list[dict] = []
    if kind == "missing":
        raw = str(tmp_path / "不存在.pdf")
    elif kind == "not_pdf":
        target = tmp_path / "说明.txt"
        target.write_text("not a pdf", encoding="utf-8")
        raw = str(target)
    else:
        raw = str(tmp_path)

    with TestClient(app) as client:
        backend_main.register_desktop_activation("token-invalid", calls.append)
        response = client.post(
            "/api/desktop/activate",
            json={"token": "token-invalid", "pdf_path": raw},
        )
        assert response.status_code == 200
        assert response.json()["staged_id"] is None
        assert len(calls) == 1
        assert calls[0]["staged_id"] is None
        assert not storage._staged


def test_desktop_activate_callback_failure_still_returns_200() -> None:
    def broken_callback(_payload: dict) -> None:
        raise RuntimeError("窗口尚未就绪")

    with TestClient(app) as client:
        backend_main.register_desktop_activation("token-broken", broken_callback)
        response = client.post("/api/desktop/activate", json={"token": "token-broken"})
        assert response.status_code == 200
        assert response.json()["activated"] is True


# ---------------------------------------------------------------------------
# 3. 主实例会话：登记 instance.json、激活窗口、evaluate_js 打开转发 PDF、退出清理
# ---------------------------------------------------------------------------


@WINDOWS_ONLY
def test_desktop_instance_session_writes_registry_activates_and_cleans_up(
    instance_file: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(storage, "_staged", {})
    bring_mock = Mock(return_value=True)
    monkeypatch.setattr(desktop_app, "bring_window_to_front", bring_mock)
    window = _FakeWindow(handle=0x1234)
    session = desktop_app.DesktopInstanceSession(window)
    session.start(43210)
    try:
        deadline = time.monotonic() + 2
        while not session._ready and time.monotonic() < deadline:
            time.sleep(0.01)
        assert session._ready is True

        record = desktop_app.read_instance_record(instance_file)
        assert record == {"pid": os.getpid(), "port": 43210, "token": session.token}
        assert len(session.token) >= 32

        pdf_path = tmp_path / "新文档.pdf"
        pdf_path.write_bytes(b"%PDF-1.4\n")
        with TestClient(app) as client:
            assert client.post(
                "/api/desktop/activate", json={"token": "wrong-token"}
            ).status_code == 403
            response = client.post(
                "/api/desktop/activate",
                json={"token": session.token, "pdf_path": str(pdf_path)},
            )
            assert response.status_code == 200
            staged_id = response.json()["staged_id"]
            assert staged_id and len(staged_id) == 32

        assert window.restore_calls == 1
        assert window.show_calls == 1
        bring_mock.assert_called_with(0x1234)
        assert len(window.scripts) == 1
        assert "__pdfStudioOpenStagedFile" in window.scripts[0]
        assert staged_id in window.scripts[0]

        # 仅当 pid 匹配时才清理 instance.json
        session.close()
        assert not instance_file.exists()
        assert backend_main._desktop_activation_state()[0] is None
    finally:
        session.close()


def test_session_close_keeps_other_instance_record(
    instance_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(desktop_app, "bring_window_to_front", Mock(return_value=True))
    session = desktop_app.DesktopInstanceSession(_FakeWindow())
    session.start(43211)
    try:
        other_pid = os.getpid() + 100000
        desktop_app.write_instance_record(43211, "other-token", pid=other_pid, path=instance_file)
        session.close()
        record = desktop_app.read_instance_record(instance_file)
        assert record is not None
        assert record["pid"] == other_pid
        assert record["token"] == "other-token"
    finally:
        session.close()


# ---------------------------------------------------------------------------
# 4. 第二个实例启动流程
# ---------------------------------------------------------------------------


@WINDOWS_ONLY
def test_second_instance_forwards_pdf_and_exits_zero_without_starting_server(
    instance_file: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _unique_mutex_key()
    monkeypatch.setenv("PDF_STUDIO_SINGLE_INSTANCE_KEY", key)
    monkeypatch.delenv("PDF_STUDIO_ALLOW_MULTI_INSTANCE", raising=False)
    monkeypatch.setattr(storage, "_staged", {})
    primary = desktop_app.SingleInstanceMutex(key)
    assert primary.acquire() is True
    try:
        pdf_path = tmp_path / "打开方式 文档.pdf"
        pdf_path.write_bytes(b"%PDF-1.4\n")
        with _recording_server() as httpd:
            desktop_app.write_instance_record(
                httpd.server_port, "primary-token", path=instance_file
            )
            focus = Mock(return_value=True)
            monkeypatch.setattr(desktop_app, "focus_existing_window", focus)

            def _forbid_server(*_args, **_kwargs):
                raise AssertionError("第二个实例不得启动 LocalServer")

            monkeypatch.setattr(desktop_app, "LocalServer", _forbid_server)

            started = time.monotonic()
            assert desktop_app.main([str(pdf_path)]) == 0
            elapsed = time.monotonic() - started
            assert elapsed < 1.5

            assert len(httpd.requests) == 1  # type: ignore[attr-defined]
            request = httpd.requests[0]  # type: ignore[attr-defined]
            assert request["path"] == "/api/desktop/activate"
            assert request["body"] == {
                "token": "primary-token",
                "pdf_path": str(pdf_path.resolve()),
            }
            focus.assert_called_once_with()
            # 第二个进程没有改写主实例的登记文件，也没有进入主流程暂存 PDF
            assert desktop_app.read_instance_record(instance_file)["token"] == "primary-token"
            assert storage._staged == {}
    finally:
        primary.release()


@WINDOWS_ONLY
def test_second_instance_retries_until_instance_file_appears(
    instance_file: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _unique_mutex_key()
    monkeypatch.setenv("PDF_STUDIO_SINGLE_INSTANCE_KEY", key)
    monkeypatch.delenv("PDF_STUDIO_ALLOW_MULTI_INSTANCE", raising=False)
    primary = desktop_app.SingleInstanceMutex(key)
    assert primary.acquire() is True
    try:
        pdf_path = tmp_path / "延迟登记.pdf"
        pdf_path.write_bytes(b"%PDF-1.4\n")
        with _recording_server() as httpd:
            focus = Mock(return_value=True)
            monkeypatch.setattr(desktop_app, "focus_existing_window", focus)
            monkeypatch.setattr(
                desktop_app,
                "LocalServer",
                Mock(side_effect=AssertionError("第二个实例不得启动 LocalServer")),
            )

            def _write_later() -> None:
                time.sleep(0.25)
                desktop_app.write_instance_record(
                    httpd.server_port, "late-token", path=instance_file
                )

            writer = threading.Thread(target=_write_later, daemon=True)
            writer.start()
            assert desktop_app.main([str(pdf_path)]) == 0
            writer.join(2)

            assert len(httpd.requests) == 1  # type: ignore[attr-defined]
            body = httpd.requests[0]["body"]  # type: ignore[attr-defined]
            assert body["token"] == "late-token"
            assert body["pdf_path"] == str(pdf_path.resolve())
            focus.assert_called_once_with()
    finally:
        primary.release()


@WINDOWS_ONLY
def test_second_instance_waits_briefly_then_falls_back_and_exits_zero(
    instance_file: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _unique_mutex_key()
    monkeypatch.setenv("PDF_STUDIO_SINGLE_INSTANCE_KEY", key)
    monkeypatch.delenv("PDF_STUDIO_ALLOW_MULTI_INSTANCE", raising=False)
    # 缩短等待时长以保持测试快速，同时验证确实会重试等待而非立即放弃。
    monkeypatch.setattr(desktop_app, "SECOND_INSTANCE_WAIT_SECONDS", 0.3)
    primary = desktop_app.SingleInstanceMutex(key)
    assert primary.acquire() is True
    try:
        pdf_path = tmp_path / "无主登记.pdf"
        pdf_path.write_bytes(b"%PDF-1.4\n")
        focus = Mock(return_value=True)
        monkeypatch.setattr(desktop_app, "focus_existing_window", focus)
        monkeypatch.setattr(
            desktop_app,
            "LocalServer",
            Mock(side_effect=AssertionError("第二个实例不得启动 LocalServer")),
        )
        started = time.monotonic()
        assert desktop_app.main([str(pdf_path)]) == 0
        elapsed = time.monotonic() - started
        assert elapsed >= 0.25
        assert elapsed < 2.0
        focus.assert_called_once_with()
        assert not instance_file.exists()
    finally:
        primary.release()


# ---------------------------------------------------------------------------
# 5. instance.json 退出清理与主实例生命周期
# ---------------------------------------------------------------------------


def test_remove_instance_record_only_when_pid_matches(instance_file: Path) -> None:
    desktop_app.write_instance_record(45678, "token-a", pid=os.getpid(), path=instance_file)
    assert desktop_app.remove_instance_record(pid=os.getpid() + 1, path=instance_file) is False
    assert instance_file.exists()

    assert desktop_app.remove_instance_record(pid=os.getpid(), path=instance_file) is True
    assert not instance_file.exists()
    assert desktop_app.remove_instance_record(path=instance_file) is False

    other_pid = os.getpid() + 100000
    desktop_app.write_instance_record(45678, "token-b", pid=other_pid, path=instance_file)
    assert desktop_app.remove_instance_record(path=instance_file) is False
    assert instance_file.exists()
    record = desktop_app.read_instance_record(instance_file)
    assert record == {"pid": other_pid, "port": 45678, "token": "token-b"}

    instance_file.write_text("{broken json", encoding="utf-8")
    assert desktop_app.remove_instance_record(path=instance_file) is False
    assert instance_file.exists()


@WINDOWS_ONLY
def test_main_desktop_acquires_mutex_registers_instance_and_cleans_up(
    instance_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _unique_mutex_key()
    monkeypatch.setenv("PDF_STUDIO_SINGLE_INSTANCE_KEY", key)
    monkeypatch.delenv("PDF_STUDIO_ALLOW_MULTI_INSTANCE", raising=False)
    monkeypatch.setattr(desktop_app, "bring_window_to_front", Mock(return_value=True))
    events: dict[str, object] = {}
    fake_window = _FakeWindow()

    def _fake_start(**_kwargs) -> None:
        events["webview_started"] = True
        events["record_during_run"] = desktop_app.read_instance_record(instance_file)

    fake_webview = SimpleNamespace(
        create_window=lambda *_args, **_kwargs: fake_window,
        start=_fake_start,
    )
    monkeypatch.setitem(sys.modules, "webview", fake_webview)
    monkeypatch.setattr(desktop_app, "LocalServer", _FakeServer)

    assert desktop_app.main(["--debug"]) == 0

    assert events["webview_started"] is True
    record = events["record_during_run"]
    assert isinstance(record, dict)
    assert record["pid"] == os.getpid()
    assert record["port"] == 54321
    assert len(record["token"]) >= 32
    # 窗口关闭退出后：instance.json 已清理、token 已注销、互斥体已释放
    assert not instance_file.exists()
    assert backend_main._desktop_activation_state()[0] is None

    probe = desktop_app.SingleInstanceMutex(key)
    assert probe.acquire() is True
    probe.release()
