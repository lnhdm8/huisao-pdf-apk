"""Generate PWA icons for the PDF Scan Pro app."""
from PIL import Image, ImageDraw, ImageFilter
from pathlib import Path

OUT = Path(__file__).resolve().parent


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def make_icon(size: int) -> Image.Image:
    # supersample for smooth edges
    S = size * 4
    img = Image.new("RGB", (S, S), (10, 16, 31))
    d = ImageDraw.Draw(img)

    # vertical gradient background
    top, bottom = (32, 58, 108), (8, 13, 28)
    for y in range(S):
        d.line([(0, y), (S, y)], fill=lerp(top, bottom, y / S))

    # soft glow behind document
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.rounded_rectangle((int(S*0.20), int(S*0.14), int(S*0.80), int(S*0.88)),
                         radius=int(S*0.08), fill=(0, 212, 170, 55))
    glow = glow.filter(ImageFilter.GaussianBlur(int(S*0.06)))
    img = Image.alpha_composite(img.convert("RGBA"), glow)
    d = ImageDraw.Draw(img)

    # document page
    px1, py1, px2, py2 = int(S*0.27), int(S*0.18), int(S*0.73), int(S*0.82)
    fold = int(S*0.13)
    d.rounded_rectangle((px1, py1, px2, py2), radius=int(S*0.05), fill=(244, 248, 255, 255))
    # folded corner
    d.polygon([(px2-fold, py1), (px2, py1+fold), (px2-fold, py1+fold)],
              fill=(186, 204, 235, 255))
    d.line([(px2-fold, py1+fold), (px2, py1+fold), (px2, py1+fold)], fill=(186, 204, 235, 255))

    # text lines
    for i, w in enumerate([0.31, 0.26, 0.33, 0.20]):
        y = py1 + int(S*(0.24 + i*0.085))
        d.rounded_rectangle((int(S*0.35), y, int(S*(0.35+w)), y+int(S*0.022)),
                            radius=int(S*0.011), fill=(120, 142, 180, 255))

    # scan brackets (mint)
    m = int(S*0.055)
    c = (0, 212, 170, 255)
    bw = int(S*0.022)
    # top-left
    d.line([(px1-m, py1-m+bw*3), (px1-m, py1-m), (px1-m+bw*3, py1-m)], fill=c, width=bw, joint="curve")
    # top-right
    d.line([(px2+m-bw*3, py1-m), (px2+m, py1-m), (px2+m, py1-m+bw*3)], fill=c, width=bw, joint="curve")
    # bottom-left
    d.line([(px1-m, py2+m-bw*3), (px1-m, py2+m), (px1-m+bw*3, py2+m)], fill=c, width=bw, joint="curve")
    # bottom-right
    d.line([(px2+m-bw*3, py2+m), (px2+m, py2+m), (px2+m, py2+m-bw*3)], fill=c, width=bw, joint="curve")

    return img.convert("RGB").resize((size, size), Image.Resampling.LANCZOS)


for s in (192, 512):
    make_icon(s).save(OUT / f"icon-{s}.png")
    print(f"created icon-{s}.png")
