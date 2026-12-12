import base64
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
import io
from PIL import Image
import bot


_REMBG_SESSION = None
def get_rembg_session():
    global _REMBG_SESSION
    if _REMBG_SESSION is None:
        from rembg import new_session
        _REMBG_SESSION = new_session("u2netp")
    return _REMBG_SESSION

def hapus_background_png(raw_bytes: bytes) -> bytes:
    from rembg import remove
    img = Image.open(io.BytesIO(raw_bytes)).convert("RGBA")
    out_img = remove(img, session=get_rembg_session())
    buf = io.BytesIO()
    out_img.save(buf, format="PNG")
    return buf.getvalue()

app = FastAPI()

class AiReq(BaseModel):
    prompt: str
    media_b64: str | None = None
    mime_type: str | None = None

class QueryReq(BaseModel):
    query: str

class MediaReq(BaseModel):
    file_b64: str = ""
    filename: str = ""
    target: str = ""
    text: str = ""
    ext: str = ".jpg"

@app.post("/ai")
def api_ai(req: AiReq):
    try:
        m_bytes = base64.b64decode(req.media_b64) if req.media_b64 else None
        reply = bot.tanya_ai(req.prompt, media_bytes=m_bytes, mime_type=req.mime_type)
        return {"reply": reply}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/dl")
def api_dl(req: QueryReq):
    try:
        data = bot.download_video_sosmed(req.query)
        return {"file_b64": base64.b64encode(data).decode()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/mp3")
def api_mp3(req: QueryReq):
    try:
        data = bot.download_audio_youtube(req.query)
        return {"file_b64": base64.b64encode(data).decode()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/qr")
def api_qr(req: MediaReq):
    try:
        raw = base64.b64decode(req.file_b64) if req.file_b64 else None
        qr_text = req.text.strip()
        # Jika tidak ada teks tetapi ada gambar/video, upload dulu untuk dapat URL QR
        if not qr_text and raw:
            ext = req.ext if req.ext.startswith(".") else f".{req.ext}"
            qr_text = bot.upload_media_ke_url(raw, ext=ext)
            png = bot.buat_qr_png(qr_text)
        else:
            png = bot.buat_qr_png(qr_text, logo_bytes=raw)
        return {"file_b64": base64.b64encode(png).decode()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/scanqr")
def api_scanqr(req: MediaReq):
    try:
        raw = base64.b64decode(req.file_b64)
        hasil = bot.baca_qr_gambar(raw)
        return {"text": hasil}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/media")
def api_media(req: MediaReq):
    try:
        raw = base64.b64decode(req.file_b64)
        t = req.target.lower()
        if t == "stiker_img":
            out = bot.gambar_ke_webp(raw)
        elif t == "stiker_vid":
            out = bot.video_ke_webp_animasi(raw)
        elif t == "jpg":
            out = bot.stiker_ke_jpg(raw)
        elif t == "gif":
            out = bot.video_ke_gif_wa(raw)
        elif t == "vid2mp3":
            out = bot.video_ke_mp3(raw)
        elif t == "nobg":
            out = hapus_background_png(raw)
        elif t == "stiker_nobg":
            png_nobg = hapus_background_png(raw)
            out = bot.gambar_ke_webp(png_nobg)
        else:
            raise ValueError("Target media tidak dikenal")
        return {"file_b64": base64.b64encode(out).decode()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

import io
import zipfile

def _file_ke_zip_bytes(raw: bytes, filename: str) -> tuple[bytes, str]:
    import os
    safe_name = os.path.basename(filename or "dokumen")
    stem = safe_name.rsplit(".", 1)[0] if "." in safe_name else safe_name
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(safe_name, raw)
    return buf.getvalue(), f"{stem}.zip"

@app.post("/convert")
def api_convert(req: MediaReq):
    try:
        raw = base64.b64decode(req.file_b64)
        ext = "." + req.filename.rsplit(".", 1)[-1].lower() if "." in req.filename else ".pdf"
        t = req.target.lower()
        if t in ("zip", "zipp"):
            out, zip_name = _file_ke_zip_bytes(raw, req.filename or "dokumen")
            return {"file_b64": base64.b64encode(out).decode(), "filename": zip_name}
        if ext == ".zip":
            out = bot.konversi_zip_ke_target(raw, t, req.filename or "arsip.zip")
        else:
            out = bot.konversi_dokumen_ke_target(raw, ext, t, req.filename or "dokumen")
        out_ext = "docx" if t in ("word", "doc", "docx") else ("xlsx" if t in ("excel", "xls", "xlsx") else "pdf")
        stem = req.filename.rsplit(".", 1)[0] if "." in req.filename else "hasil"
        return {"file_b64": base64.b64encode(out).decode(), "filename": f"{stem}.{out_ext}"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
