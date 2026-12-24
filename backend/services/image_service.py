"""图片与 PDF 的双向转换服务。

包含：

* 多格式图片（含透明通道、EXIF 方向、动图首帧）合成 PDF；
* PDF 转长图 JPG（单张长图 / 逐页 ZIP），以及超长图降采样与分段打包保护。
"""

from __future__ import annotations

import io
import math
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Sequence

import pymupdf as fitz
from PIL import Image, ImageColor, ImageOps

from .. import config
from ..errors import PDFStudioError
from .pdf_utils import parse_page_range

A4_POINTS = (595.2756, 841.8898)
JPEG_MAX_SIDE = 65535


@dataclass(frozen=True)
class ImageLimits:
    """长图输出保护限制。"""

    max_height: int = JPEG_MAX_SIDE
    max_width: int = JPEG_MAX_SIDE
    max_pixels: int = 60_000_000


def default_image_limits() -> ImageLimits:
    return ImageLimits(
        max_height=JPEG_MAX_SIDE,
        max_width=JPEG_MAX_SIDE,
        max_pixels=min(config.LONG_IMAGE_MAX_PIXELS, 60_000_000),
    )


def _ensure_success(result: Any, source: Path) -> None:
    if not result:
        raise PDFStudioError(f"无法读取图片“{source.name}”，文件可能已损坏", code="invalid_image")


# ---------------------------------------------------------------------------
# 图片 → PDF
# ---------------------------------------------------------------------------


def _load_image_for_pdf(path: Path) -> Image.Image:
    """读取首帧、应用 EXIF 方向、把透明通道合成到白底并返回 RGB 图像。"""

    try:
        with Image.open(path) as src:
            try:
                src.seek(0)  # 动图（GIF / 动态 WebP）取首帧
            except Exception:
                pass
            src.load()
            try:
                image = ImageOps.exif_transpose(src)
            except Exception:
                image = src.copy()
            if image.mode == "P":
                if "transparency" in image.info:
                    image = image.convert("RGBA")
                else:
                    image = image.convert("RGB")
            elif image.mode in {"RGBA", "LA", "PA"} or "transparency" in image.info:
                image = image.convert("RGBA")
            elif image.mode != "RGB":
                image = image.convert("RGB")
            if image.mode == "RGBA":
                background = Image.new("RGB", image.size, (255, 255, 255))
                background.paste(image, mask=image.getchannel("A"))
                image = background
            elif image.mode != "RGB":
                image = image.convert("RGB")
            else:
                image = image.copy()
            return image
    except PDFStudioError:
        raise
    except Exception as exc:
        raise PDFStudioError(
            f"无法读取图片“{path.name}”，请确认它是有效的图片文件",
            code="invalid_image",
        ) from exc


def _image_to_jpeg_bytes(image: Image.Image, quality: int = 95) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=quality, optimize=True, subsampling=0)
    return buffer.getvalue()


def load_normalized_image(path: Path | str) -> Image.Image:
    """供 OCR 等服务复用：取首帧、校正 EXIF、透明背景合成为白底 RGB。"""

    return _load_image_for_pdf(Path(path))


def _margin_to_points(margin: float, unit: str) -> float:
    if unit == "mm":
        return float(margin) * 72.0 / 25.4
    if unit == "px":
        return float(margin) * 72.0 / 96.0
    raise PDFStudioError("边距单位仅支持 px 或 mm", code="invalid_margin")


def images_to_pdf(
    image_paths: Sequence[Path | str],
    output_path: Path | str,
    *,
    page_mode: str = "original",
    orientation: str = "portrait",
    margin: float = 0,
    margin_unit: str = "mm",
) -> dict[str, Any]:
    """按传入顺序把多张图片合成为 PDF。

    ``page_mode=original``：页面尺寸与（EXIF 校正后的）原图等比，按 96 DPI 映射为 PDF 点；
    ``page_mode=a4``：A4 纵向或横向，图片等比居中，四周可设置边距。
    """

    paths = [Path(p) for p in image_paths]
    if not paths:
        raise PDFStudioError("请至少选择一张图片", code="no_images")
    if page_mode not in {"original", "a4"}:
        raise PDFStudioError("页面尺寸仅支持 original（原图）或 a4", code="invalid_page_mode")
    if orientation not in {"portrait", "landscape"}:
        raise PDFStudioError("A4 方向仅支持 portrait（纵向）或 landscape（横向）", code="invalid_orientation")
    if page_mode == "a4":
        try:
            margin_value = float(margin)
        except (TypeError, ValueError) as exc:
            raise PDFStudioError("边距必须为数字", code="invalid_margin") from exc
        if not math.isfinite(margin_value) or margin_value < 0:
            raise PDFStudioError("边距不能为负数", code="invalid_margin")
        margin_pt = _margin_to_points(margin_value, margin_unit)
    else:
        margin_value = 0.0
        margin_unit = "mm"
        margin_pt = 0.0

    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    doc = fitz.open()
    page_info: list[dict[str, Any]] = []
    try:
        for index, path in enumerate(paths):
            image = _load_image_for_pdf(path)
            iw, ih = image.size
            if iw < 1 or ih < 1:
                raise PDFStudioError(f"图片“{path.name}”尺寸无效", code="invalid_image")
            if page_mode == "original":
                # 96 DPI 把像素映射到 PDF 点，保证图像清晰度且页面宽高比与原图一致。
                scale = 72.0 / config.IMAGE_DPI
                longest = max(iw, ih) * scale
                if longest > 14400:  # PDF 规范单页最大 200 英寸
                    scale *= 14400.0 / longest
                page_w, page_h = iw * scale, ih * scale
                dest_rect = fitz.Rect(0, 0, page_w, page_h)
            else:
                base_w, base_h = A4_POINTS
                page_w, page_h = (base_w, base_h) if orientation == "portrait" else (base_h, base_w)
                avail_w = page_w - 2 * margin_pt
                avail_h = page_h - 2 * margin_pt
                if avail_w < 24 or avail_h < 24:
                    raise PDFStudioError("边距过大，A4 页面没有足够的空间放置图片", code="invalid_margin")
                fit = min(avail_w / iw, avail_h / ih)
                draw_w, draw_h = iw * fit, ih * fit
                x = (page_w - draw_w) / 2
                y = (page_h - draw_h) / 2
                dest_rect = fitz.Rect(x, y, x + draw_w, y + draw_h)
            page = doc.new_page(width=page_w, height=page_h)
            page.insert_image(dest_rect, stream=_image_to_jpeg_bytes(image), keep_proportion=True)
            page_info.append(
                {
                    "source": path.name,
                    "width": round(page_w, 3),
                    "height": round(page_h, 3),
                    "image_width": iw,
                    "image_height": ih,
                    "rect": [round(v, 3) for v in dest_rect],
                }
            )
        doc.save(str(output), garbage=4, deflate=True)
    except PDFStudioError:
        doc.close()
        _remove_partial(output)
        raise
    except Exception as exc:
        doc.close()
        _remove_partial(output)
        raise PDFStudioError(f"图片合成 PDF 失败：{exc}", code="image_to_pdf_failed") from exc
    doc.close()
    return {
        "page_count": len(paths),
        "page_mode": page_mode,
        "orientation": orientation if page_mode == "a4" else "auto",
        "margin": margin_value,
        "margin_unit": margin_unit,
        "pages": page_info,
    }


# ---------------------------------------------------------------------------
# 长图保护：纯函数，便于单元测试
# ---------------------------------------------------------------------------


def page_pixels_for(page_sizes: Sequence[tuple[float, float]], dpi: int) -> list[tuple[int, int]]:
    """把每页的 PDF 点尺寸换算为指定 DPI 下的像素尺寸。"""

    scale = float(dpi) / 72.0
    return [
        (max(1, int(round(float(width) * scale))), max(1, int(round(float(height) * scale))))
        for width, height in page_sizes
    ]


def measure_canvas(page_pixels: Sequence[tuple[int, int]], gap: int) -> dict[str, int]:
    """计算竖排拼接后的画布尺寸。"""

    width = max((width for width, _ in page_pixels), default=0)
    height = sum(height for _, height in page_pixels) + max(0, gap) * max(0, len(page_pixels) - 1)
    return {"width": width, "height": height, "pixels": width * height}


def over_limit_reasons(width: int, height: int, limits: ImageLimits) -> list[str]:
    reasons: list[str] = []
    if width > limits.max_width:
        reasons.append("width")
    if height > limits.max_height:
        reasons.append("height")
    if width * height > limits.max_pixels:
        reasons.append("pixels")
    return reasons


def fit_single_image_dims(width: int, height: int, limits: ImageLimits) -> tuple[int, int, float]:
    """把单张图片等比缩放到单张 JPG 保护限制内。"""

    width = max(1, int(width))
    height = max(1, int(height))
    scale = min(
        1.0,
        limits.max_width / width,
        limits.max_height / height,
        math.sqrt(limits.max_pixels / max(1, width * height)),
    )
    target_w = max(1, int(math.floor(width * scale)))
    target_h = max(1, int(math.floor(height * scale)))
    # 浮点舍入边界保护
    while target_w > limits.max_width or target_h > limits.max_height or target_w * target_h > limits.max_pixels:
        target_w = max(1, target_w - 1)
        target_h = max(1, int(math.floor(height * (target_w / width))))
    if target_w == 1 and target_h * 1 > limits.max_pixels:
        target_h = max(1, limits.max_pixels)
    return target_w, target_h, (target_w * target_h) / max(1, width * height)


def plan_downscale(
    page_pixels: Sequence[tuple[int, int]], gap: int, limits: ImageLimits
) -> dict[str, Any]:
    """为单张超长图计算等比降采样方案，保证最终画布严格不超过限制。"""

    original = measure_canvas(page_pixels, gap)
    reasons = over_limit_reasons(original["width"], original["height"], limits)
    scale = 1.0
    if reasons:
        scale = min(
            1.0,
            limits.max_width / max(1, original["width"]),
            limits.max_height / max(1, original["height"]),
            math.sqrt(limits.max_pixels / max(1, original["pixels"])),
        )
    for _ in range(80):
        target_pages = [
            (max(1, int(math.floor(width * scale))), max(1, int(math.floor(height * scale))))
            for width, height in page_pixels
        ]
        target_gap = max(0, int(math.floor(gap * scale)))
        canvas = measure_canvas(target_pages, target_gap)
        if not over_limit_reasons(canvas["width"], canvas["height"], limits) or all(
            value <= 1 for value in (canvas["width"], canvas["height"])
        ):
            return {
                "scale": scale,
                "target_pages": target_pages,
                "gap": target_gap,
                "width": canvas["width"],
                "height": canvas["height"],
                "pixels": canvas["pixels"],
                "original_width": original["width"],
                "original_height": original["height"],
                "original_pixels": original["pixels"],
                "reasons": reasons,
                "downscaled": scale < 0.999999,
            }
        scale *= 0.985
    # 极端限制下退化为 1px 页面；正常情况下不会走到这里。
    target_pages = [(1, 1) for _ in page_pixels]
    return {
        "scale": scale,
        "target_pages": target_pages,
        "gap": 0,
        "width": 1,
        "height": max(1, len(target_pages)),
        "pixels": max(1, len(target_pages)),
        "original_width": original["width"],
        "original_height": original["height"],
        "original_pixels": original["pixels"],
        "reasons": reasons,
        "downscaled": True,
    }


def plan_split(
    page_pixels: Sequence[tuple[int, int]], gap: int, limits: ImageLimits
) -> dict[str, Any]:
    """把页面按顺序尽量紧凑地打包成多张不超过限制的长图。

    如果单页本身就超过保护限制，会先仅对该页等比降采样；同一组内累计高度或像素超限时
    自动开启下一组，保证每一张 JPG 都安全。
    """

    target_pages: list[tuple[int, int]] = []
    single_downscaled = 0
    for width, height in page_pixels:
        tw, th, ratio = fit_single_image_dims(width, height, limits)
        if ratio < 0.999999:
            single_downscaled += 1
        target_pages.append((tw, th))
    safe_gap = max(0, int(gap))
    if safe_gap >= limits.max_height:
        safe_gap = max(0, limits.max_height - 1)
    groups: list[list[int]] = []
    current: list[int] = []
    for index, (width, height) in enumerate(target_pages):
        candidate = current + [index]
        candidate_width = max(target_pages[i][0] for i in candidate)
        candidate_height = sum(target_pages[i][1] for i in candidate) + safe_gap * (len(candidate) - 1)
        if candidate_width * candidate_height > limits.max_pixels or candidate_height > limits.max_height:
            if current:
                groups.append(current)
                current = [index]
            else:
                # 单页已被 fit_single_image_dims 约束，通常不会到这里，作为最终兜底。
                current = [index]
        else:
            current = candidate
    if current:
        groups.append(current)
    if not groups:
        groups = [[]]
    group_canvas = [
        measure_canvas([target_pages[i] for i in group], safe_gap) for group in groups
    ]
    return {
        "target_pages": target_pages,
        "gap": safe_gap,
        "groups": groups,
        "group_canvas": group_canvas,
        "single_downscaled": single_downscaled,
        "width": max((canvas["width"] for canvas in group_canvas), default=0),
        "height": max((canvas["height"] for canvas in group_canvas), default=0),
    }


# ---------------------------------------------------------------------------
# PDF → 长图
# ---------------------------------------------------------------------------


def _parse_color(value: str, label: str) -> tuple[int, int, int]:
    text = (value or "").strip()
    try:
        rgb = ImageColor.getrgb(text)
    except (ValueError, AttributeError) as exc:
        raise PDFStudioError(f"{label}格式不正确，请使用 #RRGGBB 十六进制颜色", code="invalid_color") from exc
    if len(rgb) == 4:
        # Alpha 被忽略；输出为不透明 JPG。
        rgb = rgb[:3]
    return int(rgb[0]), int(rgb[1]), int(rgb[2])


def _open_pdf_document(pdf_path: Path) -> fitz.Document:
    try:
        doc = fitz.open(str(pdf_path))
    except Exception as exc:
        raise PDFStudioError("无法打开 PDF：文件可能损坏或格式不正确", code="invalid_pdf") from exc
    if not getattr(doc, "is_pdf", False):
        doc.close()
        raise PDFStudioError("该文件不是有效的 PDF 文档", code="invalid_pdf")
    if getattr(doc, "needs_pass", False):
        doc.close()
        raise PDFStudioError("暂不支持加密或需要密码的 PDF，请先解除密码", code="pdf_encrypted")
    if doc.page_count < 1:
        doc.close()
        raise PDFStudioError("该 PDF 没有可导出的页面", code="empty_pdf")
    return doc


def _render_pdf_page_to_image(
    doc: fitz.Document, page_num: int, target_size: tuple[int, int]
) -> Image.Image:
    """按目标像素尺寸渲染一页（先保持比例渲染，再做高精度边界校正）。"""

    page = doc.load_page(page_num - 1)
    target_w, target_h = max(1, target_size[0]), max(1, target_size[1])
    page_w, page_h = float(page.rect.width), float(page.rect.height)
    zoom = min(target_w / max(page_w, 1e-6), target_h / max(page_h, 1e-6))
    zoom = max(zoom, 1e-4)
    try:
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False, colorspace=fitz.csRGB)
        image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    except Exception as exc:
        raise PDFStudioError(f"渲染第 {page_num} 页失败：{exc}", code="render_failed") from exc
    if image.size != (target_w, target_h):
        image = image.resize((target_w, target_h), Image.Resampling.LANCZOS)
    return image


def _compose_group(
    doc: fitz.Document,
    page_numbers: Sequence[int],
    target_sizes: Sequence[tuple[int, int]],
    *,
    gap: int,
    background: tuple[int, int, int],
    separator_color: tuple[int, int, int],
    separator_width: int = 2,
) -> Image.Image:
    canvas_info = measure_canvas(target_sizes, gap)
    canvas = Image.new("RGB", (canvas_info["width"], canvas_info["height"]), background)
    y = 0
    sep_w = max(1, int(separator_width))
    for index, (page_num, size) in enumerate(zip(page_numbers, target_sizes, strict=True)):
        page_image = _render_pdf_page_to_image(doc, page_num, size)
        x = (canvas_info["width"] - page_image.width) // 2
        canvas.paste(page_image, (x, y))
        y += page_image.height
        if index < len(page_numbers) - 1:
            if gap > 0:
                line_h = min(sep_w, gap)
                line_y = y + max(0, (gap - line_h) // 2)
                # 分隔线只画在页间隙中，不覆盖正文。
                canvas.paste(separator_color, (0, line_y, canvas.width, line_y + line_h))
            y += gap
    return canvas


def _jpeg_bytes(canvas: Image.Image, quality: int) -> bytes:
    buffer = io.BytesIO()
    canvas.save(buffer, format="JPEG", quality=int(quality), optimize=True)
    return buffer.getvalue()


def pdf_to_long_image(
    pdf_path: Path | str,
    output_base: Path | str,
    *,
    dpi: int = config.DEFAULT_LONG_IMAGE_DPI,
    page_range: str | None = None,
    page_gap: int = 16,
    background: str = "#FFFFFF",
    separator_color: str = "#D9DEE8",
    jpg_quality: int = 90,
    mode: str = "long",
    oversize_strategy: str = "downscale",
    limits: ImageLimits | None = None,
    separator_width: int = 2,
) -> dict[str, Any]:
    """把 PDF 导出为单张长图、分段长图 ZIP 或逐页 JPG ZIP。

    返回的 ``path`` 是实际输出文件（.jpg 或 .zip），并带有 ``notice`` 等提示信息。
    """

    source = Path(pdf_path)
    base = Path(output_base)
    base.parent.mkdir(parents=True, exist_ok=True)
    if dpi not in config.ALLOWED_DPI:
        raise PDFStudioError("清晰度 DPI 仅支持 100、150、200 或 300", code="invalid_dpi")
    if mode not in {"long", "pages"}:
        raise PDFStudioError("输出模式仅支持 long（单张长图）或 pages（逐页打包）", code="invalid_mode")
    if oversize_strategy not in {"downscale", "split"}:
        raise PDFStudioError("超长图策略仅支持 downscale（自动降采样）或 split（分段打包）", code="invalid_strategy")
    if not isinstance(page_gap, int) or page_gap < 0 or page_gap > 200:
        raise PDFStudioError("页间距应为 0–200 像素的整数", code="invalid_gap")
    if not isinstance(jpg_quality, int) or not 60 <= jpg_quality <= 95:
        raise PDFStudioError("JPG 质量应在 60–95 之间", code="invalid_quality")
    bg = _parse_color(background, "背景色")
    sep = _parse_color(separator_color, "分隔线颜色")
    active_limits = limits or default_image_limits()

    doc = _open_pdf_document(source)
    try:
        pages = parse_page_range(page_range, doc.page_count)
        page_sizes = [
            (float(doc.load_page(number - 1).rect.width), float(doc.load_page(number - 1).rect.height))
            for number in pages
        ]
        page_pixels = page_pixels_for(page_sizes, dpi)

        if mode == "pages":
            target_name = f"{base.name}_逐页图片.zip"
            target = base.with_name(target_name)
            scaled_count = 0
            details: list[dict[str, Any]] = []
            with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
                for page_num, (width, height) in zip(pages, page_pixels, strict=True):
                    tw, th, ratio = fit_single_image_dims(width, height, active_limits)
                    if ratio < 0.999999:
                        scaled_count += 1
                    image = _render_pdf_page_to_image(doc, page_num, (tw, th))
                    archive.writestr(f"page_{page_num:03d}.jpg", _jpeg_bytes(image, jpg_quality))
                    details.append({"page": page_num, "width": tw, "height": th})
            notice = None
            if scaled_count:
                notice = (
                    f"有 {scaled_count} 页在 {dpi} DPI 下超出单张 JPG 的保护限制，"
                    "已仅对这些页面自动等比降采样后导出。"
                )
            return {
                "path": target,
                "format": "zip",
                "zip": True,
                "mode": "pages",
                "page_count": len(pages),
                "page_numbers": pages,
                "pages": details,
                "width": max((item["width"] for item in details), default=0),
                "height": max((item["height"] for item in details), default=0),
                "downscaled": scaled_count > 0,
                "effective_dpi": dpi,
                "segments": len(pages),
                "segment_heights": [item["height"] for item in details],
                "notice": notice,
                "strategy": "pages",
                "jpg_quality": jpg_quality,
            }

        original = measure_canvas(page_pixels, page_gap)
        reasons = over_limit_reasons(original["width"], original["height"], active_limits)
        if not reasons:
            target = base.with_name(f"{base.name}_长图.jpg")
            canvas = _compose_group(
                doc,
                pages,
                page_pixels,
                gap=page_gap,
                background=bg,
                separator_color=sep,
                separator_width=separator_width,
            )
            target.write_bytes(_jpeg_bytes(canvas, jpg_quality))
            return {
                "path": target,
                "format": "jpg",
                "zip": False,
                "mode": "long",
                "page_count": len(pages),
                "page_numbers": pages,
                "width": canvas.width,
                "height": canvas.height,
                "original_width": original["width"],
                "original_height": original["height"],
                "downscaled": False,
                "effective_dpi": dpi,
                "segments": 1,
                "segment_heights": [canvas.height],
                "notice": None,
                "strategy": "none",
                "jpg_quality": jpg_quality,
            }

        reason_text = _limit_reason_text(reasons, active_limits)
        if oversize_strategy == "downscale":
            plan = plan_downscale(page_pixels, page_gap, active_limits)
            target = base.with_name(f"{base.name}_长图.jpg")
            canvas = _compose_group(
                doc,
                pages,
                plan["target_pages"],
                gap=plan["gap"],
                background=bg,
                separator_color=sep,
                separator_width=separator_width,
            )
            target.write_bytes(_jpeg_bytes(canvas, jpg_quality))
            percent = max(1, int(round(plan["scale"] * 100)))
            notice = (
                f"预计长图尺寸为 {original['width']}×{original['height']}px，{reason_text}。"
                f"已自动等比降采样到 {percent}%（{canvas.width}×{canvas.height}px，"
                f"等效约 {dpi * plan['scale']:.0f} DPI）并生成单张长图。"
            )
            return {
                "path": target,
                "format": "jpg",
                "zip": False,
                "mode": "long",
                "page_count": len(pages),
                "page_numbers": pages,
                "width": canvas.width,
                "height": canvas.height,
                "original_width": original["width"],
                "original_height": original["height"],
                "downscaled": True,
                "effective_dpi": round(dpi * plan["scale"], 2),
                "segments": 1,
                "segment_heights": [canvas.height],
                "notice": notice,
                "strategy": "downscale",
                "jpg_quality": jpg_quality,
            }

        plan = plan_split(page_pixels, page_gap, active_limits)
        parts: list[bytes] = []
        for group in plan["groups"]:
            group_sizes = [plan["target_pages"][i] for i in group]
            group_pages = [pages[i] for i in group]
            canvas = _compose_group(
                doc,
                group_pages,
                group_sizes,
                gap=plan["gap"],
                background=bg,
                separator_color=sep,
                separator_width=separator_width,
            )
            parts.append(_jpeg_bytes(canvas, jpg_quality))
        if len(parts) == 1:
            target = base.with_name(f"{base.name}_长图.jpg")
            target.write_bytes(parts[0])
            notice = (
                f"预计长图尺寸为 {original['width']}×{original['height']}px，{reason_text}。"
                "已按页面边界重新排版并保护单页尺寸，最终仍可放入单张长图。"
            )
            return {
                "path": target,
                "format": "jpg",
                "zip": False,
                "mode": "long",
                "page_count": len(pages),
                "page_numbers": pages,
                "width": plan["group_canvas"][0]["width"],
                "height": plan["group_canvas"][0]["height"],
                "original_width": original["width"],
                "original_height": original["height"],
                "downscaled": plan["single_downscaled"] > 0,
                "effective_dpi": dpi,
                "segments": 1,
                "segment_heights": [plan["group_canvas"][0]["height"]],
                "notice": notice,
                "strategy": "split",
                "jpg_quality": jpg_quality,
            }

        target = base.with_name(f"{base.name}_分段长图.zip")
        with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for index, data in enumerate(parts, start=1):
                archive.writestr(f"segment_{index:02d}.jpg", data)
        extra = ""
        if plan["single_downscaled"]:
            extra = f"其中 {plan['single_downscaled']} 张单页超出限制，已仅对这些页面等比降采样。"
        notice = (
            f"预计长图尺寸为 {original['width']}×{original['height']}px，{reason_text}。"
            f"已按页面边界自动分段为 {len(parts)} 张长图并打包为 ZIP。{extra}"
        )
        max_height = max(canvas["height"] for canvas in plan["group_canvas"])
        max_width = max(canvas["width"] for canvas in plan["group_canvas"])
        return {
            "path": target,
            "format": "zip",
            "zip": True,
            "mode": "long",
            "page_count": len(pages),
            "page_numbers": pages,
            "width": max_width,
            "height": max_height,
            "original_width": original["width"],
            "original_height": original["height"],
            "downscaled": plan["single_downscaled"] > 0,
            "effective_dpi": dpi,
            "segments": len(parts),
            "segment_heights": [canvas["height"] for canvas in plan["group_canvas"]],
            "notice": notice,
            "strategy": "split",
            "jpg_quality": jpg_quality,
        }
    except PDFStudioError:
        _cleanup_long_outputs(base)
        raise
    except Exception as exc:
        _cleanup_long_outputs(base)
        raise PDFStudioError(f"PDF 转长图失败：{exc}", code="long_image_failed") from exc
    finally:
        doc.close()


def _limit_reason_text(reasons: Iterable[str], limits: ImageLimits) -> str:
    reasons = list(reasons)
    parts: list[str] = []
    if "width" in reasons:
        parts.append(f"宽度超过 {limits.max_width}px")
    if "height" in reasons:
        parts.append(f"高度超过 JPG 单边 {limits.max_height}px 限制")
    if "pixels" in reasons:
        parts.append(f"总像素超过 {limits.max_pixels / 1_000_000:.0f}MP 内存保护线")
    return "，".join(parts) or "达到超长图保护阈值"


def _remove_partial(path: Path) -> None:
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def _cleanup_long_outputs(base: Path) -> None:
    """清理长图/打包失败时可能留下的半成品输出。"""

    for suffix in ("_长图.jpg", "_分段长图.zip", "_逐页图片.zip"):
        _remove_partial(base.with_name(f"{base.name}{suffix}"))
