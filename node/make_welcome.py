import os
import random
import sys
from PIL import Image, ImageDraw, ImageFont, ImageOps

Image.MAX_IMAGE_PIXELS = None

mode, group_name, member_count, pp_path, bg_path, out_path = sys.argv[1:7]

W, H = 1280, 672
BG_DIR = "/root/sigma-node/bg_pool"
LAST_BG_FILE = "/tmp/last_bg.txt"
chosen_bg = bg_path

if os.path.isdir(BG_DIR):
    valid_exts = (".jpg", ".jpeg", ".png", ".webp")
    files = sorted([
        os.path.join(BG_DIR, f)
        for f in os.listdir(BG_DIR)
        if f.lower().endswith(valid_exts)
    ])
    if files:
        last_bg = ""
        if os.path.exists(LAST_BG_FILE):
            with open(LAST_BG_FILE, "r") as f:
                last_bg = f.read().strip()
        candidates = [f for f in files if f != last_bg] or files
        chosen_bg = random.choice(candidates)
        with open(LAST_BG_FILE, "w") as f:
            f.write(chosen_bg)

try:
    bg = Image.open(chosen_bg).convert("RGB")
    bg = ImageOps.fit(bg, (W, H), Image.Resampling.LANCZOS)
    overlay = Image.new("RGBA", (W, H), (10, 12, 18, 65))
    canvas = Image.alpha_composite(bg.convert("RGBA"), overlay)
except Exception as e:
    print(f"BG_ERROR ({chosen_bg}): {e}", file=sys.stderr)
    canvas = Image.new("RGBA", (W, H), (18, 22, 30, 255))

draw = ImageDraw.Draw(canvas)

card_box = (48, 48, 752, 624)
draw.rounded_rectangle(card_box, radius=38, fill=(14, 16, 22, 210))

def get_font(size, bold=False):
    paths = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ]
    for p in paths:
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            pass
    return ImageFont.load_default()

f_tag = get_font(28, True)
f_title = get_font(42, True)
f_sub = get_font(34, False)
f_badge = get_font(26, True)

label_top = "WELCOME" if mode == "add" else "GOODBYE"
headline = "1 member ditambahkan" if mode == "add" else "1 member keluar"
g_short = (group_name[:25] + "...") if len(group_name) > 28 else group_name

draw.text((88, 108), label_top, fill=(165, 175, 190, 255), font=f_tag)
draw.text((88, 168), headline, fill=(255, 255, 255, 255), font=f_title)
draw.text((88, 264), g_short, fill=(220, 225, 235, 255), font=f_sub)

badge_text = f"{member_count} members"
draw.rounded_rectangle((88, 364, 344, 424), radius=18, fill=(42, 48, 60, 240))
draw.text((112, 378), badge_text, fill=(240, 245, 250, 255), font=f_badge)

av_size = 352
av_x, av_y = 840, 160
mask = Image.new("L", (av_size, av_size), 0)
ImageDraw.Draw(mask).ellipse((0, 0, av_size, av_size), fill=255)

try:
    avatar = Image.open(pp_path).convert("RGBA")
    avatar = ImageOps.fit(avatar, (av_size, av_size), Image.Resampling.LANCZOS)
except Exception:
    avatar = Image.new("RGBA", (av_size, av_size), (130, 145, 160, 255))
    ad = ImageDraw.Draw(avatar)
    ad.ellipse((112, 60, 240, 188), fill=(215, 222, 230, 255))
    ad.pieslice((56, 208, 296, 400), 180, 360, fill=(215, 222, 230, 255))

draw.ellipse((av_x - 8, av_y - 8, av_x + av_size + 8, av_y + av_size + 8), fill=(255, 255, 255, 160))
canvas.paste(avatar, (av_x, av_y), mask)

canvas.convert("RGB").save(out_path, "JPEG", quality=95, subsampling=0)
