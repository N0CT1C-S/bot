import os
import subprocess
import sys
from PIL import Image

in_path, out_path = sys.argv[1], sys.argv[2]
ext = os.path.splitext(in_path)[1].lower()

if ext in (".jpg", ".jpeg", ".png", ".webp", ".bmp"):
    img = Image.open(in_path)
    if img.mode in ("RGBA", "P", "LA"):
        bg = Image.new("RGB", img.size, (255, 255, 255))
        if img.mode == "P":
            img = img.convert("RGBA")
        bg.paste(img, mask=img.split()[-1] if img.mode in ("RGBA", "LA") else None)
        img = bg
    elif img.mode != "RGB":
        img = img.convert("RGB")
    img.save(out_path, "PDF", resolution=100.0)
else:
    out_dir = os.path.dirname(out_path)
    res = subprocess.run(
        ["libreoffice", "--headless", "--convert-to", "pdf", "--outdir", out_dir, in_path],
        capture_output=True, text=True, timeout=60
    )
    if res.returncode != 0:
        sys.stderr.write(res.stderr or res.stdout or "LibreOffice gagal convert ke PDF")
        sys.exit(1)
    base = os.path.splitext(os.path.basename(in_path))[0]
    gen_pdf = os.path.join(out_dir, f"{base}.pdf")
    if gen_pdf != out_path and os.path.exists(gen_pdf):
        os.replace(gen_pdf, out_path)
