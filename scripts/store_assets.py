"""Store images for the Chrome Web Store and Edge Add-ons, taken from the built extension.

Usage:
  node scripts/build-chromium.mjs
  uv run --with playwright --with pillow python scripts/store_assets.py dist/chromium "<Chrome for Testing binary>"

Writes dist/store/: icon-128.png, screenshot-1..5.png (1280x800), promo-small-440x280.png,
promo-marquee-1400x560.png. Screenshots and promo tiles are saved as 24-bit RGB (the stores
reject an alpha channel); the icon keeps transparency.
"""

import base64
import io
import sys
import tempfile
import time
from datetime import date, timedelta
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

EXT, BROWSER = sys.argv[1], sys.argv[2]
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "dist" / "store"
OUT.mkdir(parents=True, exist_ok=True)
SVG = (ROOT / "icons" / "icon.svg").read_text()
W, H = 1280, 800


def save_rgb(png: bytes, name: str, size: tuple[int, int]) -> None:
    img = Image.open(io.BytesIO(png)).convert("RGB")
    assert img.size == size, (name, img.size)
    img.save(OUT / name)


def stats_days() -> dict:
    """A plausible week of statistics, so the statistics card is not empty."""
    focus = [100, 75, 125, 50, 150, 100, 75]
    blocked = [6, 9, 4, 11, 3, 7, 5]
    sites = [("youtube.com", 3), ("reddit.com", 2), ("x.com", 1), ("instagram.com", 1)]
    today = date.today()
    days = {}
    for i in range(7):
        d = today - timedelta(days=6 - i)
        days[d.isoformat()] = {
            "blocked": blocked[i],
            "sessions": focus[i] // 25,
            "focusMin": focus[i],
            "sites": {h: n * (1 + i % 3) for h, n in sites},
        }
    return days


STATE = {
    "schemaVersion": 2,
    "enabled": True,
    "mode": "blocklist",
    "blocklist": [
        "youtube.com/shorts",
        "reddit.com",
        "x.com",
        "instagram.com",
        "tiktok.com",
        "news.ycombinator.com",
    ],
    "alwaysList": ["twitch.tv"],
    "allowlist": [],
    "blockNote": "IELTS essay first. Feeds after 6 pm.",
    "schedule": {
        "enabled": True,
        "windows": [{"days": [1, 2, 3, 4, 5], "start": 540, "end": 1080}],
    },
    "stats": {"days": stats_days(), "credited": {"startedAt": None, "count": 0}},
}


def shot(
    page, theme: str, url: str, name: str, scroll_to: str | None = None, before=None
) -> None:
    page.emulate_media(color_scheme=theme)
    page.goto(url)
    page.wait_for_timeout(700)
    if before:
        before(page)
    if scroll_to:
        page.locator(scroll_to).evaluate(
            "(el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 70)"
        )
        page.wait_for_timeout(300)
    save_rgb(page.screenshot(), name, (W, H))


def framed(page, img_png: bytes, title: str, text: str, theme: str) -> bytes:
    """Puts a small page (the popup) on a 1280x800 canvas with a caption."""
    bg, fg, muted = (
        ("#1c1b1f", "#f3efe6", "#a9a5ad")
        if theme == "dark"
        else ("#f3efe6", "#1c1b1f", "#5f5b63")
    )
    data = base64.b64encode(img_png).decode()
    page.set_content(f"""<!doctype html><html><body style="margin:0;width:{W}px;height:{H}px;background:{bg};
      display:flex;align-items:center;justify-content:center;gap:88px;font-family:-apple-system,system-ui,sans-serif">
      <div style="max-width:440px;color:{fg}">
        <div style="width:72px;height:72px">{SVG.replace('width="96" height="96"', 'width="72" height="72"')}</div>
        <h1 style="font-size:44px;line-height:1.1;margin:28px 0 16px;letter-spacing:-0.02em">{title}</h1>
        <p style="font-size:21px;line-height:1.5;margin:0;color:{muted}">{text}</p>
      </div>
      <img src="data:image/png;base64,{data}" style="border-radius:14px;box-shadow:0 24px 64px rgba(0,0,0,.35)">
    </body></html>""")
    page.wait_for_timeout(200)
    return page.screenshot()


def promo(page, w: int, h: int, scale: float) -> bytes:
    page.set_viewport_size({"width": w, "height": h})
    icon = int(96 * scale)
    page.set_content(f"""<!doctype html><html><body style="margin:0;width:{w}px;height:{h}px;
      background:linear-gradient(135deg,#2f6f5e,#1f4d41);display:flex;align-items:center;justify-content:center;
      gap:{int(28 * scale)}px;font-family:-apple-system,system-ui,sans-serif;color:#f3efe6">
      <div style="width:{icon}px;height:{icon}px">{SVG.replace('width="96" height="96"', f'width="{icon}" height="{icon}"')}</div>
      <div>
        <div style="font-size:{int(46 * scale)}px;font-weight:700;letter-spacing:-0.02em">Heads Down</div>
        <div style="font-size:{int(19 * scale)}px;opacity:.85;margin-top:{int(6 * scale)}px;max-width:{int(330 * scale)}px;line-height:1.35">
          Block distractions. Stay on one task.</div>
      </div>
    </body></html>""")
    page.wait_for_timeout(200)
    return page.screenshot()


with sync_playwright() as p, tempfile.TemporaryDirectory() as profile:
    ctx = p.chromium.launch_persistent_context(
        profile,
        executable_path=BROWSER,
        headless=True,
        args=[
            f"--disable-extensions-except={EXT}",
            f"--load-extension={EXT}",
            "--lang=en-US",
        ],
        viewport={"width": W, "height": H},
        locale="en-US",
    )
    sw = (
        ctx.service_workers[0]
        if ctx.service_workers
        else ctx.wait_for_event("serviceworker")
    )
    base = f"chrome-extension://{sw.url.split('/')[2]}/ui/"
    time.sleep(1.5)  # let the first-install welcome tab and the initial state settle
    sw.evaluate("(s) => browser.storage.local.set(s)", STATE)
    time.sleep(0.5)
    page = ctx.new_page()

    # 1. Block page with the personal note.
    shot(
        page,
        "dark",
        base + "blocked.html?url=" + "https%3A%2F%2Freddit.com%2F",
        "screenshot-1.png",
    )

    # 2. Welcome with preset groups, two of them ticked and one opened.
    def ticks(pg):
        pg.locator(".chip-label").nth(0).click()
        pg.locator(".chip-label").nth(2).click()
        pg.locator(".chip-sites summary").nth(2).click()

    shot(
        page,
        "light",
        base + "options.html#welcome",
        "screenshot-2.png",
        "#welcome",
        ticks,
    )

    # 3. Blocking lists and the schedule.
    shot(page, "light", base + "options.html", "screenshot-3.png", "#blocking")

    # 4. Work statistics, alone under the top bar (the page is too short to scroll it to the top).
    def only_stats(pg):
        pg.add_style_tag(
            content="#welcome, #blocking, #schedule, .cols { display: none !important; }"
        )

    shot(page, "dark", base + "options.html", "screenshot-4.png", None, only_stats)

    # 5. Popup during a Pomodoro, on a captioned canvas.
    sw.evaluate(
        "(r) => browser.storage.local.set({ pomodoroRun: r })",
        {
            "workMin": 25,
            "shortMin": 5,
            "longMin": 20,
            "cycles": 4,
            "useMainRules": True,
            "sites": [],
            "startedAt": int(time.time() * 1000) - 9 * 60 * 1000,
        },
    )
    pop = ctx.new_page()
    pop.set_viewport_size({"width": 380, "height": 700})
    pop.emulate_media(color_scheme="dark")
    pop.goto(base + "popup.html")
    pop.wait_for_timeout(800)
    popup_png = pop.locator("body").screenshot()
    canvas = ctx.new_page()
    canvas.set_viewport_size({"width": W, "height": H})
    save_rgb(
        framed(
            canvas,
            popup_png,
            "Pomodoro in one click",
            "Work and break sessions with a progress ring. Sites are blocked only while you work.",
            "dark",
        ),
        "screenshot-5.png",
        (W, H),
    )

    # Promo tiles.
    save_rgb(promo(canvas, 440, 280, 0.78), "promo-small-440x280.png", (440, 280))
    save_rgb(promo(canvas, 1400, 560, 2.0), "promo-marquee-1400x560.png", (1400, 560))

    # Store icon: 96x96 artwork with 16 px of transparent padding (Chrome Web Store guidance).
    canvas.set_viewport_size({"width": 128, "height": 128})
    canvas.set_content(f"""<!doctype html><html><body style="margin:0;background:transparent">
      <div style="padding:16px;width:96px;height:96px">{SVG}</div></body></html>""")
    icon = canvas.screenshot(omit_background=True)
    Image.open(io.BytesIO(icon)).save(OUT / "icon-128.png")
    ctx.close()

for f in sorted(OUT.iterdir()):
    im = Image.open(f)
    print(f.name, im.size, im.mode)
