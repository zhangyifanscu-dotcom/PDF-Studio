import sys
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
from fastapi.testclient import TestClient

from app import DesktopApi
from backend import storage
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


@pytest.mark.parametrize("suffix,label", [(".txt", "纯文本文件"), (".md", "Markdown 文档")])
def test_save_filters(bridge, tmp_path, suffix, label):
    api, dialog = bridge
    key = storage.new_file_id()
    name = "文字" + suffix
    storage.output_path_for(key, name).write_text("内容", encoding="utf8")
    target = tmp_path / name
    dialog.return_value = (str(target),)
    assert api.save_as(key)["ok"]
    dialog.assert_called_once_with(2, save_filename=name,
                                   file_types=(f"{label} (*{suffix})", "所有文件 (*.*)"))
    assert target.read_text(encoding="utf8") == "内容"


@pytest.mark.parametrize("failure", [None, "OpenClipboard", "EmptyClipboard", "SetClipboardData", "CloseClipboard"])
def test_copy_text(monkeypatch, failure):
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
