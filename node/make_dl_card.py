import sys
import os
from PIL import Image, ImageDraw, ImageFont

def load_font(size: int, bold: bool = False):
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ]
    for path in candidates:
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()

def main():
    out_path = sys.argv[1]
    W, H = 760, 210

    bg = (22, 25, 29, 255)
    card_bg = (33, 38, 45, 255)
    accent = (16, 185, 129, 255)
    muted = (148, 163, 184, 255)
    white = (248, 250, 252, 255)

    img = Image.new("RGBA", (W, H), bg)
    draw = ImageDraw.Draw(img)

    draw.rounded_rectangle((14, 14, W - 14, H - 14), radius=14, fill=card_bg, outline=(51, 65, 85, 255), width=1)
    draw.rounded_rectangle((14, 14, 24, H - 14), radius=6, fill=accent)

    bx1, by1, bx2, by2 = 44, 44, 164, 166
    draw.rounded_rectangle((bx1, by1, bx2, by2), radius=18, fill=(16, 46, 38, 255), outline=accent, width=2)
    draw.polygon([(88, 76), (88, 134), (132, 105)], fill=accent)

    f_badge = load_font(15, bold=True)
    f_title = load_font(28, bold=True)
    f_sub = load_font(18, bold=False)
    f_hint = load_font(16, bold=False)

    tx = 190
    draw.rounded_rectangle((tx, 34, tx + 235, 60), radius=8, fill=(20, 83, 65, 255))
    draw.text((tx + 12, 38), "SIGMA MEDIA DOWNLOADER", fill=(110, 231, 183, 255), font=f_badge)

    draw.text((tx, 72), "Perintah .dl Kosong", fill=white, font=f_title)
    draw.text((tx, 114), "TikTok  •  Instagram Reels  •  YouTube Shorts", fill=muted, font=f_sub)
    draw.text((tx, 148), "Contoh: .dl https://vt.tiktok.com/...", fill=(167, 243, 208, 255), font=f_hint)

    img.convert("RGB").save(out_path, "JPEG", quality=92)

if __name__ == "__main__":
    main()
