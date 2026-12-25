"""backend/config.py 数据目录决策的单元测试（冻结态回退 / 环境变量优先级）。"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from backend import __version__, config


def test_release_version() -> None:
    assert __version__ == config.APP_VERSION == "1.0.1"


def test_non_frozen_defaults_to_project_data(tmp_path: Path) -> None:
    home = tmp_path / "app"
    home.mkdir()
    work, data, fallback = config._resolve_data_paths(
        frozen=False,
        default_home=home,
        env_home=None,
        env_data_dir=None,
        fallback_home=tmp_path / "Local" / "PDF Studio",
        writable=lambda _p: False,  # 非冻结态不做可写探测
    )
    assert work == home.resolve()
    assert data == (home / "data").resolve()
    assert fallback is False


def test_frozen_writable_install_uses_portable_data(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(config.sys, "platform", "win32")
    home = tmp_path / "Programs" / "PDF Studio"
    home.mkdir(parents=True)
    work, data, fallback = config._resolve_data_paths(
        frozen=True,
        default_home=home,
        env_home=None,
        env_data_dir=None,
        fallback_home=tmp_path / "Local" / "PDF Studio",
        writable=lambda _p: True,
    )
    assert work == home.resolve()
    assert data == (home / "data").resolve()
    assert fallback is False


def test_frozen_readonly_install_falls_back_to_localappdata(tmp_path: Path) -> None:
    home = tmp_path / "Program Files" / "PDF Studio"
    home.mkdir(parents=True)
    local = tmp_path / "Local"
    work, data, fallback = config._resolve_data_paths(
        frozen=True,
        default_home=home,
        env_home=None,
        env_data_dir=None,
        fallback_home=local / "PDF Studio",
        writable=lambda _p: False,
    )
    assert work == (local / "PDF Studio").resolve()
    assert data == (local / "PDF Studio" / "data").resolve()
    assert fallback is True


def test_env_home_wins_even_when_install_dir_readonly(tmp_path: Path) -> None:
    home = tmp_path / "readonly"
    home.mkdir()
    custom = tmp_path / "custom-home"
    work, data, fallback = config._resolve_data_paths(
        frozen=True,
        default_home=home,
        env_home=str(custom),
        env_data_dir=None,
        fallback_home=tmp_path / "Local" / "PDF Studio",
        writable=lambda _p: False,
    )
    assert work == custom.resolve()
    assert data == (custom / "data").resolve()
    assert fallback is False


def test_env_data_dir_alone_overrides_data_only(tmp_path: Path) -> None:
    home = tmp_path / "readonly"
    home.mkdir()
    custom_data = tmp_path / "elsewhere" / "data"
    work, data, fallback = config._resolve_data_paths(
        frozen=True,
        default_home=home,
        env_home=None,
        env_data_dir=str(custom_data),
        fallback_home=tmp_path / "Local" / "PDF Studio",
        writable=lambda _p: False,
    )
    assert work == home.resolve()
    assert data == custom_data.resolve()
    assert fallback is False


def test_both_env_overrides_are_honoured(tmp_path: Path) -> None:
    custom_home = tmp_path / "work"
    custom_data = tmp_path / "data2"
    work, data, fallback = config._resolve_data_paths(
        frozen=True,
        default_home=tmp_path / "app",
        env_home=str(custom_home),
        env_data_dir=str(custom_data),
        fallback_home=tmp_path / "Local" / "PDF Studio",
        writable=lambda _p: False,
    )
    assert work == custom_home.resolve()
    assert data == custom_data.resolve()
    assert fallback is False


def test_writable_probe_creates_and_removes_only_its_own_file(tmp_path: Path) -> None:
    (tmp_path / "existing.txt").write_text("keep", encoding="utf-8")
    assert config._path_is_writable(tmp_path) is True
    assert sorted(p.name for p in tmp_path.iterdir()) == ["existing.txt"]


def test_writable_probe_returns_false_for_missing_directory(tmp_path: Path) -> None:
    assert config._path_is_writable(tmp_path / "does-not-exist") is False


def test_localappdata_fallback_home_layout(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(config.sys, "platform", "win32")
    local = tmp_path / "LocalAppData"
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    assert config._local_appdata_dir() == local
    fallback_home = config._local_appdata_dir() / "PDF Studio"
    assert fallback_home.name == "PDF Studio"
    assert fallback_home.parent == local


def test_readonly_directory_probe_denied_by_os(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """不依赖真实 ACL：让 os.open 抛出 PermissionError，模拟 Program Files 拒绝写入。"""

    def deny(*_args, **_kwargs):
        raise PermissionError(13, "Access is denied")

    monkeypatch.setattr(config.os, "open", deny)
    assert config._path_is_writable(tmp_path) is False


def test_readonly_probe_does_not_use_retry_loop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """回归：Windows 上 mkstemp 在 ACL 拒绝写入时会因 os.access 误判而循环重试。

    探测必须只尝试一次；这里统计 os.open 的调用次数并让它始终失败。
    """

    calls: list[tuple] = []

    def deny(*args, **kwargs):
        calls.append(args)
        raise PermissionError(13, "Access is denied")

    monkeypatch.setattr(config.os, "open", deny)
    assert config._path_is_writable(tmp_path) is False
    assert len(calls) == 1


def test_module_exports_are_resolved_absolute_paths() -> None:
    assert config.WORK_DIR.is_absolute()
    assert config.DATA_DIR.is_absolute()
    assert config.FALLBACK_HOME.is_absolute()
    assert config.FALLBACK_HOME.name == "PDF Studio"
    assert config.USING_FALLBACK_DATA_DIR is False  # 测试会话由 conftest 显式设置 PDF_STUDIO_DATA_DIR
    assert Path(os.environ["PDF_STUDIO_DATA_DIR"]).resolve() == config.DATA_DIR
    assert config.UI_SETTINGS_FILE.is_absolute()
    assert config.UI_SETTINGS_FILE == config.DATA_DIR / "ui_settings.json"

def test_macos_frozen_data(monkeypatch, tmp_path):
    monkeypatch.setattr(config.sys, "platform", "darwin")
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    fallback = config._local_appdata_dir() / "PDF Studio"
    _, data, used = config._resolve_data_paths(
        frozen=True, default_home=tmp_path, fallback_home=fallback,
        env_home=None, env_data_dir=None, writable=lambda _: False,
    )
    assert used and data == tmp_path / "Library/Application Support/PDF Studio/data"
