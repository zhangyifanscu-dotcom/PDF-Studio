"""冻结态深度冒烟（可选验收脚本）。

实际启动 ``dist\\PDFStudio\\PDFStudio.exe --web --no-browser``（独立临时数据目录），
依次验证：基础 GET 接口、图片合 PDF、PDF → Word / PPT（editable + visual）、真实
RapidOCR 识别（ONNX 模型真实推理）、OCR 导出 MD / DOCX、AI DOCX 导出、PDF 转长图
与历史记录，并在结束后确认没有残留进程。

用法::

    .venv\\Scripts\\python.exe installer\\smoke_test_deep.py
    .venv\\Scripts\\python.exe installer\\smoke_test_deep.py --keep   # 保留临时输出便于排查
    .venv\\Scripts\\python.exe installer\\smoke_test_deep.py --exe <PDFStudio.exe 路径>
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXE = ROOT / "dist" / "PDFStudio" / "PDFStudio.exe"


def read_app_version() -> str:
    """与后端 / 安装程序共用同一个版本号来源：backend/config.py 的 APP_VERSION。"""

    text = (ROOT / "backend" / "config.py").read_text(encoding="utf-8")
    match = re.search(r'^APP_VERSION\s*=\s*["\']([^"\']+)["\']', text, re.M)
    return match.group(1).strip() if match else ""


APP_VERSION = read_app_version()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def multipart(fields: dict[str, str], files: list[tuple[str, str, str, bytes]]):
    boundary = "----PDFStudioSmoke" + uuid.uuid4().hex
    out = bytearray()
    for name, value in fields.items():
        out += f"--{boundary}\r\n".encode()
        out += f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
        out += str(value).encode("utf-8") + b"\r\n"
    for name, filename, content_type, data in files:
        out += f"--{boundary}\r\n".encode()
        out += f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'.encode()
        out += f"Content-Type: {content_type}\r\n\r\n".encode()
        out += data + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


class Api:
    def __init__(self, base: str) -> None:
        self.base = base

    def get(self, path: str, timeout: float = 60.0) -> bytes:
        with urllib.request.urlopen(self.base + path, timeout=timeout) as r:
            return r.read()

    def get_json(self, path: str, timeout: float = 60.0):
        return json.loads(self.get(path, timeout))

    def post_json(self, path: str, payload: dict, timeout: float = 180.0):
        req = urllib.request.Request(
            self.base + path,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())

    def post_multipart(self, path: str, fields: dict[str, str], files, timeout: float = 300.0):
        body, ctype = multipart(fields, files)
        req = urllib.request.Request(
            self.base + path, data=body, headers={"Content-Type": ctype}, method="POST"
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:2000]
            raise RuntimeError(f"HTTP {exc.code} {path}: {detail}") from exc

    def download(self, item: dict, timeout: float = 120.0) -> bytes:
        return self.get(item["download_url"], timeout)


def make_png() -> bytes:
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (1500, 620), "white")
    d = ImageDraw.Draw(img)
    font = None
    for candidate in (
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\arialbd.ttf",
    ):
        if Path(candidate).exists():
            try:
                font = ImageFont.truetype(candidate, 118)
                break
            except Exception:
                continue
    if font is None:
        raise RuntimeError("no usable font for smoke image")
    d.text((80, 80), "PDF STUDIO 2026", fill="black", font=font)
    d.text((80, 280), "文档转换 OCR 测试", fill="black", font=font)
    d.text((80, 460), "Hello World 12345", fill="black", font=font)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def make_text_pdf() -> bytes:
    import pymupdf as fitz

    doc = fitz.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((72, 100), "PDF Studio Converter Test", fontsize=24)
    page.insert_text((72, 150), "Hello PDF Studio 2026", fontsize=18)
    page.insert_text((72, 190), "This page verifies frozen pdf2docx + python-pptx.", fontsize=13)
    page.insert_text((72, 230), "Second line: convert, edit and present.", fontsize=13)
    data = doc.tobytes()
    doc.close()
    return data


def zip_text(blob: bytes, inner: str) -> str:
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        return zf.read(inner).decode("utf-8", "replace")


def check(cond: bool, message: str) -> None:
    if not cond:
        raise AssertionError(message)


def main() -> int:
    keep = "--keep" in sys.argv
    exe = Path(sys.argv[sys.argv.index("--exe") + 1]).resolve() if "--exe" in sys.argv else EXE
    if not exe.is_file():
        print("missing exe:", exe)
        return 2
    try:
        import psutil
    except Exception:
        psutil = None
    if psutil is not None:
        leftovers = []
        for proc in psutil.process_iter(["pid", "exe"]):
            try:
                if proc.info["exe"] and Path(proc.info["exe"]).resolve() == exe:
                    leftovers.append(proc.info["pid"])
            except Exception:
                pass
        if leftovers:
            print("refusing to start: PDFStudio already running from same path:", leftovers)
            return 2

    port = free_port()
    tmp = Path(tempfile.mkdtemp(prefix="pdfstudio_deep_smoke_"))
    data_dir = tmp / "data"
    env = dict(os.environ)
    env["PDF_STUDIO_DATA_DIR"] = str(data_dir)
    out_log = open(tmp / "stdout.log", "wb")
    err_log = open(tmp / "stderr.log", "wb")
    proc = subprocess.Popen(
        [str(exe), "--web", "--no-browser", "--port", str(port)],
        env=env,
        stdout=out_log,
        stderr=err_log,
        cwd=str(tmp),
    )
    api = Api(f"http://127.0.0.1:{port}")
    failures: list[str] = []

    def step(name):
        def deco(fn):
            t0 = time.time()
            try:
                info = fn()
                print(f"[PASS] {name}  ({time.time() - t0:.1f}s)  {info or ''}")
            except Exception as exc:
                failures.append(f"{name}: {exc}")
                print(f"[FAIL] {name}  ({time.time() - t0:.1f}s)  {type(exc).__name__}: {exc}")

        return deco

    try:
        deadline = time.time() + 90
        health = None
        while time.time() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(
                    "process exited early: " + (tmp / "stderr.log").read_text("utf-8", "replace")[-3000:]
                )
            try:
                health = api.get_json("/api/health", timeout=3)
                break
            except Exception:
                time.sleep(0.4)
        if health is None:
            raise RuntimeError("health timeout")
        print("health:", json.dumps(health, ensure_ascii=False)[:400])

        png = make_png()
        pdf_bytes = make_text_pdf()
        (tmp / "smoke.png").write_bytes(png)
        (tmp / "smoke.pdf").write_bytes(pdf_bytes)

        state: dict = {}

        @step("GET /api/health")
        def _():
            check(health["status"] == "ok", "health status")
            check(health["version"] == APP_VERSION, f"version {health['version']} != {APP_VERSION}")
            return f"ocr.engine={health['ocr']['engine']} version={health['version']}"

        @step("GET / + /api/engines + /api/update/settings")
        def _():
            home = api.get("/").decode("utf-8", "replace")
            check("PDF Studio" in home and "<html" in home.lower(), "home content")
            engines = api.get_json("/api/engines", timeout=60)
            check("word" in engines and "powerpoint" in engines, "engines keys")
            settings = api.get_json("/api/update/settings")
            check(settings["frozen"] is True, "frozen flag")
            check(settings["repo"] == "zhangyifanscu-dotcom/PDF-Studio", "repo")
            return f"engines summary={len(engines.get('summary', []))} frozen={settings['frozen']}"

        @step("POST /api/convert/images-to-pdf (Pillow + img2pdf + PyMuPDF)")
        def _():
            r = api.post_multipart(
                "/api/convert/images-to-pdf",
                {"page_mode": "original"},
                [("files", "smoke.png", "image/png", png)],
            )
            blob = api.download(r)
            check(blob[:5] == b"%PDF-", "pdf magic")
            state["images_pdf"] = blob
            return f"file={r.get('name')} bytes={len(blob)}"

        @step("POST /api/convert/pdf-to-word (pdf2docx + python-docx)")
        def _():
            r = api.post_multipart(
                "/api/convert/pdf-to-word", {}, [("file", "smoke.pdf", "application/pdf", pdf_bytes)]
            )
            blob = api.download(r)
            xml = zip_text(blob, "word/document.xml")
            check("Hello PDF Studio 2026" in xml, "docx text missing")
            (tmp / "out.docx").write_bytes(blob)
            return f"file={r.get('name')} bytes={len(blob)} text-found=True"

        @step("POST /api/convert/pdf-to-ppt mode=editable (python-pptx + PyMuPDF)")
        def _():
            r = api.post_multipart(
                "/api/convert/pdf-to-ppt",
                {"mode": "editable"},
                [("file", "smoke.pdf", "application/pdf", pdf_bytes)],
            )
            blob = api.download(r)
            with zipfile.ZipFile(io.BytesIO(blob)) as zf:
                names = zf.namelist()
                slide_xml = zf.read("ppt/slides/slide1.xml").decode("utf-8", "replace")
            check("ppt/presentation.xml" in names, "pptx presentation missing")
            check("Hello PDF Studio" in slide_xml, "pptx editable text missing")
            (tmp / "out.pptx").write_bytes(blob)
            return f"file={r.get('name')} bytes={len(blob)} slides={sum(1 for n in names if n.startswith('ppt/slides/slide'))}"

        @step("POST /api/convert/pdf-to-ppt mode=visual (render + python-pptx images)")
        def _():
            r = api.post_multipart(
                "/api/convert/pdf-to-ppt",
                {"mode": "visual", "dpi": "100"},
                [("file", "smoke.pdf", "application/pdf", pdf_bytes)],
            )
            blob = api.download(r)
            with zipfile.ZipFile(io.BytesIO(blob)) as zf:
                media = [n for n in zf.namelist() if n.startswith("ppt/media/")]
            check(len(media) >= 1, "no slide media")
            return f"bytes={len(blob)} media={len(media)}"

        @step("POST /api/ocr/recognize (RapidOCR + ONNX Runtime + OpenCV, real inference)")
        def _():
            r = api.post_multipart(
                "/api/ocr/recognize", {}, [("file", "smoke.png", "image/png", png)]
            )
            state["ocr"] = r
            text = r.get("text", "")
            print("       OCR text:", repr(text[:400]))
            check("PDF" in text.upper(), f"OCR text missing PDF: {text[:200]}")
            check("STUDIO" in text.upper() or "OCR" in text.upper(), "OCR text weak")
            check(int(r.get("page_count", 0)) == 1, "ocr page_count")
            return f"text_chars={len(text)} confidence={r.get('confidence')} job={r.get('job_id')}"

        @step("POST /api/ocr/export format=docx (python-docx export from OCR job)")
        def _():
            job_id = state.get("ocr", {}).get("job_id")
            check(bool(job_id), "no ocr job id")
            r = api.post_json("/api/ocr/export", {"job_id": job_id, "format": "docx"})
            blob = api.download(r)
            xml = zip_text(blob, "word/document.xml")
            check("PDF" in xml.upper(), "ocr docx text missing")
            (tmp / "ocr.docx").write_bytes(blob)
            return f"bytes={len(blob)}"

        @step("POST /api/ocr/export format=md")
        def _():
            job_id = state["ocr"]["job_id"]
            r = api.post_json("/api/ocr/export", {"job_id": job_id, "format": "md"})
            blob = api.download(r).decode("utf-8", "replace")
            check("PDF" in blob.upper(), "md text missing")
            return f"chars={len(blob)}"

        @step("POST /api/ai/export format=docx (python-docx AI export)")
        def _():
            r = api.post_json(
                "/api/ai/export",
                {"format": "docx", "title": "Frozen Smoke", "content": "Frozen PDF Studio export works.", "kind": "summary"},
            )
            blob = api.download(r)
            xml = zip_text(blob, "word/document.xml")
            check("Frozen PDF Studio export works" in xml, "ai docx text missing")
            return f"bytes={len(blob)}"

        @step("POST /api/convert/pdf-to-long-image mode=pages (PyMuPDF render + Pillow + ZIP)")
        def _():
            r = api.post_multipart(
                "/api/convert/pdf-to-long-image",
                {"mode": "pages", "dpi": "100"},
                [("file", "smoke.pdf", "application/pdf", pdf_bytes)],
            )
            blob = api.download(r)
            check(blob[:2] == b"PK" or blob[:3] == b"\xff\xd8\xff" or blob[:4] == b"\x89PNG", "image magic")
            return f"name={r.get('name')} bytes={len(blob)}"

        @step("GET /api/history contains frozen outputs")
        def _():
            hist = api.get_json("/api/history")
            items = hist.get("items", [])
            check(len(items) >= 5, f"history items={len(items)}")
            return f"items={len(items)} total={hist.get('total')}"

        print("outputs under data dir:", [p.name for p in (data_dir / "outputs").glob("*")][:12] if (data_dir / "outputs").exists() else "MISSING")
    finally:
        try:
            proc.terminate()
            try:
                proc.wait(15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(10)
        except Exception:
            pass
        time.sleep(0.6)
        if psutil is not None:
            remain = []
            for p in psutil.process_iter(["pid", "exe"]):
                try:
                    if p.info["exe"] and Path(p.info["exe"]).resolve() == exe:
                        remain.append(p.info["pid"])
                except Exception:
                    pass
            if remain:
                print("residual process after stop:", remain)
                failures.append(f"residual processes: {remain}")
            else:
                print("no residual processes")
        out_log.close()
        err_log.close()
        if failures:
            print("\nstderr tail:\n" + (tmp / "stderr.log").read_text("utf-8", "replace")[-3000:])
            print("temp kept for inspection:", tmp)
        elif keep:
            print("temp kept:", tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)

    if failures:
        print(f"\n{len(failures)} FAILURE(S):")
        for f in failures:
            print(" -", f)
        return 1
    print("\nALL DEEP SMOKE CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
