#!/usr/bin/env python3
"""
Generates the log-event images for the two bots: one square badge per event type, in that bot's own palette.

Programmatic (SVG -> PNG), so every badge is the same size, the same corner radius, the same stroke weight and the same
optical centre: only the glyph and the accent colour change. The SVG is the source of truth (committed next to the PNG);
the PNG is what Discord shows.

    python3 scripts/make-log-images.py            # writes <repo>/packages/web/public/brand/log/*.svg + .png

Palettes come from each site's own stylesheet (packages/web/public/app.css), not from guesswork.
"""
import subprocess, sys, tempfile, os
from pathlib import Path

SIZE = 256          # source px (Discord thumbnails render it at ~80 px, so 256 stays sharp on retina)
R = 56              # corner radius: a rounded square, not a circle (reads better at 80 px)
STROKE = 13

BOTS = {
    "aon": {
        "out": "packages/web/public/brand/log",
        "bg": "#121213", "border": "#323236", "ink": "#e9e5db",
        "accents": {"added": "#4cc38a", "removed": "#e5484d", "linked": "#7fa9c4",
                    "approved": "#4cc38a", "rejected": "#e5484d", "sync": "#c9a15c"},
        "mark": "#c9a15c",     # the brand gold: the same on every badge, so they read as one family
    },
    "warera": {
        "out": "packages/web/public/brand/log",
        "bg": "#0C1818", "border": "#25373A", "ink": "#ACC4C9",
        "accents": {"added": "#4E9A6B", "removed": "#C6494C", "linked": "#7C9AA1",
                    "approved": "#4E9A6B", "rejected": "#C6494C", "sync": "#C99C6E"},
        "mark": "#C99C6E",     # the game's gold
    },
}

# Glyphs are drawn on a 100x100 grid centred at (50,50) and scaled to the badge, so every badge lines up.
GLYPHS = {
    # a shield with a plus: a role was given
    "added": """
      <path d="M50 20 L74 28 V50 C74 64 63 74 50 80 C37 74 26 64 26 50 V28 Z" />
      <path d="M50 38 V62 M38 50 H62" />""",
    # a shield with a minus: a role was taken away
    "removed": """
      <path d="M50 20 L74 28 V50 C74 64 63 74 50 80 C37 74 26 64 26 50 V28 Z" />
      <path d="M38 50 H62" />""",
    # two chain links: an account was linked
    "linked": """
      <path d="M42 58 L58 42" />
      <path d="M36 44 L30 50 A12 12 0 0 0 47 67 L53 61" />
      <path d="M64 56 L70 50 A12 12 0 0 0 53 33 L47 39" />""",
    # a check in a ring: approved
    "approved": """
      <circle cx="50" cy="50" r="26" />
      <path d="M37 51 L46 60 L64 40" />""",
    # a cross in a ring: rejected
    "rejected": """
      <circle cx="50" cy="50" r="26" />
      <path d="M39 39 L61 61 M61 39 L39 61" />""",
    # two circular arrows: synchronised
    "sync": """
      <path d="M28 50 A22 22 0 0 1 66 34" />
      <path d="M66 22 V34 H54" />
      <path d="M72 50 A22 22 0 0 1 34 66" />
      <path d="M34 78 V66 H46" />""",
}


def svg(bot: dict, event: str) -> str:
    accent = bot["accents"][event]
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{SIZE}" height="{SIZE}" viewBox="0 0 256 256" fill="none">
  <rect x="2" y="2" width="252" height="252" rx="{R}" fill="{bot['bg']}" stroke="{bot['border']}" stroke-width="4"/>
  <rect x="2" y="2" width="252" height="252" rx="{R}" fill="url(#g)"/>
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="{accent}" stop-opacity="0.10"/>
      <stop offset="1" stop-color="{accent}" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="252" height="252" rx="{R}" stroke="{accent}" stroke-opacity="0.35" stroke-width="4"/>
  <g transform="translate(28 28) scale(2)" stroke="{accent}" stroke-width="{STROKE/2:.1f}" stroke-linecap="round" stroke-linejoin="round">
    {GLYPHS[event]}
  </g>
</svg>
"""


def render(svg_path: Path, png_path: Path) -> None:
    """Chrome rasterises the SVG at exactly SIZE px, with a transparent background outside the rounded square."""
    with tempfile.TemporaryDirectory() as tmp:
        html = Path(tmp) / "i.html"
        html.write_text(
            f'<!doctype html><meta charset="utf-8"><style>html,body{{margin:0;background:transparent}}'
            f'img{{display:block;width:{SIZE}px;height:{SIZE}px}}</style><img src="file://{svg_path}">',
            encoding="utf-8",
        )
        subprocess.run(["google-chrome", "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
                        "--default-background-color=00000000", f"--window-size={SIZE},{SIZE}",
                        f"--screenshot={png_path}", f"file://{html}"],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    made = 0
    for name, bot in BOTS.items():
        out = root / name / bot["out"]
        out.mkdir(parents=True, exist_ok=True)
        for event in GLYPHS:
            s = svg(bot, event)
            sp, pp = out / f"{event}.svg", out / f"{event}.png"
            sp.write_text(s, encoding="utf-8")
            render(sp, pp)
            made += 1
            print(f"{name:7s} {event:9s} {pp.relative_to(root)}  {pp.stat().st_size/1024:.1f} KiB")
    return 0 if made else 1


if __name__ == "__main__":
    sys.exit(main())
