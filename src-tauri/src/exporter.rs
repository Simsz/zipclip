use crate::ffmpeg::{configure_command, configure_tokio_command, resolve_binary};
use crate::types::{
    AppState, CutRange, EncoderInfo, ExportProgress, ExportRequest, ExportResult, VideoOverlayConfig,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::Local;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone)]
pub struct KeptSegment {
    pub start: f64,
    #[allow(dead_code)]
    pub end: f64,
    pub duration: f64,
    pub transition_after: String,
    pub transition_after_sec: f64,
}

pub fn build_output_path(
    source_path: &Path,
    output_dir: Option<&Path>,
    custom_file_name: Option<&str>,
) -> PathBuf {
    build_output_path_with_date(
        source_path,
        output_dir,
        &Local::now().format("%Y-%m-%d").to_string(),
        custom_file_name,
    )
}

fn sanitize_filename_stem(raw: &str) -> String {
    let trimmed = raw.trim();
    let no_ext = if trimmed.to_ascii_lowercase().ends_with(".mp4") {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    };
    no_ext
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
        .collect::<String>()
        .trim()
        .to_string()
}

pub fn build_output_path_with_date(
    source_path: &Path,
    output_dir: Option<&Path>,
    date_str: &str,
    custom_file_name: Option<&str>,
) -> PathBuf {
    let dir = output_dir
        .filter(|d| d.is_dir())
        .or_else(|| source_path.parent())
        .unwrap_or_else(|| Path::new("."));

    let orig_stem = source_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("clip");

    let custom_stem = custom_file_name
        .map(sanitize_filename_stem)
        .filter(|s| !s.is_empty());

    let base_name = custom_stem.unwrap_or_else(|| format!("ZIPCLIP_{date_str}_{orig_stem}"));
    let first = dir.join(format!("{base_name}.mp4"));
    if !first.exists() {
        return first;
    }
    let mut counter = 2usize;
    loop {
        let candidate = dir.join(format!("{base_name}_{counter}.mp4"));
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
    }
}

pub fn compute_kept_segments(
    trim_in: f64,
    trim_out: f64,
    cuts: &[CutRange],
) -> Result<Vec<KeptSegment>, String> {
    let t_in = trim_in.max(0.0);
    let t_out = trim_out.max(t_in);
    if t_out - t_in < 0.05 {
        return Err("Trimmed clip duration must be at least 0.05 seconds".to_string());
    }

    let mut valid_cuts: Vec<CutRange> = cuts
        .iter()
        .filter_map(|c| {
            let s = c.start.max(t_in).min(t_out);
            let e = c.end.max(t_in).min(t_out);
            if e - s > 0.04 {
                Some(CutRange {
                    id: c.id.clone(),
                    start: s,
                    end: e,
                    transition: c.transition.clone(),
                    transition_ms: c.transition_ms,
                })
            } else {
                None
            }
        })
        .collect();

    valid_cuts.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));

    // Merge overlapping cuts
    let mut merged: Vec<CutRange> = Vec::new();
    for c in valid_cuts {
        if let Some(last) = merged.last_mut() {
            if c.start <= last.end + 0.02 {
                if c.end > last.end {
                    last.end = c.end;
                    last.transition = c.transition;
                    last.transition_ms = c.transition_ms;
                }
                continue;
            }
        }
        merged.push(c);
    }

    let mut segments = Vec::new();
    let mut cursor = t_in;
    for c in &merged {
        if c.start - cursor > 0.04 {
            segments.push(KeptSegment {
                start: cursor,
                end: c.start,
                duration: c.start - cursor,
                transition_after: c.transition.clone(),
                transition_after_sec: (c.transition_ms as f64) / 1000.0,
            });
        }
        cursor = c.end.max(cursor);
    }
    if t_out - cursor > 0.04 {
        segments.push(KeptSegment {
            start: cursor,
            end: t_out,
            duration: t_out - cursor,
            transition_after: "hard".to_string(),
            transition_after_sec: 0.0,
        });
    }

    if segments.is_empty() {
        return Err("All footage was trimmed or cut out".to_string());
    }

    // Clamp each transition duration so it never exceeds 45% of either adjacent segment
    let n = segments.len();
    for i in 0..n.saturating_sub(1) {
        if segments[i].transition_after == "hard" {
            segments[i].transition_after_sec = 0.0;
        } else {
            let max_d = segments[i].duration.min(segments[i + 1].duration) * 0.45;
            let clamped = segments[i].transition_after_sec.clamp(0.0, max_d);
            if clamped < 0.04 {
                segments[i].transition_after = "hard".to_string();
                segments[i].transition_after_sec = 0.0;
            } else {
                segments[i].transition_after_sec = clamped;
            }
        }
    }

    Ok(segments)
}

fn segment_local_window(
    seg: &KeptSegment,
    start_time: Option<f64>,
    end_time: Option<f64>,
) -> Option<(f64, f64, bool)> {
    if start_time.is_none() && end_time.is_none() {
        return Some((0.0, seg.duration, true));
    }
    let win_s = start_time.unwrap_or(0.0).max(0.0);
    let win_e = end_time.unwrap_or(f64::INFINITY);
    let inter_s = win_s.max(seg.start);
    let inter_e = win_e.min(seg.end);
    if inter_e <= inter_s + 1e-4 {
        return None;
    }
    let local_s = (inter_s - seg.start).max(0.0);
    let local_e = (inter_e - seg.start).min(seg.duration);
    let is_full = local_s <= 1e-4 && local_e >= seg.duration - 1e-4;
    Some((local_s, local_e, is_full))
}

fn total_output_duration(segments: &[KeptSegment]) -> f64 {
    let mut out_t = 0.0;
    for (i, seg) in segments.iter().enumerate() {
        let overlap = if i + 1 < segments.len() && seg.transition_after != "hard" {
            seg.transition_after_sec
        } else {
            0.0
        };
        out_t += seg.duration - overlap;
    }
    out_t.max(0.0)
}

fn source_time_to_output_time(segments: &[KeptSegment], src_time: f64) -> f64 {
    if segments.is_empty() {
        return 0.0;
    }
    if src_time <= segments[0].start {
        return 0.0;
    }
    let mut seg_out_start = 0.0;
    for (i, seg) in segments.iter().enumerate() {
        if src_time < seg.start {
            return seg_out_start;
        }
        if src_time <= seg.end {
            return seg_out_start + (src_time - seg.start);
        }
        let overlap = if i + 1 < segments.len() && seg.transition_after != "hard" {
            seg.transition_after_sec
        } else {
            0.0
        };
        seg_out_start += seg.duration - overlap;
    }
    seg_out_start
}

fn even_dim(v: f64, min_val: u32) -> u32 {
    let r = (v.round() as i64).max(min_val as i64) as u32;
    if r % 2 == 0 {
        r
    } else {
        r + 1
    }
}

fn is_identity_base_and_res(req: &ExportRequest) -> bool {
    if req.out_width != req.src_width || req.out_height != req.src_height {
        return false;
    }
    let bt = &req.base_transform;
    (bt.scale_x - 1.0).abs() <= 0.002
        && (bt.scale_y - 1.0).abs() <= 0.002
        && bt.offset_x.abs() <= 0.002
        && bt.offset_y.abs() <= 0.002
}

fn has_no_visual_layers(req: &ExportRequest) -> bool {
    !req.overlays.iter().any(|o| o.enabled)
        && !req
            .text_layer_png_base64
            .as_ref()
            .is_some_and(|s| !s.is_empty())
        && req.timed_overlays.is_empty()
}

fn is_fast_copy_eligible(req: &ExportRequest, segments: &[KeptSegment]) -> bool {
    if !req.allow_fast_copy || segments.len() != 1 {
        return false;
    }
    if !is_identity_base_and_res(req) || !has_no_visual_layers(req) {
        return false;
    }
    if (req.master_gain - 1.0).abs() > 0.01 {
        return false;
    }
    if req.mixdown_audio && req.audio_tracks.len() > 1 {
        return false;
    }
    if req
        .audio_tracks
        .iter()
        .any(|t| !t.enabled || (t.gain - 1.0).abs() > 0.01)
    {
        return false;
    }
    true
}

fn is_smart_render_eligible(req: &ExportRequest, segments: &[KeptSegment]) -> bool {
    req.allow_fast_copy
        && segments.len() >= 2
        && is_identity_base_and_res(req)
        && has_no_visual_layers(req)
}

fn hex_to_ffmpeg_color(hex: &str) -> String {
    let trimmed = hex.trim().trim_start_matches('#');
    if trimmed.len() == 6 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        format!("0x{trimmed}")
    } else {
        "0xffffff".to_string()
    }
}

/// Deterministic tile order matching WebGL2 shader `hash(tx, ty)`
fn write_checkerboard_matte(path: &Path, duration: f64, fps: f64) -> Result<(), String> {
    const COLS: usize = 24;
    const ROWS: usize = 14;
    let total_frames = ((duration * fps).ceil() as usize).max(2);

    let mut thresholds = vec![0.0f64; COLS * ROWS];
    for ty in 0..ROWS {
        for tx in 0..COLS {
            // Deterministic hash identical in JS/GLSL/Rust
            let n = ((tx as u32).wrapping_mul(374761393))
                .wrapping_add((ty as u32).wrapping_mul(668265263));
            let m = (n ^ (n >> 13)).wrapping_mul(1274126177);
            let h = ((m ^ (m >> 16)) as f64) / (u32::MAX as f64);
            thresholds[ty * COLS + tx] = h;
        }
    }

    let mut buf = Vec::with_capacity((total_frames + 2) * COLS * ROWS);
    for f in 0..total_frames {
        let p = (f as f64) / ((total_frames - 1).max(1) as f64);
        for &th in &thresholds {
            let val: u8 = if p >= th * 0.85 + 0.05 { 255 } else { 0 };
            buf.push(val);
        }
    }
    // 2 extra solid-white frames prevent maskedmerge=shortest=1 cutting early on fractional FPS
    buf.extend(std::iter::repeat(255u8).take(2 * COLS * ROWS));

    std::fs::write(path, &buf).map_err(|e| format!("Failed to write checkerboard matte: {e}"))
}

fn hex_to_rgb_bytes(hex: &str) -> (u8, u8, u8) {
    let trimmed = hex.trim().trim_start_matches('#');
    if trimmed.len() == 6 {
        if let Ok(v) = u32::from_str_radix(trimmed, 16) {
            return (((v >> 16) & 255) as u8, ((v >> 8) & 255) as u8, (v & 255) as u8);
        }
    }
    (255, 255, 255)
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xffffffff;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb88320 & mask);
        }
    }
    !crc
}

fn write_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(data);
    let mut crc_input = Vec::with_capacity(4 + data.len());
    crc_input.extend_from_slice(tag);
    crc_input.extend_from_slice(data);
    out.extend_from_slice(&crc32_ieee(&crc_input).to_be_bytes());
}

fn write_png_file(path: &Path, width: u32, height: u32, color_type: u8, raw_scanlines: &[u8]) -> Result<(), String> {
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(raw_scanlines)
        .map_err(|e| format!("PNG compress error: {e}"))?;
    let idat = enc.finish().map_err(|e| format!("PNG finish error: {e}"))?;

    let mut png = Vec::with_capacity(64 + idat.len());
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(color_type); // 0 = gray, 6 = RGBA
    ihdr.push(0);
    ihdr.push(0);
    ihdr.push(0);
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &idat);
    write_png_chunk(&mut png, b"IEND", &[]);
    std::fs::write(path, &png).map_err(|e| format!("Failed to write PNG: {e}"))
}

fn sd_segment(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let pax = px - ax;
    let pay = py - ay;
    let bax = bx - ax;
    let bay = by - ay;
    let denom = (bax * bax + bay * bay).max(1e-9);
    let h = ((pax * bax + pay * bay) / denom).clamp(0.0, 1.0);
    let dx = pax - bax * h;
    let dy = pay - bay * h;
    (dx * dx + dy * dy).sqrt()
}

fn sd_triangle_upright(px: f64, py: f64) -> f64 {
    // Vertices: v0 = (0, -0.98), v1 = (0.98, 0.96), v2 = (-0.98, 0.96)
    let (v0x, v0y) = (0.0, -0.98);
    let (v1x, v1y) = (0.98, 0.96);
    let (v2x, v2y) = (-0.98, 0.96);
    let d0 = sd_segment(px, py, v0x, v0y, v1x, v1y);
    let d1 = sd_segment(px, py, v1x, v1y, v2x, v2y);
    let d2 = sd_segment(px, py, v2x, v2y, v0x, v0y);
    let d = d0.min(d1).min(d2);
    let c0 = (v1x - v0x) * (py - v0y) - (v1y - v0y) * (px - v0x);
    let c1 = (v2x - v1x) * (py - v1y) - (v2y - v1y) * (px - v1x);
    let c2 = (v0x - v2x) * (py - v2y) - (v0y - v2y) * (px - v2x);
    let inside = (c0 >= 0.0 && c1 >= 0.0 && c2 >= 0.0) || (c0 <= 0.0 && c1 <= 0.0 && c2 <= 0.0);
    if inside { -d } else { d }
}

fn sd_star5(px: f64, py: f64) -> f64 {
    // 5-pointed upright star in [-1, 1]^2 (outer r = 0.98, inner ratio = 0.42)
    let r_out = 0.98;
    let rf = 0.42;
    let an = std::f64::consts::PI / 5.0; // 36 deg
    let en = std::f64::consts::PI / 5.0 * 2.0; // 72 deg (actually inner half-angle)
    // Reflect into first wedge centered around -Y axis
    let acs_x = an.cos();
    let acs_y = an.sin();
    let ecs_x = (en * 0.5).cos();
    let ecs_y = (en * 0.5).sin();

    // Rotate coordinates so -Y maps to +X for polar fold, then mirror
    let mut x = px.abs();
    let mut y = -py;
    let bn = (y.atan2(x)).rem_euclid(2.0 * an) - an;
    let len = (x * x + y * y).sqrt();
    x = len * bn.cos();
    y = len * bn.sin().abs();

    // Wait: simpler exact 5-point star using 10 vertices & polygon SDF!
    let _ = (acs_x, acs_y, ecs_x, ecs_y, x, y);
    let mut pts = [(0.0f64, 0.0f64); 10];
    for i in 0..10 {
        let ang = -std::f64::consts::FRAC_PI_2 + (i as f64) * std::f64::consts::PI / 5.0;
        let rad = if i % 2 == 0 { r_out } else { r_out * rf };
        pts[i] = (rad * ang.cos(), rad * ang.sin());
    }
    let mut d2 = f64::INFINITY;
    let mut s = 1.0f64;
    let mut j = 9usize;
    for i in 0..10 {
        let (ax, ay) = pts[i];
        let (bx, by) = pts[j];
        let ex = bx - ax;
        let ey = by - ay;
        let wx = px - ax;
        let wy = py - ay;
        let t = ((wx * ex + wy * ey) / (ex * ex + ey * ey).max(1e-9)).clamp(0.0, 1.0);
        let qx = wx - ex * t;
        let qy = wy - ey * t;
        d2 = d2.min(qx * qx + qy * qy);
        let cond1 = py >= ay;
        let cond2 = py < by;
        let cond3 = ex * wy > ey * wx;
        if (cond1 && cond2 && cond3) || (!cond1 && !cond2 && !cond3) {
            s = -s;
        }
        j = i;
    }
    s * d2.sqrt()
}

fn shape_sdf(nx: f64, ny: f64, shape: &str) -> f64 {
    match shape {
        "circle" => (nx * nx + ny * ny).sqrt() - 1.0,
        "triangle" => sd_triangle_upright(nx, ny),
        "star" => sd_star5(nx, ny),
        _ => nx.abs().max(ny.abs()) - 1.0,
    }
}

fn smoothstep(edge0: f64, edge1: f64, x: f64) -> f64 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn write_shape_mask_png(
    path: &Path,
    w: u32,
    h: u32,
    shape: &str,
    shape_rotation_deg: f64,
    feather: f64,
) -> Result<(), String> {
    let f = feather.clamp(0.0, 0.35);
    let rad = shape_rotation_deg.to_radians();
    let (cs, sn) = (rad.cos(), rad.sin());
    let mut raw = Vec::with_capacity((w as usize + 1) * h as usize);
    for y in 0..h {
        raw.push(0); // filter type 0
        let ny = ((y as f64 + 0.5) / h as f64) * 2.0 - 1.0;
        for x in 0..w {
            let nx = ((x as f64 + 0.5) / w as f64) * 2.0 - 1.0;
            let sx = nx * cs + ny * sn;
            let sy = -nx * sn + ny * cs;
            let sd = shape_sdf(sx, sy, shape);
            let alpha = if f > 0.001 {
                1.0 - smoothstep(-f * 2.0, 0.0, sd)
            } else {
                1.0 - smoothstep(-0.014, 0.004, sd)
            };
            raw.push((alpha.clamp(0.0, 1.0) * 255.0).round() as u8);
        }
    }
    write_png_file(path, w, h, 0, &raw)
}

fn write_shape_border_png(
    path: &Path,
    w: u32,
    h: u32,
    shape: &str,
    shape_rotation_deg: f64,
    feather: f64,
    border_px: f64,
    border_hex: &str,
) -> Result<(), String> {
    let (br, bg, bb) = hex_to_rgb_bytes(border_hex);
    let f = feather.clamp(0.0, 0.35);
    let rad = shape_rotation_deg.to_radians();
    let (cs, sn) = (rad.cos(), rad.sin());
    let b_norm = (border_px * 2.0 / w.min(h).max(1) as f64).clamp(0.004, 0.25);
    let mut raw = Vec::with_capacity((w as usize * 4 + 1) * h as usize);
    for y in 0..h {
        raw.push(0);
        let ny = ((y as f64 + 0.5) / h as f64) * 2.0 - 1.0;
        for x in 0..w {
            let nx = ((x as f64 + 0.5) / w as f64) * 2.0 - 1.0;
            let sx = nx * cs + ny * sn;
            let sy = -nx * sn + ny * cs;
            let sd = shape_sdf(sx, sy, shape);
            let outer_mask = if f > 0.001 {
                1.0 - smoothstep(-f * 2.0, 0.0, sd)
            } else {
                1.0 - smoothstep(-0.014, 0.004, sd)
            };
            let inner_edge = smoothstep(-b_norm - 0.01, -b_norm + 0.005, sd);
            let a = (outer_mask * inner_edge).clamp(0.0, 1.0);
            raw.push(br);
            raw.push(bg);
            raw.push(bb);
            raw.push((a * 255.0).round() as u8);
        }
    }
    write_png_file(path, w, h, 6, &raw)
}

fn build_overlay_chain(
    input_label: &str,
    out_label: &str,
    ov: &VideoOverlayConfig,
    src_w: u32,
    src_h: u32,
    out_w: u32,
    out_h: u32,
    mask_label: Option<&str>,
    border_label: Option<&str>,
) -> (Vec<String>, i32, i32) {
    let cx = ((ov.source_crop.x.clamp(0.0, 0.99) * src_w as f64).round() as i32)
        .clamp(0, (src_w as i32) - 2);
    let cy = ((ov.source_crop.y.clamp(0.0, 0.99) * src_h as f64).round() as i32)
        .clamp(0, (src_h as i32) - 2);
    let max_cw = (src_w as i32 - cx).max(2);
    let max_ch = (src_h as i32 - cy).max(2);
    let cw = ((ov.source_crop.w * src_w as f64).round() as i32).clamp(2, max_cw);
    let ch = ((ov.source_crop.h * src_h as f64).round() as i32).clamp(2, max_ch);

    let dw = even_dim(ov.dest.w * out_w as f64, 4);
    let dh = even_dim(ov.dest.h * out_h as f64, 4);

    let mut lines: Vec<String> = Vec::new();
    let mut cur_lbl = format!("{out_label}_pre");

    let mut pre_filters = vec![
        format!("crop=w={cw}:h={ch}:x={cx}:y={cy}"),
        format!("scale={dw}:{dh}:flags=lanczos"),
    ];

    let bw = (ov.border_width.round() as i32).clamp(0, 24);
    if mask_label.is_none() && bw > 0 {
        let color = hex_to_ffmpeg_color(&ov.border_color);
        pre_filters.push(format!(
            "pad=iw+{p}:ih+{p}:{bw}:{bw}:color={color}",
            p = bw * 2
        ));
    }

    let needs_alpha = mask_label.is_some()
        || border_label.is_some()
        || ov.opacity < 0.999
        || ov.dest.rotation_deg.abs() > 0.05;
    if needs_alpha {
        pre_filters.push("format=rgba".to_string());
    }

    lines.push(format!(
        "[{input_label}]{}[{cur_lbl}]",
        pre_filters.join(",")
    ));

    if let Some(m_lbl) = mask_label {
        let masked = format!("{out_label}_mk");
        lines.push(format!("[{cur_lbl}][{m_lbl}]alphamerge[{masked}]"));
        cur_lbl = masked;
    }

    if let Some(b_lbl) = border_label {
        let bordered = format!("{out_label}_bd");
        lines.push(format!("[{cur_lbl}][{b_lbl}]overlay=0:0:format=auto[{bordered}]"));
        cur_lbl = bordered;
    }

    let mut post_filters: Vec<String> = Vec::new();
    if ov.opacity < 0.999 {
        let a = ov.opacity.clamp(0.0, 1.0);
        post_filters.push(format!("colorchannelmixer=aa={a:.3}"));
    }
    if ov.dest.rotation_deg.abs() > 0.05 {
        let rad = ov.dest.rotation_deg.to_radians();
        post_filters.push(format!(
            "rotate={rad:.6}:c=none:ow='rotw({rad:.6})':oh='roth({rad:.6})'"
        ));
    }

    if post_filters.is_empty() {
        lines.push(format!("[{cur_lbl}]null[{out_label}]"));
    } else {
        lines.push(format!(
            "[{cur_lbl}]{}[{out_label}]",
            post_filters.join(",")
        ));
    }

    let center_x = (ov.dest.x * out_w as f64).round() as i32;
    let center_y = (ov.dest.y * out_h as f64).round() as i32;

    (lines, center_x, center_y)
}

fn append_encoder_args(
    cmd: &mut Command,
    encoder_name: &str,
    cq: u8,
    pix_fmt: &str,
    is_smart_bridge: bool,
) {
    let cq_str = cq.to_string();
    cmd.args(["-c:v", encoder_name]);
    match encoder_name {
        "h264_nvenc" => {
            if cq <= 15 {
                cmd.args([
                    "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", &cq_str, "-b:v", "0",
                    "-pix_fmt", pix_fmt,
                ]);
            } else if cq <= 20 {
                cmd.args([
                    "-preset", "p2", "-rc", "vbr", "-cq", &cq_str, "-b:v", "0",
                    "-pix_fmt", pix_fmt,
                ]);
            } else {
                cmd.args([
                    "-preset", "p1", "-rc", "vbr", "-cq", &cq_str, "-b:v", "0",
                    "-pix_fmt", pix_fmt,
                ]);
            }
        }
        "hevc_nvenc" => {
            if pix_fmt == "p010le" {
                cmd.args(["-profile:v", "main10"]);
            }
            let preset = if cq <= 15 { "p4" } else if cq <= 20 { "p2" } else { "p1" };
            cmd.args([
                "-preset", preset, "-rc", "vbr", "-cq", &cq_str, "-b:v", "0",
                "-pix_fmt", pix_fmt,
            ]);
        }
        "h264_amf" | "hevc_amf" => {
            let quality = if cq <= 15 {
                "quality"
            } else if cq <= 20 {
                "balanced"
            } else {
                "speed"
            };
            cmd.args([
                "-quality", quality, "-rc", "cqp", "-qp_i", &cq_str, "-qp_p", &cq_str,
                "-pix_fmt", pix_fmt,
            ]);
        }
        "h264_qsv" | "hevc_qsv" => {
            let preset = if cq <= 15 {
                "medium"
            } else if cq <= 20 {
                "fast"
            } else {
                "veryfast"
            };
            cmd.args([
                "-preset",
                preset,
                "-global_quality",
                &cq_str,
                "-pix_fmt",
                pix_fmt,
            ]);
        }
        "libx265" => {
            let x265_params = if is_smart_bridge {
                "log-level=error:repeat-headers=1:open-gop=0:bframes=0:ctu=64:min-cu-size=8:sao=1"
            } else {
                "log-level=error"
            };
            cmd.args([
                "-preset", "ultrafast", "-crf", &cq_str, "-x265-params", x265_params,
                "-pix_fmt", pix_fmt,
            ]);
        }
        _ => {
            let preset = if cq <= 15 {
                "fast"
            } else if cq <= 20 {
                "veryfast"
            } else {
                "ultrafast"
            };
            cmd.args(["-preset", preset, "-crf", &cq_str, "-pix_fmt", pix_fmt]);
        }
    }
}

fn append_video_transition_filters(
    fc: &mut Vec<String>,
    segments: &[KeptSegment],
    checker_inputs: &[Option<usize>],
    out_w: u32,
    out_h: u32,
    pix_fmt: &str,
) -> Result<String, String> {
    let mut acc_label = String::from("segv_0");
    let mut acc_dur = segments[0].duration;

    for i in 0..segments.len().saturating_sub(1) {
        let next_lbl = format!("segv_{}", i + 1);
        let next_dur = segments[i + 1].duration;
        let tr = segments[i].transition_after.as_str();
        let d = segments[i].transition_after_sec;
        let out_acc = format!("acc_v_{i}");

        if tr == "hard" || d <= 0.0 {
            fc.push(format!(
                "[{acc_label}][{next_lbl}]concat=n=2:v=1:a=0,settb=AVTB[{out_acc}]"
            ));
            acc_dur += next_dur;
        } else if tr == "checkerboard" {
            let matte_idx = checker_inputs[i].ok_or("Missing checkerboard matte input")?;
            let is_10bit = pix_fmt.contains("10");
            let merge_fmt = if is_10bit { "gbrp10le" } else { "gbrp" };
            let a_body_end = (acc_dur - d).max(0.0);
            let a_body = format!("cb_ab_{i}");
            let a_tail = format!("cb_at_{i}");
            let b_head = format!("cb_bh_{i}");
            let b_tail = format!("cb_bt_{i}");
            let mask = format!("cb_mk_{i}");
            let tr_out = format!("cb_tr_{i}");

            let a1 = format!("cb_a1_{i}");
            let a2 = format!("cb_a2_{i}");
            let b1 = format!("cb_b1_{i}");
            let b2 = format!("cb_b2_{i}");

            fc.push(format!("[{acc_label}]split=2[{a1}][{a2}]"));
            fc.push(format!("[{next_lbl}]split=2[{b1}][{b2}]"));
            fc.push(format!(
                "[{a1}]trim=start=0:end={a_body_end:.6},setpts=PTS-STARTPTS,settb=AVTB[{a_body}]"
            ));
            fc.push(format!(
                "[{a2}]trim=start={a_body_end:.6}:end={acc_dur:.6},setpts=PTS-STARTPTS,settb=AVTB,format={merge_fmt}[{a_tail}]"
            ));
            fc.push(format!(
                "[{b1}]trim=start=0:end={d:.6},setpts=PTS-STARTPTS,settb=AVTB,format={merge_fmt}[{b_head}]"
            ));
            fc.push(format!(
                "[{b2}]trim=start={d:.6}:end={next_dur:.6},setpts=PTS-STARTPTS,settb=AVTB[{b_tail}]"
            ));
            fc.push(format!(
                "[{matte_idx}:v]scale={out_w}:{out_h}:flags=neighbor,trim=start=0:end={d:.6},format=gray,format={merge_fmt},setpts=PTS-STARTPTS,settb=AVTB[{mask}]"
            ));
            fc.push(format!(
                "[{a_tail}][{b_head}][{mask}]maskedmerge,format={pix_fmt},settb=AVTB[{tr_out}]"
            ));
            fc.push(format!(
                "[{a_body}][{tr_out}][{b_tail}]concat=n=3:v=1:a=0,settb=AVTB[{out_acc}]"
            ));
            acc_dur += next_dur - d;
        } else if tr == "glitch" {
            let is_10bit = pix_fmt.contains("10");
            let xfade_fmt = if is_10bit { "yuv420p10le" } else { pix_fmt };
            let a_body_end = (acc_dur - d).max(0.0);
            let a_body = format!("gl_ab_{i}");
            let a_tail = format!("gl_at_{i}");
            let b_head = format!("gl_bh_{i}");
            let b_tail = format!("gl_bt_{i}");
            let tr_out = format!("gl_tr_{i}");
            let a1 = format!("gl_a1_{i}");
            let a2 = format!("gl_a2_{i}");
            let b1 = format!("gl_b1_{i}");
            let b2 = format!("gl_b2_{i}");

            fc.push(format!("[{acc_label}]split=2[{a1}][{a2}]"));
            fc.push(format!("[{next_lbl}]split=2[{b1}][{b2}]"));
            fc.push(format!(
                "[{a1}]trim=start=0:end={a_body_end:.6},setpts=PTS-STARTPTS,settb=AVTB[{a_body}]"
            ));
            fc.push(format!(
                "[{a2}]trim=start={a_body_end:.6}:end={acc_dur:.6},setpts=PTS-STARTPTS,format=rgba,rgbashift=rh=-12:bh=12,format={xfade_fmt},settb=AVTB[{a_tail}]"
            ));
            fc.push(format!(
                "[{b1}]trim=start=0:end={d:.6},setpts=PTS-STARTPTS,format=rgba,rgbashift=rh=12:bh=-12,format={xfade_fmt},settb=AVTB[{b_head}]"
            ));
            fc.push(format!(
                "[{b2}]trim=start={d:.6}:end={next_dur:.6},setpts=PTS-STARTPTS,settb=AVTB[{b_tail}]"
            ));
            fc.push(format!(
                "[{a_tail}][{b_head}]xfade=transition=hlslice:duration={d:.6}:offset=0,settb=AVTB,format={pix_fmt}[{tr_out}]"
            ));
            fc.push(format!(
                "[{a_body}][{tr_out}][{b_tail}]concat=n=3:v=1:a=0,settb=AVTB[{out_acc}]"
            ));
            acc_dur += next_dur - d;
        } else {
            let xfade_name = match tr {
                "fade_black" => "fadeblack",
                "crossfade" => "fade",
                "wipe" => "smoothleft",
                "whip_zoom" => "zoomin",
                _ => "fade",
            };
            let offset = (acc_dur - d).max(0.0);
            if pix_fmt == "p010le" {
                let xf_a = format!("xf_a_{i}");
                let xf_b = format!("xf_b_{i}");
                fc.push(format!("[{acc_label}]format=yuv420p10le[{xf_a}]"));
                fc.push(format!("[{next_lbl}]format=yuv420p10le[{xf_b}]"));
                fc.push(format!(
                    "[{xf_a}][{xf_b}]xfade=transition={xfade_name}:duration={d:.6}:offset={offset:.6},settb=AVTB,format={pix_fmt}[{out_acc}]"
                ));
            } else {
                fc.push(format!(
                    "[{acc_label}][{next_lbl}]xfade=transition={xfade_name}:duration={d:.6}:offset={offset:.6},settb=AVTB,format={pix_fmt}[{out_acc}]"
                ));
            }
            acc_dur += next_dur - d;
        }
        acc_label = out_acc;
    }

    Ok(acc_label)
}

fn append_audio_filtergraph(fc: &mut Vec<String>, req: &ExportRequest, segments: &[KeptSegment]) -> Vec<String> {
    let enabled_tracks: Vec<_> = req.audio_tracks.iter().filter(|t| t.enabled).collect();
    let mut mapped_audio_labels: Vec<String> = Vec::new();
    if enabled_tracks.is_empty() {
        return mapped_audio_labels;
    }

    if req.mixdown_audio || enabled_tracks.len() == 1 {
        for (i, seg) in segments.iter().enumerate() {
            let mut seg_track_labels = Vec::with_capacity(enabled_tracks.len());
            for t in &enabled_tracks {
                let g = (t.gain * req.master_gain).clamp(0.0, 5.0);
                let lbl = format!("sa_{i}_{}", t.index);
                fc.push(format!(
                    "[{i}:a:{}]atrim=0:{:.6},asetpts=PTS-STARTPTS,volume={g:.4},aformat=sample_fmts=fltp:channel_layouts=stereo[{lbl}]",
                    t.index, seg.duration
                ));
                seg_track_labels.push(format!("[{lbl}]"));
            }
            if seg_track_labels.len() == 1 {
                let raw_lbl = seg_track_labels[0]
                    .trim_matches(|c| c == '[' || c == ']')
                    .to_string();
                fc.push(format!("[{raw_lbl}]anull[sega_{i}]"));
            } else {
                let inputs_str = seg_track_labels.join("");
                fc.push(format!(
                    "{inputs_str}amix=inputs={}:duration=longest:normalize=0[sega_{i}]",
                    seg_track_labels.len()
                ));
            }
        }

        let mut acc_a = String::from("sega_0");
        for i in 0..segments.len().saturating_sub(1) {
            let next_a = format!("sega_{}", i + 1);
            let out_a = format!("acc_a_{i}");
            let d = segments[i].transition_after_sec;
            if segments[i].transition_after == "hard" || d <= 0.0 {
                fc.push(format!("[{acc_a}][{next_a}]concat=n=2:v=0:a=1[{out_a}]"));
            } else {
                fc.push(format!(
                    "[{acc_a}][{next_a}]acrossfade=d={d:.6}:c1=tri:c2=tri[{out_a}]"
                ));
            }
            acc_a = out_a;
        }
        mapped_audio_labels.push(acc_a);
    } else {
        for t in &enabled_tracks {
            let g = (t.gain * req.master_gain).clamp(0.0, 5.0);
            for (i, seg) in segments.iter().enumerate() {
                fc.push(format!(
                    "[{i}:a:{}]atrim=0:{:.6},asetpts=PTS-STARTPTS,volume={g:.4},aformat=sample_fmts=fltp:channel_layouts=stereo[sat_{}_{i}]",
                    t.index, seg.duration, t.index
                ));
            }
            let mut acc_a = format!("sat_{}_0", t.index);
            for i in 0..segments.len().saturating_sub(1) {
                let next_a = format!("sat_{}_{}", t.index, i + 1);
                let out_a = format!("acc_at_{}_{i}", t.index);
                let d = segments[i].transition_after_sec;
                if segments[i].transition_after == "hard" || d <= 0.0 {
                    fc.push(format!("[{acc_a}][{next_a}]concat=n=2:v=0:a=1[{out_a}]"));
                } else {
                    fc.push(format!(
                        "[{acc_a}][{next_a}]acrossfade=d={d:.6}:c1=tri:c2=tri[{out_a}]"
                    ));
                }
                acc_a = out_a;
            }
            mapped_audio_labels.push(acc_a);
        }
    }

    mapped_audio_labels
}

async fn run_ffmpeg_monitored<F>(
    mut cmd: Command,
    state: &Arc<AppState>,
    expected_total_sec: f64,
    time_offset_sec: f64,
    started: Instant,
    progress_base: f64,
    progress_span: f64,
    status_label: &str,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(ExportProgress) + Send,
{
    cmd.kill_on_drop(true);
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg export: {e}"))?;

    let spawned_pid = child.id();
    if let Some(pid) = spawned_pid {
        state.register_pid(pid);
        let mut pid_guard = state.export_child_pid.lock().await;
        *pid_guard = Some(pid);
    }

    on_progress(ExportProgress {
        percent: progress_base.clamp(0.0, 99.5),
        fps: 0.0,
        speed: String::new(),
        elapsed_sec: started.elapsed().as_secs_f64(),
        eta_sec: 0.0,
        status: status_label.to_string(),
    });

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_handle = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(err) = stderr {
            use tokio::io::AsyncReadExt;
            let mut reader = BufReader::new(err);
            let _ = reader.read_to_string(&mut buf).await;
        }
        buf
    });

    if let Some(out) = stdout {
        let mut lines = BufReader::new(out).lines();
        let mut cur_fps = 0.0f64;
        let mut cur_speed = String::new();
        let mut cur_time_sec = 0.0f64;

        while let Ok(Some(line)) = lines.next_line().await {
            if state.export_cancel.load(Ordering::SeqCst) {
                let _ = child.kill().await;
                break;
            }
            if let Some((k, v)) = line.split_once('=') {
                match k.trim() {
                    "fps" => cur_fps = v.trim().parse().unwrap_or(cur_fps),
                    "speed" => cur_speed = format_speed_label(v),
                    "out_time_us" => {
                        if let Ok(us) = v.trim().parse::<f64>() {
                            cur_time_sec = (us / 1_000_000.0 - time_offset_sec).max(0.0);
                        }
                    }
                    "progress" => {
                        let elapsed = started.elapsed().as_secs_f64();
                        let frac = (cur_time_sec / expected_total_sec.max(0.05)).clamp(0.0, 1.0);
                        let raw_pct = progress_base + frac * progress_span;
                        let pct = if v.trim() == "end" {
                            (progress_base + progress_span).min(100.0)
                        } else {
                            raw_pct.clamp(0.0, 99.5)
                        };
                        let eta = if pct > 1.0 {
                            elapsed * (100.0 - pct) / pct
                        } else {
                            0.0
                        };
                        on_progress(ExportProgress {
                            percent: pct,
                            fps: cur_fps,
                            speed: cur_speed.clone(),
                            elapsed_sec: elapsed,
                            eta_sec: eta,
                            status: status_label.to_string(),
                        });
                    }
                    _ => {}
                }
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("FFmpeg wait error: {e}"))?;
    if let Some(pid) = spawned_pid {
        state.unregister_pid(pid);
    }
    {
        let mut pid_guard = state.export_child_pid.lock().await;
        *pid_guard = None;
    }

    let stderr_text = stderr_handle.await.unwrap_or_default();
    if state.export_cancel.load(Ordering::SeqCst) {
        return Err("Export cancelled".to_string());
    }
    if !status.success() {
        return Err(format!("FFmpeg failed: {stderr_text}"));
    }
    Ok(())
}

pub(crate) fn format_speed_label(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(|c| c == 'x' || c == 'X');
    let Ok(v) = trimmed.parse::<f64>() else {
        return String::new();
    };
    if !v.is_finite() || v <= 0.0 {
        return String::new();
    }
    if v >= 100.0 {
        format!("{}x", v.round() as u64)
    } else if v >= 10.0 {
        format!("{:.1}x", v)
    } else {
        format!("{:.2}x", v)
    }
}

fn chroma_location_to_itu_code(loc: &str) -> Option<u8> {
    match loc.trim().to_ascii_lowercase().as_str() {
        "left" => Some(0),
        "center" => Some(1),
        "topleft" => Some(2),
        "top" => Some(3),
        "bottomleft" => Some(4),
        "bottom" => Some(5),
        _ => None,
    }
}

struct SmartStreamMeta {
    codec_name: String,
    is_10bit: bool,
    coded_width: u32,
    coded_height: u32,
    duration: f64,
    r_frame_rate: Option<String>,
    color_space: Option<String>,
    color_primaries: Option<String>,
    color_transfer: Option<String>,
    color_range: Option<String>,
    chroma_location: Option<String>,
}

fn clean_color_tag(val: Option<&serde_json::Value>) -> Option<String> {
    let s = val?.as_str()?.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("unknown") || s.eq_ignore_ascii_case("reserved") {
        None
    } else {
        Some(s.to_string())
    }
}

fn parse_valid_rational_fps(val: Option<&serde_json::Value>) -> Option<String> {
    let s = val?.as_str()?.trim();
    if s == "0/0" {
        return None;
    }
    let (num_s, den_s) = s.split_once('/')?;
    let num: u64 = num_s.parse().ok()?;
    let den: u64 = den_s.parse().ok()?;
    if num > 0 && den > 0 {
        Some(format!("{num}/{den}"))
    } else {
        None
    }
}

fn probe_smart_stream_meta(ffprobe: &Path, path: &Path) -> Option<SmartStreamMeta> {
    let mut cmd = std::process::Command::new(ffprobe);
    configure_command(&mut cmd);
    cmd.args([
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,pix_fmt,coded_width,coded_height,r_frame_rate,color_space,color_primaries,color_transfer,color_range,chroma_location:format=duration",
        "-of",
        "json",
    ]);
    cmd.arg(path);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let val: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let stream = val.get("streams")?.as_array()?.first()?;
    let codec_name = stream.get("codec_name")?.as_str()?.to_string();
    let pix_fmt = stream.get("pix_fmt").and_then(|v| v.as_str()).unwrap_or("yuv420p");
    let is_10bit = pix_fmt.contains("10") || pix_fmt.contains("p010");
    let coded_width = stream.get("coded_width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let coded_height = stream.get("coded_height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let duration = val
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(|d| d.as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    Some(SmartStreamMeta {
        codec_name,
        is_10bit,
        coded_width,
        coded_height,
        duration,
        r_frame_rate: parse_valid_rational_fps(stream.get("r_frame_rate")),
        color_space: clean_color_tag(stream.get("color_space")),
        color_primaries: clean_color_tag(stream.get("color_primaries")),
        color_transfer: clean_color_tag(stream.get("color_transfer")),
        color_range: clean_color_tag(stream.get("color_range")),
        chroma_location: clean_color_tag(stream.get("chroma_location")),
    })
}

#[derive(Debug, Clone, Copy)]
struct KeyframePoint {
    pts: f64,
    dts: f64,
    has_leading_rasl: bool,
}

fn find_keyframes_in_window(
    ffprobe: &Path,
    path: &Path,
    start_sec: f64,
    window_sec: f64,
) -> Vec<KeyframePoint> {
    let mut cmd = std::process::Command::new(ffprobe);
    configure_command(&mut cmd);
    let s = start_sec.max(0.0);
    cmd.args([
        "-v",
        "error",
        "-read_intervals",
        &format!("{s:.3}%+{window_sec:.3}"),
        "-select_streams",
        "v:0",
        "-show_entries",
        "packet=pts_time,dts_time,flags",
        "-of",
        "compact=p=0",
    ]);
    cmd.arg(path);
    let Ok(out) = cmd.output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut packets: Vec<(f64, Option<f64>, bool)> = Vec::new();
    for line in text.lines() {
        let mut pts_opt: Option<f64> = None;
        let mut dts_opt: Option<f64> = None;
        let mut is_key = false;
        for part in line.trim().split('|') {
            if let Some((k, v)) = part.split_once('=') {
                match k {
                    "pts_time" => {
                        if let Ok(val) = v.parse::<f64>() {
                            pts_opt = Some(val);
                        }
                    }
                    "dts_time" => {
                        if let Ok(val) = v.parse::<f64>() {
                            dts_opt = Some(val);
                        }
                    }
                    "flags" => {
                        if v.starts_with('K') {
                            is_key = true;
                        }
                    }
                    _ => {}
                }
            }
        }
        if let Some(pts) = pts_opt {
            packets.push((pts, dts_opt, is_key));
        }
    }

    let mut kfs: Vec<KeyframePoint> = Vec::new();
    for i in 0..packets.len() {
        let (pts, dts_opt, is_key) = packets[i];
        if !is_key {
            continue;
        }
        if dts_opt.is_none() && pts >= 0.05 {
            continue;
        }
        let lookahead_end = (i + 9).min(packets.len());
        let has_leading_rasl = packets[(i + 1)..lookahead_end]
            .iter()
            .any(|&(next_pts, _, _)| next_pts < pts - 0.001);
        kfs.push(KeyframePoint {
            pts,
            dts: dts_opt.unwrap_or(0.0),
            has_leading_rasl,
        });
    }
    kfs.sort_by(|a, b| a.pts.partial_cmp(&b.pts).unwrap_or(std::cmp::Ordering::Equal));
    kfs.dedup_by(|a, b| (a.pts - b.pts).abs() < 1e-4);
    kfs
}

fn resolve_smart_bridge_encoder(
    ffmpeg: &Path,
    base_encoder: &EncoderInfo,
    source_codec: &str,
    is_10bit: bool,
    src_coded_height: u32,
) -> Option<(String, &'static str)> {
    let mut candidates: Vec<(&str, &'static str)> = Vec::new();
    match source_codec {
        "h264" => {
            if is_10bit {
                return None;
            }
            candidates.push((base_encoder.encoder.as_str(), "yuv420p"));
            candidates.push(("libx264", "yuv420p"));
        }
        "hevc" => {
            let hw_hevc_enc = match base_encoder.encoder.as_str() {
                "h264_nvenc" => Some("hevc_nvenc"),
                "h264_amf" => Some("hevc_amf"),
                "h264_qsv" => Some("hevc_qsv"),
                _ => None,
            };
            let hw_pix_fmt = if is_10bit { "p010le" } else { "yuv420p" };
            let sw_pix_fmt = if is_10bit { "yuv420p10le" } else { "yuv420p" };

            // Hardware HEVC encoders force 32-px vertical CTU padding (e.g. 2176/1088/736).
            // If source uses exact height (2160/1080/720), use libx265 bridges to prevent GPU surface reallocation flashes.
            if src_coded_height > 0 && src_coded_height % 32 != 0 {
                candidates.push(("libx265", sw_pix_fmt));
                if let Some(hw) = hw_hevc_enc {
                    candidates.push((hw, hw_pix_fmt));
                }
            } else {
                if let Some(hw) = hw_hevc_enc {
                    candidates.push((hw, hw_pix_fmt));
                }
                candidates.push(("libx265", sw_pix_fmt));
            }
        }
        _ => return None,
    }

    for (enc, pix_fmt) in candidates {
        let mut cmd = std::process::Command::new(ffmpeg);
        configure_command(&mut cmd);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=256x256:d=0.04",
            "-frames:v",
            "1",
            "-c:v",
            enc,
        ]);
        if enc == "hevc_nvenc" && pix_fmt == "p010le" {
            cmd.args(["-profile:v", "main10"]);
        }
        cmd.args(["-pix_fmt", pix_fmt, "-f", "null", "-"]);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                return Some((enc.to_string(), pix_fmt));
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
enum SmartPiece {
    CopyBody { start: KeyframePoint, end: KeyframePoint },
    Bridge { segments: Vec<KeptSegment> },
}

async fn run_full_reencode<F>(
    req: &ExportRequest,
    encoder: &EncoderInfo,
    segments: &[KeptSegment],
    source_path: &Path,
    work_dir: &Path,
    output_path: &Path,
    expected_total_sec: f64,
    use_hwaccel: bool,
    state: &Arc<AppState>,
    started: Instant,
    on_progress: &mut F,
) -> Result<(), String>
where
    F: FnMut(ExportProgress) + Send,
{
    let ffmpeg = resolve_binary("ffmpeg");
    let out_w = even_dim(req.out_width as f64, 16);
    let out_h = even_dim(req.out_height as f64, 16);
    let fps = req.fps.clamp(15.0, 240.0);

    let mut cmd = Command::new(&ffmpeg);
    configure_tokio_command(&mut cmd);
    cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);

    for seg in segments {
        if use_hwaccel && encoder.is_hardware {
            cmd.args(["-hwaccel", "auto"]);
        }
        cmd.args([
            "-ss",
            &format!("{:.6}", seg.start),
            "-t",
            &format!("{:.6}", seg.duration),
            "-i",
        ]);
        cmd.arg(source_path);
    }

    let mut next_input_idx = segments.len();
    let text_input_idx: Option<usize> = if let Some(b64) = &req.text_layer_png_base64 {
        let trimmed = b64.split_once(',').map(|(_, rhs)| rhs).unwrap_or(b64.as_str());
        if !trimmed.is_empty() {
            let bytes = STANDARD
                .decode(trimmed)
                .map_err(|e| format!("Invalid text PNG base64: {e}"))?;
            let png_path = work_dir.join("text_layer.png");
            std::fs::write(&png_path, bytes)
                .map_err(|e| format!("Failed to write text layer PNG: {e}"))?;
            cmd.arg("-i").arg(&png_path);
            let idx = next_input_idx;
            next_input_idx += 1;
            Some(idx)
        } else {
            None
        }
    } else {
        None
    };

    let mut checker_inputs: Vec<Option<usize>> = vec![None; segments.len().saturating_sub(1)];
    for (i, seg) in segments.iter().enumerate().take(segments.len().saturating_sub(1)) {
        if seg.transition_after == "checkerboard" && seg.transition_after_sec > 0.0 {
            let matte_path = work_dir.join(format!("checker_{i}.raw"));
            write_checkerboard_matte(&matte_path, seg.transition_after_sec, fps)?;
            cmd.args([
                "-f",
                "rawvideo",
                "-pix_fmt",
                "gray",
                "-s",
                "24x14",
                "-r",
                &format!("{fps:.3}"),
                "-i",
            ]);
            cmd.arg(&matte_path);
            checker_inputs[i] = Some(next_input_idx);
            next_input_idx += 1;
        }
    }

    let enabled_overlays: Vec<&VideoOverlayConfig> =
        req.overlays.iter().filter(|o| o.enabled).collect();
    let mut seg_active_overlays: Vec<Vec<(usize, f64, f64, bool)>> =
        vec![Vec::new(); segments.len()];
    let mut ov_active_segs: Vec<Vec<usize>> = vec![Vec::new(); enabled_overlays.len()];

    for (si, seg) in segments.iter().enumerate() {
        for (oi, ov) in enabled_overlays.iter().enumerate() {
            if let Some((ls, le, is_full)) = segment_local_window(seg, ov.start_time, ov.end_time) {
                seg_active_overlays[si].push((oi, ls, le, is_full));
                ov_active_segs[oi].push(si);
            }
        }
    }

    let mut mask_inputs: Vec<Option<usize>> = vec![None; enabled_overlays.len()];
    let mut border_inputs: Vec<Option<usize>> = vec![None; enabled_overlays.len()];

    for (oi, ov) in enabled_overlays.iter().enumerate() {
        if ov_active_segs[oi].is_empty() {
            continue;
        }
        let needs_shape_mask =
            ov.shape != "rect" || ov.feather > 0.001 || ov.shape_rotation_deg.abs() > 0.05;
        if needs_shape_mask {
            let dw = even_dim(ov.dest.w * out_w as f64, 4);
            let dh = even_dim(ov.dest.h * out_h as f64, 4);
            let mask_path = work_dir.join(format!("ov_mask_{oi}.png"));
            write_shape_mask_png(
                &mask_path,
                dw,
                dh,
                &ov.shape,
                ov.shape_rotation_deg,
                ov.feather,
            )?;
            cmd.arg("-i").arg(&mask_path);
            mask_inputs[oi] = Some(next_input_idx);
            next_input_idx += 1;

            if ov.border_width > 0.25 {
                let border_path = work_dir.join(format!("ov_border_{oi}.png"));
                write_shape_border_png(
                    &border_path,
                    dw,
                    dh,
                    &ov.shape,
                    ov.shape_rotation_deg,
                    ov.feather,
                    ov.border_width,
                    &ov.border_color,
                )?;
                cmd.arg("-i").arg(&border_path);
                border_inputs[oi] = Some(next_input_idx);
                next_input_idx += 1;
            }
        }
    }

    let mut fc: Vec<String> = Vec::new();
    for (oi, _) in enabled_overlays.iter().enumerate() {
        let active_sis = &ov_active_segs[oi];
        if active_sis.is_empty() {
            continue;
        }
        if let Some(m_idx) = mask_inputs[oi] {
            if active_sis.len() > 1 {
                let targets: String = active_sis.iter().map(|si| format!("[ovm_{oi}_{si}]")).collect();
                fc.push(format!(
                    "[{m_idx}:v]format=gray,split={}{targets}",
                    active_sis.len()
                ));
            } else {
                let si = active_sis[0];
                fc.push(format!("[{m_idx}:v]format=gray[ovm_{oi}_{si}]"));
            }
        }
        if let Some(b_idx) = border_inputs[oi] {
            if active_sis.len() > 1 {
                let targets: String = active_sis.iter().map(|si| format!("[ovb_{oi}_{si}]")).collect();
                fc.push(format!(
                    "[{b_idx}:v]format=rgba,split={}{targets}",
                    active_sis.len()
                ));
            } else {
                let si = active_sis[0];
                fc.push(format!("[{b_idx}:v]format=rgba[ovb_{oi}_{si}]"));
            }
        }
    }

    let bw = even_dim((req.base_transform.scale_x * out_w as f64).abs(), 2) as i32;
    let bh = even_dim((req.base_transform.scale_y * out_h as f64).abs(), 2) as i32;
    let bx = (((out_w as f64 - bw as f64) * 0.5)
        + req.base_transform.offset_x * out_w as f64)
        .round() as i32;
    let by = (((out_h as f64 - bh as f64) * 0.5)
        + req.base_transform.offset_y * out_h as f64)
        .round() as i32;
    let is_exact_base = bx == 0 && by == 0 && bw == out_w as i32 && bh == out_h as i32;
    let same_res = out_w == req.src_width && out_h == req.src_height;

    for (i, seg) in segments.iter().enumerate() {
        let active_for_seg = &seg_active_overlays[i];
        let base_src = if active_for_seg.is_empty() {
            format!("{i}:v")
        } else {
            let count = 1 + active_for_seg.len();
            let mut labels = vec![format!("s{i}_base_in")];
            for &(oi, _, _, _) in active_for_seg {
                labels.push(format!("s{i}_ov_in_{oi}"));
            }
            let split_targets: String = labels.iter().map(|l| format!("[{l}]")).collect();
            fc.push(format!("[{i}:v]split={count}{split_targets}"));
            format!("s{i}_base_in")
        };

        let mut cur_canvas = format!("s{i}_canvas0");
        let fps_filter = if segments.len() > 1 {
            format!(",fps={fps:.3}")
        } else {
            String::new()
        };

        if is_exact_base {
            if same_res {
                fc.push(format!(
                    "[{base_src}]setsar=1{fps_filter},setpts=PTS-STARTPTS,format=yuv420p[{cur_canvas}]"
                ));
            } else {
                fc.push(format!(
                    "[{base_src}]scale={out_w}:{out_h}:flags=bicubic,setsar=1{fps_filter},setpts=PTS-STARTPTS,format=yuv420p[{cur_canvas}]"
                ));
            }
        } else {
            let bg = format!("s{i}_bg");
            let fg = format!("s{i}_fg");
            fc.push(format!(
                "color=c=black:s={out_w}x{out_h}:r={fps:.3}:d={:.6}[{bg}]",
                seg.duration
            ));
            let fg_scale = if bw as u32 == req.src_width && bh as u32 == req.src_height {
                String::new()
            } else {
                format!("scale={bw}:{bh}:flags=bicubic,")
            };
            fc.push(format!(
                "[{base_src}]{fg_scale}setsar=1{fps_filter},setpts=PTS-STARTPTS[{fg}]"
            ));
            fc.push(format!(
                "[{bg}][{fg}]overlay=x={bx}:y={by}:shortest=1,format=yuv420p[{cur_canvas}]"
            ));
        }

        for (step_idx, &(oi, local_s, local_e, is_full)) in active_for_seg.iter().enumerate() {
            let ov = enabled_overlays[oi];
            let in_lbl = format!("s{i}_ov_in_{oi}");
            let ov_lbl = format!("s{i}_ov_{oi}");
            let m_lbl = mask_inputs[oi].map(|_| format!("ovm_{oi}_{i}"));
            let b_lbl = border_inputs[oi].map(|_| format!("ovb_{oi}_{i}"));
            let (chain_lines, cx, cy) = build_overlay_chain(
                &in_lbl,
                &ov_lbl,
                ov,
                req.src_width,
                req.src_height,
                out_w,
                out_h,
                m_lbl.as_deref(),
                b_lbl.as_deref(),
            );
            fc.extend(chain_lines);
            let next_canvas = format!("s{i}_canvas{}", step_idx + 1);
            let enable_part = if is_full {
                String::new()
            } else {
                format!(":enable='between(t,{local_s:.4},{local_e:.4})'")
            };
            fc.push(format!(
                "[{cur_canvas}][{ov_lbl}]overlay=x='{cx}-w/2':y='{cy}-h/2':format=auto{enable_part}[{next_canvas}]"
            ));
            cur_canvas = next_canvas;
        }

        fc.push(format!(
            "[{cur_canvas}]setpts=PTS-STARTPTS,settb=AVTB,format=yuv420p[segv_{i}]"
        ));
    }

    let acc_label =
        append_video_transition_filters(&mut fc, segments, &checker_inputs, out_w, out_h, "yuv420p")?;

    let total_out_dur = total_output_duration(segments);
    let mut cur_v = acc_label;
    let mut step_out_idx = 0usize;

    if let Some(t_idx) = text_input_idx {
        let next_v = format!("vcomp_{step_out_idx}");
        step_out_idx += 1;
        fc.push(format!(
            "[{cur_v}][{t_idx}:v]overlay=0:0:format=auto[{next_v}]"
        ));
        cur_v = next_v;
    }

    for (ti, layer) in req.timed_overlays.iter().enumerate() {
        let out_s = layer
            .start_time
            .map(|t| source_time_to_output_time(segments, t))
            .unwrap_or(0.0)
            .clamp(0.0, total_out_dur);
        let out_e = layer
            .end_time
            .map(|t| source_time_to_output_time(segments, t))
            .unwrap_or(total_out_dur)
            .clamp(0.0, total_out_dur);
        if out_e <= out_s + 0.01 {
            continue;
        }

        let trimmed_b64 = layer
            .data_base64
            .split_once(',')
            .map(|(_, rhs)| rhs)
            .unwrap_or(layer.data_base64.as_str());
        if trimmed_b64.is_empty() {
            continue;
        }
        let bytes = STANDARD
            .decode(trimmed_b64)
            .map_err(|e| format!("Invalid timed overlay base64: {e}"))?;
        if bytes.is_empty() {
            continue;
        }

        let is_full_window = out_s <= 0.01 && out_e >= total_out_dur - 0.01;
        let enable_part = if is_full_window {
            String::new()
        } else {
            format!(":enable='between(t,{out_s:.4},{out_e:.4})'")
        };

        if layer.kind == "gif" {
            let gif_path = work_dir.join(format!("timed_ov_{ti}.gif"));
            std::fs::write(&gif_path, &bytes)
                .map_err(|e| format!("Failed to write timed GIF: {e}"))?;
            cmd.arg("-ignore_loop")
                .arg(if layer.loop_animation { "0" } else { "1" })
                .arg("-i")
                .arg(&gif_path);
            let in_idx = next_input_idx;
            next_input_idx += 1;

            let w_px = (layer.width_px.round() as i64).max(2);
            let h_px = (layer.height_px.round() as i64).max(2);
            let cx = layer.x_px.round() as i64;
            let cy = layer.y_px.round() as i64;
            let opacity = layer.opacity.clamp(0.0, 1.0);
            let opacity_filter = if (opacity - 1.0).abs() > 0.01 {
                format!(",colorchannelmixer=aa={opacity:.4}")
            } else {
                String::new()
            };
            let rot_filter = if layer.rotation_deg.abs() > 0.05 {
                let rad = layer.rotation_deg * std::f64::consts::PI / 180.0;
                format!(",rotate={rad:.6}:ow='rotw({rad:.6})':oh='roth({rad:.6})':c=none")
            } else {
                String::new()
            };
            let win_dur = (out_e - out_s).max(0.05);
            let timing_filter = if layer.loop_animation {
                format!(",trim=start=0:end={win_dur:.4},setpts=PTS-STARTPTS+{out_s:.4}/TB")
            } else {
                format!(",setpts=PTS-STARTPTS+{out_s:.4}/TB")
            };

            let gif_lbl = format!("timed_gif_{ti}");
            fc.push(format!(
                "[{in_idx}:v]scale={w_px}:{h_px}:flags=lanczos,format=rgba{opacity_filter}{rot_filter}{timing_filter}[{gif_lbl}]"
            ));
            let next_v = format!("vcomp_{step_out_idx}");
            step_out_idx += 1;
            fc.push(format!(
                "[{cur_v}][{gif_lbl}]overlay=x='{cx}-overlay_w/2':y='{cy}-overlay_h/2':format=auto:eof_action=pass{enable_part}[{next_v}]"
            ));
            cur_v = next_v;
        } else {
            let png_path = work_dir.join(format!("timed_ov_{ti}.png"));
            std::fs::write(&png_path, &bytes)
                .map_err(|e| format!("Failed to write timed PNG: {e}"))?;
            cmd.arg("-i").arg(&png_path);
            let in_idx = next_input_idx;
            next_input_idx += 1;

            let x_px = layer.x_px.round() as i64;
            let y_px = layer.y_px.round() as i64;
            let next_v = format!("vcomp_{step_out_idx}");
            step_out_idx += 1;
            fc.push(format!(
                "[{cur_v}][{in_idx}:v]overlay=x={x_px}:y={y_px}:format=auto{enable_part}[{next_v}]"
            ));
            cur_v = next_v;
        }
    }

    let final_v_label = if step_out_idx > 0 {
        fc.push(format!("[{cur_v}]format=yuv420p[vout]"));
        "vout".to_string()
    } else {
        cur_v
    };

    let mapped_audio_labels = append_audio_filtergraph(&mut fc, req, segments);

    let script_path = work_dir.join("filter_complex.txt");
    let script_text = fc.join(";\n");
    std::fs::write(&script_path, &script_text)
        .map_err(|e| format!("Failed to write filter_complex_script: {e}"))?;

    cmd.arg("-/filter_complex").arg(&script_path);
    cmd.arg("-map").arg(format!("[{final_v_label}]"));
    for a_lbl in &mapped_audio_labels {
        cmd.arg("-map").arg(format!("[{a_lbl}]"));
    }

    cmd.args(["-map_chapters", "-1"]);
    append_encoder_args(&mut cmd, &encoder.encoder, req.quality_crf, "yuv420p", false);
    if !mapped_audio_labels.is_empty() {
        cmd.args(["-c:a", "aac", "-b:a", "192k"]);
    }
    cmd.args(["-movflags", "+faststart", "-progress", "pipe:1", "-nostats"]);
    cmd.arg(output_path);

    run_ffmpeg_monitored(
        cmd,
        state,
        expected_total_sec,
        0.0,
        started,
        0.0,
        100.0,
        "rendering",
        |p| on_progress(p),
    )
    .await
}

async fn try_smart_render<F>(
    req: &ExportRequest,
    encoder: &EncoderInfo,
    segments: &[KeptSegment],
    source_path: &Path,
    work_dir: &Path,
    output_path: &Path,
    expected_total_sec: f64,
    state: &Arc<AppState>,
    started: Instant,
    on_progress: &mut F,
) -> Result<String, String>
where
    F: FnMut(ExportProgress) + Send,
{
    let ffmpeg = resolve_binary("ffmpeg");
    let ffprobe = resolve_binary("ffprobe");

    on_progress(ExportProgress {
        percent: 1.0,
        fps: 0.0,
        speed: String::new(),
        elapsed_sec: started.elapsed().as_secs_f64(),
        eta_sec: 0.0,
        status: "analyzing".to_string(),
    });

    let src_p = source_path.to_path_buf();
    let ffp_c = ffprobe.clone();
    let meta = tokio::task::spawn_blocking(move || probe_smart_stream_meta(&ffp_c, &src_p))
        .await
        .map_err(|_| "Smart probe panic".to_string())?
        .ok_or_else(|| "Unsupported stream metadata for smart render".to_string())?;

    if !matches!(meta.codec_name.as_str(), "h264" | "hevc") {
        return Err(format!("Codec '{}' uses full GPU re-encode", meta.codec_name));
    }

    let ffm_c = ffmpeg.clone();
    let enc_c = encoder.encoder.clone();
    let enc_label_c = encoder.display_name.clone();
    let enc_hw = encoder.is_hardware;
    let codec_c = meta.codec_name.clone();
    let is_10bit = meta.is_10bit;
    let src_coded_h = meta.coded_height;
    let (bridge_enc, bridge_pix_fmt) = tokio::task::spawn_blocking(move || {
        let base = EncoderInfo {
            encoder: enc_c,
            display_name: enc_label_c,
            is_hardware: enc_hw,
        };
        resolve_smart_bridge_encoder(&ffm_c, &base, &codec_c, is_10bit, src_coded_h)
    })
    .await
    .map_err(|_| "Bridge encoder check panic".to_string())?
    .ok_or_else(|| "No matching smart-render bridge encoder".to_string())?;

    // Find interior keyframe-aligned copyable bodies for each kept segment (with both PTS & DTS)
    let seg_vec = segments.to_vec();
    let src_p2 = source_path.to_path_buf();
    let ffp_c2 = ffprobe.clone();
    let bodies: Vec<Option<(KeyframePoint, KeyframePoint)>> = tokio::task::spawn_blocking(move || {
        let mut out = Vec::with_capacity(seg_vec.len());
        let n = seg_vec.len();
        for (i, seg) in seg_vec.iter().enumerate() {
            let tr_in = if i > 0 && seg_vec[i - 1].transition_after != "hard" {
                seg_vec[i - 1].transition_after_sec
            } else {
                0.0
            };
            let tr_out = if i + 1 < n && seg.transition_after != "hard" {
                seg.transition_after_sec
            } else {
                0.0
            };
            let usable_start = seg.start + tr_in + 0.05;
            let usable_end = (seg.start + seg.duration) - tr_out - 0.05;
            if usable_end - usable_start < 4.5 {
                out.push(None);
                continue;
            }
            let kfs_start = find_keyframes_in_window(&ffp_c2, &src_p2, usable_start, 30.0);
            let kf_b_start = kfs_start
                .into_iter()
                .find(|kf| !kf.has_leading_rasl && kf.pts >= usable_start && kf.pts < usable_end - 4.0);

            let end_win_start = (usable_end - 30.0).max(usable_start);
            let kfs_end = find_keyframes_in_window(&ffp_c2, &src_p2, end_win_start, 30.5);
            let kf_b_end = kfs_end
                .into_iter()
                .rev()
                .find(|kf| !kf.has_leading_rasl && kf.pts <= usable_end && kf.pts > usable_start + 4.0);

            match (kf_b_start, kf_b_end) {
                (Some(bs), Some(be)) if be.pts - bs.pts >= 4.0 => out.push(Some((bs, be))),
                _ => out.push(None),
            }
        }
        out
    })
    .await
    .map_err(|_| "Keyframe scan panic".to_string())?;

    let total_copy_sec: f64 = bodies
        .iter()
        .filter_map(|b| b.map(|(s, e)| e.pts - s.pts))
        .sum();
    if total_copy_sec < 4.0 {
        return Err("Not enough interior keyframe span for smart render".to_string());
    }

    // Build ordered list of CopyBody and Bridge pieces preserving all cut transitions
    let mut pieces: Vec<SmartPiece> = Vec::new();
    let mut pending_bridge: Vec<KeptSegment> = Vec::new();

    for (i, seg) in segments.iter().enumerate() {
        let seg_end = seg.start + seg.duration;
        if let Some((b_start, b_end)) = bodies[i] {
            if b_start.pts - seg.start > 0.04 {
                pending_bridge.push(KeptSegment {
                    start: seg.start,
                    end: b_start.pts,
                    duration: b_start.pts - seg.start,
                    transition_after: "hard".to_string(),
                    transition_after_sec: 0.0,
                });
            }
            if !pending_bridge.is_empty() {
                pieces.push(SmartPiece::Bridge {
                    segments: std::mem::take(&mut pending_bridge),
                });
            }
            pieces.push(SmartPiece::CopyBody {
                start: b_start,
                end: b_end,
            });
            if seg_end - b_end.pts > 0.04 {
                pending_bridge.push(KeptSegment {
                    start: b_end.pts,
                    end: seg_end,
                    duration: seg_end - b_end.pts,
                    transition_after: seg.transition_after.clone(),
                    transition_after_sec: seg.transition_after_sec,
                });
            }
        } else {
            pending_bridge.push(seg.clone());
        }
    }
    if !pending_bridge.is_empty() {
        pieces.push(SmartPiece::Bridge {
            segments: pending_bridge,
        });
    }

    crate::diag_log::log_info(
        "smart_export",
        &format!(
            "Smart Hybrid plan: pieces={}, total_copy_sec={:.2}s/{:.2}s, codec={}, bridge_enc={} ({})",
            pieces.len(),
            total_copy_sec,
            expected_total_sec,
            meta.codec_name,
            bridge_enc,
            bridge_pix_fmt
        ),
    );

    let bsf = if meta.codec_name == "hevc" {
        "hevc_mp4toannexb"
    } else {
        "h264_mp4toannexb"
    };
    let fps = req.fps.clamp(15.0, 240.0);
    let out_w = even_dim(req.out_width as f64, 16);
    let out_h = even_dim(req.out_height as f64, 16);

    // Work-weighted progress spans calibrated to real CopyBody/Bridge/Audio/Mux/Verify timings
    let has_audio = req.audio_tracks.iter().any(|t| t.enabled);
    let bridge_mult = if bridge_enc == "libx265" { 1.6 } else { 0.65 };
    let mut step_weights: Vec<f64> = pieces
        .iter()
        .map(|p| match p {
            SmartPiece::CopyBody { start, end } => {
                ((end.pts - start.pts).max(1.0) * 0.004).max(1.2)
            }
            SmartPiece::Bridge { segments: b_segs } => {
                (b_segs.iter().map(|s| s.duration).sum::<f64>().max(0.5) * bridge_mult).max(2.0)
            }
        })
        .collect();
    if has_audio {
        step_weights.push((expected_total_sec.max(1.0) * 0.022).max(2.5));
    }
    step_weights.push((expected_total_sec.max(1.0) * 0.003).max(1.5));
    step_weights.push(4.0);
    let total_weight: f64 = step_weights.iter().sum::<f64>().max(1.0);
    let step_spans: Vec<f64> = step_weights
        .iter()
        .map(|w| (w / total_weight) * 100.0)
        .collect();
    let mut step_bases: Vec<f64> = Vec::with_capacity(step_spans.len());
    let mut acc_pct = 0.0;
    for sp in &step_spans {
        step_bases.push(acc_pct);
        acc_pct += sp;
    }

    let bridge_fps = meta
        .r_frame_rate
        .clone()
        .unwrap_or_else(|| format!("{fps:.3}"));

    let mut part_paths: Vec<PathBuf> = Vec::with_capacity(pieces.len());
    let mut probe_windows: Vec<(f64, f64)> = vec![(0.0, 1.0)];
    let mut acc_out_sec = 0.0f64;
    let mut copy_body_probes = 0usize;

    for (pi, piece) in pieces.iter().enumerate() {
        if state.export_cancel.load(Ordering::SeqCst) {
            return Err("Export cancelled".to_string());
        }
        let step_t0 = Instant::now();
        let part_path = work_dir.join(format!("part_{pi:03}.ts"));
        let base_pct = step_bases[pi];
        let step_span = step_spans[pi];

        match piece {
            SmartPiece::CopyBody { start, end } => {
                // DTS-aligned -copyts double-seek prevents MKV cluster cue overshoot
                let coarse = (start.dts - 16.0).max(0.0);
                let start_cut = (start.dts - 0.005).max(0.0);
                let end_cut = (end.dts - 0.005).max(start_cut + 0.05);
                let copy_dur = (end.pts - start.pts).max(0.1);
                if copy_body_probes < 2 {
                    probe_windows.push(((acc_out_sec - 0.35).max(0.0), 1.4));
                    copy_body_probes += 1;
                }
                acc_out_sec += (end.pts - start.pts).max(0.0);

                let mut cmd = Command::new(&ffmpeg);
                configure_tokio_command(&mut cmd);
                cmd.args([
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-copyts",
                    "-ss",
                    &format!("{coarse:.6}"),
                    "-i",
                ]);
                cmd.arg(source_path);
                cmd.args([
                    "-ss",
                    &format!("{start_cut:.6}"),
                    "-to",
                    &format!("{end_cut:.6}"),
                    "-map",
                    "0:v:0",
                    "-an",
                    "-c:v",
                    "copy",
                    "-bsf:v",
                    bsf,
                    "-avoid_negative_ts",
                    "make_zero",
                    "-f",
                    "mpegts",
                    "-progress",
                    "pipe:1",
                    "-nostats",
                ]);
                cmd.arg(&part_path);
                run_ffmpeg_monitored(
                    cmd,
                    state,
                    copy_dur,
                    start_cut,
                    started,
                    base_pct,
                    step_span,
                    "copying",
                    |p| on_progress(p),
                )
                .await?;
                crate::diag_log::log_info(
                    "smart_export",
                    &format!(
                        "Step {pi} CopyBody [{:.2}s..{:.2}s] ({copy_dur:.2}s) done in {:.2}s",
                        start.pts,
                        end.pts,
                        step_t0.elapsed().as_secs_f64()
                    ),
                );
            }
            SmartPiece::Bridge { segments: b_segs } => {
                let mut cmd = Command::new(&ffmpeg);
                configure_tokio_command(&mut cmd);
                cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
                let is_hw_dec = encoder.is_hardware
                    || bridge_enc.contains("nvenc")
                    || bridge_enc.contains("amf")
                    || bridge_enc.contains("qsv");
                for seg in b_segs {
                    if is_hw_dec {
                        cmd.args(["-hwaccel", "auto"]);
                    }
                    cmd.args([
                        "-ss",
                        &format!("{:.6}", seg.start),
                        "-t",
                        &format!("{:.6}", seg.duration),
                        "-i",
                    ]);
                    cmd.arg(source_path);
                }

                let mut next_input_idx = b_segs.len();
                let mut checker_inputs: Vec<Option<usize>> =
                    vec![None; b_segs.len().saturating_sub(1)];
                for (si, seg) in b_segs.iter().enumerate().take(b_segs.len().saturating_sub(1)) {
                    if seg.transition_after == "checkerboard" && seg.transition_after_sec > 0.0 {
                        let matte_path = work_dir.join(format!("smart_cb_{pi}_{si}.raw"));
                        write_checkerboard_matte(&matte_path, seg.transition_after_sec, fps)?;
                        cmd.args([
                            "-f",
                            "rawvideo",
                            "-pix_fmt",
                            "gray",
                            "-s",
                            "24x14",
                            "-r",
                            &bridge_fps,
                            "-i",
                        ]);
                        cmd.arg(&matte_path);
                        checker_inputs[si] = Some(next_input_idx);
                        next_input_idx += 1;
                    }
                }

                let mut fc: Vec<String> = Vec::new();
                for si in 0..b_segs.len() {
                    fc.push(format!(
                        "[{si}:v]setsar=1,fps={bridge_fps},setpts=PTS-STARTPTS,settb=AVTB,format={bridge_pix_fmt}[segv_{si}]"
                    ));
                }
                let final_v = append_video_transition_filters(
                    &mut fc,
                    b_segs,
                    &checker_inputs,
                    out_w,
                    out_h,
                    bridge_pix_fmt,
                )?;
                let script_path = work_dir.join(format!("bridge_fc_{pi}.txt"));
                std::fs::write(&script_path, fc.join(";\n"))
                    .map_err(|e| format!("Failed to write bridge filter_complex: {e}"))?;

                let b_dur: f64 = b_segs.iter().map(|s| s.duration).sum::<f64>()
                    - b_segs
                        .iter()
                        .take(b_segs.len().saturating_sub(1))
                        .map(|s| s.transition_after_sec)
                        .sum::<f64>();
                acc_out_sec += b_dur.max(0.0);

                cmd.arg("-/filter_complex").arg(&script_path);
                cmd.arg("-map").arg(format!("[{final_v}]"));
                cmd.arg("-an");
                append_encoder_args(&mut cmd, &bridge_enc, req.quality_crf, bridge_pix_fmt, true);
                if !bridge_enc.ends_with("_amf") {
                    cmd.args(["-bf", "0"]);
                }
                if let Some(cs) = &meta.color_space {
                    cmd.args(["-colorspace", cs]);
                }
                if let Some(cp) = &meta.color_primaries {
                    cmd.args(["-color_primaries", cp]);
                }
                if let Some(ct) = &meta.color_transfer {
                    cmd.args(["-color_trc", ct]);
                }
                if let Some(cr) = &meta.color_range {
                    cmd.args(["-color_range", cr]);
                }
                if let Some(code) = meta
                    .chroma_location
                    .as_deref()
                    .and_then(chroma_location_to_itu_code)
                {
                    if meta.codec_name == "hevc" {
                        cmd.args(["-bsf:v", &format!("hevc_metadata=chroma_sample_loc_type={code}")]);
                    } else if meta.codec_name == "h264" {
                        cmd.args(["-bsf:v", &format!("h264_metadata=chroma_sample_loc_type={code}")]);
                    }
                }
                cmd.args(["-f", "mpegts", "-progress", "pipe:1", "-nostats"]);
                cmd.arg(&part_path);

                run_ffmpeg_monitored(
                    cmd,
                    state,
                    b_dur.max(0.1),
                    0.0,
                    started,
                    base_pct,
                    step_span,
                    "bridging",
                    |p| on_progress(p),
                )
                .await?;
                crate::diag_log::log_info(
                    "smart_export",
                    &format!(
                        "Step {pi} Bridge ({b_dur:.2}s, {} segs) done in {:.2}s",
                        b_segs.len(),
                        step_t0.elapsed().as_secs_f64()
                    ),
                );
            }
        }
        part_paths.push(part_path);
    }

    // Fast audio-only pass (skips video decoding completely!)
    let audio_out = work_dir.join("audio_joined.m4a");
    let mut have_audio_file = false;
    if has_audio {
        let audio_t0 = Instant::now();
        let mut a_cmd = Command::new(&ffmpeg);
        configure_tokio_command(&mut a_cmd);
        a_cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
        for seg in segments {
            a_cmd.args([
                "-ss",
                &format!("{:.6}", seg.start),
                "-t",
                &format!("{:.6}", seg.duration),
                "-vn",
                "-i",
            ]);
            a_cmd.arg(source_path);
        }
        let mut a_fc: Vec<String> = Vec::new();
        let mapped_audio = append_audio_filtergraph(&mut a_fc, req, segments);
        if !mapped_audio.is_empty() {
            let a_script = work_dir.join("audio_fc.txt");
            std::fs::write(&a_script, a_fc.join(";\n"))
                .map_err(|e| format!("Failed to write audio filter_complex: {e}"))?;
            a_cmd.arg("-/filter_complex").arg(&a_script);
            for a_lbl in &mapped_audio {
                a_cmd.arg("-map").arg(format!("[{a_lbl}]"));
            }
            a_cmd.args([
                "-map_chapters",
                "-1",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-progress",
                "pipe:1",
                "-nostats",
            ]);
            a_cmd.arg(&audio_out);

            let base_pct = step_bases[pieces.len()];
            let step_span = step_spans[pieces.len()];
            run_ffmpeg_monitored(
                a_cmd,
                state,
                expected_total_sec,
                0.0,
                started,
                base_pct,
                step_span,
                "audio",
                |p| on_progress(p),
            )
            .await?;
            have_audio_file = audio_out.is_file();
            crate::diag_log::log_info(
                "smart_export",
                &format!(
                    "Audio pass done in {:.2}s",
                    audio_t0.elapsed().as_secs_f64()
                ),
            );
        }
    }

    // Concat MPEG-TS video parts + audio into final MP4 via zero-encode mux
    let mux_t0 = Instant::now();
    let concat_list_path = work_dir.join("concat_list.txt");
    let list_body: String = part_paths
        .iter()
        .map(|p| {
            let s = p.to_string_lossy().replace('\'', "'\\''");
            format!("file '{s}'")
        })
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(&concat_list_path, list_body)
        .map_err(|e| format!("Failed to write concat_list: {e}"))?;

    let mut mux_cmd = Command::new(&ffmpeg);
    configure_tokio_command(&mut mux_cmd);
    mux_cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
    ]);
    mux_cmd.arg(&concat_list_path);
    if have_audio_file {
        mux_cmd.arg("-i").arg(&audio_out);
        mux_cmd.args(["-map", "0:v:0", "-map", "1:a"]);
    } else {
        mux_cmd.args(["-map", "0:v:0", "-an"]);
    }
    mux_cmd.args(["-map_chapters", "-1", "-c", "copy"]);
    // In-band parameter set tags allow mixed-encoder GOPs (nvenc bridge + x264/x265 copy) in one MP4 track
    if meta.codec_name == "hevc" {
        mux_cmd.args(["-tag:v", "hev1"]);
    } else if meta.codec_name == "h264" {
        mux_cmd.args(["-tag:v", "avc3"]);
    }
    // Use faststart for web-sized clips <= 10 min; skip redundant multi-GB rewrite pass on long movies
    if expected_total_sec <= 600.0 {
        mux_cmd.args(["-movflags", "+faststart"]);
    }
    mux_cmd.args(["-progress", "pipe:1", "-nostats"]);
    mux_cmd.arg(output_path);

    let mux_idx = pieces.len() + usize::from(has_audio);
    let mux_base = *step_bases.get(mux_idx).unwrap_or(&90.0);
    let mux_span = *step_spans.get(mux_idx).unwrap_or(&10.0);
    run_ffmpeg_monitored(
        mux_cmd,
        state,
        expected_total_sec,
        0.0,
        started,
        mux_base,
        mux_span,
        "finalizing",
        |p| on_progress(p),
    )
    .await?;
    crate::diag_log::log_info(
        "smart_export",
        &format!(
            "Final mux (faststart={}) done in {:.2}s",
            expected_total_sec <= 600.0,
            mux_t0.elapsed().as_secs_f64()
        ),
    );

    // Output sanity check: verify playable duration and splice decode integrity
    let out_p = output_path.to_path_buf();
    let ffp_verify = ffprobe.clone();
    let verified = tokio::task::spawn_blocking(move || probe_smart_stream_meta(&ffp_verify, &out_p))
        .await
        .ok()
        .flatten();
    let Some(v_meta) = verified else {
        return Err("Smart render output probe failed".to_string());
    };
    if (v_meta.duration - expected_total_sec).abs() > 2.5 {
        return Err(format!(
            "Smart render duration drift ({:.2}s vs expected {:.2}s)",
            v_meta.duration, expected_total_sec
        ));
    }
    if meta.coded_height > 0 && v_meta.coded_height > 0 && v_meta.coded_height != meta.coded_height {
        return Err(format!(
            "Smart render coded_height mismatch (out {} vs src {}; would reallocate GPU surface)",
            v_meta.coded_height, meta.coded_height
        ));
    }
    if meta.coded_width > 0 && v_meta.coded_width > 0 && v_meta.coded_width != meta.coded_width {
        return Err(format!(
            "Smart render coded_width mismatch (out {} vs src {}; would reallocate GPU surface)",
            v_meta.coded_width, meta.coded_width
        ));
    }

    let verify_idx = mux_idx + 1;
    let verify_base = *step_bases.get(verify_idx).unwrap_or(&96.0);
    on_progress(ExportProgress {
        percent: verify_base.clamp(0.0, 99.5),
        fps: 0.0,
        speed: String::new(),
        elapsed_sec: started.elapsed().as_secs_f64(),
        eta_sec: 0.0,
        status: "verifying".to_string(),
    });

    let out_p_dec = output_path.to_path_buf();
    let ffm_verify = ffmpeg.clone();
    let verify_t0 = Instant::now();
    tokio::task::spawn_blocking(move || {
        verify_smart_output_decodes(&ffm_verify, &out_p_dec, &probe_windows)
    })
    .await
    .map_err(|_| "Smart render decode check panic".to_string())??;
    on_progress(ExportProgress {
        percent: 100.0,
        fps: 0.0,
        speed: String::new(),
        elapsed_sec: started.elapsed().as_secs_f64(),
        eta_sec: 0.0,
        status: "verifying".to_string(),
    });
    crate::diag_log::log_info(
        "smart_export",
        &format!(
            "Post-mux splice decode verification passed in {:.2}s",
            verify_t0.elapsed().as_secs_f64()
        ),
    );

    Ok(format!("Smart Hybrid (Copy + {bridge_enc})"))
}

fn verify_smart_output_decodes(
    ffmpeg: &Path,
    output_path: &Path,
    probe_windows: &[(f64, f64)],
) -> Result<(), String> {
    for &(start_sec, dur_sec) in probe_windows {
        let mut cmd = std::process::Command::new(ffmpeg);
        configure_command(&mut cmd);
        cmd.args([
            "-hide_banner",
            "-v",
            "error",
            "-ss",
            &format!("{start_sec:.3}"),
            "-i",
        ]);
        cmd.arg(output_path);
        cmd.args(["-t", &format!("{dur_sec:.3}"), "-an", "-f", "null", "-"]);
        let out = cmd
            .output()
            .map_err(|e| format!("Failed to spawn decode verify: {e}"))?;
        let stderr_str = String::from_utf8_lossy(&out.stderr);
        let trimmed = stderr_str.trim();
        if !out.status.success() || !trimmed.is_empty() {
            let snippet: String = trimmed.chars().take(300).collect();
            return Err(format!(
                "Smart render decode verification failed at t={start_sec:.2}s: {snippet}"
            ));
        }
    }
    Ok(())
}

pub async fn run_export<F>(
    req: ExportRequest,
    encoder: EncoderInfo,
    state: Arc<AppState>,
    mut on_progress: F,
) -> Result<ExportResult, String>
where
    F: FnMut(ExportProgress) + Send,
{
    state.export_cancel.store(false, Ordering::SeqCst);
    let started = Instant::now();

    let source_path = PathBuf::from(&req.source_path);
    if !source_path.is_file() {
        return Err(format!("Source file missing: {}", source_path.display()));
    }

    let segments = compute_kept_segments(req.trim_in, req.trim_out, &req.cuts)?;
    let out_dir_opt = req.output_dir.as_deref().map(PathBuf::from);
    let output_path = build_output_path(
        &source_path,
        out_dir_opt.as_deref(),
        req.custom_file_name.as_deref(),
    );

    let expected_total_sec: f64 = segments.iter().map(|s| s.duration).sum::<f64>()
        - segments
            .iter()
            .take(segments.len().saturating_sub(1))
            .map(|s| s.transition_after_sec)
            .sum::<f64>();
    let expected_total_sec = expected_total_sec.max(0.1);

    let work_dir = std::env::temp_dir().join(format!("zippyclip_export_{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&work_dir)
        .await
        .map_err(|e| format!("Failed to create export temp dir: {e}"))?;

    let ffmpeg = resolve_binary("ffmpeg");
    let fast_copy = is_fast_copy_eligible(&req, &segments);
    let smart_eligible = !fast_copy && is_smart_render_eligible(&req, &segments);

    crate::diag_log::log_info(
        "export",
        &format!(
            "Starting export: src='{}' out='{}' fast_copy={} smart_eligible={} dur={:.2}s encoder='{}'",
            source_path.display(),
            output_path.display(),
            fast_copy,
            smart_eligible,
            expected_total_sec,
            encoder.encoder
        ),
    );

    let mut used_encoder_name = String::from("stream-copy");

    if fast_copy {
        let mut cmd = Command::new(&ffmpeg);
        configure_tokio_command(&mut cmd);
        cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
        let seg = &segments[0];
        cmd.args([
            "-ss",
            &format!("{:.6}", seg.start),
            "-t",
            &format!("{:.6}", seg.duration),
            "-i",
        ]);
        cmd.arg(&source_path);
        cmd.args([
            "-map",
            "0:v:0",
            "-map",
            "0:a?",
            "-map_chapters",
            "-1",
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            "-progress",
            "pipe:1",
            "-nostats",
        ]);
        cmd.arg(&output_path);

        if let Err(err) = run_ffmpeg_monitored(
            cmd,
            &state,
            expected_total_sec,
            0.0,
            started,
            0.0,
            100.0,
            "rendering",
            |p| on_progress(p),
        )
        .await
        {
            let _ = tokio::fs::remove_dir_all(&work_dir).await;
            let _ = tokio::fs::remove_file(&output_path).await;
            return Err(err);
        }
    } else {
        let mut completed_smart = false;
        if smart_eligible {
            match try_smart_render(
                &req,
                &encoder,
                &segments,
                &source_path,
                &work_dir,
                &output_path,
                expected_total_sec,
                &state,
                started,
                &mut on_progress,
            )
            .await
            {
                Ok(smart_label) => {
                    used_encoder_name = smart_label;
                    completed_smart = true;
                }
                Err(err) => {
                    let _ = tokio::fs::remove_file(&output_path).await;
                    if state.export_cancel.load(Ordering::SeqCst) {
                        let _ = tokio::fs::remove_dir_all(&work_dir).await;
                        crate::diag_log::log_warn("export", "Smart export cancelled by user");
                        return Err("Export cancelled".to_string());
                    }
                    crate::diag_log::log_warn(
                        "smart_export",
                        &format!("Smart Hybrid falling back to GPU re-encode: {err}"),
                    );
                }
            }
        }

        if !completed_smart {
            used_encoder_name = encoder.encoder.clone();
            let hw_res = run_full_reencode(
                &req,
                &encoder,
                &segments,
                &source_path,
                &work_dir,
                &output_path,
                expected_total_sec,
                encoder.is_hardware,
                &state,
                started,
                &mut on_progress,
            )
            .await;

            if let Err(err) = hw_res {
                let _ = tokio::fs::remove_file(&output_path).await;
                if state.export_cancel.load(Ordering::SeqCst) {
                    let _ = tokio::fs::remove_dir_all(&work_dir).await;
                    crate::diag_log::log_warn("export", "Export cancelled by user");
                    return Err("Export cancelled".to_string());
                }
                if encoder.is_hardware {
                    crate::diag_log::log_warn(
                        "export",
                        &format!("hwaccel decode failed ({err}), retrying with CPU decode"),
                    );
                    if let Err(err2) = run_full_reencode(
                        &req,
                        &encoder,
                        &segments,
                        &source_path,
                        &work_dir,
                        &output_path,
                        expected_total_sec,
                        false,
                        &state,
                        started,
                        &mut on_progress,
                    )
                    .await
                    {
                        let _ = tokio::fs::remove_dir_all(&work_dir).await;
                        let _ = tokio::fs::remove_file(&output_path).await;
                        crate::diag_log::log_warn("export", &err2);
                        return Err(err2);
                    }
                } else {
                    let _ = tokio::fs::remove_dir_all(&work_dir).await;
                    crate::diag_log::log_warn("export", &err);
                    return Err(err);
                }
            }
        }
    }

    let _ = tokio::fs::remove_dir_all(&work_dir).await;

    if state.export_cancel.load(Ordering::SeqCst) {
        let _ = tokio::fs::remove_file(&output_path).await;
        crate::diag_log::log_warn("export", "Export cancelled by user");
        return Err("Export cancelled".to_string());
    }

    let file_size = tokio::fs::metadata(&output_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    let elapsed_sec = started.elapsed().as_secs_f64();
    crate::diag_log::log_info(
        "export",
        &format!(
            "Export complete in {:.2}s size={}B fast_copy={} encoder='{}' out='{}'",
            elapsed_sec,
            file_size,
            fast_copy,
            used_encoder_name,
            output_path.display()
        ),
    );

    Ok(ExportResult {
        output_path: output_path.to_string_lossy().to_string(),
        elapsed_sec,
        file_size,
        used_fast_copy: fast_copy,
        encoder_used: used_encoder_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ffmpeg::{configure_command, probe_gpu_encoder, probe_media};
    use crate::types::{AudioTrackMix, BaseTransform, DestRect, MediaRegistry, NormRect};
    use std::collections::HashMap;
    use std::sync::atomic::AtomicBool;
    use tokio::sync::RwLock;

    #[test]
    fn output_filename_pattern_and_collision() {
        let tmp = std::env::temp_dir().join(format!("zc_name_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let src = tmp.join("deadlock_clutch.mp4");
        std::fs::write(&src, b"dummy").unwrap();

        let first = build_output_path_with_date(&src, None, "2026-12-11", None);
        assert_eq!(
            first.file_name().unwrap().to_string_lossy(),
            "ZIPCLIP_2026-12-11_deadlock_clutch.mp4"
        );
        std::fs::write(&first, b"existing").unwrap();

        let second = build_output_path_with_date(&src, None, "2026-12-11", None);
        assert_eq!(
            second.file_name().unwrap().to_string_lossy(),
            "ZIPCLIP_2026-12-11_deadlock_clutch_2.mp4"
        );

        let custom = build_output_path_with_date(&src, None, "2026-12-11", Some("My_Highlight.mp4"));
        assert_eq!(
            custom.file_name().unwrap().to_string_lossy(),
            "My_Highlight.mp4"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn end_to_end_ffmpeg_gpu_export() {
        let tmp = std::env::temp_dir().join(format!("zc_e2e_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let src_mp4 = tmp.join("synthetic_multitrack.mp4");

        // Generate 10s 1080p60 synthetic video with 2 audio tracks (440Hz & 880Hz)
        let ffmpeg = resolve_binary("ffmpeg");
        let mut gen_cmd = std::process::Command::new(&ffmpeg);
        configure_command(&mut gen_cmd);
        gen_cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1920x1080:rate=60:duration=10",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=10",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=880:duration=10",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-map",
            "2:a:0",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
        ]);
        gen_cmd.arg(&src_mp4);
        let gen_out = gen_cmd.output().expect("Failed to generate synthetic MP4");
        assert!(
            gen_out.status.success(),
            "Synthetic MP4 generation failed: {}",
            String::from_utf8_lossy(&gen_out.stderr)
        );

        let encoder = probe_gpu_encoder();
        let state = Arc::new(AppState {
            registry: Arc::new(RwLock::new(MediaRegistry {
                port: 0,
                items: HashMap::new(),
                session_dir: tmp.clone(),
            })),
            encoder: Arc::new(RwLock::new(Some(encoder.clone()))),
            export_cancel: Arc::new(AtomicBool::new(false)),
            export_child_pid: Arc::new(tokio::sync::Mutex::new(None)),
            prep_cancel: Arc::new(AtomicBool::new(false)),
            prep_child_pid: Arc::new(std::sync::Mutex::new(None)),
            active_pids: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            thumb_sem: Arc::new(tokio::sync::Semaphore::new(2)),
            base_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            zoom_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        });

        // Tiny valid 1x1 transparent PNG
        let tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

        let req = ExportRequest {
            source_path: src_mp4.to_string_lossy().to_string(),
            output_dir: Some(tmp.to_string_lossy().to_string()),
            custom_file_name: None,
            src_width: 1920,
            src_height: 1080,
            out_width: 1920,
            out_height: 1080,
            fps: 60.0,
            trim_in: 0.5,
            trim_out: 9.5,
            cuts: vec![
                CutRange {
                    id: "c1".to_string(),
                    start: 2.5,
                    end: 3.5,
                    transition: "checkerboard".to_string(),
                    transition_ms: 400,
                },
                CutRange {
                    id: "c2".to_string(),
                    start: 6.0,
                    end: 6.8,
                    transition: "glitch".to_string(),
                    transition_ms: 300,
                },
            ],
            base_transform: BaseTransform {
                scale_x: 1.15,
                scale_y: 1.15,
                offset_x: 0.0,
                offset_y: 0.0,
            },
            overlays: vec![VideoOverlayConfig {
                id: "ov1".to_string(),
                name: "Healthbar".to_string(),
                enabled: true,
                source_crop: NormRect {
                    x: 0.1,
                    y: 0.1,
                    w: 0.25,
                    h: 0.25,
                },
                dest: DestRect {
                    x: 0.25,
                    y: 0.75,
                    w: 0.35,
                    h: 0.2,
                    rotation_deg: 12.0,
                },
                border_width: 2.0,
                border_color: "#ffffff".to_string(),
                border_radius: 0.0,
                opacity: 1.0,
                lock_aspect: true,
                shape: "circle".to_string(),
                shape_rotation_deg: 0.0,
                feather: 0.15,
                start_time: None,
                end_time: None,
            }],
            text_layer_png_base64: Some(tiny_png_b64.to_string()),
            timed_overlays: vec![],
            audio_tracks: vec![
                AudioTrackMix {
                    index: 0,
                    enabled: true,
                    gain: 0.5,
                },
                AudioTrackMix {
                    index: 1,
                    enabled: true,
                    gain: 1.6,
                },
            ],
            master_gain: 1.0,
            mixdown_audio: true,
            allow_fast_copy: false,
            quality_crf: 20,
        };

        let result = run_export(req, encoder, state, |_| {})
            .await
            .expect("Export should succeed");

        let out_path = PathBuf::from(&result.output_path);
        assert!(out_path.is_file());
        assert!(result.file_size > 10_000);

        let probed = probe_media(&out_path, "test_out", 0).expect("ffprobe on output should succeed");
        assert_eq!(probed.width, 1920);
        assert_eq!(probed.height, 1080);
        assert!(
            (probed.duration - 6.5).abs() <= 0.3,
            "Expected ~6.5s duration, got {}",
            probed.duration
        );
        assert_eq!(probed.audio_tracks.len(), 1);
        #[cfg(target_os = "windows")]
        assert_windows_mf_playback_seamless(&out_path, 1920, 1080, 350);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(target_os = "windows")]
    fn assert_windows_mf_playback_seamless(
        path: &Path,
        width: u32,
        height: u32,
        expected_min_frames: usize,
    ) {
        let ps_path = std::env::temp_dir().join(format!("zc_mf_chk_{}.ps1", uuid::Uuid::new_v4()));
        let ps_script = r#"param([string]$Path, [int]$W, [int]$H, [int]$MinFrames)
$code = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class ZippyMFVerifier {
    [DllImport("mfplat.dll")] static extern int MFStartup(uint version, uint flags);
    [DllImport("mfplat.dll")] static extern int MFShutdown();
    [DllImport("mfplat.dll")] static extern int MFCreateMediaType(out IMFMediaType ppMFType);
    [DllImport("mfreadwrite.dll", CharSet = CharSet.Unicode)]
    static extern int MFCreateSourceReaderFromURL(string url, IntPtr attrs, out IMFSourceReader reader);

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("44ae0fa8-ea31-4109-8d2e-4cae4997c555")]
    interface IMFMediaType {
        [PreserveSig] int GetItem(ref Guid k, IntPtr v); [PreserveSig] int GetItemType(ref Guid k, out int t);
        [PreserveSig] int CompareItem(ref Guid k, IntPtr v, out bool r); [PreserveSig] int Compare(IntPtr a, int t, out bool r);
        [PreserveSig] int GetUINT32(ref Guid k, out uint v); [PreserveSig] int GetUINT64(ref Guid k, out ulong v);
        [PreserveSig] int GetDouble(ref Guid k, out double v); [PreserveSig] int GetGUID(ref Guid k, out Guid v);
        [PreserveSig] int GetStringLength(ref Guid k, out uint l); [PreserveSig] int GetString(ref Guid k, IntPtr s, uint c, out uint l);
        [PreserveSig] int GetAllocatedString(ref Guid k, out IntPtr s, out uint l); [PreserveSig] int GetBlobSize(ref Guid k, out uint l);
        [PreserveSig] int GetBlob(ref Guid k, IntPtr b, uint c, out uint l); [PreserveSig] int GetAllocatedBlob(ref Guid k, out IntPtr b, out uint l);
        [PreserveSig] int GetUnknown(ref Guid k, ref Guid r, out IntPtr o); [PreserveSig] int SetItem(ref Guid k, IntPtr v);
        [PreserveSig] int DeleteItem(ref Guid k); [PreserveSig] int DeleteAllItems();
        [PreserveSig] int SetUINT32(ref Guid k, uint v); [PreserveSig] int SetUINT64(ref Guid k, ulong v);
        [PreserveSig] int SetDouble(ref Guid k, double v); [PreserveSig] int SetGUID(ref Guid k, ref Guid v);
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("c40a00f2-b93a-4d80-ae8c-5a1c634f58e4")]
    interface IMFSample {
        [PreserveSig] int _0(); [PreserveSig] int _1(); [PreserveSig] int _2(); [PreserveSig] int _3();
        [PreserveSig] int _4(); [PreserveSig] int _5(); [PreserveSig] int _6(); [PreserveSig] int _7();
        [PreserveSig] int _8(); [PreserveSig] int _9(); [PreserveSig] int _10(); [PreserveSig] int _11();
        [PreserveSig] int _12(); [PreserveSig] int _13(); [PreserveSig] int _14(); [PreserveSig] int _15();
        [PreserveSig] int _16(); [PreserveSig] int _17(); [PreserveSig] int _18(); [PreserveSig] int _19();
        [PreserveSig] int _20(); [PreserveSig] int _21(); [PreserveSig] int _22(); [PreserveSig] int _23();
        [PreserveSig] int _24(); [PreserveSig] int _25(); [PreserveSig] int _26(); [PreserveSig] int _27();
        [PreserveSig] int _28(); [PreserveSig] int _29();
        [PreserveSig] int GetSampleFlags(out uint f); [PreserveSig] int SetSampleFlags(uint f);
        [PreserveSig] int GetSampleTime(out long t); [PreserveSig] int SetSampleTime(long t);
        [PreserveSig] int GetSampleDuration(out long d); [PreserveSig] int SetSampleDuration(long d);
        [PreserveSig] int GetBufferCount(out uint c); [PreserveSig] int GetBufferByIndex(uint i, out IMFMediaBuffer b);
        [PreserveSig] int ConvertToContiguousBuffer(out IMFMediaBuffer b);
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("045fa593-8799-42b8-bc8d-8968c6453507")]
    interface IMFMediaBuffer {
        [PreserveSig] int Lock(out IntPtr data, out uint maxLen, out uint curLen);
        [PreserveSig] int Unlock();
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("70ae66f2-c809-4e4f-8915-bdcb406b7993")]
    interface IMFSourceReader {
        [PreserveSig] int GetStreamSelection(uint idx, out bool sel); [PreserveSig] int SetStreamSelection(uint idx, bool sel);
        [PreserveSig] int GetNativeMediaType(uint idx, uint typeIdx, out IntPtr mt); [PreserveSig] int GetCurrentMediaType(uint idx, out IntPtr mt);
        [PreserveSig] int SetCurrentMediaType(uint idx, IntPtr reserved, IMFMediaType mt); [PreserveSig] int SetCurrentPosition(ref Guid timeFmt, IntPtr propVar);
        [PreserveSig] int ReadSample(uint idx, uint ctrlFlags, out uint actualIdx, out uint streamFlags, out long ts, out IMFSample sample);
    }

    public static string Verify(string path, int w, int h) {
        MFStartup(0x00020070, 0);
        try {
            IMFSourceReader reader;
            int hr = MFCreateSourceReaderFromURL(path, IntPtr.Zero, out reader);
            if (hr != 0) return "ERROR Open FAILED hr=0x" + hr.ToString("X8");
            IMFMediaType mt; MFCreateMediaType(out mt);
            Guid majorKey = new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f");
            Guid majorVideo = new Guid("73646976-0000-0010-8000-00aa00389b71");
            Guid subKey = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
            Guid subNV12 = new Guid("3231564e-0000-0010-8000-00aa00389b71");
            mt.SetGUID(ref majorKey, ref majorVideo); mt.SetGUID(ref subKey, ref subNV12);
            hr = reader.SetCurrentMediaType(0xFFFFFFFC, IntPtr.Zero, mt);
            if (hr != 0) return "ERROR SetMT FAILED hr=0x" + hr.ToString("X8");

            int frames = 0, bufChanges = 0, blackFrames = 0, backJumps = 0, fmtChanges = 0;
            uint prevLen = 0; long prevTs = -1;
            while (true) {
                uint act, flags; long ts; IMFSample sample;
                hr = reader.ReadSample(0xFFFFFFFC, 0, out act, out flags, out ts, out sample);
                if (hr != 0) return "ERROR ReadSample FAILED hr=0x" + hr.ToString("X8") + " frames=" + frames;
                if ((flags & 2) != 0) break;
                if ((flags & 0x10) != 0) fmtChanges++;
                if (sample != null) {
                    if (prevTs >= 0 && ts < prevTs) backJumps++;
                    prevTs = ts;
                    IMFMediaBuffer buf;
                    sample.ConvertToContiguousBuffer(out buf);
                    IntPtr ptr; uint maxL, curL;
                    buf.Lock(out ptr, out maxL, out curL);
                    if (prevLen != 0 && curL != prevLen) bufChanges++;
                    prevLen = curL;
                    int expectedNv12 = (w * h * 3) / 2;
                    int stride = curL == (uint)expectedNv12 ? w : Math.Max(w, (int)((curL * 2) / (uint)(h * 3)));
                    long ySum = 0; int yCount = 0;
                    int yStart = h / 5, yEnd = (h * 4) / 5, yStep = Math.Max(1, (yEnd - yStart) / 16);
                    int xStart = w / 5, xEnd = (w * 4) / 5, xStep = Math.Max(1, (xEnd - xStart) / 16);
                    for (int row = yStart; row < yEnd; row += yStep) {
                        for (int col = xStart; col < xEnd; col += xStep) {
                            int off = row * stride + col;
                            if (off < (int)curL) {
                                ySum += Marshal.ReadByte(ptr, off);
                                yCount++;
                            }
                        }
                    }
                    if (yCount > 0 && (ySum / (double)yCount) < 22.0) blackFrames++;
                    buf.Unlock();
                    Marshal.ReleaseComObject(buf);
                    Marshal.ReleaseComObject(sample);
                    frames++;
                }
            }
            return string.Format("frames={0} bufChanges={1} fmtChanges={2} blackFrames={3} backJumps={4}",
                frames, bufChanges, fmtChanges, blackFrames, backJumps);
        } finally { MFShutdown(); }
    }
}
"@
Add-Type -TypeDefinition $code
$res = [ZippyMFVerifier]::Verify($Path, $W, $H)
Write-Host $res
if ($res -like "ERROR*") { exit 1 }
"#;
        std::fs::write(&ps_path, ps_script).expect("Failed to write MF verify script");
        let mut cmd = std::process::Command::new("powershell.exe");
        configure_command(&mut cmd);
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ]);
        cmd.arg(&ps_path);
        cmd.arg(path);
        cmd.arg(width.to_string());
        cmd.arg(height.to_string());
        cmd.arg(expected_min_frames.to_string());
        let out = cmd.output().expect("Failed to spawn Windows MF verifier");
        let _ = std::fs::remove_file(&ps_path);
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if !out.status.success() {
            if std::env::var("CI").is_ok()
                && (stdout.contains("Open FAILED") || stdout.contains("SetMT FAILED"))
            {
                eprintln!(
                    "Skipping Windows MF check on CI runner without codec extension for {}: {stdout}",
                    path.display()
                );
                return;
            }
            panic!(
                "Windows MF verifier crashed for {}: stdout={stdout} stderr={stderr}",
                path.display()
            );
        }
        let parse_field = |name: &str| -> usize {
            stdout
                .split_whitespace()
                .find_map(|tok| tok.strip_prefix(&format!("{name}=")))
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or_else(|| panic!("Missing {name} in MF output '{stdout}'"))
        };
        let frames = parse_field("frames");
        let buf_changes = parse_field("bufChanges");
        let fmt_changes = parse_field("fmtChanges");
        let black_frames = parse_field("blackFrames");
        let back_jumps = parse_field("backJumps");
        assert!(
            frames >= expected_min_frames,
            "Windows MF stopped early for {}: frames={frames} < expected {expected_min_frames} ({stdout})",
            path.display()
        );
        assert_eq!(
            buf_changes, 0,
            "Windows MF hit GPU surface reallocation for {}: {stdout}",
            path.display()
        );
        assert_eq!(
            fmt_changes, 0,
            "Windows MF hit mid-stream format change for {}: {stdout}",
            path.display()
        );
        assert_eq!(
            black_frames, 0,
            "Windows MF decoded unintended black frames for {}: {stdout}",
            path.display()
        );
        assert_eq!(
            back_jumps, 0,
            "Windows MF hit timestamp back-jumps for {}: {stdout}",
            path.display()
        );
    }

    fn assert_full_decode_clean(ffmpeg: &Path, path: &Path) {
        let mut cmd = std::process::Command::new(ffmpeg);
        configure_command(&mut cmd);
        cmd.args(["-hide_banner", "-v", "error", "-i"]);
        cmd.arg(path);
        cmd.args(["-an", "-f", "null", "-"]);
        let out = cmd.output().expect("Failed to run full decode check");
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success() && err.trim().is_empty(),
            "Full decode check failed for {}: status={:?} stderr={}",
            path.display(),
            out.status.code(),
            err.trim()
        );
    }

    fn probe_codec_tag(ffprobe: &Path, path: &Path) -> String {
        let mut cmd = std::process::Command::new(ffprobe);
        configure_command(&mut cmd);
        cmd.args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_tag_string",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ]);
        cmd.arg(path);
        let out = cmd.output().expect("Failed to probe codec_tag_string");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn end_to_end_smart_render_hybrid_export() {
        let tmp = std::env::temp_dir().join(format!("zc_smart_e2e_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let src_mp4 = tmp.join("smart_source.mp4");

        // Generate 24s 1080p30 High-profile x264 MP4 with 3 B-frames & 4 refs so SPS/PPS differs from h264_nvenc
        let ffmpeg = resolve_binary("ffmpeg");
        let ffprobe = resolve_binary("ffprobe");
        let mut gen_cmd = std::process::Command::new(&ffmpeg);
        configure_command(&mut gen_cmd);
        gen_cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1920x1080:rate=30:duration=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=24",
            "-g",
            "30",
            "-keyint_min",
            "30",
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-profile:v",
            "high",
            "-bf",
            "3",
            "-refs",
            "4",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
        ]);
        gen_cmd.arg(&src_mp4);
        let gen_out = gen_cmd.output().expect("Failed to generate smart synthetic MP4");
        assert!(
            gen_out.status.success(),
            "Smart test generation failed: {}",
            String::from_utf8_lossy(&gen_out.stderr)
        );

        let encoder = probe_gpu_encoder();
        let state = Arc::new(AppState {
            registry: Arc::new(RwLock::new(MediaRegistry {
                port: 0,
                items: HashMap::new(),
                session_dir: tmp.clone(),
            })),
            encoder: Arc::new(RwLock::new(Some(encoder.clone()))),
            export_cancel: Arc::new(AtomicBool::new(false)),
            export_child_pid: Arc::new(tokio::sync::Mutex::new(None)),
            prep_cancel: Arc::new(AtomicBool::new(false)),
            prep_child_pid: Arc::new(std::sync::Mutex::new(None)),
            active_pids: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            thumb_sem: Arc::new(tokio::sync::Semaphore::new(2)),
            base_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            zoom_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        });

        let req = ExportRequest {
            source_path: src_mp4.to_string_lossy().to_string(),
            output_dir: Some(tmp.to_string_lossy().to_string()),
            custom_file_name: Some("smart_hybrid_out.mp4".to_string()),
            src_width: 1920,
            src_height: 1080,
            out_width: 1920,
            out_height: 1080,
            fps: 30.0,
            trim_in: 0.5,
            trim_out: 23.5,
            cuts: vec![CutRange {
                id: "c1".to_string(),
                start: 8.5,
                end: 12.5,
                transition: "crossfade".to_string(),
                transition_ms: 400,
            }],
            base_transform: BaseTransform {
                scale_x: 1.0,
                scale_y: 1.0,
                offset_x: 0.0,
                offset_y: 0.0,
            },
            overlays: vec![],
            text_layer_png_base64: None,
            timed_overlays: vec![],
            audio_tracks: vec![AudioTrackMix {
                index: 0,
                enabled: true,
                gain: 1.0,
            }],
            master_gain: 1.0,
            mixdown_audio: true,
            allow_fast_copy: true,
            quality_crf: 18,
        };

        let result = run_export(req, encoder, state, |_| {})
            .await
            .expect("Smart Hybrid Export should succeed");

        assert!(
            result.encoder_used.contains("Smart Hybrid"),
            "Expected Smart Hybrid encoder label, got {}",
            result.encoder_used
        );
        let out_path = PathBuf::from(&result.output_path);
        assert!(out_path.is_file());
        let probed = probe_media(&out_path, "smart_out", 0).expect("ffprobe on smart output");
        assert!(
            (probed.duration - 18.6).abs() <= 1.2,
            "Expected ~18.6s smart duration, got {}",
            probed.duration
        );
        assert_eq!(probed.audio_tracks.len(), 1);
        assert_eq!(probe_codec_tag(&ffprobe, &out_path), "avc3");
        assert_full_decode_clean(&ffmpeg, &out_path);
        #[cfg(target_os = "windows")]
        assert_windows_mf_playback_seamless(&out_path, 1920, 1080, 500);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn end_to_end_smart_render_hevc_10bit_export() {
        let tmp = std::env::temp_dir().join(format!("zc_smart_hevc10_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let src_mkv = tmp.join("smart_hevc10.mkv");

        let ffmpeg = resolve_binary("ffmpeg");
        let ffprobe = resolve_binary("ffprobe");
        let mut gen_cmd = std::process::Command::new(&ffmpeg);
        configure_command(&mut gen_cmd);
        gen_cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1280x720:rate=30:duration=16",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=16",
            "-g",
            "30",
            "-keyint_min",
            "30",
            "-c:v",
            "libx265",
            "-preset",
            "ultrafast",
            "-x265-params",
            "log-level=error:open-gop=0",
            "-pix_fmt",
            "yuv420p10le",
            "-c:a",
            "aac",
        ]);
        gen_cmd.arg(&src_mkv);
        let gen_out = gen_cmd
            .output()
            .expect("Failed to generate synthetic HEVC 10-bit MKV");
        assert!(
            gen_out.status.success(),
            "HEVC 10-bit test generation failed: {}",
            String::from_utf8_lossy(&gen_out.stderr)
        );

        let encoder = probe_gpu_encoder();
        let state = Arc::new(AppState {
            registry: Arc::new(RwLock::new(MediaRegistry {
                port: 0,
                items: HashMap::new(),
                session_dir: tmp.clone(),
            })),
            encoder: Arc::new(RwLock::new(Some(encoder.clone()))),
            export_cancel: Arc::new(AtomicBool::new(false)),
            export_child_pid: Arc::new(tokio::sync::Mutex::new(None)),
            prep_cancel: Arc::new(AtomicBool::new(false)),
            prep_child_pid: Arc::new(std::sync::Mutex::new(None)),
            active_pids: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            thumb_sem: Arc::new(tokio::sync::Semaphore::new(2)),
            base_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            zoom_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        });

        let req = ExportRequest {
            source_path: src_mkv.to_string_lossy().to_string(),
            output_dir: Some(tmp.to_string_lossy().to_string()),
            custom_file_name: Some("smart_hevc10_out.mp4".to_string()),
            src_width: 1280,
            src_height: 720,
            out_width: 1280,
            out_height: 720,
            fps: 30.0,
            trim_in: 0.5,
            trim_out: 15.5,
            cuts: vec![CutRange {
                id: "c1".to_string(),
                start: 6.5,
                end: 8.5,
                transition: "checkerboard".to_string(),
                transition_ms: 600,
            }],
            base_transform: BaseTransform {
                scale_x: 1.0,
                scale_y: 1.0,
                offset_x: 0.0,
                offset_y: 0.0,
            },
            overlays: vec![],
            text_layer_png_base64: None,
            timed_overlays: vec![],
            audio_tracks: vec![AudioTrackMix {
                index: 0,
                enabled: true,
                gain: 1.0,
            }],
            master_gain: 1.0,
            mixdown_audio: true,
            allow_fast_copy: true,
            quality_crf: 18,
        };

        let result = run_export(req, encoder, state, |_| {})
            .await
            .expect("Smart Hybrid HEVC 10-bit Export should succeed");

        assert!(
            result.encoder_used.contains("Smart Hybrid"),
            "Expected Smart Hybrid encoder label, got {}",
            result.encoder_used
        );
        let out_path = PathBuf::from(&result.output_path);
        assert!(out_path.is_file());
        let probed = probe_media(&out_path, "smart_hevc10_out", 0).expect("ffprobe on hevc10 output");
        assert!(
            (probed.duration - 12.4).abs() <= 1.0,
            "Expected ~12.4s smart hevc10 duration, got {}",
            probed.duration
        );
        assert_eq!(probed.audio_tracks.len(), 1);
        assert_eq!(probe_codec_tag(&ffprobe, &out_path), "hev1");
        assert_eq!(probe_chapter_count(&ffprobe, &out_path), 0);
        let out_smart_meta = probe_smart_stream_meta(&ffprobe, &out_path).expect("probe out smart meta");
        assert_eq!(
            out_smart_meta.coded_height, 720,
            "Expected HEVC 10-bit bridge to match source coded_height=720 instead of padding to 736"
        );
        assert_full_decode_clean(&ffmpeg, &out_path);
        #[cfg(target_os = "windows")]
        assert_windows_mf_playback_seamless(&out_path, 1280, 720, 320);

        // Verify 10-bit checkerboard transition preserves full color (SATAVG > 20, never grayscale 0.00)
        let mut sat_cmd = std::process::Command::new(&ffmpeg);
        configure_command(&mut sat_cmd);
        sat_cmd.args(["-hide_banner", "-v", "info", "-ss", "5.2", "-t", "1.2", "-i"]);
        sat_cmd.arg(&out_path);
        sat_cmd.args([
            "-vf",
            "scale=160:-2,signalstats,metadata=mode=print:key=lavfi.signalstats.SATAVG",
            "-an",
            "-f",
            "null",
            "-",
        ]);
        let sat_out = sat_cmd.output().expect("Failed to probe transition SATAVG");
        let sat_text = String::from_utf8_lossy(&sat_out.stderr);
        let mut min_sat = f64::MAX;
        let mut sat_samples = 0usize;
        for line in sat_text.lines() {
            if let Some((_, val_str)) = line.split_once("lavfi.signalstats.SATAVG=") {
                if let Ok(val) = val_str.trim().parse::<f64>() {
                    min_sat = min_sat.min(val);
                    sat_samples += 1;
                }
            }
        }
        assert!(
            sat_samples >= 10 && min_sat > 20.0,
            "10-bit checkerboard transition dropped color! samples={sat_samples}, min_sat={min_sat:.2}"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn probe_chapter_count(ffprobe: &Path, path: &Path) -> usize {
        let mut cmd = std::process::Command::new(ffprobe);
        configure_command(&mut cmd);
        cmd.args([
            "-v",
            "error",
            "-show_entries",
            "chapter=id",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ]);
        cmd.arg(path);
        let out = cmd.output().expect("Failed to probe chapter count");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter(|l| !l.trim().is_empty())
            .count()
    }

    #[test]
    fn format_speed_label_handles_scientific_and_invalid() {
        assert_eq!(format_speed_label("1.01e+02x"), "101x");
        assert_eq!(format_speed_label("4.85e+02x"), "485x");
        assert_eq!(format_speed_label("54.3x"), "54.3x");
        assert_eq!(format_speed_label("2.45x"), "2.45x");
        assert_eq!(format_speed_label("N/A"), "");
        assert_eq!(format_speed_label("0x"), "");
    }

    #[test]
    fn find_keyframes_detects_open_gop_rasl() {
        let tmp = std::env::temp_dir().join(format!("zc_rasl_detect_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let open_mkv = tmp.join("open_gop.mkv");
        let closed_mkv = tmp.join("closed_gop.mkv");

        let ffmpeg = resolve_binary("ffmpeg");
        let ffprobe = resolve_binary("ffprobe");

        for (out_path, params) in [
            (&open_mkv, "log-level=error"),
            (&closed_mkv, "log-level=error:open-gop=0"),
        ] {
            let mut gen = std::process::Command::new(&ffmpeg);
            configure_command(&mut gen);
            gen.args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=640x360:rate=30:duration=3",
                "-g",
                "30",
                "-keyint_min",
                "30",
                "-c:v",
                "libx265",
                "-preset",
                "ultrafast",
                "-x265-params",
                params,
                "-pix_fmt",
                "yuv420p10le",
            ]);
            gen.arg(out_path);
            let res = gen.output().expect("Failed to run libx265 rasl test gen");
            assert!(
                res.status.success(),
                "Generator failed for {}: {}",
                params,
                String::from_utf8_lossy(&res.stderr)
            );
        }

        let open_kfs = find_keyframes_in_window(&ffprobe, &open_mkv, 0.0, 3.0);
        let open_1s = open_kfs
            .iter()
            .find(|kf| (kf.pts - 1.0).abs() < 0.15)
            .expect("Expected keyframe near t=1.0s in Open-GOP MKV");
        assert!(
            open_1s.has_leading_rasl,
            "Expected Open-GOP keyframe near t=1.0s to have has_leading_rasl=true: {:?}",
            open_1s
        );

        let closed_kfs = find_keyframes_in_window(&ffprobe, &closed_mkv, 0.0, 3.0);
        let closed_1s = closed_kfs
            .iter()
            .find(|kf| (kf.pts - 1.0).abs() < 0.15)
            .expect("Expected keyframe near t=1.0s in Closed-GOP MKV");
        assert!(
            !closed_1s.has_leading_rasl,
            "Expected Closed-GOP keyframe near t=1.0s in Closed-GOP MKV: {:?}",
            closed_1s
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn source_time_to_output_time_maps_across_cuts() {
        let segs = vec![
            KeptSegment {
                start: 1.0,
                end: 4.0,
                duration: 3.0,
                transition_after: "hard".to_string(),
                transition_after_sec: 0.0,
            },
            KeptSegment {
                start: 6.0,
                end: 10.0,
                duration: 4.0,
                transition_after: "crossfade".to_string(),
                transition_after_sec: 0.5,
            },
            KeptSegment {
                start: 12.0,
                end: 15.0,
                duration: 3.0,
                transition_after: "hard".to_string(),
                transition_after_sec: 0.0,
            },
        ];

        assert!((total_output_duration(&segs) - 9.5).abs() < 1e-6);
        assert!((source_time_to_output_time(&segs, 0.2) - 0.0).abs() < 1e-6);
        assert!((source_time_to_output_time(&segs, 2.5) - 1.5).abs() < 1e-6);
        // Inside first cut [4.0..6.0] clamps to boundary 3.0
        assert!((source_time_to_output_time(&segs, 5.2) - 3.0).abs() < 1e-6);
        // Inside second segment [6.0..10.0] starts at 3.0
        assert!((source_time_to_output_time(&segs, 8.0) - 5.0).abs() < 1e-6);
        // After 0.5s crossfade overlap, third segment starts at 3.0 + (4.0 - 0.5) = 6.5
        assert!((source_time_to_output_time(&segs, 13.0) - 7.5).abs() < 1e-6);
        // Past end clamps to total_output_duration = 9.5
        assert!((source_time_to_output_time(&segs, 20.0) - 9.5).abs() < 1e-6);
    }

    fn probe_frame_luma_yavg(ffmpeg: &Path, video: &Path, time_sec: f64) -> f64 {
        let mut cmd = std::process::Command::new(ffmpeg);
        configure_command(&mut cmd);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            &format!("{time_sec:.3}"),
            "-i",
        ]);
        cmd.arg(video);
        cmd.args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
        let out = cmd.output().expect("Failed to sample frame luma");
        assert!(
            out.status.success() && !out.stdout.is_empty(),
            "Luma sample failed at t={time_sec}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let sum: u64 = out.stdout.iter().map(|&b| b as u64).sum();
        sum as f64 / out.stdout.len() as f64
    }

    #[tokio::test]
    async fn end_to_end_timed_overlays_and_animated_gif_export() {
        let tmp = std::env::temp_dir().join(format!("zc_timed_gif_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let src_mp4 = tmp.join("timed_src.mp4");
        let gif_path = tmp.join("anim.gif");
        let png_path = tmp.join("white.png");
        let ffmpeg = resolve_binary("ffmpeg");

        // 7s dark 640x360 clip with a white corner box at top-left (for HUD overlay cropping)
        let mut gen_src = std::process::Command::new(&ffmpeg);
        configure_command(&mut gen_src);
        gen_src.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=640x360:r=30:d=7,drawbox=x=0:y=0:w=160:h=90:color=white:t=fill",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo:d=7",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ]);
        gen_src.arg(&src_mp4);
        let gen_src_out = gen_src.output().expect("Failed to generate timed src mp4");
        assert!(
            gen_src_out.status.success(),
            "timed src gen failed: {}",
            String::from_utf8_lossy(&gen_src_out.stderr)
        );

        // Multi-frame animated bright GIF (10fps, 1.0s)
        let mut gen_gif = std::process::Command::new(&ffmpeg);
        configure_command(&mut gen_gif);
        gen_gif.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=yellow:s=64x64:r=10:d=1,drawbox=x=0:y=0:w=32:h=32:color=white:t=fill:enable='eq(mod(n,2),0)'",
        ]);
        gen_gif.arg(&gif_path);
        let gen_gif_out = gen_gif.output().expect("Failed to generate animated GIF");
        assert!(
            gen_gif_out.status.success(),
            "animated GIF gen failed: {}",
            String::from_utf8_lossy(&gen_gif_out.stderr)
        );

        // Full-frame solid white PNG for timed static PNG verification
        let mut gen_png = std::process::Command::new(&ffmpeg);
        configure_command(&mut gen_png);
        gen_png.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=white:s=640x360",
            "-frames:v",
            "1",
        ]);
        gen_png.arg(&png_path);
        let gen_png_out = gen_png.output().expect("Failed to generate white PNG");
        assert!(
            gen_png_out.status.success(),
            "white PNG gen failed: {}",
            String::from_utf8_lossy(&gen_png_out.stderr)
        );

        let gif_b64 = STANDARD.encode(std::fs::read(&gif_path).unwrap());
        let png_b64 = STANDARD.encode(std::fs::read(&png_path).unwrap());

        let encoder = probe_gpu_encoder();
        let state = Arc::new(AppState {
            registry: Arc::new(RwLock::new(MediaRegistry {
                port: 0,
                items: HashMap::new(),
                session_dir: tmp.clone(),
            })),
            encoder: Arc::new(RwLock::new(Some(encoder.clone()))),
            export_cancel: Arc::new(AtomicBool::new(false)),
            export_child_pid: Arc::new(tokio::sync::Mutex::new(None)),
            prep_cancel: Arc::new(AtomicBool::new(false)),
            prep_child_pid: Arc::new(std::sync::Mutex::new(None)),
            active_pids: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            thumb_sem: Arc::new(tokio::sync::Semaphore::new(2)),
            base_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            zoom_thumb_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        });

        let req = ExportRequest {
            source_path: src_mp4.to_string_lossy().to_string(),
            output_dir: Some(tmp.to_string_lossy().to_string()),
            custom_file_name: Some("timed_gif_out.mp4".to_string()),
            src_width: 640,
            src_height: 360,
            out_width: 640,
            out_height: 360,
            fps: 30.0,
            trim_in: 0.0,
            trim_out: 7.0,
            cuts: vec![CutRange {
                id: "c1".to_string(),
                start: 3.5,
                end: 4.5,
                transition: "hard".to_string(),
                transition_ms: 0,
            }],
            base_transform: BaseTransform {
                scale_x: 1.0,
                scale_y: 1.0,
                offset_x: 0.0,
                offset_y: 0.0,
            },
            overlays: vec![VideoOverlayConfig {
                id: "hud-timed".to_string(),
                name: "White Corner Zoom".to_string(),
                enabled: true,
                source_crop: NormRect {
                    x: 0.0,
                    y: 0.0,
                    w: 0.25,
                    h: 0.25,
                },
                dest: DestRect {
                    x: 0.75,
                    y: 0.75,
                    w: 0.25,
                    h: 0.25,
                    rotation_deg: 0.0,
                },
                border_width: 0.0,
                border_color: "#ffffff".to_string(),
                border_radius: 0.0,
                opacity: 1.0,
                lock_aspect: true,
                shape: "rect".to_string(),
                shape_rotation_deg: 0.0,
                feather: 0.0,
                start_time: Some(2.0),
                end_time: Some(3.2),
            }],
            text_layer_png_base64: None,
            timed_overlays: vec![
                crate::types::TimedOverlayLayer {
                    id: "gif1".to_string(),
                    kind: "gif".to_string(),
                    data_base64: gif_b64,
                    start_time: Some(2.0),
                    end_time: Some(3.2),
                    loop_animation: true,
                    x_px: 320.0,
                    y_px: 180.0,
                    width_px: 192.0,
                    height_px: 192.0,
                    rotation_deg: 15.0,
                    opacity: 1.0,
                },
                crate::types::TimedOverlayLayer {
                    id: "png1".to_string(),
                    kind: "png".to_string(),
                    data_base64: png_b64,
                    start_time: Some(5.0),
                    end_time: Some(6.5),
                    loop_animation: true,
                    x_px: 0.0,
                    y_px: 0.0,
                    width_px: 640.0,
                    height_px: 360.0,
                    rotation_deg: 0.0,
                    opacity: 1.0,
                },
            ],
            audio_tracks: vec![AudioTrackMix {
                index: 0,
                enabled: true,
                gain: 1.0,
            }],
            master_gain: 1.0,
            mixdown_audio: true,
            allow_fast_copy: false,
            quality_crf: 20,
        };

        let result = run_export(req, encoder, state, |_| {})
            .await
            .expect("Timed overlay + animated GIF export should succeed");
        let out_path = PathBuf::from(&result.output_path);
        assert!(out_path.is_file());

        let probed = probe_media(&out_path, "timed_out", 0).expect("ffprobe timed output");
        assert!(
            (probed.duration - 6.0).abs() <= 0.3,
            "Expected ~6.0s duration after 1s cut, got {}",
            probed.duration
        );
        assert_full_decode_clean(&ffmpeg, &out_path);
        #[cfg(target_os = "windows")]
        assert_windows_mf_playback_seamless(&out_path, 640, 360, 150);

        let luma_0_5 = probe_frame_luma_yavg(&ffmpeg, &out_path, 0.5);
        let luma_2_6 = probe_frame_luma_yavg(&ffmpeg, &out_path, 2.6);
        let luma_4_7 = probe_frame_luma_yavg(&ffmpeg, &out_path, 4.7);
        let luma_5_8 = probe_frame_luma_yavg(&ffmpeg, &out_path, 5.8);

        assert!(
            luma_0_5 < 45.0,
            "Expected dark frame before timed overlays at t=0.5s, got YAVG={luma_0_5:.2}"
        );
        assert!(
            luma_2_6 > luma_0_5 + 20.0,
            "Expected timed HUD + animated GIF to brighten frame at t=2.6s (0.5s={luma_0_5:.2}, 2.6s={luma_2_6:.2})"
        );
        assert!(
            luma_4_7 > 200.0,
            "Expected white timed PNG mapped across cut at t=4.7s, got YAVG={luma_4_7:.2}"
        );
        assert!(
            luma_5_8 < 45.0,
            "Expected dark frame after timed PNG hidden at t=5.8s, got YAVG={luma_5_8:.2}"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
