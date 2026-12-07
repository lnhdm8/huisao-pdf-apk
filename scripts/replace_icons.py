"""Generate Android launcher icons from the PWA icon (used in CI)."""
from PIL import Image, ImageDraw
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
src = Image.open(ROOT / 'icons' / 'icon-512.png').convert('RGBA')
res = ROOT / 'android' / 'app' / 'src' / 'main' / 'res'

legacy = {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}
for density, size in legacy.items():
    folder = res / ('mipmap-' + density)
    folder.mkdir(parents=True, exist_ok=True)
    im = src.resize((size, size), Image.Resampling.LANCZOS)
    im.save(folder / 'ic_launcher.png')
    mask = Image.new('L', (size, size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
    round_icon = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    round_icon.paste(im, (0, 0), mask)
    round_icon.save(folder / 'ic_launcher_round.png')

foreground = {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432}
for density, size in foreground.items():
    folder = res / ('mipmap-' + density)
    folder.mkdir(parents=True, exist_ok=True)
    inner = int(size * 0.70)
    im = src.resize((inner, inner), Image.Resampling.LANCZOS)
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    canvas.paste(im, ((size - inner) // 2, (size - inner) // 2))
    canvas.save(folder / 'ic_launcher_foreground.png')

bg = res / 'values' / 'ic_launcher_background.xml'
if bg.exists():
    bg.write_text(bg.read_text().replace('#FFFFFF', '#0F1B2D'), encoding='utf-8')

print('Android launcher icons generated')
