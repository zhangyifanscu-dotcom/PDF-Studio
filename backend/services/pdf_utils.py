"""页码范围解析与阅读器坐标变换工具。"""

from __future__ import annotations

import re
from collections.abc import Iterable

from ..errors import PDFStudioError

_TOKEN_SPLIT = re.compile(r"[,，;；\s]+")


def parse_page_range(spec: str | None, total_pages: int) -> list[int]:
    """解析 ``1-3,5`` 形式的页码范围，返回从 1 开始、去重后的页号列表。

    ``None``、空字符串、``all`` / ``全部`` / ``*`` 表示全部页面。
    支持 ``3-``（从第 3 页到末页）与 ``-3``（从第 1 页到第 3 页）。
    """

    if total_pages < 1:
        raise PDFStudioError("文档没有可处理的页面", code="empty_document")
    raw = (spec or "").strip()
    if raw.lower() in {"", "all", "*", "全部", "所有", "所有页面"}:
        return list(range(1, total_pages + 1))

    pages: list[int] = []
    seen: set[int] = set()
    for token in _TOKEN_SPLIT.split(raw):
        if not token:
            continue
        if "-" in token:
            parts = token.split("-")
            if len(parts) != 2:
                raise PDFStudioError(
                    f"页码范围格式不正确：“{token}”，示例：1-3,5",
                    code="invalid_page_range",
                )
            left, right = parts[0].strip(), parts[1].strip()
            if not left and not right:
                raise PDFStudioError("页码范围不能为空", code="invalid_page_range")
            start = int(left) if left.isdigit() else (1 if left == "" else -1)
            end = int(right) if right.isdigit() else (total_pages if right == "" else -1)
            if start < 0 or end < 0 or start == 0 or end == 0:
                raise PDFStudioError(
                    f"页码范围“{token}”无效，页号从 1 开始",
                    code="invalid_page_range",
                )
            if start > end:
                raise PDFStudioError(
                    f"页码范围“{token}”的起始页大于结束页",
                    code="invalid_page_range",
                )
            if start > total_pages or end > total_pages:
                raise PDFStudioError(
                    f"页码范围“{token}”超出文档总页数（共 {total_pages} 页）",
                    code="page_out_of_range",
                )
            bounds = range(start, end + 1)
        else:
            if not token.isdigit() or int(token) == 0:
                raise PDFStudioError(
                    f"页码“{token}”无效，页号从 1 开始且应为数字",
                    code="invalid_page_range",
                )
            page = int(token)
            if page > total_pages:
                raise PDFStudioError(
                    f"第 {page} 页超出文档总页数（共 {total_pages} 页）",
                    code="page_out_of_range",
                )
            bounds = (page,)
        for page in bounds:
            if page not in seen:
                seen.add(page)
                pages.append(page)
    if not pages:
        raise PDFStudioError("请至少指定一个有效页码", code="invalid_page_range")
    return pages


def format_page_range(pages: Iterable[int]) -> str:
    """将页号列表压缩为易读的区间字符串（用于提示信息）。"""

    ordered = sorted(set(int(page) for page in pages))
    if not ordered:
        return ""
    chunks: list[str] = []
    start = prev = ordered[0]
    for page in ordered[1:]:
        if page == prev + 1:
            prev = page
            continue
        chunks.append(str(start) if start == prev else f"{start}-{prev}")
        start = prev = page
    chunks.append(str(start) if start == prev else f"{start}-{prev}")
    return ",".join(chunks)


def normalize_rotation(value: int | str | None) -> int:
    """把视图旋转角归一化到 0/90/180/270，非 90 度倍数时报错。"""

    try:
        angle = int(value or 0)
    except (TypeError, ValueError) as exc:
        raise PDFStudioError("旋转角度必须为 0、90、180 或 270", code="invalid_rotation") from exc
    angle %= 360
    if angle not in {0, 90, 180, 270}:
        raise PDFStudioError("旋转角度必须为 0、90、180 或 270", code="invalid_rotation")
    return angle


def rotate_normalized_rect(
    rect: tuple[float, float, float, float], rotation: int
) -> tuple[float, float, float, float]:
    """将归一化矩形按顺时针视图旋转角转换到显示坐标（原点在左上角）。"""

    x0, y0, x1, y1 = rect
    rotation = normalize_rotation(rotation)
    if rotation == 0:
        return rect
    if rotation == 90:
        return (1.0 - y1, x0, 1.0 - y0, x1)
    if rotation == 180:
        return (1.0 - x1, 1.0 - y1, 1.0 - x0, 1.0 - y0)
    return (y0, 1.0 - x1, y1, 1.0 - x0)


def clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))
