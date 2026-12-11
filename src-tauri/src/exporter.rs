use crate::ffmpeg::{configure_tokio_command, resolve_binary};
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

pub fn build_output_path(source_path: &Path, output_dir: Option<&Path>) -> PathBuf {
    build_output_path_with_date(
        source_path,
        output_dir,
        &Local::now().format("%Y-%m-%d").to_string(),
    )
}

pub fn build_output_path_with_date(
    source_path: &Path,
    output_dir: Option<&Path>,
    date_str: &str,
) -> PathBuf {
    let dir = output_dir
        .filter(|d| d.is_dir())
        .or_else(|| source_path.parent())
        .unwrap_or_else(|| Path::new("."));

    let orig_stem = source_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("clip");

    let base_name = format!("ZIPCLIP_{date_str}_{orig_stem}");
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

fn even_dim(v: f64, min_val: u32) -> u32 {
    let r = (v.round() as i64).max(min_val as i64) as u32;
    if r % 2 == 0 {
        r
    } else {
        r + 1
    }
}

fn is_fast_copy_eligible(req: &ExportRequest, segments: &[KeptSegment]) -> bool {
    if !req.allow_fast_copy || segments.len() != 1 {
        return false;
    }
    if req.out_width != req.src_width || req.out_height != req.src_height {
        return false;
    }
    let bt = &req.base_transform;
    if (bt.scale_x - 1.0).abs() > 0.002
        || (bt.scale_y - 1.0).abs() > 0.002
        || bt.offset_x.abs() > 0.002
        || bt.offset_y.abs() > 0.002
    {
        return false;
    }
    if req.overlays.iter().any(|o| o.enabled) {
        return false;
    }
    if req
        .text_layer_png_base64
        .as_ref()
        .is_some_and(|s| !s.is_empty())
    {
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

    let mut buf = Vec::with_capacity(total_frames * COLS * ROWS);
    for f in 0..total_frames {
        let p = (f as f64) / ((total_frames - 1).max(1) as f64);
        for &th in &thresholds {
            let val: u8 = if p >= th * 0.85 + 0.05 { 255 } else { 0 };
            buf.push(val);
        }
    }

    std::fs::write(path, &buf).map_err(|e| format!("Failed to write checkerboard matte: {e}"))
}

fn build_overlay_chain(
    input_label: &str,
    out_label: &str,
    ov: &VideoOverlayConfig,
    src_w: u32,
    src_h: u32,
    out_w: u32,
    out_h: u32,
) -> (String, i32, i32) {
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

    let mut filters = vec![
        format!("crop=w={cw}:h={ch}:x={cx}:y={cy}"),
        format!("scale={dw}:{dh}:flags=lanczos"),
    ];

    let bw = (ov.border_width.round() as i32).clamp(0, 24);
    if bw > 0 {
        let color = hex_to_ffmpeg_color(&ov.border_color);
        filters.push(format!(
            "pad=iw+{p}:ih+{p}:{bw}:{bw}:color={color}",
            p = bw * 2
        ));
    }

    let needs_alpha = ov.opacity < 0.999 || ov.dest.rotation_deg.abs() > 0.05;
    if needs_alpha {
        filters.push("format=rgba".to_string());
    }
    if ov.opacity < 0.999 {
        let a = ov.opacity.clamp(0.0, 1.0);
        filters.push(format!("colorchannelmixer=aa={a:.3}"));
    }
    if ov.dest.rotation_deg.abs() > 0.05 {
        let rad = ov.dest.rotation_deg.to_radians();
        filters.push(format!(
            "rotate={rad:.6}:c=none:ow='rotw({rad:.6})':oh='roth({rad:.6})'"
        ));
    }

    let center_x = (ov.dest.x * out_w as f64).round() as i32;
    let center_y = (ov.dest.y * out_h as f64).round() as i32;

    (
        format!("[{input_label}]{}[{out_label}]", filters.join(",")),
        center_x,
        center_y,
    )
}

fn append_encoder_args(cmd: &mut Command, enc: &EncoderInfo, cq: u8) {
    let cq_str = cq.to_string();
    cmd.args(["-c:v", &enc.encoder]);
    match enc.encoder.as_str() {
        "h264_nvenc" => {
            cmd.args([
                "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", &cq_str, "-b:v", "0",
                "-pix_fmt", "yuv420p",
            ]);
        }
        "h264_amf" => {
            cmd.args([
                "-quality", "balanced", "-rc", "cqp", "-qp_i", &cq_str, "-qp_p", &cq_str,
                "-pix_fmt", "yuv420p",
            ]);
        }
        "h264_qsv" => {
            cmd.args([
                "-preset",
                "medium",
                "-global_quality",
                &cq_str,
                "-pix_fmt",
                "yuv420p",
            ]);
        }
        _ => {
            cmd.args(["-preset", "fast", "-crf", &cq_str, "-pix_fmt", "yuv420p"]);
        }
    }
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
    let output_path = build_output_path(&source_path, out_dir_opt.as_deref());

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

    let mut cmd = Command::new(&ffmpeg);
    configure_tokio_command(&mut cmd);
    cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);

    let mut used_encoder_name = String::from("stream-copy");

    if fast_copy {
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
            "-c",
            "copy",
            "-movflags",
            "+faststart",
        ]);
    } else {
        used_encoder_name = encoder.encoder.clone();
        let out_w = even_dim(req.out_width as f64, 16);
        let out_h = even_dim(req.out_height as f64, 16);
        let fps = req.fps.clamp(15.0, 240.0);

        // Input 0..K-1: video/audio segments via fast input seeking
        for seg in &segments {
            cmd.args([
                "-ss",
                &format!("{:.6}", seg.start),
                "-t",
                &format!("{:.6}", seg.duration),
                "-i",
            ]);
            cmd.arg(&source_path);
        }

        // Optional text overlay PNG input
        let mut next_input_idx = segments.len();
        let text_input_idx: Option<usize> = if let Some(b64) = &req.text_layer_png_base64 {
            let trimmed = b64
                .split_once(',')
                .map(|(_, rhs)| rhs)
                .unwrap_or(b64.as_str());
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

        // Optional checkerboard matte inputs for each checkerboard transition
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

        // Build filtergraph script
        let mut fc: Vec<String> = Vec::new();
        let enabled_overlays: Vec<&VideoOverlayConfig> =
            req.overlays.iter().filter(|o| o.enabled).collect();

        let bw = even_dim((req.base_transform.scale_x * out_w as f64).abs(), 2) as i32;
        let bh = even_dim((req.base_transform.scale_y * out_h as f64).abs(), 2) as i32;
        let bx = (((out_w as f64 - bw as f64) * 0.5)
            + req.base_transform.offset_x * out_w as f64)
            .round() as i32;
        let by = (((out_h as f64 - bh as f64) * 0.5)
            + req.base_transform.offset_y * out_h as f64)
            .round() as i32;
        let is_exact_base = bx == 0 && by == 0 && bw == out_w as i32 && bh == out_h as i32;

        // Per-segment video compositing
        for (i, seg) in segments.iter().enumerate() {
            let base_src = if enabled_overlays.is_empty() {
                format!("{i}:v")
            } else {
                let count = 1 + enabled_overlays.len();
                let mut labels = vec![format!("s{i}_base_in")];
                for oi in 0..enabled_overlays.len() {
                    labels.push(format!("s{i}_ov_in_{oi}"));
                }
                let split_targets: String = labels.iter().map(|l| format!("[{l}]")).collect();
                fc.push(format!("[{i}:v]split={count}{split_targets}"));
                format!("s{i}_base_in")
            };

            let mut cur_canvas = format!("s{i}_canvas0");
            if is_exact_base {
                fc.push(format!(
                    "[{base_src}]scale={out_w}:{out_h}:flags=bicubic,setsar=1,fps={fps:.3},setpts=PTS-STARTPTS,format=yuv420p[{cur_canvas}]"
                ));
            } else {
                let bg = format!("s{i}_bg");
                let fg = format!("s{i}_fg");
                fc.push(format!(
                    "color=c=black:s={out_w}x{out_h}:r={fps:.3}:d={:.6}[{bg}]",
                    seg.duration
                ));
                fc.push(format!(
                    "[{base_src}]scale={bw}:{bh}:flags=bicubic,setsar=1,fps={fps:.3},setpts=PTS-STARTPTS[{fg}]"
                ));
                fc.push(format!(
                    "[{bg}][{fg}]overlay=x={bx}:y={by}:shortest=1,format=yuv420p[{cur_canvas}]"
                ));
            }

            for (oi, ov) in enabled_overlays.iter().enumerate() {
                let in_lbl = format!("s{i}_ov_in_{oi}");
                let ov_lbl = format!("s{i}_ov_{oi}");
                let (chain, cx, cy) = build_overlay_chain(
                    &in_lbl,
                    &ov_lbl,
                    ov,
                    req.src_width,
                    req.src_height,
                    out_w,
                    out_h,
                );
                fc.push(chain);
                let next_canvas = format!("s{i}_canvas{}", oi + 1);
                fc.push(format!(
                    "[{cur_canvas}][{ov_lbl}]overlay=x='{cx}-w/2':y='{cy}-h/2':format=auto,format=yuv420p[{next_canvas}]"
                ));
                cur_canvas = next_canvas;
            }

            // Rename final segment output to segv_{i} with uniform AVTB timebase
            fc.push(format!(
                "[{cur_canvas}]setpts=PTS-STARTPTS,settb=AVTB,format=yuv420p[segv_{i}]"
            ));
        }

        // Join video segments with transitions
        let mut acc_label = String::from("segv_0");
        let mut acc_dur = segments[0].duration;

        for i in 0..segments.len().saturating_sub(1) {
            let next_lbl = format!("segv_{}", i + 1);
            let next_dur = segments[i + 1].duration;
            let tr = segments[i].transition_after.as_str();
            let d = segments[i].transition_after_sec;
            let out_acc = format!("acc_v_{i}");

            if tr == "hard" || d <= 0.0 {
                fc.push(format!("[{acc_label}][{next_lbl}]concat=n=2:v=1:a=0,settb=AVTB[{out_acc}]"));
                acc_dur += next_dur;
            } else if tr == "checkerboard" {
                let matte_idx = checker_inputs[i].ok_or("Missing checkerboard matte input")?;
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
                    "[{a2}]trim=start={a_body_end:.6}:end={acc_dur:.6},setpts=PTS-STARTPTS,settb=AVTB[{a_tail}]"
                ));
                fc.push(format!(
                    "[{b1}]trim=start=0:end={d:.6},setpts=PTS-STARTPTS,settb=AVTB[{b_head}]"
                ));
                fc.push(format!(
                    "[{b2}]trim=start={d:.6}:end={next_dur:.6},setpts=PTS-STARTPTS,settb=AVTB[{b_tail}]"
                ));
                fc.push(format!(
                    "[{matte_idx}:v]scale={out_w}:{out_h}:flags=neighbor,format=gray,setpts=PTS-STARTPTS,settb=AVTB[{mask}]"
                ));
                fc.push(format!(
                    "[{a_tail}][{b_head}][{mask}]maskedmerge,settb=AVTB,format=yuv420p[{tr_out}]"
                ));
                fc.push(format!(
                    "[{a_body}][{tr_out}][{b_tail}]concat=n=3:v=1:a=0,settb=AVTB[{out_acc}]"
                ));
                acc_dur += next_dur - d;
            } else if tr == "glitch" {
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
                    "[{a2}]trim=start={a_body_end:.6}:end={acc_dur:.6},setpts=PTS-STARTPTS,format=rgba,rgbashift=rh=-12:bh=12,format=yuv420p,settb=AVTB[{a_tail}]"
                ));
                fc.push(format!(
                    "[{b1}]trim=start=0:end={d:.6},setpts=PTS-STARTPTS,format=rgba,rgbashift=rh=12:bh=-12,format=yuv420p,settb=AVTB[{b_head}]"
                ));
                fc.push(format!(
                    "[{b2}]trim=start={d:.6}:end={next_dur:.6},setpts=PTS-STARTPTS,settb=AVTB[{b_tail}]"
                ));
                fc.push(format!(
                    "[{a_tail}][{b_head}]xfade=transition=hlslice:duration={d:.6}:offset=0,settb=AVTB,format=yuv420p[{tr_out}]"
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
                fc.push(format!(
                    "[{acc_label}][{next_lbl}]xfade=transition={xfade_name}:duration={d:.6}:offset={offset:.6},settb=AVTB,format=yuv420p[{out_acc}]"
                ));
                acc_dur += next_dur - d;
            }
            acc_label = out_acc;
        }

        let final_v_label = if let Some(t_idx) = text_input_idx {
            fc.push(format!(
                "[{acc_label}][{t_idx}:v]overlay=0:0:format=auto,format=yuv420p[vout]"
            ));
            "vout".to_string()
        } else {
            acc_label
        };

        // Audio filtergraph
        let enabled_tracks: Vec<_> = req.audio_tracks.iter().filter(|t| t.enabled).collect();
        let mut mapped_audio_labels: Vec<String> = Vec::new();

        if !enabled_tracks.is_empty() {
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
                // Separate tracks mode (preserve multi-track output)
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
        }

        let script_path = work_dir.join("filter_complex.txt");
        let script_text = fc.join(";\n");
        std::fs::write(&script_path, &script_text)
            .map_err(|e| format!("Failed to write filter_complex_script: {e}"))?;

        cmd.arg("-/filter_complex").arg(&script_path);
        cmd.arg("-map").arg(format!("[{final_v_label}]"));
        for a_lbl in &mapped_audio_labels {
            cmd.arg("-map").arg(format!("[{a_lbl}]"));
        }

        append_encoder_args(&mut cmd, &encoder, req.quality_crf);
        if !mapped_audio_labels.is_empty() {
            cmd.args(["-c:a", "aac", "-b:a", "192k"]);
        }
        cmd.args(["-movflags", "+faststart"]);
    }

    cmd.args(["-progress", "pipe:1", "-nostats"]);
    cmd.arg(&output_path);
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg export: {e}"))?;

    if let Some(pid) = child.id() {
        let mut pid_guard = state.export_child_pid.lock().await;
        *pid_guard = Some(pid);
    }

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
        let mut cur_speed = String::from("0x");
        let mut cur_time_sec = 0.0f64;

        while let Ok(Some(line)) = lines.next_line().await {
            if state.export_cancel.load(Ordering::SeqCst) {
                let _ = child.kill().await;
                break;
            }
            if let Some((k, v)) = line.split_once('=') {
                match k.trim() {
                    "fps" => cur_fps = v.trim().parse().unwrap_or(cur_fps),
                    "speed" => cur_speed = v.trim().to_string(),
                    "out_time_us" => {
                        if let Ok(us) = v.trim().parse::<f64>() {
                            cur_time_sec = us / 1_000_000.0;
                        }
                    }
                    "progress" => {
                        let elapsed = started.elapsed().as_secs_f64();
                        let pct = ((cur_time_sec / expected_total_sec) * 100.0).clamp(0.0, 99.5);
                        let eta = if pct > 1.0 {
                            elapsed * (100.0 - pct) / pct
                        } else {
                            0.0
                        };
                        on_progress(ExportProgress {
                            percent: if v.trim() == "end" { 100.0 } else { pct },
                            fps: cur_fps,
                            speed: cur_speed.clone(),
                            elapsed_sec: elapsed,
                            eta_sec: eta,
                            status: if v.trim() == "end" {
                                "finalizing".to_string()
                            } else {
                                "rendering".to_string()
                            },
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
    {
        let mut pid_guard = state.export_child_pid.lock().await;
        *pid_guard = None;
    }

    let stderr_text = stderr_handle.await.unwrap_or_default();
    let _ = tokio::fs::remove_dir_all(&work_dir).await;

    if state.export_cancel.load(Ordering::SeqCst) {
        let _ = tokio::fs::remove_file(&output_path).await;
        return Err("Export cancelled".to_string());
    }

    if !status.success() {
        let _ = tokio::fs::remove_file(&output_path).await;
        return Err(format!("FFmpeg export failed: {stderr_text}"));
    }

    let file_size = tokio::fs::metadata(&output_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    Ok(ExportResult {
        output_path: output_path.to_string_lossy().to_string(),
        elapsed_sec: started.elapsed().as_secs_f64(),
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

        let first = build_output_path_with_date(&src, None, "2026-12-11");
        assert_eq!(
            first.file_name().unwrap().to_string_lossy(),
            "ZIPCLIP_2026-12-11_deadlock_clutch.mp4"
        );
        std::fs::write(&first, b"existing").unwrap();

        let second = build_output_path_with_date(&src, None, "2026-12-11");
        assert_eq!(
            second.file_name().unwrap().to_string_lossy(),
            "ZIPCLIP_2026-12-11_deadlock_clutch_2.mp4"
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
        });

        // Tiny valid 1x1 transparent PNG
        let tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

        let req = ExportRequest {
            source_path: src_mp4.to_string_lossy().to_string(),
            output_dir: Some(tmp.to_string_lossy().to_string()),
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
            }],
            text_layer_png_base64: Some(tiny_png_b64.to_string()),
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

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
