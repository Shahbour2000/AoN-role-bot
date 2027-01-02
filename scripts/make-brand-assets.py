#!/usr/bin/env python3
"""
Regenerates every web / Discord variant of the AoN brand from ONE source image, without touching the artwork.

The owner supplies the logo and the banner; this script only SCALES them (never crops, recolours or redraws), so every size
is the same drawing. Replace a source file and run:

    python3 scripts/make-brand-assets.py

Sources (packages/web/public/brand/source/):
    aon-role-bot-logo.png      square logo (>= 1024 px)  ->  every icon, mark, favicon, avatar
    aon-role-bot-banner.png    wide banner               ->  the Discord bot banner + the site's social card

Outputs (packages/web/public/brand/): the same file names the site already links, so nothing else has to change.
"""
import sys
from pathlib import Path
from PIL import Image

BRAND = Path(__file__).resolve().parent.parent / "packages" / "web" / "public" / "brand"
SRC_LOGO = BRAND / "source" / "aon-role-bot-logo.png"
SRC_BANNER = BRAND / "source" / "aon-role-bot-banner.png"

# Discord's own guidance: the avatar is shown in a circle; the Bot page's Banner field asks for 680x240 (17:6), which is the
# shape the artwork already has, so the banner is made at three times that size and nothing of it is cropped.
AVATAR_PX = 1024
BANNER_W, BANNER_H = 2040, 720


def save(img: Image.Image, name: str, **kw) -> None:
    path = BRAND / name
    img.save(path, optimize=True, **kw)
    print(f"{name:26s} {img.size[0]}x{img.size[1]}  {path.stat().st_size/1024:.1f} KiB")


def scaled(src: Image.Image, size: int) -> Image.Image:
    """Square resize with a high-quality filter. The artwork is never cropped."""
    return src.resize((size, size), Image.LANCZOS)


def main() -> int:
    if not SRC_LOGO.exists():
        sys.exit(f"missing {SRC_LOGO}")
    logo = Image.open(SRC_LOGO).convert("RGB")
    w, h = logo.size
    if w != h or w < 1024:
        sys.exit(f"the logo source must be square and at least 1024 px (got {w}x{h})")

    # Full logo (the landing hero and the social card)
    for px in (1024, 512, 256):
        im = scaled(logo, px)
        save(im, f"logo-full-{px}.png")
        save(im, f"logo-full-{px}.webp", quality=88)

    # Small marks (header, footer, dashboard rail): the same drawing, scaled
    for px in (256, 128, 64):
        save(scaled(logo, px), f"mark-{px}.png")

    # Browser icons
    save(scaled(logo, 180), "apple-touch-icon.png")
    save(scaled(logo, 48), "favicon-48.png")
    save(scaled(logo, 32), "favicon-32.png")
    ico = scaled(logo, 64)
    ico.save(BRAND / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
    print(f"{'favicon.ico':26s} {ico.size[0]}x{ico.size[1]}  {(BRAND / 'favicon.ico').stat().st_size/1024:.1f} KiB")

    # Discord: the bot avatar is shown in a circle, so it is the whole logo, square, nothing cropped.
    save(scaled(logo, AVATAR_PX), "bot-avatar-1024.png")

    # Discord banner: a 17:6 canvas, the shape the Bot page asks for. The artwork is fitted by WIDTH and the canvas is filled with
    # its own corner colour above and below, so nothing of the artwork is lost and Discord's crop cannot cut the wordmark.
    if SRC_BANNER.exists():
        banner = Image.open(SRC_BANNER).convert("RGB")
        corner = banner.getpixel((4, 4))
        fitted = banner.resize((BANNER_W, round(banner.height * BANNER_W / banner.width)), Image.LANCZOS)
        canvas = Image.new("RGB", (BANNER_W, BANNER_H), corner)
        canvas.paste(fitted, (0, (BANNER_H - fitted.height) // 2))
        save(canvas, "bot-banner-2040x720.png")
        save(banner.resize((1200, round(banner.height * 1200 / banner.width)), Image.LANCZOS), "og-banner.png")
    return 0


if __name__ == "__main__":
    sys.exit(main())
