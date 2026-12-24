"""共享测试环境：整个 pytest 会话使用隔离的临时数据目录。"""

from __future__ import annotations

import atexit
import os
import shutil
import tempfile
from pathlib import Path

_TEST_DATA_ROOT = Path(tempfile.mkdtemp(prefix="pdfstudio_pytest_"))
os.environ.setdefault("PDF_STUDIO_DATA_DIR", str(_TEST_DATA_ROOT))
atexit.register(lambda: shutil.rmtree(_TEST_DATA_ROOT, ignore_errors=True))
