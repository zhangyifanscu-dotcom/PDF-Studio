"""窗口态（PyInstaller --windowed，无控制台）stdout/stderr 为 None 时的启动回归测试。

历史缺陷：在资源管理器中双击 PDFStudio.exe 时 sys.stderr 为 None，Uvicorn 的日志格式化器
初始化调用 sys.stderr.isatty() 抛错（Unable to configure formatter 'default'），应用启动即退出。
app.ensure_windowed_stdio() 必须把 None 流重定向到数据目录下的日志文件。
"""

from __future__ import annotations

import io
import sys
from pathlib import Path

import app
from backend import config


def test_none_stdio_is_redirected_to_log_files(tmp_path: Path, monkeypatch) -> None:
    original_out, original_err = sys.stdout, sys.stderr
    monkeypatch.setattr(sys, "stdout", None)
    monkeypatch.setattr(sys, "stderr", None)
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    try:
        app.ensure_windowed_stdio()
        assert sys.stdout is not None and sys.stderr is not None
        assert sys.stdout is not original_out and sys.stderr is not original_err
        log_dir = tmp_path / "data" / "logs"
        assert (log_dir / "app.log").is_file()
        assert (log_dir / "app-error.log").is_file()
        assert "PDF Studio" in (log_dir / "app.log").read_text(encoding="utf-8")
        # 写入一行，确认流真的可用（Uvicorn 的 isatty() 也可调用）。
        sys.stdout.write("hello-log\n")
        sys.stdout.flush()
        assert sys.stdout.isatty() in (True, False)
        assert "hello-log" in (log_dir / "app.log").read_text(encoding="utf-8")
    finally:
        for stream in (sys.stdout, sys.stderr):
            if stream is not None and stream not in (original_out, original_err):
                try:
                    stream.close()
                except Exception:
                    pass
        sys.stdout, sys.stderr = original_out, original_err


def test_existing_stdio_is_left_untouched(monkeypatch) -> None:
    out, err = io.StringIO(), io.StringIO()
    monkeypatch.setattr(sys, "stdout", out)
    monkeypatch.setattr(sys, "stderr", err)
    app.ensure_windowed_stdio()
    assert sys.stdout is out and sys.stderr is err
