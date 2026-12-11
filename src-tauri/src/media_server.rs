use crate::types::MediaRegistry;
use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::RwLock;
use tokio_util::io::ReaderStream;
use tower_http::cors::{Any, CorsLayer};

#[derive(Clone)]
struct ServerState {
    registry: Arc<RwLock<MediaRegistry>>,
}

pub async fn start_media_server(registry: Arc<RwLock<MediaRegistry>>) -> Result<u16, String> {
    let state = ServerState {
        registry: registry.clone(),
    };

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers([
            header::CONTENT_RANGE,
            header::CONTENT_LENGTH,
            header::ACCEPT_RANGES,
            header::CONTENT_TYPE,
        ]);

    let app = Router::new()
        .route("/media/:id", get(serve_media))
        .route("/audio/:id/:track_idx", get(serve_audio))
        .route("/thumb/:id/:index", get(serve_thumb))
        .layer(cors)
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind local media server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read media server addr: {e}"))?
        .port();

    {
        let mut reg = registry.write().await;
        reg.port = port;
    }

    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            eprintln!("Media server error: {e}");
        }
    });

    Ok(port)
}

async fn serve_media(
    State(state): State<ServerState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    let path = {
        let reg = state.registry.read().await;
        reg.items
            .get(&id)
            .map(|m| m.preview_path.as_ref().unwrap_or(&m.path).clone())
    };
    match path {
        Some(p) => stream_file_with_range(p, &headers, None).await,
        None => not_found(),
    }
}

async fn serve_audio(
    State(state): State<ServerState>,
    AxumPath((id, track_idx)): AxumPath<(String, usize)>,
    headers: HeaderMap,
) -> Response {
    let path = {
        let reg = state.registry.read().await;
        reg.items
            .get(&id)
            .and_then(|m| m.audio_files.get(&track_idx))
            .cloned()
    };
    match path {
        Some(p) => stream_file_with_range(p, &headers, Some("audio/mp4")).await,
        None => not_found(),
    }
}

async fn serve_thumb(
    State(state): State<ServerState>,
    AxumPath((id, index)): AxumPath<(String, usize)>,
) -> Response {
    let path = {
        let reg = state.registry.read().await;
        reg.items
            .get(&id)
            .and_then(|m| m.thumbs.get(&index))
            .cloned()
    };
    let Some(p) = path else {
        return not_found();
    };

    match tokio::fs::read(&p).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/jpeg")
            .header(header::CACHE_CONTROL, "public, max-age=3600")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| internal_error()),
        Err(_) => not_found(),
    }
}

fn guess_mime(path: &PathBuf) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "m4a" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "mkv" => "video/x-matroska",
        _ => "application/octet-stream",
    }
}

async fn stream_file_with_range(
    path: PathBuf,
    headers: &HeaderMap,
    override_mime: Option<&'static str>,
) -> Response {
    let mut file = match File::open(&path).await {
        Ok(f) => f,
        Err(_) => return not_found(),
    };
    let meta = match file.metadata().await {
        Ok(m) => m,
        Err(_) => return internal_error(),
    };
    let total_len = meta.len();
    let mime = override_mime.unwrap_or_else(|| guess_mime(&path));

    if total_len == 0 {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, "0")
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Body::empty())
            .unwrap_or_else(|_| internal_error());
    }

    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some((start, end)) = parse_byte_range(range_val, total_len) {
            let chunk_len = end - start + 1;
            if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
                return internal_error();
            }
            let limited = file.take(chunk_len);
            let stream = ReaderStream::with_capacity(limited, 256 * 1024);

            let mut resp = Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{total_len}"),
                )
                .header(header::CONTENT_LENGTH, chunk_len.to_string())
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| internal_error());
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            return resp;
        } else {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Body::empty())
                .unwrap_or_else(|_| internal_error());
        }
    }

    let stream = ReaderStream::with_capacity(file, 256 * 1024);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total_len.to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| internal_error())
}

fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    let spec = header_val.strip_prefix("bytes=")?.trim();
    let first_range = spec.split(',').next()?.trim();
    let (start_s, end_s) = first_range.split_once('-')?;

    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        Some((start, total_len - 1))
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= total_len {
            return None;
        }
        let end = if end_s.is_empty() {
            total_len - 1
        } else {
            end_s.parse::<u64>().ok()?.min(total_len - 1)
        };
        if end < start {
            return None;
        }
        Some((start, end))
    }
}

fn not_found() -> Response {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from("Not found"))
        .unwrap()
}

fn internal_error() -> Response {
    Response::builder()
        .status(StatusCode::INTERNAL_SERVER_ERROR)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from("Internal error"))
        .unwrap()
}
