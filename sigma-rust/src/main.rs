use axum::{
    extract::State,
    http::StatusCode,
    response::IntoResponse,
    routing::post,
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use image::{ImageFormat, Luma};
use qrcode::QrCode;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    env,
    io::Cursor,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::{fs, process::Command};
use tower_http::limit::RequestBodyLimitLayer;
use uuid::Uuid;

#[derive(Clone)]
struct AppState {
    http: Client,
    groq_key: String,
    openrouter_key: String,
    gemini_key: String,
    py_fallback_url: String,
}

#[derive(Deserialize)]
struct AiReq {
    prompt: String,
    media_b64: Option<String>,
    mime_type: Option<String>,
}

#[derive(Serialize)]
struct AiRes {
    reply: String,
}

#[derive(Deserialize)]
struct QueryReq {
    query: String,
}

#[derive(Deserialize)]
struct MediaReq {
    file_b64: String,
    target: String,
}

#[derive(Deserialize)]
struct QrReq {
    text: Option<String>,
    file_b64: Option<String>,
}

#[derive(Deserialize)]
struct ScanQrReq {
    file_b64: String,
}

#[derive(Serialize)]
struct FileRes {
    file_b64: String,
}

#[derive(Serialize)]
struct ScanQrRes {
    text: String,
}

fn err_resp(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(json!({ "detail": msg.into() })))
}

async fn handle_ai(
    State(st): State<Arc<AppState>>,
    Json(req): Json<AiReq>,
) -> impl IntoResponse {
    let sys_prompt = "Kamu adalah SIGMA BOT, asisten AI berbahasa Indonesia yang cerdas, ringkas, dan santai.";
    let has_media = req.media_b64.as_ref().map(|s| !s.is_empty()).unwrap_or(false);

    if !has_media {
        // 1. Groq
        if !st.groq_key.is_empty() {
            let body = json!({
                "model": "llama-3.3-70b-versatile",
                "messages": [
                    { "role": "system", "content": sys_prompt },
                    { "role": "user", "content": req.prompt }
                ],
                "temperature": 0.6
            });
            if let Ok(r) = st.http
                .post("https://api.groq.com/openai/v1/chat/completions")
                .bearer_auth(&st.groq_key)
                .json(&body)
                .send()
                .await
            {
                if r.status().is_success() {
                    if let Ok(val) = r.json::<serde_json::Value>().await {
                        if let Some(txt) = val["choices"][0]["message"]["content"].as_str() {
                            return Ok(Json(AiRes { reply: txt.trim().to_string() }));
                        }
                    }
                }
            }
        }

        // 2. OpenRouter
        if !st.openrouter_key.is_empty() {
            let body = json!({
                "model": "deepseek/deepseek-chat",
                "messages": [
                    { "role": "system", "content": sys_prompt },
                    { "role": "user", "content": req.prompt }
                ]
            });
            if let Ok(r) = st.http
                .post("https://openrouter.ai/api/v1/chat/completions")
                .bearer_auth(&st.openrouter_key)
                .header("HTTP-Referer", "https://github.com/N0CT1C-S")
                .header("X-Title", "SIGMA BOT")
                .json(&body)
                .send()
                .await
            {
                if r.status().is_success() {
                    if let Ok(val) = r.json::<serde_json::Value>().await {
                        if let Some(txt) = val["choices"][0]["message"]["content"].as_str() {
                            return Ok(Json(AiRes { reply: txt.trim().to_string() }));
                        }
                    }
                }
            }
        }
    }

    // 3. Gemini (juga wajib untuk multimodal/media)
    if !st.gemini_key.is_empty() {
        let mut parts = vec![json!({ "text": req.prompt })];
        if let Some(b64) = req.media_b64 {
            if !b64.is_empty() {
                let mime = req.mime_type.unwrap_or_else(|| "application/octet-stream".to_string());
                parts.push(json!({
                    "inline_data": { "mime_type": mime, "data": b64 }
                }));
            }
        }
        let body = json!({
            "system_instruction": { "parts": [{ "text": sys_prompt }] },
            "contents": [{ "parts": parts }],
            "generationConfig": { "temperature": 0.5 }
        });
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={}",
            st.gemini_key
        );
        if let Ok(r) = st.http.post(&url).json(&body).send().await {
            if r.status().is_success() {
                if let Ok(val) = r.json::<serde_json::Value>().await {
                    if let Some(txt) = val["candidates"][0]["content"]["parts"][0]["text"].as_str() {
                        return Ok(Json(AiRes { reply: txt.trim().to_string() }));
                    }
                }
            }
        }
    }

    Err(err_resp(StatusCode::BAD_GATEWAY, "Semua provider AI gagal merespons."))
}

async fn handle_qr(Json(req): Json<QrReq>) -> impl IntoResponse {
    let data = req.text.unwrap_or_default();
    if data.trim().is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "Teks QR kosong."));
    }
    let code = QrCode::new(data.as_bytes())
        .map_err(|e| err_resp(StatusCode::BAD_REQUEST, format!("Gagal membuat QR: {e}")))?;
    let img = code.render::<Luma<u8>>().min_dimensions(512, 512).build();
    let mut buf = Cursor::new(Vec::new());
    image::DynamicImage::ImageLuma8(img)
        .write_to(&mut buf, ImageFormat::Png)
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(FileRes {
        file_b64: B64.encode(buf.into_inner()),
    }))
}

async fn handle_scanqr(Json(req): Json<ScanQrReq>) -> impl IntoResponse {
    let bytes = B64
        .decode(req.file_b64)
        .map_err(|e| err_resp(StatusCode::BAD_REQUEST, format!("Base64 tidak valid: {e}")))?;
    let img = image::load_from_memory(&bytes)
        .map_err(|e| err_resp(StatusCode::BAD_REQUEST, format!("Gambar tidak valid: {e}")))?
        .to_luma8();
    let mut prepared = rqrr::PreparedImage::prepare(img);
    let grids = prepared.detect_grids();
    if grids.is_empty() {
        return Err(err_resp(StatusCode::NOT_FOUND, "QR Code tidak terdeteksi."));
    }
    let (_, content) = grids[0]
        .decode()
        .map_err(|e| err_resp(StatusCode::UNPROCESSABLE_ENTITY, format!("Gagal decode QR: {e}")))?;
    Ok(Json(ScanQrRes { text: content }))
}

async fn run_cmd(bin: &str, args: &[&str]) -> Result<(), String> {
    let out = Command::new(bin)
        .args(args)
        .output()
        .await
        .map_err(|e| format!("Gagal menjalankan {bin}: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("{bin} error: {}", stderr.chars().take(300).collect::<String>()));
    }
    Ok(())
}

async fn handle_media(
    State(st): State<Arc<AppState>>,
    Json(req): Json<MediaReq>,
) -> impl IntoResponse {
    // Proxy nobg / stiker_nobg ke Python fallback jika ada
    if req.target == "nobg" || req.target == "stiker_nobg" {
        let url = format!("{}/media", st.py_fallback_url);
        let r = st.http
            .post(&url)
            .json(&json!({ "file_b64": req.file_b64, "target": req.target }))
            .send()
            .await
            .map_err(|e| err_resp(StatusCode::BAD_GATEWAY, format!("Python fallback offline: {e}")))?;
        let status = StatusCode::from_u16(r.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        let val: serde_json::Value = r.json().await.unwrap_or_else(|_| json!({ "detail": "Invalid response" }));
        return if status.is_success() {
            Ok(Json(FileRes {
                file_b64: val["file_b64"].as_str().unwrap_or_default().to_string(),
            }))
        } else {
            Err((status, Json(val)))
        };
    }

    let raw = B64
        .decode(&req.file_b64)
        .map_err(|e| err_resp(StatusCode::BAD_REQUEST, format!("Base64 invalid: {e}")))?;

    let tmp_dir = env::temp_dir().join(format!("sigma-rs-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp_dir)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let in_path = tmp_dir.join("input.bin");
    fs::write(&in_path, &raw)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let in_str = in_path.to_string_lossy().to_string();
    let out_path: PathBuf = match req.target.as_str() {
        "stiker_img" => {
            let out = tmp_dir.join("out.webp");
            let out_s = out.to_string_lossy().to_string();
            run_cmd("ffmpeg", &[
                "-y", "-i", &in_str,
                "-vf", "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
                "-c:v", "libwebp", "-q:v", "80", &out_s
            ]).await.map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            out
        }
        "stiker_vid" => {
            let out = tmp_dir.join("out.webp");
            let out_s = out.to_string_lossy().to_string();
            run_cmd("ffmpeg", &[
                "-y", "-i", &in_str, "-t", "8",
                "-vf", "fps=12,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
                "-loop", "0", "-an", "-c:v", "libwebp", "-q:v", "65", &out_s
            ]).await.map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            out
        }
        "jpg" => {
            let out = tmp_dir.join("out.jpg");
            let out_s = out.to_string_lossy().to_string();
            run_cmd("ffmpeg", &["-y", "-i", &in_str, &out_s])
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            out
        }
        "gif" => {
            let out = tmp_dir.join("out.mp4");
            let out_s = out.to_string_lossy().to_string();
            run_cmd("ffmpeg", &[
                "-y", "-i", &in_str, "-t", "10", "-an",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", &out_s
            ]).await.map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            out
        }
        "vid2mp3" => {
            let out = tmp_dir.join("out.mp3");
            let out_s = out.to_string_lossy().to_string();
            run_cmd("ffmpeg", &["-y", "-i", &in_str, "-vn", "-acodec", "libmp3lame", "-q:a", "4", &out_s])
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            out
        }
        other => {
            let _ = fs::remove_dir_all(&tmp_dir).await;
            return Err(err_resp(StatusCode::BAD_REQUEST, format!("Target media tidak didukung: {other}")));
        }
    };

    let out_bytes = fs::read(&out_path)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let _ = fs::remove_dir_all(&tmp_dir).await;

    Ok(Json(FileRes {
        file_b64: B64.encode(out_bytes),
    }))
}

async fn handle_dl(
    State(st): State<Arc<AppState>>,
    Json(req): Json<QueryReq>,
) -> impl IntoResponse {
    let url = req.query.trim().to_string();

    // Fast path TikTok via tikwm API (native Rust, tanpa yt-dlp)
    if url.to_lowercase().contains("tiktok.com") {
        let mut req_url = reqwest::Url::parse("https://www.tikwm.com/api/").unwrap();
        req_url.query_pairs_mut().append_pair("url", &url);

        if let Ok(resp) = st.http
            .get(req_url)
            .header("User-Agent", "Mozilla/5.0")
            .send()
            .await
        {
            if let Ok(payload) = resp.json::<serde_json::Value>().await {
                if let Some(play) = payload["data"]["play"].as_str() {
                    let play_url = if play.starts_with('/') {
                        format!("https://www.tikwm.com{play}")
                    } else {
                        play.to_string()
                    };
                    if let Ok(vresp) = st.http
                        .get(&play_url)
                        .header("User-Agent", "Mozilla/5.0")
                        .send()
                        .await
                    {
                        if vresp.status().is_success() {
                            if let Ok(bytes) = vresp.bytes().await {
                                if !bytes.is_empty() && bytes.len() <= 20 * 1024 * 1024 {
                                    return Ok(Json(FileRes { file_b64: B64.encode(bytes) }));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Fallback turbo yt-dlp untuk IG / YT Shorts / X / TikTok jika API gagal
    let tmp_dir = env::temp_dir().join(format!("sigma-dl-{}", Uuid::new_v4()));
    let _ = fs::create_dir_all(&tmp_dir).await;
    let out_tpl = tmp_dir.join("video.%(ext)s").to_string_lossy().to_string();
    let res = run_cmd("yt-dlp", &[
        "--no-playlist",
        "--no-warnings",
        "--no-check-certificates",
        "--concurrent-fragments", "4",
        "-f", "b[ext=mp4][filesize<16M]/mp4[height<=720]/best",
        "-o", &out_tpl,
        &url,
    ]).await;

    if let Err(e) = res {
        let _ = fs::remove_dir_all(&tmp_dir).await;
        return Err(err_resp(StatusCode::BAD_GATEWAY, e));
    }

    let mut entries = fs::read_dir(&tmp_dir).await.unwrap();
    if let Ok(Some(entry)) = entries.next_entry().await {
        if let Ok(bytes) = fs::read(entry.path()).await {
            let _ = fs::remove_dir_all(&tmp_dir).await;
            return Ok(Json(FileRes { file_b64: B64.encode(bytes) }));
        }
    }
    let _ = fs::remove_dir_all(&tmp_dir).await;
    Err(err_resp(StatusCode::INTERNAL_SERVER_ERROR, "File video tidak ditemukan setelah download."))
}

async fn handle_mp3(Json(req): Json<QueryReq>) -> impl IntoResponse {
    let tmp_dir = env::temp_dir().join(format!("sigma-mp3-{}", Uuid::new_v4()));
    let _ = fs::create_dir_all(&tmp_dir).await;
    let out_tpl = tmp_dir.join("audio.%(ext)s").to_string_lossy().to_string();
    let query = if req.query.trim().starts_with("http") {
        req.query.trim().to_string()
    } else {
        format!("ytsearch1:{}", req.query.trim())
    };

    let res = run_cmd("yt-dlp", &[
        "-x", "--audio-format", "mp3", "--audio-quality", "5",
        "-o", &out_tpl,
        &query,
    ]).await;

    if let Err(e) = res {
        let _ = fs::remove_dir_all(&tmp_dir).await;
        return Err(err_resp(StatusCode::BAD_GATEWAY, e));
    }

    let out_file = tmp_dir.join("audio.mp3");
    let bytes = fs::read(&out_file).await.ok();
    let _ = fs::remove_dir_all(&tmp_dir).await;

    match bytes {
        Some(b) => Ok(Json(FileRes { file_b64: B64.encode(b) })),
        None => Err(err_resp(StatusCode::INTERNAL_SERVER_ERROR, "File MP3 tidak ditemukan.")),
    }
}

async fn handle_convert_proxy(
    State(st): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let url = format!("{}/convert", st.py_fallback_url);
    match st.http.post(&url).json(&body).send().await {
        Ok(r) => {
            let status = StatusCode::from_u16(r.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let val: serde_json::Value = r.json().await.unwrap_or_else(|_| json!({ "detail": "Invalid response" }));
            (status, Json(val))
        }
        Err(e) => err_resp(StatusCode::BAD_GATEWAY, format!("Python fallback offline: {e}")),
    }
}

#[tokio::main]
async fn main() {
    let _ = dotenvy::dotenv();
    let state = Arc::new(AppState {
        http: Client::builder()
            .timeout(Duration::from_secs(90))
            .build()
            .expect("http client"),
        groq_key: env::var("GROQ_API_KEY").unwrap_or_default(),
        openrouter_key: env::var("OPENROUTER_API_KEY").unwrap_or_default(),
        gemini_key: env::var("GEMINI_API_KEY").unwrap_or_default(),
        py_fallback_url: env::var("PY_FALLBACK_URL").unwrap_or_else(|_| "http://127.0.0.1:5001".to_string()),
    });

    let app = Router::new()
        .route("/ai", post(handle_ai))
        .route("/qr", post(handle_qr))
        .route("/scanqr", post(handle_scanqr))
        .route("/media", post(handle_media))
        .route("/dl", post(handle_dl))
        .route("/mp3", post(handle_mp3))
        .route("/convert", post(handle_convert_proxy))
        .layer(RequestBodyLimitLayer::new(30 * 1024 * 1024))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:5000")
        .await
        .expect("bind port 5000");
    println!("SIGMA Rust API running on http://127.0.0.1:5000");
    axum::serve(listener, app).await.unwrap();
}
