"""生成 PDF Studio 多分辨率 Windows 图标（可复现）。

设计沿用前端品牌标记：蓝青渐变圆角方块（#7a96ff → #2dd4c4）+ 白色折角文档 +
蓝色文本线条；在此基础上加入柔和高光、文档投影与右上角星芒，让图标在
Windows 任务栏 / 开始菜单 / 文件资源管理器中都清晰精致。

用法::

    .venv\\Scripts\\python.exe installer\\generate_icon.py

输出：
* ``assets/pdf_studio.ico``：16 / 32 / 48 / 64 / 128 / 256 px 六个尺寸；
* ``assets/pdf_studio_preview.png``：多尺寸预览图（便于文档展示）。

只依赖 Pillow 与 numpy（numpy 已随 OpenCV / ONNX Runtime 安装）。
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ICO = ROOT / "assets" / "pdf_studio.ico"
DEFAULT_PREVIEW = ROOT / "assets" / "pdf_studio_preview.png"

SIZES = (16, 32, 48, 64, 128, 256)
MASTER = 1024
RENDER = 2048  # 2× 超采样后再缩小到 MASTER，边缘更平滑
K = RENDER / MASTER

# 与 frontend/index.html 中 .brand-mark / favicon 一致的品牌色。
GRADIENT_START = np.array([122, 150, 255], dtype=np.float32)  # #7A96FF
GRADIENT_END = np.array([45, 212, 196], dtype=np.float32)  # #2DD4C4
INK_BLUE = np.array([62, 92, 243], dtype=np.float32)  # #3E5CF3
INK_BLUE_LIGHT = np.array([43, 140, 235], dtype=np.float32)  # #2B8CEB
INK_TEAL = np.array([40, 205, 191], dtype=np.float32)  # #28CDBF


def _p(value: float) -> int:
    """把 1024 设计坐标换算到超采样画布像素。"""

    return int(round(value * K))


def _box(x0: float, y0: float, x1: float, y1: float) -> tuple[int, int, int, int]:
    return _p(x0), _p(y0), _p(x1), _p(y1)


def _rounded_mask(box: tuple[int, int, int, int], radius: float) -> Image.Image:
    mask = Image.new("L", (RENDER, RENDER), 0)
    ImageDraw.Draw(mask).rounded_rectangle(box, radius=_p(radius), fill=255)
    return mask


def _tile_base() -> Image.Image:
    """蓝青渐变圆角方块：对角渐变 + 左上高光 + 右下深色收边 + 内描边。"""

    yy, xx = np.mgrid[0:RENDER, 0:RENDER].astype(np.float32)
    nx = xx / RENDER
    ny = yy / RENDER

    # 沿主对角线做 0→1 渐变（略带弯曲，避免死板）。
    t = np.clip((nx + ny) * 0.5 + (nx - ny) * 0.08, 0.0, 1.0)
    t = t * t * (3.0 - 2.0 * t)  # smoothstep
    rgb = GRADIENT_START[None, None, :] + (GRADIENT_END - GRADIENT_START)[None, None, :] * t[..., None]

    # 左上角柔光，模拟玻璃质感。
    gloss_d = np.sqrt((nx - 0.24) ** 2 + (ny - 0.12) ** 2) / 0.62
    gloss = np.clip(1.0 - gloss_d, 0.0, 1.0) ** 2.2
    rgb = rgb + (255.0 - rgb) * (gloss[..., None] * 0.30)

    # 右下角略压暗，增加立体感。
    shade_d = np.sqrt((nx - 0.94) ** 2 + (ny - 1.02) ** 2) / 0.78
    shade = np.clip(shade_d, 0.0, 1.0) ** 2.0
    rgb = rgb * (1.0 - shade[..., None] * 0.22) + np.array([18, 48, 110], dtype=np.float32) * (
        shade[..., None] * 0.22
    )

    rgb = np.clip(rgb, 0.0, 255.0).astype(np.uint8)
    tile = Image.fromarray(rgb, "RGB").convert("RGBA")

    margin = 22.0
    radius = 246.0
    mask = _rounded_mask(_box(margin, margin, MASTER - margin, MASTER - margin), radius)
    tile.putalpha(mask)

    # 贴边内高光描边：在深色/浅色背景下都能勾出圆角轮廓。
    stroke = Image.new("RGBA", (RENDER, RENDER), (0, 0, 0, 0))
    ImageDraw.Draw(stroke).rounded_rectangle(
        _box(margin + 7, margin + 7, MASTER - margin - 7, MASTER - margin - 7),
        radius=_p(radius - 7),
        outline=(255, 255, 255, 66),
        width=_p(5),
    )
    stroke.putalpha(Image.composite(stroke.getchannel("A"), Image.new("L", (RENDER, RENDER), 0), mask))
    tile = Image.alpha_composite(tile, stroke)
    return tile


def _document_layer() -> Image.Image:
    """白色折角文档：投影、渐变纸张、翻折角与四条文本线。"""

    layer = Image.new("RGBA", (RENDER, RENDER), (0, 0, 0, 0))
    x0, y0, x1, y1 = 282.0, 192.0, 752.0, 828.0
    fold = 138.0
    radius = 40.0

    # 1) 柔和投影。
    shadow = Image.new("RGBA", (RENDER, RENDER), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        _box(x0 - 4, y0 + 16, x1 + 4, y1 + 20), radius=_p(radius + 4), fill=(11, 34, 92, 120)
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(_p(17)))
    layer = Image.alpha_composite(layer, shadow)

    # 2) 纸张主体：纯白 → 极浅蓝的竖向渐变。
    sheet_mask_img = Image.new("L", (RENDER, RENDER), 0)
    sheet_draw = ImageDraw.Draw(sheet_mask_img)
    sheet_draw.rounded_rectangle(_box(x0, y0, x1, y1), radius=_p(radius), fill=255)
    # 切掉右上角（折角位置）。
    sheet_draw.polygon(
        [(_p(x1 - fold - 3), _p(y0 - 3)), (_p(x1 + 3), _p(y0 - 3)), (_p(x1 + 3), _p(y0 + fold + 3))],
        fill=0,
    )
    sheet_mask = sheet_mask_img

    yy = np.linspace(0.0, 1.0, RENDER, dtype=np.float32)[:, None, None]
    top = np.array([255, 255, 255], dtype=np.float32)
    bottom = np.array([231, 240, 255], dtype=np.float32)
    paper_rgb = np.broadcast_to(top + (bottom - top) * yy, (RENDER, RENDER, 3)).astype(np.uint8)
    paper = Image.fromarray(paper_rgb, "RGB").convert("RGBA")
    paper.putalpha(sheet_mask)
    layer = Image.alpha_composite(layer, paper)

    # 3) 翻折的纸角：浅蓝渐变三角 + 亮边折痕。
    flap = Image.new("RGBA", (RENDER, RENDER), (0, 0, 0, 0))
    fold_mask = Image.new("L", (RENDER, RENDER), 0)
    ImageDraw.Draw(fold_mask).polygon(
        [(_p(x1 - fold), _p(y0 - 2)), (_p(x1 + 3), _p(y0 + fold + 3)), (_p(x1 - fold), _p(y0 + fold + 3))],
        fill=255,
    )
    fold_mask = Image.composite(fold_mask, Image.new("L", (RENDER, RENDER), 0), sheet_mask_img)
    # 折角也使用渐变：斜边附近更亮，折叠尖角处更蓝。
    yy2, xx2 = np.mgrid[0:RENDER, 0:RENDER].astype(np.float32)
    diag = np.clip(((xx2 - _p(x1 - fold)) + (yy2 - _p(y0))) / (2 * _p(fold)), 0.0, 1.0)[..., None]
    flap_rgb = (np.array([227, 238, 255], dtype=np.float32) * (1 - diag) + np.array([132, 162, 255], dtype=np.float32) * diag).astype(np.uint8)
    flap = Image.fromarray(flap_rgb, "RGB").convert("RGBA")
    flap.putalpha(fold_mask)
    layer = Image.alpha_composite(layer, flap)

    # 折痕亮线。
    crease = Image.new("RGBA", (RENDER, RENDER), (0, 0, 0, 0))
    cd = ImageDraw.Draw(crease)
    cd.line(
        [(_p(x1 - fold), _p(y0 - 1)), (_p(x1 + 1), _p(y0 + fold + 1))],
        fill=(255, 255, 255, 235),
        width=_p(5),
    )
    cd.line(
        [(_p(x1 - fold), _p(y0 + fold)), (_p(x1), _p(y0 + fold))],
        fill=(86, 113, 210, 80),
        width=_p(4),
    )
    layer = Image.alpha_composite(layer, crease)

    # 4) 文本线条（圆头）：标题 + 两行正文 + 一行蓝青渐变的短行。
    lines_mask = Image.new("L", (RENDER, RENDER), 0)
    ld = ImageDraw.Draw(lines_mask)
    rows = [
        (378.0, 356.0, 592.0, 404.0),  # 标题（略短略粗）
        (378.0, 478.0, 660.0, 522.0),
        (378.0, 568.0, 660.0, 612.0),
        (378.0, 658.0, 536.0, 702.0),
    ]
    for (lx0, ly0, lx1, ly1) in rows:
        ld.rounded_rectangle(_box(lx0, ly0, lx1, ly1), radius=_p((ly1 - ly0) / 2), fill=255)

    xnorm = np.arange(RENDER, dtype=np.float32) / RENDER
    tline = np.clip((xnorm - 378.0 / MASTER) / ((660.0 - 378.0) / MASTER), 0.0, 1.0)[None, :, None]
    ink_row = (INK_BLUE[None, None, :] * (1 - tline) + INK_BLUE_LIGHT[None, None, :] * tline).astype(np.uint8)
    ink_rgb = np.broadcast_to(ink_row, (RENDER, RENDER, 3)).copy()
    # 最后一条短行改为蓝→青渐变，点明品牌色。
    tshort = np.clip((xnorm - 378.0 / MASTER) / ((536.0 - 378.0) / MASTER), 0.0, 1.0)[None, :, None]
    short_row = (INK_BLUE[None, None, :] * (1 - tshort) + INK_TEAL[None, None, :] * tshort).astype(np.uint8)
    ink_rgb[_p(656) : _p(704), :, :] = short_row
    ink = Image.fromarray(ink_rgb, "RGB").convert("RGBA")
    ink.putalpha(lines_mask)
    layer = Image.alpha_composite(layer, ink)

    return layer


def _sparkles() -> Image.Image:
    """右上角白色四角星芒，呼应“AI / Studio”的精致感。"""

    layer = Image.new("RGBA", (RENDER, RENDER), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)

    def star(cx: float, cy: float, outer: float, inner: float, alpha: int) -> None:
        points: list[tuple[int, int]] = []
        for i in range(8):
            angle = -np.pi / 2 + i * np.pi / 4
            radius = outer if i % 2 == 0 else inner
            points.append((_p(cx + np.cos(angle) * radius), _p(cy + np.sin(angle) * radius)))
        draw.polygon(points, fill=(255, 255, 255, alpha))

    star(822.0, 272.0, 66.0, 15.0, 242)
    star(884.0, 350.0, 27.0, 7.0, 176)
    return layer


def render_master() -> Image.Image:
    tile = _tile_base()
    doc = _document_layer()
    sparkles = _sparkles()
    # 星芒位于文档右上方的渐变底色上；先贴星芒再叠文档，避免盖住纸张。
    tile = Image.alpha_composite(tile, sparkles)
    tile = Image.alpha_composite(tile, doc)
    return tile.resize((MASTER, MASTER), Image.Resampling.LANCZOS)


def render_frames() -> list[Image.Image]:
    master = render_master()
    frames: list[Image.Image] = []
    for size in SIZES:
        # 两段式缩放：先缩到 4× 目标尺寸再缩到目标尺寸，小图标边缘更干净。
        if size * 4 < MASTER:
            intermediate = master.resize((size * 4, size * 4), Image.Resampling.LANCZOS)
            frame = intermediate.resize((size, size), Image.Resampling.LANCZOS)
        else:
            frame = master.resize((size, size), Image.Resampling.LANCZOS)
        frames.append(frame)
    return frames


def _preview(frames: list[Image.Image]) -> Image.Image:
    """生成 1120×420 预览图：256/128 大图 + 各小尺寸在深色底上的实际观感。"""

    by_size = dict(zip(SIZES, frames))
    width, height = 1120, 420
    bg = (14, 26, 47)  # 与前端 theme-color 一致的深色
    canvas = Image.new("RGB", (width, height), bg)
    draw = ImageDraw.Draw(canvas)

    def paste_center(icon: Image.Image, cx: int, cy: int, scale: int = 1) -> None:
        if scale != 1:
            icon = icon.resize((icon.width * scale, icon.height * scale), Image.Resampling.NEAREST)
        canvas.paste(icon, (cx - icon.width // 2, cy - icon.height // 2), icon)

    paste_center(by_size[256], 152, 186)
    paste_center(by_size[128], 410, 186)
    paste_center(by_size[64], 598, 186)
    draw.text((24, 24), "PDF Studio app icon - master render", fill=(190, 208, 235))
    draw.text((152, 340), "256 px", fill=(190, 208, 235), anchor="mm")
    draw.text((410, 272), "128 px", fill=(190, 208, 235), anchor="mm")
    draw.text((598, 240), "64 px", fill=(190, 208, 235), anchor="mm")

    # 小尺寸（真实像素）与放大 4× 的像素视图。
    x = 690
    for size in (48, 32, 16):
        icon = by_size[size]
        canvas.paste(icon, (x, 70), icon)
        draw.text((x, 70 + size + 8), f"{size}px", fill=(190, 208, 235))
        enlarged = icon.resize((size * 4, size * 4), Image.Resampling.NEAREST)
        canvas.paste(enlarged, (x, 170), enlarged)
        x += max(size * 4, 72) + 22
    draw.text((690, 390), "actual size / 4x pixel view", fill=(140, 162, 195))
    return canvas


def build(ico_path: Path, preview_path: Path | None) -> None:
    frames = render_frames()
    ico_path.parent.mkdir(parents=True, exist_ok=True)
    # bitmap_format="bmp"：所有尺寸均以未压缩的 32 位 BMP 帧写入 ICO，
    # 对 Inno Setup / 资源管理器 / PyInstaller 的兼容性最好。
    frames[-1].save(
        ico_path,
        format="ICO",
        sizes=[(size, size) for size in SIZES],
        append_images=frames[:-1],
        bitmap_format="bmp",
    )
    print(f"[icon] 写入 {ico_path} ({ico_path.stat().st_size} bytes)")

    if preview_path is not None:
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview = _preview(frames)
        preview.save(preview_path, format="PNG", optimize=True)
        print(f"[icon] 写入 {preview_path} ({preview_path.stat().st_size} bytes)")


def main() -> int:
    parser = argparse.ArgumentParser(description="生成 PDF Studio 多分辨率 Windows 图标")
    parser.add_argument("--output", type=Path, default=DEFAULT_ICO, help="ICO 输出路径")
    parser.add_argument("--preview", type=Path, default=DEFAULT_PREVIEW, help="预览图输出路径（空字符串则跳过）")
    parser.add_argument("--verify", action="store_true", help="生成后校验 ICO 中每个尺寸都能被 Pillow 读取")
    parser.add_argument("--icns", action="store_true", help="同时生成 macOS ICNS 和 1024 像素 PNG")
    args = parser.parse_args()

    preview = args.preview if str(args.preview) else None
    build(args.output, preview)
    if args.icns:
        master = render_master()
        master.save(args.output.with_name(args.output.stem + "_1024.png"))
        master.save(args.output.with_suffix(".icns"), format="ICNS")

    if args.verify:
        with Image.open(args.output) as icon:
            sizes = sorted(icon.ico.sizes())
            print(f"[icon] ICO 内尺寸: {sizes}")
            for size in SIZES:
                icon.size = (size, size)
                icon.load()
                if icon.size != (size, size):
                    raise SystemExit(f"ICO 缺少 {size}px 帧")
            expected = {(s, s) for s in SIZES}
            if set(sizes) != expected:
                raise SystemExit(f"ICO 尺寸不符: {sizes}")
        print("[icon] 校验通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
