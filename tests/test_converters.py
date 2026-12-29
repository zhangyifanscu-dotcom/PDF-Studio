"""PDF Studio 自动化验收测试。

测试在临时数据目录中运行，不会污染真实的 data/ 历史与输出。
"""

from __future__ import annotations

import atexit
import io
import json
import os
import shutil
import sys
import tempfile
import zipfile
from collections.abc import Iterator
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

# 必须在导入 backend 之前指定隔离的数据目录；tests/conftest.py 已为整次会话创建，
# 单独运行本模块时则兜底创建一个临时目录。
_TEST_DATA_DIR = Path(os.environ.setdefault("PDF_STUDIO_DATA_DIR", tempfile.mkdtemp(prefix="pdfstudio_pytest_")))
atexit.register(lambda: shutil.rmtree(_TEST_DATA_DIR, ignore_errors=True))

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import pymupdf as fitz  # noqa: E402
from docx import Document  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from pptx import Presentation  # noqa: E402
from pptx.enum.shapes import MSO_SHAPE_TYPE  # noqa: E402
from pptx.util import Inches, Pt  # noqa: E402

from backend import config, storage  # noqa: E402
from backend.errors import PDFStudioError  # noqa: E402
from backend.main import app  # noqa: E402
from backend.services import image_service, office_service  # noqa: E402


# ---------------------------------------------------------------------------
# 测试素材
# ---------------------------------------------------------------------------


def _make_png_bytes(width: int = 320, height: int = 180) -> bytes:
    image = Image.new("RGB", (width, height), "#eef4ff")
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, int(height * 0.68), width, height), fill="#3f5bf6")
    draw.ellipse((int(width * 0.66), 22, int(width * 0.9), 78), fill="#ffb020")
    draw.rectangle((28, 34, 176, 62), fill="#16233b")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


@pytest.fixture(scope="session")
def assets(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    root = tmp_path_factory.mktemp("pdfstudio_assets")
    result: dict[str, Path] = {}

    # 带透明通道的 PNG
    png = Image.new("RGBA", (300, 200), (255, 255, 255, 0))
    draw = ImageDraw.Draw(png)
    draw.rectangle((100, 70, 200, 130), fill=(230, 45, 55, 255))
    png_path = root / "透明图层.png"
    png.save(png_path, format="PNG")
    result["png"] = png_path

    # EXIF Orientation=6：原始 240×320，校正后应为 320×240（横向）
    jpg = Image.new("RGB", (240, 320), "#fff7df")
    draw = ImageDraw.Draw(jpg)
    draw.rectangle((0, 0, 239, 70), fill="#ef8d32")
    draw.rectangle((0, 250, 239, 319), fill="#1e7f6b")
    exif = Image.Exif()
    exif[0x0112] = 6
    jpg_path = root / "带方向信息.jpg"
    jpg.save(jpg_path, format="JPEG", quality=92, exif=exif.tobytes())
    result["jpg"] = jpg_path

    webp = Image.new("RGB", (400, 180), "#e9f6ff")
    draw = ImageDraw.Draw(webp)
    draw.rectangle((0, 110, 400, 180), fill="#24a4c7")
    draw.ellipse((300, 20, 370, 90), fill="#ff6060")
    webp_path = root / "横向图片.webp"
    webp.save(webp_path, format="WEBP", quality=92)
    result["webp"] = webp_path

    bmp = Image.new("RGB", (180, 400), "#f2ecff")
    draw = ImageDraw.Draw(bmp)
    draw.rectangle((0, 0, 180, 100), fill="#7351d8")
    draw.ellipse((30, 170, 150, 290), fill="#f2b84b")
    bmp_path = root / "竖向图片.bmp"
    bmp.save(bmp_path, format="BMP")
    result["bmp"] = bmp_path

    # 多页 PDF：A4，中文/英文文本、粗体标记、矢量图形、图片与大纲。
    pdf_path = root / "测试文档 PDF.pdf"
    pdf_doc = fitz.open()
    chart_bytes = _make_png_bytes()

    page1 = pdf_doc.new_page(width=595, height=842)
    page1.insert_text((56, 86), "PDF Studio 多页转换测试", fontsize=24, fontname="china-s", color=(0.09, 0.17, 0.32))
    page1.insert_text((56, 138), "第一页：中文与 English 混排，用于验证 PDF 转 Word 与 PPT。", fontsize=13, fontname="china-s")
    page1.insert_text((56, 178), "全文搜索测试：PDF Studio 让文档处理更简单。", fontsize=13, fontname="china-s")
    page1.insert_text((56, 230), "Searchable document pipeline 2026", fontsize=13, fontname="helv", color=(0.15, 0.35, 0.65))
    page1.draw_rect(fitz.Rect(56, 270, 530, 274), color=(0.25, 0.35, 0.96), fill=(0.25, 0.35, 0.96))
    page1.insert_text((56, 330), "第二段正文：长图导出时会依次拼接所有选中的页面。", fontsize=13, fontname="china-s")

    page2 = pdf_doc.new_page(width=595, height=842)
    page2.insert_text((56, 86), "第二页：搜索、图片与版式", fontsize=24, fontname="china-s", color=(0.09, 0.17, 0.32))
    page2.insert_text((56, 140), "This is the second page. Searchable Zebra 2026 appears here.", fontsize=13, fontname="helv")
    page2.insert_text((56, 184), "中文关键词：全文搜索。", fontsize=13, fontname="china-s")
    page2.insert_text((56, 222), "另一处全文搜索，用于检查多个高亮框。", fontsize=13, fontname="china-s")
    page2.insert_text((56, 280), "BoldMarker 2026", fontsize=18, fontname="hebo", color=(0.72, 0.1, 0.1))
    page2.draw_rect(fitz.Rect(56, 330, 530, 490), color=(0.15, 0.55, 0.5), fill=(0.9, 0.97, 0.95), width=1.5)
    page2.insert_text((80, 380), "版式参考区域", fontsize=18, fontname="china-s", color=(0.08, 0.42, 0.38))
    page2.insert_text((80, 430), "Visual mode keeps this layout 100% intact.", fontsize=13, fontname="helv")

    page3 = pdf_doc.new_page(width=595, height=842)
    page3.insert_text((56, 86), "第三页：图片与图表", fontsize=24, fontname="china-s", color=(0.09, 0.17, 0.32))
    page3.insert_image(fitz.Rect(56, 128, 376, 308), stream=chart_bytes)
    page3.insert_text((56, 350), "PDF Studio 长图导出与阅读器测试", fontsize=13, fontname="china-s")
    page3.insert_text((56, 390), "全文搜索在第三页再次出现。", fontsize=13, fontname="china-s")

    pdf_doc.set_toc([[1, "第一章 开始", 1], [1, "第二章 搜索与版式", 2], [2, "第三章 图片", 3]])
    pdf_doc.set_metadata(
        {
            "title": "PDF Studio 测试文档",
            "author": "PDF Studio Tests",
            "subject": "自动化测试",
            "creator": "pytest",
        }
    )
    pdf_doc.save(pdf_path, garbage=3, deflate=True)
    pdf_doc.close()
    result["pdf"] = pdf_path
    result["chart"] = root / "chart.png"
    result["chart"].write_bytes(chart_bytes)
    result["root"] = root

    # DOCX
    word = Document()
    style = word.styles["Normal"]
    style.font.name = "Microsoft YaHei"
    style._element.rPr.rFonts.set(
        "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}eastAsia", "Microsoft YaHei"
    )
    word.add_heading("PDF Studio Word 转换测试", level=1)
    word.add_paragraph("中文段落：这是一份用于验证 Word → PDF 的测试文档。")
    word.add_paragraph("English line for conversion verification — Word to PDF.")
    word.add_paragraph("第二段：请确认转换后的 PDF 保留了标题、段落和页面。")
    docx_path = root / "中文测试文档.docx"
    word.save(docx_path)
    result["docx"] = docx_path

    # PPTX
    presentation = Presentation()
    presentation.slide_width = Inches(13.333)
    presentation.slide_height = Inches(7.5)
    slide1 = presentation.slides.add_slide(presentation.slide_layouts[6])
    title_box = slide1.shapes.add_textbox(Inches(0.65), Inches(0.75), Inches(11.8), Inches(1.6))
    title_frame = title_box.text_frame
    title_frame.text = "PDF Studio PPT 转换测试"
    title_frame.paragraphs[0].runs[0].font.size = Pt(36)
    sub = slide1.shapes.add_textbox(Inches(0.65), Inches(2.85), Inches(11.8), Inches(1.4))
    sub.text_frame.text = "中文与 English slide content"
    slide1.shapes.add_shape(1, 800000, 4400000, 4200000, 900000)
    slide2 = presentation.slides.add_slide(presentation.slide_layouts[6])
    box2 = slide2.shapes.add_textbox(Inches(0.75), Inches(0.95), Inches(11.8), Inches(1.5))
    box2.text_frame.text = "Second slide 第二页"
    sub2 = slide2.shapes.add_textbox(Inches(0.75), Inches(2.85), Inches(10.5), Inches(1.4))
    sub2.text_frame.text = "这是一份用于验证 PPT → PDF 的测试演示文稿。"
    pptx_path = root / "中文演示文稿.pptx"
    presentation.save(pptx_path)
    result["pptx"] = pptx_path
    return result


@pytest.fixture(scope="session")
def client(assets: dict[str, Path]) -> Iterator[TestClient]:
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture(scope="session")
def engine_info(client: TestClient) -> dict:
    response = client.get("/api/engines")
    assert response.status_code == 200
    return response.json()


@pytest.fixture(scope="session")
def reader_doc(client: TestClient, assets: dict[str, Path]) -> dict:
    response = client.post(
        "/api/reader/open",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def _download(client: TestClient, payload: dict) -> bytes:
    file_id = payload["file_id"]
    response = client.get(f"/api/files/{file_id}/download")
    assert response.status_code == 200
    assert response.content
    return response.content


def _all_docx_text(document: Document) -> str:
    chunks = [paragraph.text for paragraph in document.paragraphs]
    for table in document.tables:
        for row in table.rows:
            for cell in row.cells:
                chunks.append(cell.text)
    return "\n".join(chunks)


def _slide_texts(presentation: Presentation) -> list[str]:
    slides: list[str] = []
    for slide in presentation.slides:
        texts: list[str] = []
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False):
                texts.append(shape.text_frame.text)
        slides.append("\n".join(texts))
    return slides


# ---------------------------------------------------------------------------
# 1. 健康检查与引擎探测
# ---------------------------------------------------------------------------


def test_health_engines_and_frontend(client: TestClient) -> None:
    health = client.get("/api/health")
    assert health.status_code == 200
    body = health.json()
    assert body["status"] == "ok"
    assert body["app"] == "PDF Studio"
    assert body["offline"] is True

    engines = client.get("/api/engines")
    assert engines.status_code == 200
    info = engines.json()
    for section in ("word", "powerpoint"):
        assert section in info
        assert isinstance(info[section]["engines"], list)
        assert len(info[section]["engines"]) == 3
        for engine in info[section]["engines"]:
            assert {"id", "name", "kind", "available", "detail"} <= set(engine)
    assert {entry["id"] for entry in info["summary"]} == {"office", "wps", "libreoffice"}
    assert all("available" in entry for entry in info["summary"])
    # 当前 Windows 环境已安装 Microsoft Office，这两项应被探测到。
    if sys.platform == "win32":
        assert any(engine["name"] == "Microsoft Word" for engine in info["word"]["engines"])
        assert any(engine["name"] == "Microsoft PowerPoint" for engine in info["powerpoint"]["engines"])

    index = client.get("/")
    assert index.status_code == 200
    assert "text/html" in index.headers["content-type"]
    html = index.text
    assert "PDF Studio" in html
    assert "/static/styles.css" in html and "/static/app.js" in html
    assert "cdn" not in html.lower()
    # KaTeX 数学公式资产必须随 frontend/ 一起本地打包，不得引用外部 CDN。
    assert "/static/vendor/katex/katex.min.css" in html
    assert "/static/vendor/katex/katex.min.js" in html
    assert 'src="http' not in html.lower() and "src='http" not in html.lower()
    assert 'href="http' not in html.lower() and "href='http" not in html.lower()
    katex_dir = config.FRONTEND_DIR / "vendor" / "katex"
    assert (katex_dir / "katex.min.js").is_file() and (katex_dir / "katex.min.css").is_file()
    woff2_fonts = sorted((katex_dir / "fonts").glob("*.woff2"))
    assert len(woff2_fonts) >= 20, f"KaTeX woff2 字体不完整：{len(woff2_fonts)}"
    for asset_name, min_size in (("katex.min.js", 100_000), ("katex.min.css", 10_000)):
        asset_response = client.get(f"/static/vendor/katex/{asset_name}")
        assert asset_response.status_code == 200 and len(asset_response.content) >= min_size
    font_response = client.get(f"/static/vendor/katex/fonts/{woff2_fonts[0].name}")
    assert font_response.status_code == 200 and len(font_response.content) > 1000
    for marker in (
        'data-page="about"',
        "关于软件",
        "Yifan Zhang",
        "Gemini Neon",
        "zhangyifan5045",
    ):
        assert marker in html
    css = client.get("/static/styles.css")
    js = client.get("/static/app.js")
    assert css.status_code == 200 and len(css.content) > 5000
    assert js.status_code == 200 and len(js.content) > 5000
    js_text = js.text
    # AI 历史会话前端联动与本地 KaTeX 渲染入口。
    assert 'data-ai-tab="history"' in html and 'id="aiHistoryList"' in html
    assert '/api/ai/sessions' in js_text and 'katex.renderToString' in js_text

    # 面向最终用户的更新卡片：不再暴露仓库 / 渠道 / 分支 / Token 技术表单，
    # 只保留版本、检查时间、状态徽章、自动检查开关与「检查更新」按钮。
    for removed in (
        'id="updateRepo"',
        'id="updateChannel"',
        'id="updateBranch"',
        'id="updateToken"',
        'id="updateTokenStatus"',
        'id="updateClearTokenBtn"',
        'id="updateSaveBtn"',
        'id="updateForm"',
        'id="updateLocalCommit"',
    ):
        assert removed not in html, f"关于软件页不应再包含技术更新表单项：{removed}"
    for required in (
        'id="updateVersion"',
        'id="updateLastChecked"',
        'id="updateBadge"',
        'id="updateAutoCheck"',
        'id="updateCheckBtn"',
    ):
        assert required in html, f"关于软件页缺少更新界面元素：{required}"
    assert "启动时自动检查更新" in html
    assert "检查更新" in html
    about_start = html.index('id="page-about"')
    about_html = html[about_start:html.index("<!-- 全局文件选择器", about_start)]
    assert "<select" not in about_html
    assert 'type="password"' not in about_html
    assert about_html.count("<input") == 1
    assert 'id="updateAutoCheck"' in about_html

    # 初次入门教程：关于页入口、4 步标题与关键文案、全部图形为内联 SVG。
    assert 'id="aboutOnboardingBtn"' in html
    assert "查看入门教程" in html
    assert 'id="onboardingBackdrop"' in html
    assert 'id="onboardingPrevBtn"' in html
    assert 'id="onboardingNextBtn"' in html
    assert 'id="onboardingSkipBtn"' in html
    for step_title in (
        "欢迎使用 PDF Studio",
        "打开与阅读 PDF",
        "文档互转与 OCR",
        "AI 助手与自动更新",
    ):
        assert step_title in html
    for copy in (
        "从左侧导航选择工具",
        "Word/PPT 互转",
        "拖拽排序",
        "可搜索双层 PDF",
        "Ollama",
        "[第N页]",
        "跳过教程",
    ):
        assert copy in html
    for removed in ("本机离线安全处理", "100% 本地", "零外部依赖", 'class="privacy-line"', 'class="about-offline"'):
        assert removed not in html
    assert "onboarding-art" in html
    assert 'class="onboarding-art"' in html

    # 入门教程首次自动弹出依赖 localStorage 标记；更新检查不再读取已移除的 DOM。
    assert "pdf_studio_onboarding_v1" in js.text
    assert "/api/update/check" in js.text
    assert "/api/update/settings" in js.text

    # 入门教程完成状态由后端跨端口持久化；桌面“打开方式”通过 startup_file 暂存 ID 载入 PDF。
    ui_settings = client.get("/api/ui/settings")
    assert ui_settings.status_code == 200
    assert isinstance(ui_settings.json()["onboarding_completed"], bool)
    for marker in (
        "/api/ui/settings",
        "onboarding_completed",
        "startup_file",
        "/api/desktop/staged/",
    ):
        assert marker in js.text, f"frontend/app.js 缺少桌面启动/偏好标记：{marker}"
    assert "开始使用" in js.text
    for retired in (
        "updateRepo",
        "updateChannel",
        "updateBranch",
        "updateToken",
        "updateClearTokenBtn",
        "updateSaveBtn",
        "updateLocalCommit",
        "collectUpdateDraft",
    ):
        assert retired not in js.text, f"app.js 不应再引用已移除的更新表单项：{retired}"


# ---------------------------------------------------------------------------
# 2. 图片合 PDF
# ---------------------------------------------------------------------------


def test_images_to_pdf_original_order_and_exif(client: TestClient, assets: dict[str, Path]) -> None:
    order = ["bmp", "png", "jpg", "webp"]
    files = [
        ("files", (assets[key].name, assets[key].read_bytes(), "application/octet-stream"))
        for key in order
    ]
    response = client.post(
        "/api/convert/images-to-pdf",
        files=files,
        data={"page_mode": "original"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kind"] == "pdf"
    assert payload["page_count"] == 4
    assert payload["name"].endswith(".pdf")

    # 页面宽高比与顺序：BMP 180×400、PNG 300×200、JPEG 经 EXIF 校正为 320×240、WebP 400×180。
    expected = [(180, 400), (300, 200), (320, 240), (400, 180)]
    for page_info, (image_w, image_h) in zip(payload["pages"], expected, strict=True):
        assert page_info["image_width"] == image_w
        assert page_info["image_height"] == image_h
        page_ratio = page_info["width"] / page_info["height"]
        assert page_ratio == pytest.approx(image_w / image_h, rel=1e-3)

    data = _download(client, payload)
    pdf = fitz.open(stream=data, filetype="pdf")
    try:
        assert pdf.page_count == 4
        assert pdf.load_page(0).rect.width == pytest.approx(135, abs=0.5)
        assert pdf.load_page(0).rect.height == pytest.approx(300, abs=0.5)
        assert pdf.load_page(2).rect.width == pytest.approx(240, abs=0.5)  # EXIF 方向已生效
        assert pdf.load_page(2).rect.height == pytest.approx(180, abs=0.5)
        assert pdf.load_page(3).rect.width > pdf.load_page(3).rect.height
    finally:
        pdf.close()


def test_images_to_pdf_a4_modes_margins_and_transparency(
    client: TestClient, assets: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    files = [
        ("files", ("透明图层.png", assets["png"].read_bytes(), "image/png")),
        ("files", ("带方向信息.jpg", assets["jpg"].read_bytes(), "image/jpeg")),
    ]
    response = client.post(
        "/api/convert/images-to-pdf",
        files=files,
        data={"page_mode": "a4", "orientation": "portrait", "margin": "10", "margin_unit": "mm"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["page_count"] == 2
    assert payload["page_mode"] == "a4"
    margin_pt = 10 * 72 / 25.4
    for info in payload["pages"]:
        assert info["width"] == pytest.approx(595.2756, abs=0.1)
        assert info["height"] == pytest.approx(841.8898, abs=0.1)
        x0, y0, x1, y1 = info["rect"]
        assert x0 >= margin_pt - 0.1 and y0 >= margin_pt - 0.1
        assert x1 <= info["width"] - margin_pt + 0.1
        assert y1 <= info["height"] - margin_pt + 0.1
        # 居中
        assert (x0 + x1) / 2 == pytest.approx(info["width"] / 2, abs=0.2)
        assert (y0 + y1) / 2 == pytest.approx(info["height"] / 2, abs=0.2)
        # 保持图片比例
        assert (x1 - x0) / (y1 - y0) == pytest.approx(info["image_width"] / info["image_height"], rel=1e-3)

    data = _download(client, payload)
    pdf = fitz.open(stream=data, filetype="pdf")
    try:
        # 透明 PNG 在图片矩形内原本透明的左上区域应合成为白底，而不是黑底。
        page = pdf.load_page(0)
        pix = page.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False)
        png_info = payload["pages"][0]
        rx0, ry0, rx1, ry1 = png_info["rect"]
        sx, sy = int(rx0 + 8), int(ry0 + 8)
        pixel = pix.pixel(sx, sy)
        assert min(pixel[:3]) >= 245, f"透明区域未转为白底: {pixel}"
        center = pix.pixel(int((rx0 + rx1) / 2), int((ry0 + ry1) / 2))
        assert center[0] > 180 and center[1] < 110 and center[2] < 110, f"中心红色块缺失: {center}"

        # 预览 / 下载 / 打开所在文件夹
        preview = client.get(payload["preview_url"])
        assert preview.status_code == 200
        assert "inline" in preview.headers.get("content-disposition", "")
        assert preview.content.startswith(b"%PDF")
        downloaded = client.get(payload["download_url"])
        assert "attachment" in downloaded.headers.get("content-disposition", "")
        seen: list[Path] = []
        monkeypatch.setattr(storage, "reveal_path", lambda path: seen.append(Path(path)))
        reveal = client.post(f"/api/files/{payload['file_id']}/reveal")
        assert reveal.status_code == 200 and reveal.json()["ok"] is True
        assert len(seen) == 1 and seen[0].parent == config.OUTPUT_DIR
    finally:
        pdf.close()

    landscape = client.post(
        "/api/convert/images-to-pdf",
        files=files,
        data={"page_mode": "a4", "orientation": "landscape", "margin": "18", "margin_unit": "px"},
    )
    assert landscape.status_code == 200, landscape.text
    lp = landscape.json()
    margin_pt = 18 * 72 / 96
    for info in lp["pages"]:
        assert info["width"] == pytest.approx(841.8898, abs=0.1)
        assert info["height"] == pytest.approx(595.2756, abs=0.1)
        x0, y0, x1, y1 = info["rect"]
        assert x0 >= margin_pt - 0.1 and y0 >= margin_pt - 0.1
        assert x1 <= info["width"] - margin_pt + 0.1 and y1 <= info["height"] - margin_pt + 0.1


# ---------------------------------------------------------------------------
# 3. PDF 转长图与超长图保护
# ---------------------------------------------------------------------------


def test_pdf_to_long_jpg_dimensions_range_and_separator(
    client: TestClient, assets: dict[str, Path]
) -> None:
    response = client.post(
        "/api/convert/pdf-to-long-image",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
        data={
            "dpi": "100",
            "page_range": "1-2",
            "page_gap": "20",
            "background": "#FFFFFF",
            "separator_color": "#FF0000",
            "jpg_quality": "88",
            "mode": "long",
        },
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kind"] == "image"
    assert payload["name"].endswith("_长图.jpg")
    assert payload["zip"] is False
    assert payload["page_count"] == 2
    assert payload["page_numbers"] == [1, 2]

    page_pixels = image_service.page_pixels_for([(595.0, 842.0), (595.0, 842.0)], 100)
    expected = image_service.measure_canvas(page_pixels, 20)
    assert payload["width"] == expected["width"]
    assert payload["height"] == expected["height"]
    assert payload["original_height"] == expected["height"]
    assert payload["downscaled"] is False
    assert payload["notice"] is None

    data = _download(client, payload)
    with Image.open(io.BytesIO(data)) as image:
        assert image.format == "JPEG"
        assert image.size == (expected["width"], expected["height"])
        rgb = image.convert("RGB")
        first_h = page_pixels[0][1]
        # 页间隙背景色 + 居中的红色分隔线
        background_pixel = rgb.getpixel((4, first_h + 2))
        assert min(background_pixel) >= 248
        line_pixel = rgb.getpixel((expected["width"] // 2, first_h + 10))
        assert line_pixel[0] > 200 and line_pixel[1] < 50 and line_pixel[2] < 50
        # 两页正文区域应当都有内容而不是纯背景色
        for top in (0, first_h + 20):
            crop = image.crop((0, top, expected["width"], top + page_pixels[0][1]))
            extrema = crop.convert("L").getextrema()
            assert extrema[0] < 120 and extrema[1] > 200

    preview = client.get(payload["preview_url"])
    assert preview.status_code == 200
    assert preview.headers["content-type"].startswith("image/jpeg")
    assert preview.content[:2] == b"\xff\xd8"


def test_pdf_to_long_pages_zip(client: TestClient, assets: dict[str, Path]) -> None:
    response = client.post(
        "/api/convert/pdf-to-long-image",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
        data={
            "dpi": "100",
            "page_range": "1,3",
            "mode": "pages",
            "jpg_quality": "86",
        },
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kind"] == "zip"
    assert payload["zip"] is True
    assert payload["mode"] == "pages"
    assert payload["page_count"] == 2
    assert payload["page_numbers"] == [1, 3]
    assert payload["name"].endswith("_逐页图片.zip")
    data = _download(client, payload)
    assert data[:2] == b"PK"
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = sorted(archive.namelist())
        assert names == ["page_001.jpg", "page_003.jpg"]
        expected_sizes = image_service.page_pixels_for([(595.0, 842.0), (595.0, 842.0)], 100)
        for name, expected_size in zip(names, expected_sizes, strict=True):
            with Image.open(io.BytesIO(archive.read(name))) as image:
                assert image.format == "JPEG"
                assert image.size == expected_size


def test_long_image_protection_unit_plans() -> None:
    limits = image_service.ImageLimits(max_height=20_000, max_width=20_000, max_pixels=30_000_000)
    pages = [(1000, 3000)] * 25
    gap = 20
    measured = image_service.measure_canvas(pages, gap)
    assert measured["height"] > limits.max_height
    assert image_service.over_limit_reasons(measured["width"], measured["height"], limits)

    down = image_service.plan_downscale(pages, gap, limits)
    assert down["downscaled"] is True and down["scale"] < 1
    assert down["height"] <= limits.max_height
    assert down["width"] <= limits.max_width
    assert down["pixels"] <= limits.max_pixels
    assert len(down["target_pages"]) == len(pages)
    assert all(w >= 1 and h >= 1 for w, h in down["target_pages"])
    # 等比关系近似保持
    ratio = down["target_pages"][0][0] / down["target_pages"][0][1]
    assert ratio == pytest.approx(1 / 3, rel=0.02)

    split = image_service.plan_split(pages, gap, limits)
    flattened = [index for group in split["groups"] for index in group]
    assert flattened == list(range(len(pages)))
    assert len(split["groups"]) >= 2
    for group, canvas in zip(split["groups"], split["group_canvas"], strict=True):
        assert canvas["height"] <= limits.max_height
        assert canvas["width"] <= limits.max_width
        assert canvas["pixels"] <= limits.max_pixels
        group_width = max(split["target_pages"][i][0] for i in group)
        group_height = sum(split["target_pages"][i][1] for i in group) + split["gap"] * (len(group) - 1)
        assert canvas["width"] == group_width and canvas["height"] == group_height

    # 单页本身超过最大单边与像素限制时，也必须被保护
    default_limits = image_service.ImageLimits()
    w, h, _ = image_service.fit_single_image_dims(50000, 80000, default_limits)
    assert w <= 65535 and h <= 65535 and w * h <= default_limits.max_pixels
    single_split = image_service.plan_split([(50000, 80000)], 16, default_limits)
    assert single_split["single_downscaled"] == 1
    assert single_split["group_canvas"][0]["pixels"] <= default_limits.max_pixels
    assert single_split["group_canvas"][0]["height"] <= 65535


def test_long_image_service_real_protection_paths(assets: dict[str, Path], tmp_path: Path) -> None:
    """用较低的保护阈值真实走通降采样与分段 ZIP 两条路径。"""

    limits = image_service.ImageLimits(max_height=1600, max_width=1000, max_pixels=1_500_000)
    output_root = tmp_path / "protect"
    down = image_service.pdf_to_long_image(
        assets["pdf"],
        output_root / "downscale_case",
        dpi=100,
        page_range="1-3",
        page_gap=20,
        mode="long",
        oversize_strategy="downscale",
        limits=limits,
    )
    assert down["format"] == "jpg" and down["downscaled"] is True
    assert down["height"] <= limits.max_height and down["width"] <= limits.max_width
    assert down["width"] * down["height"] <= limits.max_pixels
    assert down["notice"] and "降采样" in down["notice"]
    with Image.open(down["path"]) as image:
        assert image.size == (down["width"], down["height"])
        assert image.width <= 65535 and image.height <= 65535

    split = image_service.pdf_to_long_image(
        assets["pdf"],
        output_root / "split_case",
        dpi=100,
        page_range="1-3",
        page_gap=20,
        mode="long",
        oversize_strategy="split",
        limits=limits,
    )
    assert split["format"] == "zip" and split["zip"] is True
    assert split["segments"] >= 2
    assert split["notice"] and "分段" in split["notice"]
    with zipfile.ZipFile(split["path"]) as archive:
        names = archive.namelist()
        assert len(names) == split["segments"]
        assert names[0] == "segment_01.jpg"
        for name in names:
            with Image.open(io.BytesIO(archive.read(name))) as image:
                assert image.width <= limits.max_width
                assert image.height <= limits.max_height
                assert image.width * image.height <= limits.max_pixels

    with pytest.raises(PDFStudioError) as bad_dpi:
        image_service.pdf_to_long_image(
            assets["pdf"], output_root / "bad", dpi=123, page_range="1", limits=limits
        )
    assert bad_dpi.value.code == "invalid_dpi"


# ---------------------------------------------------------------------------
# 4. PDF → Word
# ---------------------------------------------------------------------------


def test_pdf_to_word_valid_docx_and_page_range(client: TestClient, assets: dict[str, Path]) -> None:
    response = client.post(
        "/api/convert/pdf-to-word",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
        data={"page_range": "1-2"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kind"] == "docx"
    assert payload["name"].endswith(".docx")
    assert payload["page_count"] == 2
    assert payload["pages"] == [1, 2]

    data = _download(client, payload)
    assert data[:2] == b"PK"
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = set(archive.namelist())
        assert "word/document.xml" in names
        assert "[Content_Types].xml" in names
    document = Document(io.BytesIO(data))
    text = _all_docx_text(document)
    assert len(text.strip()) > 30
    assert "PDF Studio" in text
    assert "Searchable Zebra 2026" in text
    # 第二页文字被包含，第三页不在范围内
    assert "BoldMarker" in text
    assert "第三页" not in text


def test_pdf_to_word_from_reader_doc_id_and_errors(
    client: TestClient, reader_doc: dict, assets: dict[str, Path]
) -> None:
    doc_id = reader_doc["doc_id"]
    response = client.post("/api/convert/pdf-to-word", data={"doc_id": doc_id, "page_range": "3"})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["page_count"] == 1
    document = Document(io.BytesIO(_download(client, payload)))
    text = _all_docx_text(document)
    assert "第三页" in text and "长图导出" in text

    bad = client.post(
        "/api/convert/pdf-to-word",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
        data={"page_range": "1-9"},
    )
    assert bad.status_code == 400
    body = bad.json()
    assert body["code"] == "page_out_of_range"
    assert "超出" in body["detail"] and "3" in body["detail"]

    missing = client.post("/api/convert/pdf-to-word", data={"doc_id": "not-a-real-doc-id"})
    assert missing.status_code == 404
    assert missing.json()["code"] == "reader_session_not_found"


# ---------------------------------------------------------------------------
# 5. PDF → PPT 两种模式
# ---------------------------------------------------------------------------


def test_pdf_to_ppt_visual(client: TestClient, assets: dict[str, Path]) -> None:
    response = client.post(
        "/api/convert/pdf-to-ppt",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
        data={"page_range": "1-2"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kind"] == "pptx"
    assert payload["mode"] == "visual"
    assert payload["page_count"] == 2
    assert payload["name"].endswith(".pptx")
    data = _download(client, payload)
    assert data[:2] == b"PK"
    presentation = Presentation(io.BytesIO(data))
    assert len(presentation.slides) == 2
    assert presentation.slide_width / presentation.slide_height == pytest.approx(595 / 842, rel=2e-3)
    for slide in presentation.slides:
        pictures = [shape for shape in slide.shapes if shape.shape_type == MSO_SHAPE_TYPE.PICTURE]
        assert len(pictures) == 1
        picture = pictures[0]
        assert picture.width / picture.height == pytest.approx(presentation.slide_width / presentation.slide_height, rel=5e-3)
        assert picture.image.content_type.startswith("image/png")
        assert len(picture.image.blob) > 10_000
        # 高保真模式不包含可编辑文本，版式以渲染图保留
        assert not any(getattr(shape, "has_text_frame", False) and shape.text_frame.text.strip() for shape in slide.shapes)


def test_pdf_to_ppt_editable_from_reader_doc_id(client: TestClient, reader_doc: dict) -> None:
    doc_id = reader_doc["doc_id"]
    response = client.post(
        "/api/convert/pdf-to-ppt",
        data={"doc_id": doc_id, "mode": "editable"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kind"] == "pptx"
    assert payload["mode"] == "editable"
    assert payload["page_count"] == 3
    assert payload["text_blocks"] > 0
    assert payload["images"] >= 1

    data = _download(client, payload)
    presentation = Presentation(io.BytesIO(data))
    assert len(presentation.slides) == 3
    texts = _slide_texts(presentation)
    combined = "\n".join(texts)
    assert "PDF Studio 多页转换测试" in combined
    assert "全文搜索" in combined
    assert "Searchable Zebra 2026" in combined
    assert "BoldMarker 2026" in combined

    # 粗体与颜色信息被保留，且页面 3 的图片被重建为可选中图片对象。
    bold_runs = []
    for slide in presentation.slides:
        for shape in slide.shapes:
            if not getattr(shape, "has_text_frame", False):
                continue
            for paragraph in shape.text_frame.paragraphs:
                for run in paragraph.runs:
                    if "BoldMarker" in run.text:
                        bold_runs.append(run)
    assert bold_runs, "未在 PPTX 中找到 BoldMarker 文本 run"
    assert any(run.font.bold is True for run in bold_runs)
    colored = [run for run in bold_runs if run.font.color and run.font.color.type is not None]
    assert colored, "未保留文字颜色"
    third_slide_pictures = [
        shape
        for shape in presentation.slides[2].shapes
        if shape.shape_type == MSO_SHAPE_TYPE.PICTURE
    ]
    assert len(third_slide_pictures) >= 1


# ---------------------------------------------------------------------------
# 6. PDF 阅读器
# ---------------------------------------------------------------------------


def test_reader_open_info_render_thumb_search(client: TestClient, reader_doc: dict) -> None:
    info = reader_doc
    doc_id = info["doc_id"]
    assert info["page_count"] == 3
    assert info["filename"] == "测试文档 PDF.pdf"
    assert info["size_bytes"] > 0
    assert len(info["pages"]) == 3
    assert info["pages"][0]["width"] == pytest.approx(595, abs=0.1)
    assert info["pages"][0]["height"] == pytest.approx(842, abs=0.1)
    assert [entry["page"] for entry in info["toc"]] == [1, 2, 3]
    assert info["toc"][2]["level"] == 2
    assert info["metadata"]["title"] == "PDF Studio 测试文档"

    fetched = client.get(f"/api/reader/{doc_id}/info")
    assert fetched.status_code == 200
    assert fetched.json()["doc_id"] == doc_id

    # 高清 PNG：dpi=96 时的像素尺寸应与 PDF 页面点尺寸成比例
    png = client.get(f"/api/reader/{doc_id}/page/1", params={"dpi": 96, "format": "png"})
    assert png.status_code == 200
    assert png.headers["content-type"].startswith("image/png")
    with Image.open(io.BytesIO(png.content)) as image:
        assert image.format == "PNG"
        assert abs(image.width - 595 * 96 / 72) <= 2
        assert abs(image.height - 842 * 96 / 72) <= 2
        assert int(png.headers["x-image-width"]) == image.width
        assert image.convert("L").getextrema()[0] < 100

    # WebP 渲染
    webp = client.get(f"/api/reader/{doc_id}/page/2", params={"dpi": 96, "format": "webp"})
    assert webp.status_code == 200
    assert webp.headers["content-type"].startswith("image/webp")
    assert webp.content[:4] == b"RIFF" and webp.content[8:12] == b"WEBP"
    with Image.open(io.BytesIO(webp.content)) as image:
        assert image.format == "WEBP"
        assert image.width > 700

    # 视图旋转 90°：像素宽高互换
    rotated = client.get(
        f"/api/reader/{doc_id}/page/1", params={"dpi": 96, "format": "png", "rotation": 90}
    )
    assert rotated.status_code == 200
    with Image.open(io.BytesIO(rotated.content)) as image:
        assert abs(image.width - 842 * 96 / 72) <= 2
        assert abs(image.height - 595 * 96 / 72) <= 2
    invalid_rotation = client.get(
        f"/api/reader/{doc_id}/page/1", params={"rotation": 45}
    )
    assert invalid_rotation.status_code == 400
    bad_page = client.get(f"/api/reader/{doc_id}/page/9")
    assert bad_page.status_code == 404
    assert bad_page.json()["code"] == "page_out_of_range"
    missing_doc = client.get("/api/reader/no-such-doc/info")
    assert missing_doc.status_code == 404
    assert missing_doc.json()["code"] == "reader_session_not_found"

    # 缩略图
    thumb = client.get(f"/api/reader/{doc_id}/thumb/1")
    assert thumb.status_code == 200
    assert thumb.headers["content-type"].startswith("image/png")
    with Image.open(io.BytesIO(thumb.content)) as image:
        assert max(image.size) <= 235
        assert image.width / image.height == pytest.approx(595 / 842, rel=0.02)
        assert min(image.size) >= 100

    # 全文搜索：中文 4 处命中，分布在第 1、2、3 页
    search = client.get(f"/api/reader/{doc_id}/search", params={"q": "全文搜索"})
    assert search.status_code == 200, search.text
    result = search.json()
    assert result["query"] == "全文搜索"
    assert result["total"] == len(result["results"]) == 4
    assert result["truncated"] is False
    assert sorted({item["page"] for item in result["results"]}) == [1, 2, 3]
    assert [item["index"] for item in result["results"]] == [0, 1, 2, 3]
    for item in result["results"]:
        assert item["snippet"].replace(" ", "").find("全文搜索") >= 0
        assert isinstance(item["rects"], list) and len(item["rects"]) == 1
        x0, y0, x1, y1 = item["rects"][0]
        assert 0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1
        assert x1 - x0 > 0.02 and y1 - y0 > 0.005

    # 大小写不敏感、英文命中与高亮区域确有正文像素
    zebra = client.get(f"/api/reader/{doc_id}/search", params={"q": "zebra"})
    assert zebra.status_code == 200
    zebra_json = zebra.json()
    assert zebra_json["total"] == 1
    zebra_hit = zebra_json["results"][0]
    assert zebra_hit["page"] == 2 and "Zebra" in zebra_hit["snippet"]
    rect = zebra_hit["rects"][0]
    page_pix = client.get(
        f"/api/reader/{doc_id}/page/2", params={"zoom": 1.0, "format": "png"}
    )
    with Image.open(io.BytesIO(page_pix.content)) as page_image:
        width, height = page_image.size
        crop_box = (
            max(0, int(rect[0] * width) - 2),
            max(0, int(rect[1] * height) - 2),
            min(width, int(rect[2] * width) + 2),
            min(height, int(rect[3] * height) + 2),
        )
        crop = page_image.convert("L").crop(crop_box)
        assert crop.getextrema()[0] < 100, "高亮框没有覆盖到实际文字"

    # 视图旋转后高亮框按顺时针 90° 转换：(x0,y0,x1,y1) → (1-y1, x0, 1-y0, x1)
    zebra_rot = client.get(
        f"/api/reader/{doc_id}/search", params={"q": "Zebra", "rotation": 90}
    )
    assert zebra_rot.status_code == 200
    rotated_rect = zebra_rot.json()["results"][0]["rects"][0]
    expected_rect = [1 - rect[3], rect[0], 1 - rect[1], rect[2]]
    assert rotated_rect == pytest.approx(expected_rect, abs=1e-5)

    empty = client.get(f"/api/reader/{doc_id}/search", params={"q": "没有这个关键词xy"})
    assert empty.status_code == 200
    assert empty.json()["total"] == 0 and empty.json()["results"] == []
    blank = client.get(f"/api/reader/{doc_id}/search", params={"q": "  "})
    assert blank.status_code == 400
    assert blank.json()["code"] == "empty_search"


def test_reader_page_rotation_handles_base_rotate(client: TestClient, tmp_path: Path) -> None:
    """带 PDF 页面自带 /Rotate 的文档，搜索高亮框仍应与渲染图一致。"""

    path = tmp_path / "rotated.pdf"
    document = fitz.open()
    page = document.new_page(width=400, height=600)
    page.insert_text((50, 100), "Rotation Marker Zebra", fontsize=20, fontname="helv")
    page.set_rotation(90)
    document.save(path)
    document.close()

    opened = client.post(
        "/api/reader/open", files={"file": ("rotated.pdf", path.read_bytes(), "application/pdf")}
    )
    assert opened.status_code == 200, opened.text
    info = opened.json()
    doc_id = info["doc_id"]
    assert info["pages"][0]["width"] == pytest.approx(600, abs=0.1)
    assert info["pages"][0]["height"] == pytest.approx(400, abs=0.1)
    page_pix = client.get(f"/api/reader/{doc_id}/page/1", params={"zoom": 1.0})
    with Image.open(io.BytesIO(page_pix.content)) as image:
        assert image.size == (600, 400)
    hit = client.get(f"/api/reader/{doc_id}/search", params={"q": "Zebra"}).json()["results"][0]
    x0, y0, x1, y1 = hit["rects"][0]
    with Image.open(io.BytesIO(page_pix.content)) as image:
        width, height = image.size
        crop = image.convert("L").crop(
            (int(x0 * width) - 3, int(y0 * height) - 3, int(x1 * width) + 3, int(y1 * height) + 3)
        )
        assert crop.getextrema()[0] < 100
    # 旋转 90° 后页面实际由 600×400 变成 400×600
    page_rot = client.get(
        f"/api/reader/{doc_id}/page/1", params={"zoom": 1.0, "rotation": 90}
    )
    with Image.open(io.BytesIO(page_rot.content)) as image:
        assert image.size == (400, 600)
    hit_rot = client.get(
        f"/api/reader/{doc_id}/search", params={"q": "Zebra", "rotation": 90}
    ).json()["results"][0]
    rx0, ry0, rx1, ry1 = hit_rot["rects"][0]
    assert rx0 == pytest.approx(1 - y1, abs=1e-5)
    assert ry0 == pytest.approx(x0, abs=1e-5)


# ---------------------------------------------------------------------------
# 7. Word / PPT → PDF：真实引擎端到端 + 模拟回退逻辑
# ---------------------------------------------------------------------------


def _engine_available(engine_info: dict, section: str) -> bool:
    return bool(engine_info.get(section, {}).get("available"))


def test_office_word_to_pdf_engine_or_graceful(
    client: TestClient, assets: dict[str, Path], engine_info: dict
) -> None:
    before = office_service._pids_for_names(("WINWORD.EXE", "wps.exe", "wpsoffice.exe"))
    response = client.post(
        "/api/convert/word-to-pdf",
        files={
            "file": (
                "中文测试文档.docx",
                assets["docx"].read_bytes(),
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            )
        },
    )
    if _engine_available(engine_info, "word"):
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["kind"] == "pdf"
        assert payload["name"].endswith(".pdf")
        assert payload["engine"]
        assert payload["page_count"] >= 1
        pdf = fitz.open(stream=_download(client, payload), filetype="pdf")
        try:
            assert pdf.page_count >= 1
            text = "\n".join(page.get_text() for page in pdf)
            assert "PDF Studio" in text
            assert "Word 转换测试" in text
            assert "中文段落" in text
        finally:
            pdf.close()
        after = office_service._pids_for_names(("WINWORD.EXE", "wps.exe", "wpsoffice.exe"))
        # 只应清理本次转换新建的进程；如果本机原本就有用户打开的 Word，不应对其做任何处理。
        assert not (after - before), f"Word 转换后残留新进程：{after - before}"
    else:
        assert response.status_code == 422
        body = response.json()
        assert body["code"] == "no_office_engine"
        assert "未检测到" in body["detail"]
        assert "LibreOffice" in body["detail"] or "WPS" in body["detail"]


def test_office_ppt_to_pdf_engine_or_graceful(
    client: TestClient, assets: dict[str, Path], engine_info: dict
) -> None:
    before = office_service._pids_for_names(("POWERPNT.EXE", "wpp.exe", "wps.exe", "wpsoffice.exe"))
    response = client.post(
        "/api/convert/ppt-to-pdf",
        files={
            "file": (
                "中文演示文稿.pptx",
                assets["pptx"].read_bytes(),
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            )
        },
    )
    if _engine_available(engine_info, "powerpoint"):
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["kind"] == "pdf"
        assert payload["name"].endswith(".pdf")
        assert payload["engine"]
        assert payload["page_count"] >= 2
        pdf = fitz.open(stream=_download(client, payload), filetype="pdf")
        try:
            assert pdf.page_count >= 2
            text = "\n".join(page.get_text() for page in pdf)
            assert "PDF Studio PPT 转换测试" in text
            assert "Second slide 第二页" in text
        finally:
            pdf.close()
        after = office_service._pids_for_names(("POWERPNT.EXE", "wpp.exe", "wps.exe", "wpsoffice.exe"))
        assert not (after - before), f"PPT 转换后残留新进程：{after - before}"
    else:
        assert response.status_code == 422
        body = response.json()
        assert body["code"] == "no_office_engine"
        assert "未检测到" in body["detail"]


def _fake_engine(
    identifier: str,
    name: str,
    *,
    kind: str = "com",
    available: bool = True,
    progid: str | None = "Fake.Application",
) -> dict:
    return {
        "id": identifier,
        "name": name,
        "vendor": "fake",
        "kind": kind,
        "available": available,
        "detail": "mock",
        "prog_id": progid if kind == "com" else None,
        "path": None,
        "registered_prog_ids": [progid] if kind == "com" and progid else [],
        "process_names": [],
    }


def _write_fake_pdf(path: Path) -> None:
    document = fitz.open()
    document.new_page().insert_text((72, 72), "LibreOffice fallback mock PDF")
    document.save(path)
    document.close()


def test_office_mock_com_fails_then_libreoffice_succeeds(
    assets: dict[str, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_engines = [
        _fake_engine("microsoft_word", "Microsoft Word"),
        _fake_engine("libreoffice", "LibreOffice Writer", kind="cli", progid=None),
    ]
    calls: list[str] = []

    def fail_com(*_args, **_kwargs):
        calls.append("com")
        raise RuntimeError("模拟 COM 不可用")

    def fake_libreoffice(input_path: Path, output_path: Path, kind: str):
        calls.append(f"libreoffice:{kind}")
        assert kind == "word"
        assert Path(input_path).exists()
        _write_fake_pdf(Path(output_path))

    monkeypatch.setattr(office_service, "_detect_word_engines", lambda: fake_engines)
    monkeypatch.setattr(office_service, "_convert_with_word_com", fail_com)
    monkeypatch.setattr(office_service, "_convert_with_libreoffice", fake_libreoffice)
    output = tmp_path / "fallback.pdf"
    result = office_service.convert_word_to_pdf(assets["docx"], output)
    assert calls == ["com", "libreoffice:word"]
    assert result["engine"] == "LibreOffice Writer"
    assert result["fallback"] is True
    assert result["page_count"] == 1
    assert result["attempts"] and "Microsoft Word" in result["attempts"][0]
    assert output.exists() and output.stat().st_size > 0


def test_office_mock_all_engines_fail_or_missing(
    assets: dict[str, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_engines = [
        _fake_engine("microsoft_word", "Microsoft Word"),
        _fake_engine("libreoffice", "LibreOffice Writer", kind="cli", progid=None),
    ]

    def fail_com(*_args, **_kwargs):
        raise RuntimeError("COM 示例失败")

    def fail_libreoffice(*_args, **_kwargs):
        raise RuntimeError("soffice 示例失败")

    monkeypatch.setattr(office_service, "_detect_word_engines", lambda: fake_engines)
    monkeypatch.setattr(office_service, "_convert_with_word_com", fail_com)
    monkeypatch.setattr(office_service, "_convert_with_libreoffice", fail_libreoffice)
    output = tmp_path / "failed.pdf"
    with pytest.raises(PDFStudioError) as excinfo:
        office_service.convert_word_to_pdf(assets["docx"], output)
    error = excinfo.value
    assert error.code == "office_conversion_failed"
    assert error.status_code == 422
    assert "Microsoft Word" in error.message and "LibreOffice Writer" in error.message
    assert "COM 示例失败" in error.message and "soffice 示例失败" in error.message
    assert not output.exists(), "失败后不应留下半成品 PDF"

    # 一个引擎都没有：给出清晰的中文安装建议。
    monkeypatch.setattr(
        office_service,
        "_detect_word_engines",
        lambda: [
            _fake_engine("microsoft_word", "Microsoft Word", available=False, progid=None),
            _fake_engine("libreoffice", "LibreOffice Writer", kind="cli", available=False, progid=None),
        ],
    )
    with pytest.raises(PDFStudioError) as missing:
        office_service.convert_word_to_pdf(assets["docx"], tmp_path / "none.pdf")
    assert missing.value.code == "no_office_engine"
    assert "未检测到可用的" in missing.value.message
    assert "LibreOffice" in missing.value.message


def test_office_mock_ppt_fallback(
    assets: dict[str, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_engines = [
        _fake_engine("microsoft_powerpoint", "Microsoft PowerPoint", progid="PowerPoint.Application"),
        _fake_engine("libreoffice", "LibreOffice Impress", kind="cli", progid=None),
    ]
    calls: list[str] = []

    def fail_com(*_args, **_kwargs):
        calls.append("ppt-com")
        raise RuntimeError("模拟 PowerPoint COM 异常")

    def fake_libreoffice(input_path: Path, output_path: Path, kind: str):
        calls.append(f"libreoffice:{kind}")
        assert kind == "ppt"
        _write_fake_pdf(Path(output_path))

    monkeypatch.setattr(office_service, "_detect_powerpoint_engines", lambda: fake_engines)
    monkeypatch.setattr(office_service, "_convert_with_powerpoint_com", fail_com)
    monkeypatch.setattr(office_service, "_convert_with_libreoffice", fake_libreoffice)
    output = tmp_path / "ppt-fallback.pdf"
    result = office_service.convert_ppt_to_pdf(assets["pptx"], output)
    assert calls == ["ppt-com", "libreoffice:ppt"]
    assert result["engine"] == "LibreOffice Impress"
    assert result["fallback"] is True
    assert output.exists() and output.stat().st_size > 0


# ---------------------------------------------------------------------------
# 8. 历史记录与接口细节
# ---------------------------------------------------------------------------


def test_history_records_download_delete_and_404(client: TestClient) -> None:
    response = client.get("/api/history")
    assert response.status_code == 200
    body = response.json()
    assert body["total"] >= 4
    items = body["items"]
    assert any(item["operation"] == "images-to-pdf" for item in items)
    for item in items:
        assert {"id", "operation", "source_names", "output_name", "file_id", "output_kind", "mime", "size_bytes", "created_at"} <= set(item)
        assert len(item["file_id"]) == 32
        assert all(char in "0123456789abcdef" for char in item["file_id"])
    first = items[0]
    raw = _download(client, {"file_id": first["file_id"]})
    assert len(raw) == first["size_bytes"]

    removed = client.delete(f"/api/history/{first['id']}")
    assert removed.status_code == 200
    assert removed.json()["ok"] is True
    assert client.delete(f"/api/history/{first['id']}").status_code == 404
    remaining = client.get("/api/history").json()
    assert all(item["id"] != first["id"] for item in remaining["items"])
    assert remaining["total"] == body["total"] - 1

    # 无效文件编号不会导致路径穿越或 500
    assert client.get("/api/files/..%2F..%2Fetc%2Fpasswd/download").status_code == 404
    assert client.get("/api/files/not-a-file-id/download").status_code == 404


def test_convert_validation_errors_are_chinese(client: TestClient, assets: dict[str, Path]) -> None:
    wrong = client.post(
        "/api/convert/images-to-pdf",
        files={"files": ("note.txt", b"hello", "text/plain")},
    )
    assert wrong.status_code == 400
    assert wrong.json()["code"] == "unsupported_format"
    assert "仅支持" in wrong.json()["detail"]

    bad_gap = client.post(
        "/api/convert/pdf-to-long-image",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
        data={"page_gap": "999"},
    )
    assert bad_gap.status_code == 400
    assert bad_gap.json()["code"] == "invalid_gap"
    assert "0–200" in bad_gap.json()["detail"]

    bad_mode = client.post(
        "/api/convert/pdf-to-ppt",
        files={"file": ("测试文档 PDF.pdf", assets["pdf"].read_bytes(), "application/pdf")},
        data={"mode": "unknown"},
    )
    assert bad_mode.status_code == 400 and bad_mode.json()["code"] == "invalid_ppt_mode"

    missing_engine = client.post("/api/engines/not-a-route")
    assert missing_engine.status_code in {404, 405}


# ---------------------------------------------------------------------------
# 9. 桌面入口 JS API（使用假的 pywebview 窗口，不弹出真实对话框）
# ---------------------------------------------------------------------------


def test_desktop_api_save_as_reveal_and_open_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app import DesktopApi

    file_id = "a" * 32
    source = storage.output_path_for(file_id, "桌面另存为测试.pdf")
    payload = b"%PDF-1.4\n% PDF Studio desktop API copy test\n"
    source.write_bytes(payload)
    try:
        class FakeWindow:
            def __init__(self) -> None:
                self.result: list[str] | None = None
                self.dialog_kwargs: dict = {}

            def create_file_dialog(self, dialog_type, **kwargs):
                self.dialog_args = (dialog_type, kwargs)
                self.dialog_kwargs = kwargs
                return self.result

        api = DesktopApi()
        # pywebview 会递归反射公开属性；窗口引用必须使用下划线前缀，避免深入到 native/AccessibilityObject。
        assert not hasattr(api, "window")
        assert api._window is None
        # 未绑定窗口时给出清晰提示而不是抛异常
        not_ready = api.save_as(file_id, "建议文件名.pdf")
        assert not_ready["ok"] is False and "尚未就绪" in not_ready["message"]

        window = FakeWindow()
        api.bind(window)
        assert api._window is window
        target = tmp_path / "用户保存的位置.pdf"
        window.result = [str(target)]
        saved = api.save_as(file_id, "建议文件名.pdf")
        assert saved["ok"] is True
        assert Path(saved["path"]) == target
        assert target.read_bytes() == payload
        assert window.dialog_kwargs["save_filename"] == "建议文件名.pdf"
        assert any("PDF" in item for item in window.dialog_kwargs["file_types"])

        # 用户没有写后缀时自动补全源文件后缀
        no_suffix_target = tmp_path / "自动补全后缀"
        window.result = [str(no_suffix_target)]
        saved2 = api.save_as(file_id, "另一份.pdf")
        assert saved2["ok"] is True
        assert Path(saved2["path"]) == no_suffix_target.with_suffix(".pdf")
        assert no_suffix_target.with_suffix(".pdf").read_bytes() == payload

        # 取消保存不是错误
        window.result = None
        assert api.save_as(file_id, "任意.pdf") == {"ok": False, "canceled": True}

        # 非法 file_id 不会越权访问文件
        invalid = api.save_as("../not-allowed", "x.pdf")
        assert invalid["ok"] is False and "文件编号" in invalid["message"]

        # 打开输出目录与定位输出文件只调用受控的 storage.reveal_path
        seen: list[Path] = []
        monkeypatch.setattr(storage, "reveal_path", lambda path: seen.append(Path(path)))
        assert api.reveal_output(file_id)["ok"] is True
        assert seen[-1] == source.resolve()
        assert api.open_output_folder()["ok"] is True
        assert seen[-1] == config.OUTPUT_DIR.resolve()
    finally:
        storage.remove_quietly(source)


@pytest.mark.parametrize("custom,expected", [
    (" 季度汇报 ", "季度汇报.pdf"),
    ("季度汇报.PDF.pdf", "季度汇报.pdf"),
    (' .报<>:"|?*\x01告. ', "报告.pdf"),
    ("../../..\\安全.pdf", "安全.pdf"),
    ("CON", "_CON.pdf"),
    (" . . ", "默认.pdf"),
    ("<>:*?", "默认.pdf"),
    (None, "默认.pdf"),
])
def test_custom_output_name_normalization(custom, expected):
    assert storage.resolve_output_filename(custom, "默认", ".pdf") == expected


def test_custom_output_name_exports(client, assets, monkeypatch, tmp_path):
    from urllib.parse import unquote
    from backend.services import ocr_service

    def check(response, expected):
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["name"] == expected
        download = client.get(f"/api/files/{result['file_id']}/download")
        assert download.status_code == 200 and download.content
        assert expected in unquote(download.headers["content-disposition"])
        records = client.get("/api/history").json()["items"]
        assert next(r for r in records if r["file_id"] == result["file_id"])["output_name"] == expected

    check(client.post("/api/convert/images-to-pdf", files={"files": ("a.png", _make_png_bytes(), "image/png")},
                      data={"output_name": "../季度汇报.PDF"}), "季度汇报.pdf")
    for mode, ext in [("long", "jpg"), ("pages", "zip")]:
        check(client.post("/api/convert/pdf-to-long-image",
                          files={"file": ("a.pdf", assets["pdf"].read_bytes(), "application/pdf")},
                          data={"mode": mode, "dpi": "100", "output_name": "图册"}), f"图册.{ext}")

    job = ocr_service.OCRJob(
        job_id="test", job_dir=tmp_path, source_type="pdf", source_names=["a.pdf"],
        source_label="a.pdf", page_numbers=[1], dpi=150, created_at="", created_ts=0,
        profile=None, pdf_path=assets["pdf"], image_paths=[],
        pages=[{"page": 1, "text": "正文", "width": 600, "height": 800, "lines": []}], text="正文",
    )
    monkeypatch.setattr(ocr_service.ocr_service, "get_job", lambda _: job)
    for fmt in ("txt", "md", "docx"):
        check(client.post("/api/ocr/export", json={
            "job_id": "test", "format": fmt, "output_name": f"识别.{fmt.upper()}",
        }), f"识别.{fmt}")
    check(client.post("/api/ocr/searchable-pdf", json={"job_id": "test", "output_name": "检索"}), "检索.pdf")
    for kind, fmt in [("summary", "md"), ("chat", "docx")]:
        check(client.post("/api/ai/export", json={"title": "标题", "content": "正文", "kind": kind,
                                                  "format": fmt, "output_name": "笔记"}), f"笔记.{fmt}")


@pytest.mark.parametrize("tool,ext", [("word", "docx"), ("ppt", "pptx")])
def test_custom_output_name_office(client, assets, monkeypatch, tool, ext):
    def fake_office(source, target):
        assert source.exists()
        _write_fake_pdf(target)
        return {"engine": "test"}

    monkeypatch.setattr(office_service, f"convert_{tool}_to_pdf", fake_office)
    for endpoint, source, target in [(f"{tool}-to-pdf", ext, "pdf"), (f"pdf-to-{tool}", "pdf", ext)]:
        response = client.post(
            f"/api/convert/{endpoint}",
            files={"file": (f"source.{source}", assets[source].read_bytes())},
            data={"output_name": "计划.v2", "page_range": "1"},
        )
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["name"] == f"计划.v2.{target}"
        assert _download(client, result)
