import json
import sys
from types import SimpleNamespace
from unittest.mock import Mock, call
from urllib.parse import parse_qs, urlsplit

import pymupdf as fitz
import pytest
from fastapi.testclient import TestClient

import app as desktop_app
from app import DesktopApi
from backend import config, storage
from backend.main import app


@pytest.fixture
def bridge(monkeypatch):
    monkeypatch.setattr(storage, "_staged", {})
    monkeypatch.setitem(sys.modules, "webview", SimpleNamespace(
        FileDialog=SimpleNamespace(OPEN=1, SAVE=2),
    ))
    api = DesktopApi()
    window = Mock()
    api.bind(window)
    return api, window.create_file_dialog


def test_pick_and_download(bridge, tmp_path):
    api, dialog = bridge
    path = tmp_path / "中文 文档.pdf"
    path.write_bytes(b"%PDF")
    dialog.return_value = str(path)
    filters = ["PDF 文档 (*.pdf)", "所有文件 (*.*)"]
    result = api.pick_files(filters)
    dialog.assert_called_once_with(1, allow_multiple=False, file_types=tuple(filters))
    assert result["ok"]
    item, = result["files"]
    key = item["staged_id"]
    assert item == dict(staged_id=key, name=path.name, size=4, mime="application/pdf")
    with TestClient(app) as client:
        url = "/api/desktop/staged/" + key
        response = client.get(url)
        assert response.status_code == 200
        assert response.content == path.read_bytes()
        assert response.headers["content-type"] == "application/pdf"
        for bad in ("invalid", "0" * 32, "C:%5CWindows%5Cwin.ini"):
            assert client.get("/api/desktop/staged/" + bad).status_code == 404
        path.unlink()
        assert client.get(url).status_code == 404


def test_pick_multiple_legacy(bridge, tmp_path, monkeypatch):
    api, dialog = bridge
    monkeypatch.setitem(sys.modules, "webview", SimpleNamespace(OPEN_DIALOG=9))
    paths = [tmp_path / name for name in ("乙.png", "甲.jpg")]
    for path in paths:
        path.touch()
    dialog.return_value = tuple(map(str, paths))
    result = api.pick_files(["图片文件 (*.png;*.jpg)"], True)
    dialog.assert_called_once_with(9, allow_multiple=True, file_types=("图片文件 (*.png;*.jpg)",))
    assert result["ok"]
    assert [storage.find_staged(f["staged_id"]) for f in result["files"]] == paths


def test_pick_cancel(bridge):
    api, dialog = bridge
    dialog.return_value = None
    assert api.pick_files() == {"ok": False, "canceled": True}
    assert not storage._staged


def _write_pdf(path):
    document = fitz.open()
    document.new_page()
    document.save(path)
    document.close()
    return path.read_bytes()


@pytest.fixture
def ui_settings_path(tmp_path, monkeypatch):
    path = tmp_path / "data" / "ui_settings.json"
    monkeypatch.setattr(config, "UI_SETTINGS_FILE", path)
    return path


def test_ui_settings_defaults_and_persist_across_restart(ui_settings_path):
    assert not ui_settings_path.exists()
    with TestClient(app) as client:
        response = client.get("/api/ui/settings")
        assert response.status_code == 200
        assert response.json() == {"onboarding_completed": False}

        response = client.put("/api/ui/settings", json={"onboarding_completed": True})
        assert response.status_code == 200
        assert response.json() == {"onboarding_completed": True}

    assert json.loads(ui_settings_path.read_text(encoding="utf-8")) == {"onboarding_completed": True}

    # 模拟应用重启（新的请求生命周期）：设置来自 data/ui_settings.json，而不是某个端口下的 localStorage。
    with TestClient(app) as client:
        assert client.get("/api/ui/settings").json() == {"onboarding_completed": True}
        reset = client.put("/api/ui/settings", json={"onboarding_completed": False})
        assert reset.json() == {"onboarding_completed": False}
        assert client.get("/api/ui/settings").json() == {"onboarding_completed": False}


def test_ui_settings_corrupt_file_falls_back_safely(ui_settings_path):
    ui_settings_path.parent.mkdir(parents=True)
    ui_settings_path.write_text("{not valid json", encoding="utf-8")
    with TestClient(app) as client:
        assert client.get("/api/ui/settings").json() == {"onboarding_completed": False}
        assert client.put(
            "/api/ui/settings", json={"onboarding_completed": True}
        ).json() == {"onboarding_completed": True}
    assert json.loads(ui_settings_path.read_text(encoding="utf-8")) == {"onboarding_completed": True}


@pytest.mark.parametrize("raw", [r"C:\docs\测试 文档.pdf", '"C:\\docs\\测试 文档.pdf"'])
def test_build_parser_accepts_pdf_file_argument(raw):
    args = desktop_app.build_parser().parse_args([raw])
    assert args.files == [raw]
    assert args.web is False
    assert args.port == 0


def test_build_parser_accepts_multiple_files_with_options():
    args = desktop_app.build_parser().parse_args(
        ["--web", "--no-browser", r"C:\a.pdf", r"D:\b c.PDF"]
    )
    assert args.files == [r"C:\a.pdf", r"D:\b c.PDF"]
    assert args.web is True
    assert args.no_browser is True


def test_startup_pdf_is_staged_and_served_without_exposing_path(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "_staged", {})
    pdf_path = tmp_path / "中文 文档.PDF"
    content = _write_pdf(pdf_path)
    non_pdf = tmp_path / "说明.txt"
    non_pdf.write_text("不是 PDF", encoding="utf-8")
    missing = tmp_path / "不存在.pdf"

    chosen, notes = desktop_app.resolve_startup_pdf(
        [str(missing), str(non_pdf), str(pdf_path)]
    )
    assert chosen == pdf_path.resolve()
    assert len(notes) == 2
    assert all("忽略启动参数" in note for note in notes)

    staged = storage.stage_desktop_file(chosen)
    assert staged["name"] == pdf_path.name
    assert staged["mime"] == "application/pdf"
    assert staged["size"] == len(content)

    launch_url = desktop_app.build_launch_url("http://127.0.0.1:43210", staged["staged_id"])
    assert parse_qs(urlsplit(launch_url).query) == {"startup_file": [staged["staged_id"]]}
    assert pdf_path.name not in launch_url  # URL 中只有不透明 ID，不含真实路径
    assert desktop_app.build_launch_url("http://127.0.0.1:43210", None) == "http://127.0.0.1:43210"

    with TestClient(app) as client:
        response = client.get(f"/api/desktop/staged/{staged['staged_id']}")
        assert response.status_code == 200
        assert response.content == content
        assert response.headers["content-type"] == "application/pdf"


def test_startup_pdf_ignores_missing_and_non_pdf_without_raising(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(storage, "_staged", {})
    non_pdf = tmp_path / "readme.txt"
    non_pdf.write_text("hello", encoding="utf-8")
    missing = tmp_path / "不存在.pdf"

    chosen, notes = desktop_app.resolve_startup_pdf([str(missing), str(non_pdf)])
    assert chosen is None
    assert len(notes) == 2
    assert desktop_app.prepare_startup_file([str(missing), str(non_pdf)]) is None
    assert not storage._staged
    assert "忽略启动参数" in capsys.readouterr().err


def test_main_stages_startup_pdf_before_launch(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "_staged", {})
    pdf_path = tmp_path / "启动 文档.pdf"
    content = _write_pdf(pdf_path)
    captured = {}

    class FakeServer:
        def __init__(self, host="127.0.0.1", port=0, *, debug=False):
            self.host = host
            self.port = port or 5000
            self.url = f"http://{host}:{self.port}"

    def fake_run_web(server, args):
        captured["args"] = args
        captured["url"] = desktop_app.build_launch_url(
            server.url, getattr(args, "startup_staged_id", None)
        )
        return 0

    monkeypatch.setattr(desktop_app, "LocalServer", FakeServer)
    monkeypatch.setattr(desktop_app, "_run_web_mode", fake_run_web)

    assert desktop_app.main(["--web", "--no-browser", "--port", "5000", str(pdf_path)]) == 0
    args = captured["args"]
    assert args.files == [str(pdf_path)]
    staged_id = args.startup_staged_id
    assert staged_id
    assert parse_qs(urlsplit(captured["url"]).query) == {"startup_file": [staged_id]}

    with TestClient(app) as client:
        response = client.get(f"/api/desktop/staged/{staged_id}")
        assert response.status_code == 200
        assert response.content == content


def test_main_ignores_invalid_startup_paths(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "_staged", {})
    non_pdf = tmp_path / "readme.txt"
    non_pdf.write_text("hello", encoding="utf-8")
    captured = {}

    class FakeServer:
        def __init__(self, host="127.0.0.1", port=0, *, debug=False):
            self.url = f"http://{host}:{port or 5000}"

    def fake_run_web(server, args):
        captured["args"] = args
        return 0

    monkeypatch.setattr(desktop_app, "LocalServer", FakeServer)
    monkeypatch.setattr(desktop_app, "_run_web_mode", fake_run_web)
    assert desktop_app.main(
        ["--web", "--no-browser", str(tmp_path / "missing.pdf"), str(non_pdf)]
    ) == 0
    assert captured["args"].startup_staged_id is None
    assert not storage._staged


def test_stage_limits(bridge, tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "_STAGED_LIMIT", 1)
    clock = Mock(return_value=0)
    monkeypatch.setattr(storage, "time", SimpleNamespace(monotonic=clock))
    path = tmp_path / "test.pdf"
    path.touch()
    first = storage.stage_desktop_files([path])[0]["staged_id"]
    second = storage.stage_desktop_files([path])[0]["staged_id"]
    with pytest.raises(storage.NotFoundError):
        storage.find_staged(first)
    assert storage.find_staged(second) == path
    clock.return_value = storage._STAGED_TTL
    with pytest.raises(storage.NotFoundError):
        storage.find_staged(second)
    assert path.exists()


@pytest.mark.parametrize("suffix,label", [(".dmg", "macOS 磁盘映像"), (".txt", "纯文本文件"), (".md", "Markdown 文档")])
def test_save_filters(bridge, tmp_path, suffix, label):
    api, dialog = bridge
    key = storage.new_file_id()
    name = "文字" + suffix
    storage.output_path_for(key, name).write_text("内容", encoding="utf8")
    target = tmp_path / name
    dialog.return_value = str(target) if suffix == ".dmg" else (str(target),)
    assert api.save_as(key)["ok"]
    dialog.assert_called_once_with(2, save_filename=name,
                                   file_types=(f"{label} (*{suffix})", "所有文件 (*.*)"))
    assert target.read_text(encoding="utf8") == "内容"


@pytest.mark.parametrize("failure", [None, "OpenClipboard", "EmptyClipboard", "SetClipboardData", "CloseClipboard"])
def test_copy_text(monkeypatch, failure):
    monkeypatch.setattr(sys, "platform", "win32")
    clipboard = Mock(CF_UNICODETEXT=13)
    monkeypatch.setitem(sys.modules, "win32clipboard", clipboard)
    if failure:
        getattr(clipboard, failure).side_effect = OSError("busy")
    result = DesktopApi().copy_text("中文📄")
    assert result["ok"] == (failure is None)
    if failure == "OpenClipboard":
        clipboard.CloseClipboard.assert_not_called()
    else:
        clipboard.CloseClipboard.assert_called_once_with()
    if not failure:
        assert clipboard.mock_calls == [
            call.OpenClipboard(), call.EmptyClipboard(),
            call.SetClipboardData(13, "中文📄"), call.CloseClipboard(),
        ]

def test_macos_clipboard_and_reveal(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "platform", "darwin")
    run, popen = Mock(), Mock()
    monkeypatch.setattr("app.subprocess.run", run)
    monkeypatch.setattr(storage.subprocess, "Popen", popen)
    assert DesktopApi().copy_text("中文📄")["ok"]
    assert run.call_args.args == (["pbcopy"],)
    assert run.call_args.kwargs["input"] == "中文📄".encode()
    file = tmp_path / "文 档.pdf"
    file.touch()
    storage.reveal_path(file)
    storage.reveal_path(tmp_path)
    assert popen.call_args_list == [call(["open", "-R", str(file)]), call(["open", str(tmp_path)])]


@pytest.mark.parametrize("bundled", [True, False])
def test_macos_office_engines(monkeypatch, bundled):
    from backend.services import office_service

    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.delenv("PDF_STUDIO_SOFFICE", raising=False)
    monkeypatch.delenv("SOFFICE_PATH", raising=False)
    bundle = "/Applications/LibreOffice.app/Contents/MacOS/soffice"
    monkeypatch.setattr(office_service.Path, "is_file", lambda path: bundled and path.as_posix() == bundle)
    monkeypatch.setattr(office_service.shutil, "which", lambda name: "/bin/soffice" if name == "soffice" else None)
    monkeypatch.setattr(office_service, "_progid_registered", Mock(side_effect=AssertionError))
    assert office_service.Path(office_service._find_libreoffice()[0]).as_posix() == (bundle if bundled else "/bin/soffice")
    engines = office_service.detect_office_engines()
    assert engines["word"]["available"] and engines["powerpoint"]["available"]
