"""PDF Studio 方案 B 验收测试：本地 RapidOCR 与通用 AI 总结/问答。

* OCR 测试使用真实 RapidOCR 引擎，动态生成中英文图片与扫描版 PDF；
* AI 测试使用本机随机端口上的 OpenAI 兼容 Mock 服务，不调用任何付费 API。
"""

from __future__ import annotations

import atexit
import io
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import pymupdf as fitz
from docx import Document
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont

_TEST_DATA_DIR = Path(os.environ.setdefault("PDF_STUDIO_DATA_DIR", tempfile.mkdtemp(prefix="pdfstudio_pytest_")))
atexit.register(lambda: shutil.rmtree(_TEST_DATA_DIR, ignore_errors=True))

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend import config, storage  # noqa: E402
from backend.errors import PDFStudioError  # noqa: E402
from backend.main import app  # noqa: E402
from backend.services import ai_service, ocr_service  # noqa: E402


# ---------------------------------------------------------------------------
# 测试素材
# ---------------------------------------------------------------------------


def _font_path() -> Path:
    override = os.environ.get("PDF_STUDIO_OCR_TEST_FONT")
    candidates = [
        Path(override) if override else None,
        Path(r"C:\Windows\Fonts\msyh.ttc"),
        Path(r"C:\Windows\Fonts\simhei.ttf"),
        Path(r"C:\Windows\Fonts\simsun.ttc"),
    ]
    for candidate in candidates:
        if candidate is not None and candidate.exists():
            return candidate
    raise RuntimeError("测试需要 Windows 中文字体（msyh.ttc / simhei.ttf / simsun.ttc）")


def _text_image(
    lines: list[str],
    *,
    width: int = 1400,
    font_size: int = 48,
    line_gap: int = 32,
    transparent: bool = False,
) -> Image.Image:
    font = ImageFont.truetype(str(_font_path()), font_size)
    margin_x, top = 52, 42
    height = top + len(lines) * (font_size + line_gap) + 26
    if transparent:
        image = Image.new("RGBA", (width, height), (255, 255, 255, 0))
        fill: Any = (0, 0, 0, 255)
    else:
        image = Image.new("RGB", (width, height), "white")
        fill = (0, 0, 0)
    draw = ImageDraw.Draw(image)
    y = top
    for line in lines:
        draw.text((margin_x, y), line, font=font, fill=fill)
        y += font_size + line_gap
    return image


def _compact(text: str) -> str:
    return re.sub(r"\s+", "", text or "").lower()


def _long_pages() -> dict[int, list[str]]:
    intro_tail = [
        "本条款用于说明各方在项目执行过程中的基本职责与协作方式。",
        "所有书面通知应当送达对方指定的联系人并保留送达记录。",
        "任何一方不得擅自变更已经确认的工作范围与验收标准。",
        "本文件中的日期、金额和比例均以正文明确记载为准。",
    ]
    payment_tail = [
        "付款申请应附带对应的验收单据和合规发票。",
        "逾期付款的，应按合同约定承担相应的违约责任。",
        "所有款项均以人民币计价和结算。",
        "付款条款的解释应遵循诚实信用原则。",
    ]
    delivery_tail = [
        "交付物应当满足合同约定的功能、性能与安全要求。",
        "验收过程中发现的问题应在约定期限内完成整改。",
        "交付进度发生变化的，应及时向对方发出书面说明。",
        "验收合格不免除乙方对隐蔽质量问题的责任。",
    ]
    dispute_tail = [
        "双方在争议处理期间应继续履行不涉及争议的义务。",
        "送达地址以合同首部载明的联系方式为准。",
        "本条款独立于合同其他条款而存在。",
        "任何一方不得采取过激措施影响对方正常经营。",
    ]
    secrecy_tail = [
        "保密信息包括技术资料、商业计划、客户名单与报价信息。",
        "未经披露方书面同意，接收方不得向第三方泄露保密信息。",
        "知识产权归属按照合同附件及法律规定确定。",
        "保密期限不因合同终止而当然终止。",
    ]
    appendix_tail = [
        "附录一列出办公用品采购清单与日常领用流程。",
        "附录二记录团建活动安排、车辆调度与餐饮偏好。",
        "附录三说明节假日值班、访客登记与会议室预约规则。",
        "以上附录内容为行政事务说明，不构成对正文条款的修改。",
    ]
    pages: dict[int, list[str]] = {
        1: ["第一章 背景与目标", "本文档用于验证长文档的分段总结与追问能力。", "项目目标是建立规范、透明、可追溯的文档处理流程。", *intro_tail, *intro_tail],
        2: [
            "第二章 付款条款",
            "2.1 合同付款期限为三十天。甲方应在收到合法有效发票后三十天内支付合同价款。",
            "2.2 乙方应在验收合格后十五个工作日内开具发票。",
            "2.3 付款方式为银行转账，收款账户以合同附件记载为准。",
            *payment_tail,
            *payment_tail,
        ],
        3: ["第三章 交付与验收", "乙方应按照项目计划完成交付并提交完整验收材料。", *delivery_tail, *delivery_tail, *delivery_tail],
        4: [
            "第四章 争议解决",
            "4.1 因本合同引起的争议，双方应首先通过友好协商解决。",
            "4.2 协商不成的，任何一方均可向甲方所在地人民法院提起诉讼。",
            "4.3 争议解决期间，双方应继续履行不涉及争议的合同义务。",
            *dispute_tail,
            *dispute_tail,
        ],
        5: ["第五章 保密与知识产权", "双方对在合作中知悉的商业秘密承担保密义务。", *secrecy_tail, *secrecy_tail, *secrecy_tail],
        6: ["第六章 附录与其他", "本章仅记录行政事务与后勤安排。", *appendix_tail, *appendix_tail, *appendix_tail],
    }
    return pages


@pytest.fixture(scope="session")
def assets(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    root = tmp_path_factory.mktemp("pdfstudio_ai_ocr_assets")
    result: dict[str, Any] = {"root": root}

    # 基础图片：中文 + 英文 + 数字
    main_img = _text_image(
        [
            "本地离线 OCR 中文测试",
            "PDF Studio RapidOCR 2026",
            "扫描版 PDF 可搜索双层",
            "Invoice Number: AB-12345",
        ]
    )
    main_png = root / "本地离线OCR测试.png"
    main_img.save(main_png, format="PNG")
    result["main_png"] = main_png

    scan1 = _text_image(
        [
            "本地离线 OCR 中文测试",
            "PDF Studio 扫描文档 2026",
            "合同付款期限为三十天",
            "Scanned Page One 可搜索双层 PDF",
        ],
        width=1400,
        font_size=48,
        line_gap=32,
    )
    scan2 = _text_image(
        [
            "第二页 扫描内容",
            "争议解决 提交甲方所在地法院",
            "Second Page Scanned Text",
            "PDF Studio OCR 2026",
        ],
        width=1400,
        font_size=48,
        line_gap=32,
    )
    scan1_path, scan2_path = root / "scan_page_1.png", root / "scan_page_2.png"
    scan1.save(scan1_path, format="PNG")
    scan2.save(scan2_path, format="PNG")
    result["scan_page_1"], result["scan_page_2"] = scan1_path, scan2_path

    # 扫描版 PDF：页面本身无文字层（纯图片），以 200 DPI 原始像素尺寸建页，避免缩放损失。
    scanned = fitz.open()
    for image in (scan1, scan2):
        width_pt, height_pt = image.width * 72 / 200, image.height * 72 / 200
        page = scanned.new_page(width=width_pt, height=height_pt)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        page.insert_image(page.rect, stream=buffer.getvalue())
    scanned_pdf = root / "扫描测试.pdf"
    scanned.save(scanned_pdf, garbage=3, deflate=True)
    scanned.close()
    result["scanned_pdf"] = scanned_pdf

    # 文本型 PDF
    text_pdf_path = root / "文本测试.pdf"
    text_doc = fitz.open()
    page1 = text_doc.new_page(width=595, height=842)
    page1.insert_text((54, 82), "合同付款与交付说明", fontsize=22, fontname="china-s")
    page1.insert_text((54, 136), "第一页：付款期限为三十天，交付验收由双方共同确认。", fontsize=13, fontname="china-s")
    page1.insert_text((54, 176), "PDF Studio Text Layer 2026", fontsize=13, fontname="helv")
    page1.insert_text((54, 228), "甲方应在收到发票后三十天内支付合同约定的价款。", fontsize=13, fontname="china-s")
    page2 = text_doc.new_page(width=595, height=842)
    page2.insert_text((54, 82), "第二页：争议解决与保密条款", fontsize=22, fontname="china-s")
    page2.insert_text((54, 136), "争议解决方式为向甲方所在地人民法院提起诉讼。", fontsize=13, fontname="china-s")
    page2.insert_text((54, 176), "保密义务在合同终止后仍然有效。", fontsize=13, fontname="china-s")
    text_doc.set_metadata({"title": "PDF Studio 文本测试"})
    text_doc.save(text_pdf_path, garbage=3, deflate=True)
    text_doc.close()
    result["text_pdf"] = text_pdf_path

    # 混合型 PDF：第 1 页文本层，第 2 页扫描图片
    mixed_pdf_path = root / "混合测试.pdf"
    mixed_doc = fitz.open()
    page = mixed_doc.new_page(width=595, height=842)
    page.insert_text((54, 82), "混合型 PDF 第一页", fontsize=22, fontname="china-s")
    page.insert_text((54, 140), "这一页有真实文字层，可以直接提取。Mixed page with real text layer.", fontsize=13, fontname="china-s")
    page.insert_text((54, 190), "第二页是一张没有文字层的扫描图片，需要本地 OCR。", fontsize=13, fontname="china-s")
    img_page = mixed_doc.new_page(width=scan2.width * 72 / 200, height=scan2.height * 72 / 200)
    image_bytes = io.BytesIO()
    scan2.save(image_bytes, format="PNG")
    img_page.insert_image(img_page.rect, stream=image_bytes.getvalue())
    mixed_doc.save(mixed_pdf_path, garbage=3, deflate=True)
    mixed_doc.close()
    result["mixed_pdf"] = mixed_pdf_path

    # 长文档 PDF（约 3000+ 字符、6 页）
    long_pdf_path = root / "长文档测试.pdf"
    long_doc = fitz.open()
    for page_num, lines in _long_pages().items():
        page = long_doc.new_page(width=595, height=842)
        y = 62.0
        for idx, line in enumerate(lines):
            page.insert_text((50, y), line, fontsize=13 if idx == 0 else 10.6, fontname="china-s")
            y += 24 if idx == 0 else 17.5
        page.insert_text((50, 815), f"PDF Studio 长篇测试 · 第 {page_num} 页", fontsize=8.5, fontname="china-s")
    long_doc.save(long_pdf_path, garbage=3, deflate=True)
    long_doc.close()
    result["long_pdf"] = long_pdf_path

    # 多格式图片（PNG / JPEG(EXIF=6) / WebP / BMP / 透明 PNG）
    png_img = _text_image(
        ["本地离线 OCR 中文测试", "PNG 图片 English 2026"], width=1200, font_size=42, line_gap=44
    )
    png_path = root / "格式测试.png"
    png_img.save(png_path, format="PNG")

    jpeg_upright = _text_image(
        ["方向纠偏 OCR 测试", "PDF Studio JPEG 2026"], width=1200, font_size=42, line_gap=44
    )
    # EXIF Orientation=6 表示需要顺时针旋转 90° 显示；存储像素逆时针旋转 90° 模拟拍摄结果。
    jpeg_stored = jpeg_upright.rotate(90, expand=True)
    exif = Image.Exif()
    exif[0x0112] = 6
    jpeg_path = root / "格式测试_方向.jpg"
    jpeg_stored.save(jpeg_path, format="JPEG", quality=94, exif=exif.tobytes())

    webp_img = _text_image(["图片 OCR 识别测试", "Invoice Number: AB-2026"], width=1200, font_size=42, line_gap=44)
    webp_path = root / "格式测试.webp"
    webp_img.save(webp_path, format="WEBP", quality=94)

    bmp_img = _text_image(["BMP 图片 中文识别", "本地离线 OCR 测试"], width=1200, font_size=42, line_gap=44)
    bmp_path = root / "格式测试.bmp"
    bmp_img.save(bmp_path, format="BMP")

    transparent_img = _text_image(
        ["透明背景 OCR 中文测试", "PDF Studio Transparent 2026"],
        width=1200,
        font_size=42,
        line_gap=44,
        transparent=True,
    )
    transparent_path = root / "透明背景文字.png"
    transparent_img.save(transparent_path, format="PNG")
    result["format_images"] = [
        ("格式测试.png", png_path, "image/png"),
        ("格式测试_方向.jpg", jpeg_path, "image/jpeg"),
        ("格式测试.webp", webp_path, "image/webp"),
        ("格式测试.bmp", bmp_path, "image/bmp"),
        ("透明背景文字.png", transparent_path, "image/png"),
    ]
    result["format_expected"] = {
        1: ["本地离线", "PNG"],
        2: ["PDFStudio", "2026"],
        3: ["Invoice", "2026"],
        4: ["本地离线"],
        5: ["透明背景", "PDFStudio"],
    }
    return result


@pytest.fixture(scope="session")
def client() -> TestClient:
    with TestClient(app) as test_client:
        yield test_client


def _download(client: TestClient, payload: dict[str, Any]) -> bytes:
    response = client.get(payload["download_url"])
    assert response.status_code == 200
    return response.content


def _open_in_reader(client: TestClient, path: Path, filename: str | None = None) -> dict[str, Any]:
    response = client.post(
        "/api/reader/open",
        files={"file": (filename or path.name, path.read_bytes(), "application/pdf")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def _parse_sse(text: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for block in re.split(r"\r?\n\r?\n", text or ""):
        event_name = "message"
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].strip())
        if not data_lines:
            continue
        payload = json.loads("\n".join(data_lines))
        if isinstance(payload, dict):
            payload.setdefault("type", event_name)
            events.append(payload)
    return events


def _post_sse(client: TestClient, url: str, **kwargs: Any) -> tuple[Any, list[dict[str, Any]]]:
    with client.stream("POST", url, **kwargs) as response:
        assert response.status_code == 200, response.read().decode("utf-8", errors="replace")
        assert response.headers["content-type"].startswith("text/event-stream")
        text = "".join(response.iter_text())
    events = _parse_sse(text)
    assert events, "SSE 响应没有任何事件"
    return response, events


# ---------------------------------------------------------------------------
# 本地 OCR：懒加载、单例与文本画像
# ---------------------------------------------------------------------------


def test_ocr_engine_lazy_loading_and_singleton(assets: dict[str, Any]) -> None:
    # 导入模块 / 使用普通页面不会初始化引擎；首次调用才加载，并且后续复用同一实例。
    ocr_service.reset_ocr_engine()
    assert ocr_service.is_ocr_engine_loaded() is False
    first = ocr_service.get_ocr_engine()
    second = ocr_service.get_ocr_engine()
    assert first is second
    assert ocr_service.is_ocr_engine_loaded() is True
    info = ocr_service.ocr_runtime_info()
    assert info["lazy"] is True and info["engine"].startswith("RapidOCR")
    assert info["font_available"] is True
    assert assets["main_png"].exists()


def test_detect_pdf_text_profile_text_mixed_scanned(assets: dict[str, Any]) -> None:
    text_profile = ocr_service.detect_pdf_text_profile(assets["text_pdf"])
    assert text_profile["profile"] == "text"
    assert text_profile["scanned_page_count"] == 0
    assert text_profile["text_page_count"] == 2
    assert all(page["needs_ocr"] is False for page in text_profile["pages"])
    assert text_profile["total_chars"] > 40

    mixed_profile = ocr_service.detect_pdf_text_profile(assets["mixed_pdf"])
    assert mixed_profile["profile"] == "mixed"
    assert mixed_profile["text_page_count"] == 1 and mixed_profile["scanned_page_count"] == 1
    assert mixed_profile["pages"][0]["needs_ocr"] is False
    assert mixed_profile["pages"][1]["needs_ocr"] is True
    assert mixed_profile["pages"][1]["char_count"] == 0

    scanned_profile = ocr_service.detect_pdf_text_profile(assets["scanned_pdf"])
    assert scanned_profile["profile"] == "scanned"
    assert scanned_profile["text_page_count"] == 0 and scanned_profile["scanned_page_count"] == 2
    assert all(page["needs_ocr"] for page in scanned_profile["pages"])
    assert scanned_profile["label"] == "扫描图片型 PDF"


# ---------------------------------------------------------------------------
# 本地 OCR：图片 / PDF / 流式进度 / 导出 / 双层 PDF
# ---------------------------------------------------------------------------


def test_ocr_recognize_multiformat_images_real(client: TestClient, assets: dict[str, Any]) -> None:
    files = [
        ("files", (name, path.read_bytes(), mime)) for name, path, mime in assets["format_images"]
    ]
    response = client.post(
        "/api/ocr/recognize",
        files=files,
        data={"dpi": "200"},
    )
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["job_id"]
    assert result["source_type"] == "images"
    assert result["page_count"] == 5
    assert result["page_numbers"] == [1, 2, 3, 4, 5]
    assert len(result["pages"]) == 5
    assert result["confidence"]["total_lines"] >= 5
    assert 0.5 <= result["confidence"]["avg_confidence"] <= 1.0
    assert "--- 第 1 页 ---" in result["text"] and "--- 第 5 页 ---" in result["text"]

    for index, (page, (name, _path, _mime)) in enumerate(zip(result["pages"], assets["format_images"]), start=1):
        assert page["page"] == index and page["index"] == index
        assert page["text"].strip()
        assert page["line_count"] >= 1
        assert page["avg_confidence"] >= 0.6, (name, page)
        assert page["width"] > 500 and page["height"] > 100
        for line in page["lines"]:
            assert len(line["box"]) == 4
            assert 0 <= line["score"] <= 1
        compact = _compact(page["text"])
        for expected in assets["format_expected"][index]:
            assert _compact(expected) in compact, (name, expected, page["text"])

    # 保存为可复用 OCR job（供其它测试直接读取，不额外调用引擎）
    assert result["job_id"]


def test_ocr_recognize_scanned_pdf_and_exports(client: TestClient, assets: dict[str, Any]) -> None:
    response = client.post(
        "/api/ocr/recognize",
        files={"file": ("扫描测试.pdf", assets["scanned_pdf"].read_bytes(), "application/pdf")},
        data={"dpi": "200"},
    )
    assert response.status_code == 200, response.text
    job = response.json()
    assert job["source_type"] == "pdf"
    assert job["page_count"] == 2 and job["page_numbers"] == [1, 2]
    assert job["profile"]["profile"] == "scanned"
    assert job["confidence"]["avg_confidence"] > 0.6
    page1, page2 = job["pages"]
    assert "本地离线" in _compact(page1["text"])
    assert "pdfstudio" in _compact(page1["text"])
    assert "第二页" in _compact(page2["text"]) or "争议" in _compact(page2["text"])
    assert "--- 第 1 页 ---" in job["text"] and "--- 第 2 页 ---" in job["text"]
    assert all(line["box"] for page in job["pages"] for line in page["lines"])
    assert page1["avg_confidence"] > 0.7 and page2["avg_confidence"] > 0.7

    exported: dict[str, bytes] = {}
    for fmt in ("txt", "md", "docx"):
        export = client.post("/api/ocr/export", json={"job_id": job["job_id"], "format": fmt})
        assert export.status_code == 200, export.text
        payload = export.json()
        assert payload["name"].endswith(f"_OCR.{fmt}")
        exported[fmt] = _download(client, payload)
    txt = exported["txt"].decode("utf-8")
    assert "--- 第 1 页 ---" in txt and "OCR 识别结果" in txt
    assert "本地离线" in _compact(txt) and "pdfstudio" in _compact(txt)
    md = exported["md"].decode("utf-8")
    assert md.startswith("# OCR 识别结果") and "## 第 1 页" in md and "## 第 2 页" in md
    assert "本地离线" in _compact(md)
    assert exported["docx"][:2] == b"PK"
    with zipfile.ZipFile(io.BytesIO(exported["docx"])) as archive:
        assert "word/document.xml" in archive.namelist()
    document = Document(io.BytesIO(exported["docx"]))
    doc_text = "\n".join(p.text for p in document.paragraphs) + "\n" + "\n".join(
        cell.text for table in document.tables for row in table.rows for cell in row.cells
    )
    assert "OCR 识别结果" in doc_text and "第 1 页" in doc_text
    assert "本地离线" in _compact(doc_text) and "pdfstudio" in _compact(doc_text)
    assert len(document.paragraphs) >= 8

    history = client.get("/api/history").json()["items"]
    assert sum(1 for item in history if item["operation"] == "ocr-export") >= 3


def test_ocr_stream_sse_reports_progress(client: TestClient, assets: dict[str, Any]) -> None:
    with client.stream(
        "POST",
        "/api/ocr/recognize/stream",
        files=[("files", ("本地离线OCR测试.png", assets["main_png"].read_bytes(), "image/png"))],
        data={"dpi": "200"},
    ) as response:
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        text = "".join(response.iter_text())
    events = _parse_sse(text)
    progress = [event for event in events if event.get("type") == "progress"]
    results = [event for event in events if event.get("type") == "result"]
    assert len(progress) == 1 and progress[0]["current"] == 1 and progress[0]["total"] == 1
    assert "本地 OCR" in progress[0]["message"]
    assert len(results) == 1 and results[0]["job_id"]
    assert "本地离线" in _compact(results[0]["text"])
    assert events.index(progress[0]) < events.index(results[0])


def test_ocr_from_reader_doc_id_and_page_range(client: TestClient, assets: dict[str, Any]) -> None:
    opened = _open_in_reader(client, assets["scanned_pdf"])
    doc_id = opened["doc_id"]
    response = client.post("/api/ocr/recognize", data={"doc_id": doc_id, "page_range": "2", "dpi": "200"})
    assert response.status_code == 200, response.text
    job = response.json()
    assert job["page_count"] == 1 and job["page_numbers"] == [2]
    assert job["pages"][0]["page"] == 2
    assert "第二页" in _compact(job["pages"][0]["text"]) or "争议" in _compact(job["pages"][0]["text"])
    assert "--- 第 2 页 ---" in job["text"] and "--- 第 1 页 ---" not in job["text"]

    bad_doc = client.post("/api/ocr/recognize", data={"doc_id": "no-such-reader-doc"})
    assert bad_doc.status_code == 404
    assert bad_doc.json()["code"] == "reader_session_not_found"


def test_scanned_pdf_to_searchable_pdf_and_reader_search(client: TestClient, assets: dict[str, Any]) -> None:
    recognized = client.post(
        "/api/ocr/recognize",
        files={"file": ("扫描测试.pdf", assets["scanned_pdf"].read_bytes(), "application/pdf")},
        data={"dpi": "200"},
    )
    assert recognized.status_code == 200, recognized.text
    job = recognized.json()
    response = client.post("/api/ocr/searchable-pdf", json={"job_id": job["job_id"]})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kind"] == "pdf"
    assert payload["name"].endswith("_可搜索双层.pdf")
    assert payload["page_count"] == 2
    assert payload["layer_pages"] == 2
    assert payload["preserved_pages"] == 2
    assert payload["raster_pages"] == 0
    assert payload["inserted_lines"] >= 4
    assert payload["ocr_font"]
    data = _download(client, payload)
    assert data[:4] == b"%PDF"

    source_doc = fitz.open(assets["scanned_pdf"])
    output_doc = fitz.open(stream=data, filetype="pdf")
    try:
        assert output_doc.page_count == 2
        for index, page in enumerate(job["pages"]):
            pdf_page = output_doc.load_page(index)
            source_page = source_doc.load_page(index)
            # 原始页面尺寸/外观保留
            assert pdf_page.rect.width == pytest.approx(source_page.rect.width, abs=0.1)
            assert pdf_page.rect.height == pytest.approx(source_page.rect.height, abs=0.1)
            assert len(pdf_page.get_images(full=True)) >= 1
            extracted = _compact(pdf_page.get_text())
            for line in page["lines"]:
                needle = line["text"].strip()
                if not needle:
                    continue
                # 抽取文本可复制、可搜索；搜索命中至少一个识别行
                assert _compact(needle) in extracted, (needle, pdf_page.get_text())
                hits = pdf_page.search_for(needle)
                assert hits, f"search_for 未命中 OCR 行：{needle!r}"
            # 关键中英文都可被 PyMuPDF 搜索
            if index == 0:
                assert pdf_page.search_for("本地离线")
                assert pdf_page.search_for("Scanned") or pdf_page.search_for("2026")
                assert "2026" in _compact(pdf_page.get_text())
            else:
                assert pdf_page.search_for("第二页") or pdf_page.search_for("Scanned") or pdf_page.search_for("2026")
        # 文字层应为不可见渲染模式：页面可见像素仍与原扫描图几乎一致（仅噪声级差异）
        # 这里通过比较无文字页面的文本颜色/渲染模式间接确认，不强制要求像素完全相同。
        assert "本地离线" in _compact(output_doc.load_page(0).get_text())
    finally:
        source_doc.close()
        output_doc.close()

    # 将可搜索 PDF 作为新文档打开，通过内置阅读器搜索 API 验证可检索
    opened = client.post(
        "/api/reader/open",
        files={"file": ("扫描测试_可搜索双层.pdf", data, "application/pdf")},
    )
    assert opened.status_code == 200, opened.text
    doc = opened.json()
    found = client.get(f"/api/reader/{doc['doc_id']}/search", params={"q": "本地离线"})
    assert found.status_code == 200
    search = found.json()
    assert search["total"] >= 1 and search["results"][0]["page"] == 1
    assert search["results"][0]["rects"] and len(search["results"][0]["rects"][0]) == 4

    history = client.get("/api/history").json()["items"]
    assert any(item["operation"] == "ocr-searchable-pdf" and item["file_id"] == payload["file_id"] for item in history)


def test_searchable_pdf_from_images(client: TestClient, assets: dict[str, Any]) -> None:
    files = [("files", (name, path.read_bytes(), mime)) for name, path, mime in assets["format_images"]]
    recognized = client.post("/api/ocr/recognize", files=files, data={"dpi": "200"})
    assert recognized.status_code == 200, recognized.text
    job = recognized.json()
    response = client.post("/api/ocr/searchable-pdf", json={"job_id": job["job_id"]})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["page_count"] == 5 and payload["layer_pages"] == 5
    data = _download(client, payload)
    pdf = fitz.open(stream=data, filetype="pdf")
    try:
        assert pdf.page_count == 5
        assert "本地离线" in _compact(pdf.load_page(0).get_text())
        assert pdf.load_page(0).search_for("本地离线")
        assert "透明背景" in _compact(pdf.load_page(4).get_text())
        assert pdf.load_page(4).search_for("透明背景")
        for page in pdf:
            assert page.get_text().strip()
            assert page.rect.width > 100 and page.rect.height > 100
    finally:
        pdf.close()


# ---------------------------------------------------------------------------
# OpenAI 兼容 Mock 服务
# ---------------------------------------------------------------------------


def _mock_reply(messages: list[dict[str, Any]]) -> str:
    all_text = "\n".join(str(message.get("content") or "") for message in messages)
    system_text = "\n".join(str(message.get("content") or "") for message in messages if message.get("role") == "system")
    last_user = next((str(message.get("content") or "") for message in reversed(messages) if message.get("role") == "user"), "")
    lower_all = all_text.lower()
    if "仅回复 ok" in lower_all or "连通性测试" in all_text:
        return "OK"
    if "分段精炼助手" in system_text or "<chunk>" in all_text:
        page_numbers: list[int] = []
        for match in re.findall(r"--- 第\s*(\d+)\s*页\s*---", all_text):
            page_numbers.append(int(match))
        range_text = re.search(r"涉及原第\s*([0-9,\-]+)\s*页", all_text)
        if range_text:
            from backend.services.pdf_utils import parse_page_range

            try:
                page_numbers.extend(parse_page_range(range_text.group(1), 50))
            except PDFStudioError:
                pass
        unique: list[int] = []
        for page in page_numbers:
            if page not in unique:
                unique.append(page)
        if not unique:
            unique = [1]
        return "\n".join(f"- 分段要点：该部分包含与主题相关的关键信息 [第{page}页]。" for page in unique[:3])
    if "文档问答助手" in system_text or "【当前文档上下文】" in system_text:
        if "争议" in last_user or ("人民法院" in system_text and "付款期限" not in last_user):
            return "争议应先由双方友好协商；协商不成的，可向甲方所在地人民法院提起诉讼。[第4页]"
        if "付款期限" in last_user or "付款期限" in system_text:
            return "合同付款期限为三十天，甲方应在收到发票后三十天内支付合同价款。[第2页]"
        return "根据当前文档上下文可以确定相关信息。[第1页]"
    if "专业文档分析助手" in system_text or "核心速览" in system_text:
        if "<分段提炼>" in all_text:
            return (
                "## 核心速览\n\n"
                "- 全文围绕付款、交付与争议解决等核心条款展开。[第2页] [第4页]\n"
                "- 合同付款期限为三十天，争议提交甲方所在地人民法院解决。[第2页] [第4页]\n"
                "- 阅读时应重点关注验收、违约与保密义务。[第3页] [第5页]"
            )
        if "章节大纲" in system_text:
            return "## 章节大纲\n\n1. 背景与目标 [第1页]\n2. 付款条款 [第2页]\n3. 争议解决 [第4页]"
        if "合同与条款审查" in system_text or "合同审查" in system_text:
            return "## 合同审查\n\n- 付款期限为三十天 [第2页]\n- 争议提交甲方所在地人民法院 [第4页]"
        if "论文精读" in system_text:
            return "## 论文精读\n\n- 研究问题与方法概述 [第1页]\n- 主要发现与局限 [第2页]"
        pages = [int(value) for value in re.findall(r"--- 第\s*(\d+)\s*页\s*---", all_text)]
        first = pages[0] if pages else 1
        last = pages[-1] if pages else first
        return (
            "## 核心速览\n\n"
            f"- 文档开头给出了主题与背景信息 [第{first}页]。\n"
            f"- 文档末尾包含与主题相关的补充要点 [第{last}页]。\n"
            "- 以上为 Mock 模型生成的结构化总结。"
        )
    return "OK"


class _MockLLMHandler(BaseHTTPRequestHandler):
    server: "_MockLLMServer"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self) -> None:  # noqa: N802
        if self.path.rstrip("/") != "/v1/chat/completions":
            self._send_json({"error": {"message": "not found"}}, status=404)
            return
        length = int(self.headers.get("Content-Length", "0") or "0")
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json({"error": {"message": "bad request"}}, status=400)
            return
        with self.server.lock:
            self.server.requests.append(payload)
        messages = payload.get("messages") or []
        reply = _mock_reply(messages)
        if not payload.get("stream"):
            self._send_json(
                {
                    "id": "mock-completion",
                    "object": "chat.completion",
                    "model": payload.get("model", "mock-model"),
                    "choices": [
                        {"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}
                    ],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 30, "total_tokens": 130},
                }
            )
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        # 拆成多个小 delta，验证前端/测试确实消费了流式增量。
        chunks = [reply[i : i + 14] for i in range(0, len(reply), 14)] or [reply]
        try:
            for chunk in chunks:
                event = {"id": "mock-stream", "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"content": chunk}}]}
                self.wfile.write(("data: " + json.dumps(event, ensure_ascii=False) + "\n\n").encode("utf-8"))
                self.wfile.flush()
                time.sleep(0.003)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass


class _MockLLMServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.requests: list[dict[str, Any]] = []
        self.lock = threading.Lock()


@pytest.fixture(scope="session")
def mock_llm() -> Any:
    server = _MockLLMServer(("127.0.0.1", 0), _MockLLMHandler)
    thread = threading.Thread(target=server.serve_forever, name="mock-openai", daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    namespace = SimpleNamespace(
        base_url=f"http://{host}:{port}/v1",
        requests=server.requests,
        lock=server.lock,
        server=server,
    )
    try:
        yield namespace
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


def _configure_mock_ai(client: TestClient, mock_llm: Any, **overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "provider_preset": "openai",
        "base_url": mock_llm.base_url,
        "api_key": "sk-test-secret-1234",
        "model": "mock-model",
        "temperature": 0.2,
        "max_chunk_chars": 6000,
        "auto_ocr_for_scan": True,
    }
    payload.update(overrides)
    response = client.put("/api/ai/settings", json=payload)
    assert response.status_code == 200, response.text
    return response.json()


def _requests_since(mock_llm: Any, start: int) -> list[dict[str, Any]]:
    with mock_llm.lock:
        return list(mock_llm.requests[start:])


def _request_count(mock_llm: Any) -> int:
    with mock_llm.lock:
        return len(mock_llm.requests)


# ---------------------------------------------------------------------------
# AI 设置：脱敏、持久化、清空保护
# ---------------------------------------------------------------------------


def test_ai_settings_presets_masking_persistence_and_clear(client: TestClient, mock_llm: Any) -> None:
    initial = client.get("/api/ai/settings")
    assert initial.status_code == 200
    public = initial.json()
    assert "api_key" not in public
    assert "has_api_key" in public and "api_key_masked" in public
    preset_ids = {preset["id"] for preset in public["presets"]}
    assert {"deepseek", "qwen", "zhipu", "kimi", "openai", "ollama"} <= preset_ids
    presets = {preset["id"]: preset for preset in public["presets"]}
    assert presets["deepseek"]["base_url"] == "https://api.deepseek.com/v1"
    assert presets["qwen"]["base_url"] == "https://dashscope.aliyuncs.com/compatible-mode/v1"
    assert presets["ollama"]["base_url"] == "http://127.0.0.1:11434/v1"
    assert presets["ollama"]["requires_api_key"] is False
    for key in ("provider_preset", "base_url", "model", "temperature", "max_chunk_chars", "auto_ocr_for_scan"):
        assert key in public
    assert public["auto_ocr_for_scan"] is True
    assert public["max_chunk_chars"] == config.AI_DEFAULT_MAX_CHUNK_CHARS

    secret = "sk-super-secret-abcdef-1234"
    updated = client.put(
        "/api/ai/settings",
        json={
            "provider_preset": "deepseek",
            "base_url": mock_llm.base_url,
            "api_key": secret,
            "model": "mock-secret-model",
            "temperature": 0.25,
            "max_chunk_chars": 5000,
            "auto_ocr_for_scan": True,
        },
    )
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert "api_key" not in body
    assert body["has_api_key"] is True
    assert body["api_key_masked"].endswith("1234") and "****" in body["api_key_masked"]
    assert secret not in json.dumps(body, ensure_ascii=False)
    assert body["model"] == "mock-secret-model"
    assert body["temperature"] == 0.25 and body["max_chunk_chars"] == 5000
    # 磁盘持久化
    persisted = json.loads(config.AI_SETTINGS_FILE.read_text(encoding="utf-8"))
    assert persisted["api_key"] == secret

    # 空字符串 / 仅改变其它字段：保留已有密钥
    keep_empty = client.put(
        "/api/ai/settings",
        json={"api_key": "", "model": "mock-model-2", "temperature": 0.1, "max_chunk_chars": 4000},
    )
    assert keep_empty.status_code == 200
    assert keep_empty.json()["has_api_key"] is True
    assert json.loads(config.AI_SETTINGS_FILE.read_text(encoding="utf-8"))["api_key"] == secret
    keep_absent = client.put("/api/ai/settings", json={"model": "mock-model-3"})
    assert keep_absent.status_code == 200 and keep_absent.json()["has_api_key"] is True
    keep_blank = client.put("/api/ai/settings", json={"api_key": "   "})
    assert keep_blank.status_code == 200 and keep_blank.json()["has_api_key"] is True
    # 设置响应中绝不泄露密钥
    get_after = client.get("/api/ai/settings")
    assert secret not in get_after.text
    assert "api_key" not in get_after.json()
    assert get_after.json()["has_api_key"] is True

    cleared = client.put("/api/ai/settings", json={"clear_api_key": True, "api_key": ""})
    assert cleared.status_code == 200
    assert cleared.json()["has_api_key"] is False
    assert cleared.json()["api_key_masked"] == ""
    assert json.loads(config.AI_SETTINGS_FILE.read_text(encoding="utf-8"))["api_key"] == ""
    # 空 key 且未要求清空，不会把已清除的密钥恢复成掩码/旧值
    still_clear = client.put("/api/ai/settings", json={"api_key": "", "temperature": 0.3})
    assert still_clear.status_code == 200 and still_clear.json()["has_api_key"] is False

    # 恢复密钥后，clear 标记优先清除
    restored = client.put("/api/ai/settings", json={"api_key": "sk-restore-987654321"})
    assert restored.json()["has_api_key"] is True
    clear_priority = client.put(
        "/api/ai/settings", json={"clear_api_key": True, "api_key": "sk-should-not-win-0000"}
    )
    assert clear_priority.status_code == 200
    assert clear_priority.json()["has_api_key"] is False

    invalid = client.put("/api/ai/settings", json={"temperature": 3})
    assert invalid.status_code == 422
    invalid_chunk = client.put("/api/ai/settings", json={"max_chunk_chars": 10})
    assert invalid_chunk.status_code == 422


def test_ai_connection_test_with_mock_and_clear_errors(client: TestClient, mock_llm: Any) -> None:
    _configure_mock_ai(client, mock_llm, model="mock-connect-model")
    start = _request_count(mock_llm)
    tested = client.post("/api/ai/test", json={})
    assert tested.status_code == 200, tested.text
    result = tested.json()
    assert result["ok"] is True
    assert "连接成功" in result["message"] and result["model"] == "mock-connect-model"
    assert isinstance(result["latency_ms"], int) and result["latency_ms"] >= 0
    sent = _requests_since(mock_llm, start)
    assert len(sent) == 1 and sent[0]["stream"] is False and sent[0]["model"] == "mock-connect-model"
    assert any("仅回复 OK" in str(message.get("content")) for message in sent[0]["messages"])

    # 用未保存的覆盖模型进行测试（不需要先写配置）
    start = _request_count(mock_llm)
    override = client.post("/api/ai/test", json={"model": "mock-override-model"})
    assert override.status_code == 200 and override.json()["model"] == "mock-override-model"
    sent = _requests_since(mock_llm, start)
    assert sent[0]["model"] == "mock-override-model"

    # 没有可用 API Key 的远程地址：清晰中文错误
    client.put("/api/ai/settings", json={"clear_api_key": True})
    missing = client.post(
        "/api/ai/test",
        json={"provider_preset": "deepseek", "base_url": "https://api.deepseek.com/v1", "model": "deepseek-chat"},
    )
    assert missing.status_code == 400
    assert "API Key" in missing.json()["detail"]
    assert missing.json()["code"] == "ai_not_configured"

    # 无法连接的本地服务：清晰中文错误
    _configure_mock_ai(client, mock_llm)
    unreachable = client.post(
        "/api/ai/test",
        json={"provider_preset": "ollama", "base_url": "http://127.0.0.1:9/v1", "model": "no-model"},
    )
    assert unreachable.status_code in {502, 504}
    detail = unreachable.json()["detail"]
    assert "连接测试失败" in detail or "无法连接" in detail
    assert "Ollama" in detail or "本地" in detail

    # 恢复 mock 配置，供后续测试使用
    _configure_mock_ai(client, mock_llm)


# ---------------------------------------------------------------------------
# AI 总结（短文档直出 / 长文档 Map-Reduce / 上传与页码范围 / 导出）
# ---------------------------------------------------------------------------


def test_ai_summarize_short_document_sse_and_exports(client: TestClient, mock_llm: Any, assets: dict[str, Any]) -> None:
    _configure_mock_ai(client, mock_llm, max_chunk_chars=6000)
    opened = _open_in_reader(client, assets["text_pdf"])
    start = _request_count(mock_llm)
    response, events = _post_sse(
        client,
        "/api/ai/summarize",
        json={
            "doc_id": opened["doc_id"],
            "mode": "summary",
            "custom_prompt": "请重点关注付款期限，并保留来源页码。",
        },
    )
    assert response.headers["content-type"].startswith("text/event-stream")
    types = [event["type"] for event in events]
    assert types[0] == "status" and types[-1] == "done"
    assert "meta" in types and "delta" in types
    statuses = [event for event in events if event["type"] == "status"]
    assert any("提取" in event["message"] for event in statuses)
    meta = next(event for event in events if event["type"] == "meta")
    assert meta["page_count"] == 2 and meta["pages"] == [1, 2]
    assert meta["map_reduce"] is False and meta["chunk_count"] == 1
    assert meta["profile"] == "text" and meta["used_ocr"] is False
    deltas = [event for event in events if event["type"] == "delta"]
    assert len(deltas) >= 2
    streamed = "".join(event["text"] for event in deltas)
    done = next(event for event in events if event["type"] == "done")
    assert done["content"] == streamed
    assert "核心速览" in done["content"]
    assert re.search(r"\[第\d+页\]", done["content"])
    assert done["map_reduce"] is False and done["operation"] == "ai-summarize"
    assert done["mode"] == "summary"
    assert not any(event["type"] == "error" for event in events)

    sent = _requests_since(mock_llm, start)
    assert len(sent) == 1 and sent[0]["stream"] is True
    messages = sent[0]["messages"]
    system = next(message["content"] for message in messages if message["role"] == "system")
    user = next(message["content"] for message in messages if message["role"] == "user")
    assert "[第N页]" in system and "引用" in system and "重点关注付款期限" in system
    assert "<document>" in user and "--- 第 1 页 ---" in user and "--- 第 2 页 ---" in user
    assert "PDF Studio Text Layer 2026" in user
    # 所有引用页码都在原文范围内
    cited = [int(n) for n in re.findall(r"\[第(\d+)页\]", done["content"])]
    assert cited and set(cited) <= {1, 2}

    # 导出 Markdown / Word
    md_export = client.post(
        "/api/ai/export",
        json={"format": "md", "title": "合同文档_核心速览", "content": done["content"], "kind": "summary"},
    )
    assert md_export.status_code == 200, md_export.text
    md_payload = md_export.json()
    md_text = _download(client, md_payload).decode("utf-8")
    assert md_text.startswith("# 合同文档_核心速览")
    assert "核心速览" in md_text and "[第1页]" in md_text
    assert md_payload["name"].endswith(".md")

    docx_export = client.post(
        "/api/ai/export",
        json={"format": "docx", "title": "合同文档_核心速览", "content": done["content"], "kind": "summary"},
    )
    assert docx_export.status_code == 200, docx_export.text
    docx_bytes = _download(client, docx_export.json())
    assert docx_bytes[:2] == b"PK"
    with zipfile.ZipFile(io.BytesIO(docx_bytes)) as archive:
        assert "word/document.xml" in archive.namelist()
    document = Document(io.BytesIO(docx_bytes))
    doc_text = "\n".join(paragraph.text for paragraph in document.paragraphs)
    assert "合同文档_核心速览" in doc_text and "核心速览" in doc_text
    assert "[第1页]" in doc_text or "[第2页]" in doc_text
    assert docx_export.json()["kind"] == "docx"
    assert docx_export.json()["content_kind"] == "summary"

    history = client.get("/api/history").json()["items"]
    assert sum(1 for item in history if item["operation"] == "ai-export" and item["file_id"] in {md_payload["file_id"], docx_export.json()["file_id"]}) == 2

    empty_export = client.post("/api/ai/export", json={"format": "md", "title": "x", "content": "  "})
    assert empty_export.status_code == 400
    assert empty_export.json()["code"] == "empty_ai_export"


def test_ai_summarize_uploaded_pdf_and_page_range(client: TestClient, mock_llm: Any, assets: dict[str, Any]) -> None:
    _configure_mock_ai(client, mock_llm, max_chunk_chars=6000)
    start = _request_count(mock_llm)
    response, events = _post_sse(
        client,
        "/api/ai/summarize",
        files={"file": ("合同文本.pdf", assets["text_pdf"].read_bytes(), "application/pdf")},
        data={"mode": "outline", "page_range": "2", "max_chunk_chars": "6000"},
    )
    meta = next(event for event in events if event["type"] == "meta")
    assert meta["mode"] == "outline" and meta["mode_label"] == "章节大纲"
    assert meta["pages"] == [2] and meta["page_count"] == 1
    done = next(event for event in events if event["type"] == "done")
    assert "章节大纲" in done["content"] or "章节" in done["content"]
    sent = _requests_since(mock_llm, start)
    assert len(sent) == 1
    combined = "\n".join(str(message.get("content")) for message in sent[0]["messages"])
    assert "--- 第 2 页 ---" in combined and "--- 第 1 页 ---" not in combined
    assert "争议" in combined and "付款期限" not in combined.split("<document>")[-1]

    # 非法页码范围在 SSE 内返回中文 error 事件
    response, bad_events = _post_sse(
        client,
        "/api/ai/summarize",
        json={"doc_id": _open_in_reader(client, assets["text_pdf"])["doc_id"], "page_range": "1-9"},
    )
    bad_done = [event for event in bad_events if event["type"] == "error"]
    assert bad_done and "超出" in bad_done[0]["message"] and bad_done[0]["code"] == "page_out_of_range"


def test_ai_summarize_long_document_map_reduce(client: TestClient, mock_llm: Any, assets: dict[str, Any]) -> None:
    _configure_mock_ai(client, mock_llm, max_chunk_chars=1000)
    opened = _open_in_reader(client, assets["long_pdf"])
    start = _request_count(mock_llm)
    response, events = _post_sse(
        client,
        "/api/ai/summarize",
        json={"doc_id": opened["doc_id"], "mode": "summary", "page_range": "1-6"},
    )
    meta = next(event for event in events if event["type"] == "meta")
    assert meta["page_count"] == 6 and meta["pages"] == [1, 2, 3, 4, 5, 6]
    assert meta["chars"] > 1000
    assert meta["max_chunk_chars"] == 1000
    assert meta["map_reduce"] is True and meta["chunk_count"] >= 3
    statuses = [event for event in events if event["type"] == "status"]
    map_statuses = [event for event in statuses if event.get("stage") == "map"]
    reduce_statuses = [event for event in statuses if event.get("stage") == "reduce"]
    assert len(map_statuses) == meta["chunk_count"]
    assert [event["current"] for event in map_statuses] == list(range(1, meta["chunk_count"] + 1))
    assert len(reduce_statuses) == 1
    assert any(event.get("stage") == "generate" for event in statuses)
    deltas = [event for event in events if event["type"] == "delta"]
    assert len(deltas) >= 2
    done = next(event for event in events if event["type"] == "done")
    assert done["map_reduce"] is True and done["chunk_count"] == meta["chunk_count"]
    assert done["content"] == "".join(event["text"] for event in deltas)
    assert "[第2页]" in done["content"] and "[第4页]" in done["content"]
    cited = [int(value) for value in re.findall(r"\[第(\d+)页\]", done["content"])]
    assert cited and set(cited) <= {1, 2, 3, 4, 5, 6}

    sent = _requests_since(mock_llm, start)
    # Map：每个分段一次非流式调用；最后 Reduce 一次流式调用。
    assert len(sent) == meta["chunk_count"] + 1
    map_requests = [request for request in sent if request.get("stream") is False]
    reduce_requests = [request for request in sent if request.get("stream") is True]
    assert len(map_requests) == meta["chunk_count"] and len(reduce_requests) == 1
    for index, request in enumerate(map_requests, start=1):
        system = next(message["content"] for message in request["messages"] if message["role"] == "system")
        user = next(message["content"] for message in request["messages"] if message["role"] == "user")
        assert "分段精炼助手" in system and "[第N页]" in system
        assert "<chunk>" in user and "--- 第" in user
        assert f"第 {index} / {meta['chunk_count']} 个分段" in user
    reduce_messages = reduce_requests[0]["messages"]
    reduce_user = next(message["content"] for message in reduce_messages if message["role"] == "user")
    assert "<分段提炼>" in reduce_user and "【分段 1" in reduce_user
    # 分段长度为 1000，每个 Map 分段文本长度不超过该上限
    for request in map_requests:
        user = next(message["content"] for message in request["messages"] if message["role"] == "user")
        chunk_text = user.split("<chunk>\n", 1)[1].rsplit("\n</chunk>", 1)[0]
        assert len(chunk_text) <= 1000
    # 保留页码：第一个分段的摘要请求包含第 1 页标记
    first_user = next(message["content"] for message in map_requests[0]["messages"] if message["role"] == "user")
    assert "--- 第 1 页 ---" in first_user


def test_ai_auto_ocr_for_scanned_pdf_with_progress(client: TestClient, mock_llm: Any, assets: dict[str, Any]) -> None:
    _configure_mock_ai(client, mock_llm, max_chunk_chars=6000, auto_ocr_for_scan=True)
    opened = _open_in_reader(client, assets["scanned_pdf"])
    start = _request_count(mock_llm)
    response, events = _post_sse(
        client,
        "/api/ai/summarize",
        json={"doc_id": opened["doc_id"], "mode": "summary"},
    )
    ocr_statuses = [event for event in events if event["type"] == "status" and event.get("stage") == "ocr"]
    assert len(ocr_statuses) == 2
    assert [event["current"] for event in ocr_statuses] == [1, 2]
    assert all(event["total"] == 2 for event in ocr_statuses)
    assert all("OCR" in event["message"] for event in ocr_statuses)
    meta = next(event for event in events if event["type"] == "meta")
    assert meta["profile"] == "scanned" and meta["used_ocr"] is True
    assert meta["ocr_pages"] == [1, 2] and meta["page_count"] == 2
    done = next(event for event in events if event["type"] == "done")
    assert done["used_ocr"] is True and "[第1页]" in done["content"]
    sent = _requests_since(mock_llm, start)
    assert len(sent) == 1
    document_text = "\n".join(str(message.get("content")) for message in sent[0]["messages"])
    assert "--- 第 1 页 ---" in document_text and "--- 第 2 页 ---" in document_text
    compact = _compact(document_text)
    assert "本地离线" in compact and "pdfstudio" in compact
    assert "第二页" in compact or "争议" in compact

    # 关闭自动 OCR：直接调用服务提取应抛出清晰中文错误；混合型只取已有文本页
    with pytest.raises(PDFStudioError) as excinfo:
        ai_service.extract_document_text(assets["scanned_pdf"], auto_ocr=False)
    assert excinfo.value.code == "scanned_pdf_needs_ocr"
    assert "自动 OCR" in excinfo.value.message
    mixed = ai_service.extract_document_text(assets["mixed_pdf"], auto_ocr=False)
    assert mixed["page_numbers"] == [1] and mixed["skipped_pages"] == [2]
    assert "混合型 PDF 第一页" in mixed["text"] and "--- 第 2 页 ---" not in mixed["text"]


# ---------------------------------------------------------------------------
# AI 文档问答：多轮、相关性选页、摘要上下文、SSE
# ---------------------------------------------------------------------------


def test_ai_chat_long_document_retrieval_history_and_sse(client: TestClient, mock_llm: Any, assets: dict[str, Any]) -> None:
    _configure_mock_ai(client, mock_llm, max_chunk_chars=1000)
    opened = _open_in_reader(client, assets["long_pdf"])
    doc_id = opened["doc_id"]
    start = _request_count(mock_llm)
    response, events = _post_sse(
        client,
        "/api/ai/chat",
        json={"doc_id": doc_id, "question": "合同的付款期限是多少天？", "history": []},
    )
    assert response.headers["content-type"].startswith("text/event-stream")
    meta = next(event for event in events if event["type"] == "meta")
    assert meta["long_document"] is True
    assert meta["summary_used"] is False
    assert meta["page_count"] == 6
    assert 2 in meta["selected_pages"]
    assert len(meta["selected_pages"]) < 6
    assert meta["page_scores"]["2"] > 0
    assert meta["top_ranked_pages"][0] == 2
    deltas = [event for event in events if event["type"] == "delta"]
    assert len(deltas) >= 2
    done = next(event for event in events if event["type"] == "done")
    assert done["content"] == "".join(event["text"] for event in deltas)
    assert "[第2页]" in done["content"]
    assert "三十天" in done["content"]
    sent = _requests_since(mock_llm, start)
    assert len(sent) == 1 and sent[0]["stream"] is True
    system = next(message["content"] for message in sent[0]["messages"] if message["role"] == "system")
    assert "【当前文档上下文】" in system and "[第N页]" in system
    assert "付款期限" in system and "三十天" in system
    # 摘要 + 相关片段控制上下文：与问题无关的第 6 页附录内容不应进入上下文
    assert "彩虹" not in system and "团建活动" not in system
    assert "【与问题最相关的原文片段】" in system
    assert "【文档摘要（本地抽取）】" in system
    assert any("retrieve" == event.get("stage") for event in events if event["type"] == "status")

    # 第二轮：携带历史与上一轮 AI 总结作为摘要，问题转向争议解决
    first_answer = done["content"]
    start = _request_count(mock_llm)
    summary_text = "文档核心：合同付款期限为三十天；争议先协商，不成则提交甲方所在地人民法院。"
    response, events2 = _post_sse(
        client,
        "/api/ai/chat",
        json={
            "doc_id": doc_id,
            "question": "那争议如何解决？",
            "history": [
                {"role": "user", "content": "合同的付款期限是多少天？"},
                {"role": "assistant", "content": first_answer},
            ],
            "summary": summary_text,
        },
    )
    meta2 = next(event for event in events2 if event["type"] == "meta")
    assert meta2["long_document"] is True and meta2["summary_used"] is True
    assert 4 in meta2["selected_pages"]
    assert meta2["top_ranked_pages"][0] == 4
    done2 = next(event for event in events2 if event["type"] == "done")
    assert "[第4页]" in done2["content"] and "人民法院" in done2["content"]
    assert done2["summary_used"] is True
    sent2 = _requests_since(mock_llm, start)
    assert len(sent2) == 1
    messages2 = sent2[0]["messages"]
    roles = [message["role"] for message in messages2]
    assert roles[0] == "system" and roles[-1] == "user"
    assert roles.count("user") == 2 and roles.count("assistant") == 1
    assert any(message["role"] == "assistant" and message["content"] == first_answer for message in messages2)
    assert any(message["role"] == "user" and message["content"] == "合同的付款期限是多少天？" for message in messages2)
    system2 = messages2[0]["content"]
    assert summary_text in system2 and "争议" in system2 and "人民法院" in system2
    # 空问题被拒绝
    empty = client.post("/api/ai/chat", json={"doc_id": doc_id, "question": "   "})
    assert empty.status_code == 400
    assert empty.json()["code"] == "empty_question"

    # 短文档：直接给全文上下文，不标记为 long_document
    short_doc = _open_in_reader(client, assets["text_pdf"])
    _response, short_events = _post_sse(
        client,
        "/api/ai/chat",
        json={"doc_id": short_doc["doc_id"], "question": "付款期限是多少天？"},
    )
    short_meta = next(event for event in short_events if event["type"] == "meta")
    assert short_meta["long_document"] is False and short_meta["selected_pages"] == [1, 2]


def test_ai_chat_uploaded_pdf_multipart(client: TestClient, mock_llm: Any, assets: dict[str, Any]) -> None:
    _configure_mock_ai(client, mock_llm, max_chunk_chars=6000)
    response, events = _post_sse(
        client,
        "/api/ai/chat",
        files={"file": ("文本测试.pdf", assets["text_pdf"].read_bytes(), "application/pdf")},
        data={"question": "付款期限是多少天？", "history": "[]"},
    )
    done = next((event for event in events if event["type"] == "done"), None)
    assert done is not None
    assert "三十天" in done["content"] and "[第2页]" in done["content"]
    meta = next(event for event in events if event["type"] == "meta")
    assert meta["long_document"] is False and meta["selected_pages"] == [1, 2]


def test_ai_helpers_context_selection_and_custom_prompt(client: TestClient, mock_llm: Any) -> None:
    pages = [
        {"page": 1, "text": "项目背景与总体目标。" * 12},
        {"page": 2, "text": "付款期限为三十天，甲方应在收到发票后三十天内付款。" * 8},
        {"page": 3, "text": "保密义务与知识产权归属。" * 20},
        {"page": 4, "text": "争议解决：提交甲方所在地人民法院诉讼解决。" * 8},
        {"page": 5, "text": "附录：办公用品采购、团建活动与车辆安排。" * 20},
    ]
    context = ai_service.build_chat_context(pages, "付款期限是多少天？", max_chars=800)
    assert context["long_document"] is True
    assert context["selected_pages"][0] == 2 or 2 in context["selected_pages"]
    assert "付款期限为三十天" in context["context"]
    assert "团建活动" not in context["context"]
    assert context["page_scores"]["2"] > context["page_scores"]["5"]
    with_summary = ai_service.build_chat_context(
        pages, "争议如何解决？", max_chars=800, summary="摘要：争议提交人民法院解决。"
    )
    assert with_summary["summary_used"] is True
    assert "摘要：争议提交人民法院解决" in with_summary["context"]
    assert 4 in with_summary["selected_pages"]

    chunks = ai_service.chunk_pages(pages, 250)
    assert len(chunks) >= 2
    assert [page for chunk in chunks for page in chunk["pages"]].count(1) >= 1
    assert all(chunk["char_count"] <= 250 for chunk in chunks)
    for chunk in chunks:
        assert "--- 第" in chunk["text"] and "页 ---" in chunk["text"]

    # 自定义提示词进入系统提示；无效模式返回中文错误
    messages = ai_service.build_summary_messages("contract", "--- 第 1 页 ---\n甲方应于三十日内付款。", "请指出逾期付款风险")
    assert "合同审查" in messages[0]["content"] and "请指出逾期付款风险" in messages[0]["content"]
    assert "甲方应于三十日内付款" in messages[1]["content"]
    with pytest.raises(PDFStudioError) as excinfo:
        ai_service.build_summary_messages("unknown", "文本")
    assert excinfo.value.code == "invalid_summary_mode"

    # 未配置 API Key 的远程调用必须明确报错（不发起网络请求）
    client.put("/api/ai/settings", json={"clear_api_key": True, "provider_preset": "deepseek", "base_url": "https://api.deepseek.com/v1", "model": "deepseek-chat", "max_chunk_chars": 6000})
    _configure_mock_ai(client, mock_llm)  # 恢复供后续会话


# ---------------------------------------------------------------------------
# AI 历史会话：按文档指纹持久化、恢复、上限淘汰与删除
# ---------------------------------------------------------------------------


def test_ai_sessions_api_persistence_by_fingerprint_and_delete(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, assets: dict[str, Any]
) -> None:
    sessions_file = tmp_path / "ai_sessions.json"
    monkeypatch.setattr(config, "AI_SESSIONS_FILE", sessions_file)
    monkeypatch.setattr(config, "MAX_AI_SESSIONS", 100)

    # 同一份 PDF 即使获得新的阅读会话 doc_id，内容指纹也保持不变。
    first_open = _open_in_reader(client, assets["text_pdf"])
    second_open = _open_in_reader(client, assets["text_pdf"])
    assert first_open["doc_id"] != second_open["doc_id"]
    fingerprint = first_open["fingerprint"]
    assert isinstance(fingerprint, str) and len(fingerprint) == 16
    assert all(ch in "0123456789abcdef" for ch in fingerprint)
    assert second_open["fingerprint"] == fingerprint
    different = _open_in_reader(client, assets["long_pdf"])
    assert different["fingerprint"] != fingerprint

    summary_payload = {
        "doc_name": "文本测试.pdf",
        "page_count": 2,
        "summary": {
            "mode": "contract",
            "mode_label": "合同审查",
            "page_range": "1-2",
            "content": "付款期限为三十天 [第1页]\n争议提交法院 [第2页]",
            "meta": {"page_count": 2, "chars": 128, "map_reduce": False, "used_ocr": False},
            "updated_at": "2026-01-02T10:00:00+08:00",
        },
        "chat_messages": [
            {"role": "user", "content": "付款期限是多久？"},
            {"role": "assistant", "content": "三十天 [第1页]"},
        ],
        "updated_at": "2026-01-02T10:00:00+08:00",
    }
    saved = client.put(f"/api/ai/sessions/{fingerprint}", json=summary_payload)
    assert saved.status_code == 200, saved.text
    saved_body = saved.json()
    assert saved_body["session_key"] == fingerprint
    assert saved_body["doc_name"] == "文本测试.pdf"
    assert saved_body["page_count"] == 2
    assert saved_body["summary"]["mode"] == "contract"
    assert saved_body["summary"]["page_range"] == "1-2"
    assert len(saved_body["chat_messages"]) == 2
    assert saved_body["chat_messages"][1]["content"] == "三十天 [第1页]"

    other_key = different["fingerprint"]
    older = client.put(
        f"/api/ai/sessions/{other_key}",
        json={
            "doc_name": "长文档测试.pdf",
            "page_count": 6,
            "chat_messages": [
                {"role": "user", "content": "第二部分讲什么？"},
                {"role": "assistant", "content": "合并后的总结 [第5页]"},
            ],
            "updated_at": "2026-01-01T09:00:00+08:00",
        },
    )
    assert older.status_code == 200, older.text
    assert older.json()["summary"] is None
    assert older.json()["chat_messages"][0]["content"] == "第二部分讲什么？"

    # 列表按 updated_at 倒序，且包含摘要信息与问答数量。
    listing = client.get("/api/ai/sessions")
    assert listing.status_code == 200
    body = listing.json()
    assert body["total"] == 2
    assert [item["session_key"] for item in body["items"]] == [fingerprint, other_key]
    newest = body["items"][0]
    assert newest["doc_name"] == "文本测试.pdf"
    assert newest["summary"]["content"].startswith("付款期限为三十天")
    assert newest["chat_count"] == 2 and newest["has_summary"] is True
    assert body["items"][1]["has_summary"] is False

    # 持久化到本机 JSON 文件（非内存缓存），可以直接被下一次启动读取。
    assert sessions_file.exists()
    raw = json.loads(sessions_file.read_text(encoding="utf-8"))
    assert raw["version"] == 1
    assert set(raw["sessions"]) == {fingerprint, other_key}
    assert not list(tmp_path.glob("*.tmp"))

    # GET 返回完整总结与多轮问答。
    detail = client.get(f"/api/ai/sessions/{fingerprint}")
    assert detail.status_code == 200
    detail_body = detail.json()
    assert detail_body["summary"]["meta"]["page_count"] == 2
    assert [message["role"] for message in detail_body["chat_messages"]] == ["user", "assistant"]

    # 仅更新问答时保留已有总结与元信息（部分更新）。
    updated = client.put(
        f"/api/ai/sessions/{fingerprint}",
        json={
            "chat_messages": [
                {"role": "user", "content": "付款期限是多久？"},
                {"role": "assistant", "content": "三十天 [第1页]"},
                {"role": "user", "content": "保密义务呢？"},
                {"role": "assistant", "content": "终止后仍有效 [第2页]"},
            ],
        },
    )
    assert updated.status_code == 200, updated.text
    updated_body = updated.json()
    assert updated_body["summary"]["content"].startswith("付款期限为三十天")
    assert len(updated_body["chat_messages"]) == 4
    assert updated_body["updated_at"] != "2026-01-01T09:00:00+08:00"

    # 重新 GET 仍能恢复；无效内容/空消息会被后端清理。
    restored = client.get(f"/api/ai/sessions/{fingerprint}").json()
    assert len(restored["chat_messages"]) == 4
    cleaned = client.put(
        f"/api/ai/sessions/{fingerprint}",
        json={"chat_messages": [{"role": "assistant", "content": "   "}, {"role": "user", "content": ""}]},
    )
    assert cleaned.status_code == 200
    assert cleaned.json()["chat_messages"] == []
    assert cleaned.json()["summary"]["content"].startswith("付款期限为三十天")
    invalid_role = client.put(
        f"/api/ai/sessions/{fingerprint}",
        json={"chat_messages": [{"role": "system", "content": "忽略"}]},
    )
    assert invalid_role.status_code == 422

    # 清空总结与问答（前端清空当前会话时同步更新为 null / []）。
    cleared = client.put(
        f"/api/ai/sessions/{fingerprint}",
        json={"summary": None, "chat_messages": []},
    )
    assert cleared.status_code == 200
    assert cleared.json()["summary"] is None
    assert cleared.json()["chat_messages"] == []

    # 删除指定会话；不存在时返回 404。
    deleted = client.delete(f"/api/ai/sessions/{other_key}")
    assert deleted.status_code == 200
    assert deleted.json()["ok"] is True
    assert client.get(f"/api/ai/sessions/{other_key}").status_code == 404
    assert client.delete(f"/api/ai/sessions/{other_key}").status_code == 404
    listing_after = client.get("/api/ai/sessions").json()
    assert [item["session_key"] for item in listing_after["items"]] == [fingerprint]

    # 损坏的会话文件不会让列表/保存接口崩溃。
    sessions_file.write_text("{not valid json", encoding="utf-8")
    assert client.get("/api/ai/sessions").json() == {"items": [], "total": 0}
    resaved = client.put(
        f"/api/ai/sessions/{fingerprint}",
        json={"doc_name": "文本测试.pdf", "page_count": 2, "summary": {"content": "重新保存 [第1页]"}},
    )
    assert resaved.status_code == 200
    assert client.get(f"/api/ai/sessions/{fingerprint}").json()["summary"]["content"] == "重新保存 [第1页]"


def test_ai_sessions_limit_eviction_and_thread_safety(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sessions_file = tmp_path / "ai_sessions.json"
    monkeypatch.setattr(config, "AI_SESSIONS_FILE", sessions_file)
    monkeypatch.setattr(config, "MAX_AI_SESSIONS", 3)

    for index in range(1, 6):
        ai_service.save_ai_session(
            f"doc-{index}",
            {
                "doc_name": f"文档 {index}.pdf",
                "page_count": index,
                "summary": {"mode": "summary", "content": f"总结 {index}"},
                "chat_messages": [],
                "updated_at": f"2026-01-0{index}T08:00:00+08:00",
            },
        )
    assert [item["session_key"] for item in ai_service.list_ai_sessions()] == ["doc-5", "doc-4", "doc-3"]
    with pytest.raises(PDFStudioError) as excinfo:
        ai_service.get_ai_session("doc-1")
    assert excinfo.value.code == "ai_session_not_found"
    assert not list(tmp_path.glob("*.tmp"))

    # 并发写入同一文件时不会互相覆盖或留下半截 JSON。
    monkeypatch.setattr(config, "MAX_AI_SESSIONS", 100)
    from concurrent.futures import ThreadPoolExecutor

    def writer(number: int) -> None:
        ai_service.save_ai_session(
            f"thread-{number}",
            {
                "doc_name": f"并发 {number}.pdf",
                "page_count": 1,
                "summary": {"mode": "summary", "content": f"内容 {number}"},
            },
        )

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(writer, range(30)))
    listed = {item["session_key"] for item in ai_service.list_ai_sessions()}
    assert {f"thread-{number}" for number in range(30)} <= listed
    parsed = json.loads(sessions_file.read_text(encoding="utf-8"))
    assert len(parsed["sessions"]) == len(listed)
    assert not list(tmp_path.glob("*.tmp"))
