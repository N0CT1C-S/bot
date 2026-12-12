import sys
import os
from PIL import Image, ImageDraw, ImageFont

def format_xp(val: int) -> str:
    if val >= 1_000_000:
        return f"{val / 1_000_000:.1f}M".replace(".0M", "M")
    if val >= 1_000:
        return f"{val / 1_000:.1f}K".replace(".0K", "K")
    return str(val)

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
    username = sys.argv[1]
    level = int(sys.argv[2])
    cur_xp = int(sys.argv[3])
    need_xp = int(sys.argv[4])
    rank = sys.argv[5]
    pp_path = sys.argv[6]
    out_path = sys.argv[7]

    W, H = 800, 220
    bg_dark = (34, 37, 41, 255)
    accent = (56, 178, 172, 255)
    bar_bg = (238, 241, 245, 255)

    img = Image.new("RGBA", (W, H), bg_dark)
    draw = ImageDraw.Draw(img)

    draw.polygon([(535, 0), (W, 0), (W, H), (665, H)], fill=accent)

    avatar_size = 114
    ax, ay = 36, 26
    avatar = Image.new("RGBA", (avatar_size, avatar_size), (55, 60, 68, 255))
    if pp_path != "none" and os.path.exists(pp_path):
        try:
            src = Image.open(pp_path).convert("RGBA")
            w_s, h_s = src.size
            side = min(w_s, h_s)
            left = (w_s - side) // 2
            top = (h_s - side) // 2
            src = src.crop((left, top, left + side, top + side)).resize((avatar_size, avatar_size), Image.Resampling.LANCZOS)
            avatar = src
        except Exception:
            pass
    else:
        adraw = ImageDraw.Draw(avatar)
        f_init = load_font(44, bold=True)
        init_char = (username.lstrip("@")[:1] or "?").upper()
        bbox = adraw.textbbox((0, 0), init_char, font=f_init)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
        adraw.text(((avatar_size - tw) / 2, (avatar_size - th) / 2 - 4), init_char, fill=(230, 230, 230, 255), font=f_init)

    mask = Image.new("L", (avatar_size, avatar_size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, avatar_size, avatar_size), fill=255)
    img.paste(avatar, (ax, ay), mask)
    draw.ellipse((ax - 2, ay - 2, ax + avatar_size + 2, ay + avatar_size + 2), outline=(85, 92, 102, 255), width=2)

    f_user = load_font(34, bold=True)
    f_stat = load_font(22, bold=False)
    f_stat_b = load_font(22, bold=True)

    tx = 178
    disp_name = username if username.startswith("@") else f"@{username}"
    if len(disp_name) > 22:
        disp_name = disp_name[:21] + "…"
    draw.text((tx, 34), disp_name, fill=(248, 250, 252, 255), font=f_user)

    ubbox = draw.textbbox((tx, 34), disp_name, font=f_user)
    line_end = min(565, max(tx + 220, ubbox[2] + 18))
    draw.line([(tx, 80), (line_end, 80)], fill=accent, width=3)

    cy = 96
    cx = tx
    for label, val in [
        ("Level: ", str(level)),
        ("   XP: ", f"{format_xp(cur_xp)} / {format_xp(need_xp)}"),
        ("   Rank: ", str(rank).lstrip("#")),
    ]:
        draw.text((cx, cy), label, fill=(203, 213, 225, 255), font=f_stat)
        cx += draw.textbbox((0, 0), label, font=f_stat)[2]
        draw.text((cx, cy), val, fill=(255, 255, 255, 255), font=f_stat_b)
        cx += draw.textbbox((0, 0), val, font=f_stat_b)[2]

    bx1, by1, bx2, by2 = 36, 160, W - 36, 192
    radius = (by2 - by1) // 2
    draw.rounded_rectangle((bx1, by1, bx2, by2), radius=radius, fill=bar_bg)

    ratio = max(0.0, min(1.0, cur_xp / need_xp if need_xp > 0 else 0.0))
    fill_w = int((bx2 - bx1) * ratio)
    if fill_w > 0:
        fill_w = max(fill_w, radius * 2)
        draw.rounded_rectangle((bx1, by1, min(bx2, bx1 + fill_w), by2), radius=radius, fill=accent)

    img.convert("RGB").save(out_path, "JPEG", quality=92)

if __name__ == "__main__":
    main()
