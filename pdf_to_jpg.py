import os, sys, json, fitz

pdf_path, out_dir, page_spec = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(out_dir, exist_ok=True)

doc = fitz.open(pdf_path)
total = len(doc)

pages = []
if page_spec and page_spec != "all":
    for part in page_spec.split(","):
        part = part.strip()
        if "-" in part:
            a, b = part.split("-", 1)
            if a.isdigit() and b.isdigit():
                for p in range(int(a), int(b) + 1):
                    if 1 <= p <= total:
                        pages.append(p - 1)
        elif part.isdigit():
            p = int(part)
            if 1 <= p <= total:
                pages.append(p - 1)
else:
    pages = list(range(min(total, 10)))

pages = sorted(set(pages))[:10]
outputs = []
for idx in pages:
    page = doc.load_page(idx)
    pix = page.get_pixmap(dpi=180)
    out_file = os.path.join(out_dir, f"page_{idx + 1}.jpg")
    pix.save(out_file)
    outputs.append({"page": idx + 1, "path": out_file})

print(json.dumps({"total": total, "files": outputs}))
