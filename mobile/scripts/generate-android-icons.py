"""生成 Android 满出血（Full-Bleed）品牌图标、自适应图标资源与启动图。

不再把带透明圆角的整张品牌图直接缩小塞进 launcher 图标（那会在深色桌面/自适应图标
背景上露出一圈黑框）。所有桌面图标都由 Pillow 直接绘制：

- 蓝青品牌渐变 #7A96FF -> #2DD4C4 铺满 100% 画布，四角完全不透明；
- 白色折角 PDF 文档位于画布安全区中心（自适应前景约占对角线 66%），线条为蓝青渐变；
- ic_launcher_foreground.png 背景透明，仅保留居中的文档图形与柔和投影；
- 同步写入 values/color 兜底色与 drawable 渐变、mipmap-anydpi-v26 自适应 XML。

仅构建环境使用，不参与应用运行时。每次修改后重新执行即可（无需 Android Studio）：
    .venv/Scripts/python.exe mobile/scripts/generate-android-icons.py
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = Path(__file__).resolve().parents[2]
SOURCE = REPO_ROOT / "assets" / "pdf_studio_1024.png"
RES = REPO_ROOT / "mobile" / "android" / "app" / "src" / "main" / "res"

# 品牌渐变（左上 -> 右下）与 Android 兜底背景色。
GRADIENT_START = (0x7A, 0x96, 0xFF)
GRADIENT_END = (0x2D, 0xD4, 0xC4)
FALLBACK_BACKGROUND = "#5B87F5"
BAR_START = (58, 101, 245)
BAR_END = (34, 188, 180)

DENSITIES = {"mdpi": 1.0, "hdpi": 1.5, "xhdpi": 2.0, "xxhdpi": 3.0, "xxxhdpi": 4.0}

DOC_ASPECT = 0.72          # 文档宽 / 高
ADAPTIVE_DOC_HEIGHT = 0.535  # 108dp 画布内约 66% 对角线，落在 66dp 安全圆内
LEGACY_DOC_HEIGHT = 0.60
ROUND_DOC_HEIGHT = 0.575
SUPERSAMPLE = 4            # 文档与线条先放大绘制再 LANCZOS 缩小，边缘更干净

NAVY = (14, 25, 44, 255)
BG = (13, 24, 43, 255)


def lerp_color(start: tuple[int, int, int], end: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    return tuple(round(start[i] + (end[i] - start[i]) * t) for i in range(3))  # type: ignore[return-value]


def gradient_base(edge: int) -> Image.Image:
    """生成 100% 画布、100% 不透明的蓝青斜向渐变。"""
    image = Image.new("RGBA", (edge, edge))
    pixels = image.load()
    denom = max(1, 2 * (edge - 1))
    for y in range(edge):
        for x in range(edge):
            color = lerp_color(GRADIENT_START, GRADIENT_END, (x + y) / denom)
            pixels[x, y] = (*color, 255)
    return image


def rounded_document_outline(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    fold: float,
    radius: float,
    steps: int = 10,
) -> list[tuple[float, float]]:
    """白色文档的外轮廓：三个圆角 + 右上角折角切口。"""
    points: list[tuple[float, float]] = []

    def arc(cx: float, cy: float, r: float, start_deg: float, end_deg: float) -> None:
        for step in range(steps + 1):
            angle = math.radians(start_deg + (end_deg - start_deg) * step / steps)
            points.append((cx + r * math.cos(angle), cy + r * math.sin(angle)))

    # 左上圆角：从左侧到顶边。
    arc(x0 + radius, y0 + radius, radius, 180, 270)
    # 顶边 -> 折角切口 -> 右边。
    points.append((x1 - fold, y0))
    points.append((x1, y0 + fold))
    # 右下圆角、左下圆角；随后多边形自动沿左边闭合到左上圆角起点。
    arc(x1 - radius, y1 - radius, radius, 0, 90)
    arc(x0 + radius, y1 - radius, radius, 90, 180)
    return points


def make_gradient_pill(width: int, height: int) -> Image.Image:
    """一条左右蓝青渐变的圆角文字线。"""
    pill = Image.new("RGBA", (max(2, width), max(2, height)), (0, 0, 0, 0))
    fill = ImageDraw.Draw(pill)
    for x in range(pill.width):
        color = lerp_color(BAR_START, BAR_END, x / max(1, pill.width - 1))
        fill.line([(x, 0), (x, pill.height - 1)], fill=(*color, 255))
    mask = Image.new("L", pill.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, pill.width - 1, pill.height - 1),
        radius=max(1, pill.height // 2),
        fill=255,
    )
    pill.putalpha(mask)
    return pill


def make_document_layer(edge: int, height_ratio: float, shadow_alpha: int) -> Image.Image:
    """透明画布上绘制居中的白色折角 PDF 文档（含柔和投影）。

    画面内容约占 108dp 画布的 38.5% x 53.5%，外接矩形对角线约 66%；
    在 72dp 可见裁切圆内仍完整显示，四周留白适合各厂商自适应图标遮罩。
    """
    n = edge * SUPERSAMPLE
    layer = Image.new("RGBA", (n, n), (0, 0, 0, 0))

    doc_h = n * height_ratio
    doc_w = doc_h * DOC_ASPECT
    x0 = (n - doc_w) / 2
    y0 = (n - doc_h) / 2
    x1 = x0 + doc_w
    y1 = y0 + doc_h
    radius = doc_w * 0.105
    fold = doc_w * 0.30
    outline = rounded_document_outline(x0, y0, x1, y1, fold, radius)

    # 轻微向下投影，给白色纸张一点层次（只占很小透明度，不影响“背景透明”）。
    if shadow_alpha > 0:
        shadow = Image.new("RGBA", (n, n), (0, 0, 0, 0))
        offset_x = n * 0.010
        offset_y = n * 0.022
        ImageDraw.Draw(shadow).polygon(
            [(px + offset_x, py + offset_y) for px, py in outline],
            fill=(8, 28, 66, shadow_alpha),
        )
        shadow = shadow.filter(ImageFilter.GaussianBlur(max(1.0, n * 0.016)))
        layer.alpha_composite(shadow)

    draw = ImageDraw.Draw(layer)
    draw.polygon(outline, fill=(255, 255, 255, 255))

    # 折角：与白纸形成清晰对比的淡蓝三角。
    draw.polygon(
        [(x1 - fold, y0), (x1, y0 + fold), (x1 - fold, y0 + fold)],
        fill=(206, 225, 255, 255),
    )
    # 折角边缘补一条极淡的蓝线，缩小后仍能读出“折角”而不是一块色斑。
    line_width = max(1, round(n * 0.0035))
    draw.line(
        [(x1 - fold, y0), (x1 - fold, y0 + fold), (x1, y0 + fold)],
        fill=(168, 197, 250, 255),
        width=line_width,
        joint="curve",
    )

    # 四条蓝青渐变圆角文字线；与品牌图标的节奏一致，小尺寸下也清晰。
    pad_x = doc_w * 0.20
    content_w = doc_w * 0.60
    bar_h = doc_h * 0.076
    bars = [(0.305, 0.58), (0.47, 0.86), (0.615, 0.86), (0.76, 0.44)]
    for start_fraction, width_fraction in bars:
        pill_w = round(content_w * width_fraction)
        pill_h = round(bar_h)
        pill = make_gradient_pill(pill_w, pill_h)
        layer.alpha_composite(
            pill,
            (round(x0 + pad_x), round(y0 + doc_h * start_fraction)),
        )

    return layer.resize((edge, edge), Image.Resampling.LANCZOS)


def make_legacy_icon(edge: int, round_icon: bool = False) -> Image.Image:
    """传统方形/圆形图标：渐变满出血铺满整张画布（无透明边、无黑框）。"""
    base = gradient_base(edge)
    doc = make_document_layer(
        edge,
        ROUND_DOC_HEIGHT if round_icon else LEGACY_DOC_HEIGHT,
        shadow_alpha=120,
    )
    base.alpha_composite(doc)
    return base


def make_adaptive_foreground(edge: int) -> Image.Image:
    """自适应图标前景：透明背景 + 位于安全区中央的白色折角 PDF 文档。"""
    return make_document_layer(edge, ADAPTIVE_DOC_HEIGHT, shadow_alpha=70)


def make_splash(source: Image.Image, size: tuple[int, int]) -> Image.Image:
    width, height = size
    canvas = Image.new("RGBA", (width, height), BG)
    # 柔和的蓝━青渐变光晕，呼应桌面端深色侧边栏和品牌图标。
    glow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(glow)
    radius = max(width, height) // 2
    draw.ellipse(
        (width // 2 - radius, height // 2 - radius, width // 2 + radius, height // 2 + radius),
        fill=(28, 63, 119, 150),
    )
    glow = glow.filter(ImageFilter.GaussianBlur(max(12, min(width, height) // 12)))
    canvas.alpha_composite(glow)
    icon_edge = max(64, int(min(width, height) * 0.30))
    icon = source.resize((icon_edge, icon_edge), Image.Resampling.LANCZOS)
    x = (width - icon_edge) // 2
    y = (height - icon_edge) // 2 - int(icon_edge * 0.06)
    # 图标下方柔和阴影。
    shadow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(shadow)
    shadow_draw.rounded_rectangle(
        (x + icon_edge * 0.05, y + icon_edge * 0.12, x + icon_edge * 1.05, y + icon_edge * 1.12),
        radius=int(icon_edge * 0.24),
        fill=(0, 0, 0, 130),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(max(8, icon_edge // 10)))
    canvas.alpha_composite(shadow)
    canvas.alpha_composite(icon, (x, y))
    return canvas.convert("RGB")


def write_adaptive_resources() -> None:
    """写入自适应图标 XML 与兜底资源，保证重新生成脚本后这些文件同步一致。"""
    drawable = RES / "drawable" / "ic_launcher_background.xml"
    drawable.parent.mkdir(parents=True, exist_ok=True)
    drawable.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<shape xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:shape="rectangle">\n'
        '    <gradient\n'
        '        android:angle="315"\n'
        '        android:endColor="#2DD4C4"\n'
        '        android:startColor="#7A96FF"\n'
        '        android:type="linear" />\n'
        '</shape>\n',
        encoding="utf-8",
    )

    values = RES / "values" / "ic_launcher_background.xml"
    values.parent.mkdir(parents=True, exist_ok=True)
    values.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<resources>\n'
        f'    <color name="ic_launcher_background">{FALLBACK_BACKGROUND}</color>\n'
        '</resources>\n',
        encoding="utf-8",
    )

    adaptive_dir = RES / "mipmap-anydpi-v26"
    adaptive_dir.mkdir(parents=True, exist_ok=True)
    adaptive = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
        '    <background android:drawable="@drawable/ic_launcher_background" />\n'
        '    <foreground android:drawable="@mipmap/ic_launcher_foreground" />\n'
        '</adaptive-icon>\n'
    )
    for name in ("ic_launcher.xml", "ic_launcher_round.xml"):
        (adaptive_dir / name).write_text(adaptive, encoding="utf-8")

    # 清理 Capacitor 模板遗留的机器人前景，避免后续工具误用。
    stale_foreground = RES / "drawable-v24" / "ic_launcher_foreground.xml"
    if stale_foreground.exists():
        stale_foreground.unlink()


def main() -> None:
    for density, ratio in DENSITIES.items():
        folder = RES / f"mipmap-{density}"
        folder.mkdir(parents=True, exist_ok=True)

        legacy_edge = round(48 * ratio)
        adaptive_edge = round(108 * ratio)

        make_legacy_icon(legacy_edge).save(folder / "ic_launcher.png", optimize=True)
        make_legacy_icon(legacy_edge, round_icon=True).save(folder / "ic_launcher_round.png", optimize=True)
        make_adaptive_foreground(adaptive_edge).save(folder / "ic_launcher_foreground.png", optimize=True)
        print(f"icon {density}: legacy {legacy_edge}px / adaptive foreground {adaptive_edge}px")

    write_adaptive_resources()
    print("adaptive xml + values/color fallback written")

    source = Image.open(SOURCE).convert("RGBA")
    if source.size != (1024, 1024):
        print(f"提示：品牌图标尺寸为 {source.size}，将按正方形缩放生成。")
    source = source.resize((1024, 1024), Image.Resampling.LANCZOS)

    for path in sorted(RES.glob("drawable*/splash.png")):
        with Image.open(path) as existing:
            size = existing.size
        make_splash(source, size).save(path, optimize=True)
        print(f"splash {path.relative_to(RES)}: {size[0]}x{size[1]}")

    print("Android 品牌图标、自适应资源与启动图生成完成。")


if __name__ == "__main__":
    main()
