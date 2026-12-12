import sys
import os
import json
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
    title = sys.argv[1]
    data_path = sys.argv[2]
    out_path = sys.argv[3]

    with open(data_path, "r", encoding="utf-8") as f:
        rows = json.load(f)

    W = 680
    header_h = 74
    row_h = 66
    pad_x = 26
    H = header_h + len(rows) * row_h + 22

    bg_main = (24, 26, 30, 255)
    row_bg = (38, 41, 47, 255)
    accent = (56, 178, 172, 255)
    bar_track = (62, 66, 74, 255)

    rank_colors = {
        1: (250, 204, 21, 255),
        2: (156, 163, 175, 255),
        3: (217, 119, 6, 255),
    }

    img = Image.new("RGBA", (W, H), bg_main)
    draw = ImageDraw.Draw(img)

    f_title = load_font(30, bold=True)
    f_rank = load_font(20, bold=True)
    f_text = load_font(20, bold=False)
    f_lvl = load_font(20, bold=True)
    f_init = load_font(22, bold=True)

    draw.text((pad_x, 22), title, fill=(248, 250, 252, 255), font=f_title)

    for idx, item in enumerate(rows):
        rank_num = idx + 1
        y0 = header_h + idx * row_h
        y1 = y0 + row_h - 8

        draw.rounded_rectangle((pad_x, y0, W - pad_x, y1), radius=8, fill=row_bg)

        av_size = y1 - y0 - 8
        ax, ay = pad_x + 4, y0 + 4
        avatar = Image.new("RGBA", (av_size, av_size), (52, 56, 64, 255))
        pp_path = item.get("pp", "none")

        if pp_path != "none" and os.path.exists(pp_path):
            try:
                src = Image.open(pp_path).convert("RGBA")
                ws, hs = src.size
                side = min(ws, hs)
                src = src.crop(((ws - side) // 2, (hs - side) // 2, (ws + side) // 2, (hs + side) // 2))
                avatar = src.resize((av_size, av_size), Image.Resampling.LANCZOS)
            except Exception:
                pass
        else:
            adraw = ImageDraw.Draw(avatar)
            ch = (item.get("name", "?").lstrip("@")[:1] or "?").upper()
            bb = adraw.textbbox((0, 0), ch, font=f_init)
            adraw.text(((av_size - (bb[2] - bb[0])) / 2, (av_size - (bb[3] - bb[1])) / 2 - 2), ch, fill=(220, 224, 230, 255), font=f_init)

        mask = Image.new("L", (av_size, av_size), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, av_size, av_size), radius=6, fill=255)
        img.paste(avatar, (ax, ay), mask)

        tx = ax + av_size + 14
        ty = y0 + 12
        r_color = rank_colors.get(rank_num, (226, 232, 240, 255))

        rank_str = f"#{rank_num}"
        draw.text((tx, ty), rank_str, fill=r_color, font=f_rank)
        cx = tx + draw.textbbox((0, 0), rank_str, font=f_rank)[2]

        name_raw = item.get("name", "User")
        disp_name = name_raw if name_raw.startswith("@") else f"@{name_raw}"
        if len(disp_name) > 18:
            disp_name = disp_name[:17] + "…"

        mid_str = f"  •  {disp_name}  •  "
        draw.text((cx, ty), mid_str, fill=(203, 213, 225, 255), font=f_text)
        cx += draw.textbbox((0, 0), mid_str, font=f_text)[2]

        lvl_str = f"LVL: {item.get('level', 1)}"
        draw.text((cx, ty), lvl_str, fill=(248, 250, 252, 255), font=f_lvl)

        bx1 = tx
        bx2 = W - pad_x - 12
        by1 = y1 - 8
        by2 = y1 - 4
        draw.rounded_rectangle((bx1, by1, bx2, by2), radius=2, fill=bar_track)

        cur_xp = float(item.get("xp", 0))
        need_xp = float(item.get("need", 100))
        ratio = max(0.0, min(1.0, cur_xp / need_xp if need_xp > 0 else 0.0))
        fill_w = int((bx2 - bx1) * ratio)
        if fill_w > 0:
            draw.rounded_rectangle((bx1, by1, bx1 + max(4, fill_w), by2), radius=2, fill=accent)

    img.convert("RGB").save(out_path, "JPEG", quality=92)

if __name__ == "__main__":
    main()
