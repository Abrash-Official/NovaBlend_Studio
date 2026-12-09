use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use tauri::AppHandle;

fn default_volume() -> f64 {
    1.0
}
fn default_blend() -> String {
    "normal".into()
}

fn default_mask_shape() -> String {
    "box".into()
}

fn default_voice_effect() -> String {
    "none".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Keyframe {
    pub time: f64,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipEffects {
    pub brightness: f64,
    pub contrast: f64,
    pub saturation: f64,
    #[serde(default)]
    pub sharpness: f64,
    #[serde(default)]
    pub temperature: f64,
    #[serde(default)]
    pub tint: f64,
    #[serde(default)]
    pub vignette_amount: f64,
    #[serde(default)]
    pub soft_blur: f64,
    #[serde(default)]
    pub pos_x: f64,
    #[serde(default)]
    pub pos_y: f64,
    #[serde(default = "default_volume")]
    pub volume: f64,
    #[serde(default)]
    pub audio_fade_in: f64,
    #[serde(default)]
    pub audio_fade_out: f64,
    #[serde(default)]
    pub audio_enhance: bool,
    #[serde(default = "default_voice_effect")]
    pub voice_effect: String,
    #[serde(default = "default_blend")]
    pub blend_mode: String,
    pub scale: f64,
    pub rotation: f64,
    pub opacity: f64,
    pub mirror_h: bool,
    pub mirror_v: bool,
    pub reverse: bool,
    pub speed: f64,
    pub crop_x: f64,
    pub crop_y: f64,
    pub crop_w: f64,
    pub crop_h: f64,
    pub mask_enabled: bool,
    pub mask_feather: f64,
    #[serde(default = "default_mask_shape")]
    pub mask_shape: String,
    pub motion_blur: f64,
    pub effect: String,
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    pub pip_x: f64,
    pub pip_y: f64,
    pub scale_keyframes: Vec<Keyframe>,
    pub opacity_keyframes: Vec<Keyframe>,
    /// Adjust tab: baked colour grade as .cube text (point operations).
    #[serde(default)]
    pub grade_cube: Option<String>,
    /// Adjust tab spatial parameters (see src/lib/colorGrade.ts spatialParams).
    #[serde(default)]
    pub grade_sharpen: f64,
    #[serde(default)]
    pub grade_clarity: f64,
    #[serde(default)]
    pub grade_grain: f64,
    #[serde(default)]
    pub grade_vignette: f64,
    /// geq alpha expression limiting the grade to a masked area.
    #[serde(default)]
    pub grade_mask_expr: Option<String>,
    /// Adjustment layers that cover only part of the clip: each segment's grade
    /// is enabled for its time window (seconds from clip start, output time).
    /// When non-empty the single grade_* fields above are ignored.
    #[serde(default)]
    pub grade_segments: Vec<GradeSegment>,
    /// Animation tab (In / Out / Combo), pre-built by the frontend as FFmpeg
    /// expressions in clip-local seconds `T`.
    #[serde(default)]
    pub anim: Option<ClipAnimExport>,
    /// Filter/effect look as an FFmpeg chain built by the frontend from the
    /// same operations the preview renders (keeps export == preview).
    #[serde(default)]
    pub look_chain: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ClipAnimExport {
    /// Offset as a fraction of the canvas width / height.
    pub x: Option<String>,
    pub y: Option<String>,
    /// Scale multipliers per axis.
    pub sx: Option<String>,
    pub sy: Option<String>,
    /// Rotation in degrees, clockwise.
    pub r: Option<String>,
    /// Opacity multiplier 0..1 and brightness multiplier.
    pub a: Option<String>,
    pub b: Option<String>,
    /// Clip-local [start, end] seconds where anything moves.
    pub ranges: Vec<[f64; 2]>,
}

/// Make an expression safe to put inside '...' in a filtergraph.
fn anim_expr_ok(e: &str) -> bool {
    !e.is_empty()
        && e.chars().all(|c| c.is_ascii_alphanumeric() || "+-*/()., _".contains(c))
}

/// Animate one clip layer (already contain-fit/scaled, rgba, PTS from 0).
/// The layer is placed on a transparent canvas 2 px larger than the output on
/// every side (so edges never smear), moved/scaled/rotated with `perspective`
/// and faded/brightened with `geq` only while the animation runs. The result
/// is meant to be overlaid at (-2, -2). Returns false if nothing was added.
#[allow(clippy::too_many_arguments)]
fn push_anim_layer(
    parts: &mut Vec<String>,
    anim: &ClipAnimExport,
    input: &str,
    output: &str,
    tag: &str,
    w: u32,
    h: u32,
    fps: f64,
    pos_x: f64,
    pos_y: f64,
    dur: f64,
) -> bool {
    let all = [&anim.x, &anim.y, &anim.sx, &anim.sy, &anim.r, &anim.a, &anim.b];
    if all.iter().all(|e| e.is_none()) || anim.ranges.is_empty() {
        return false;
    }
    if all.iter().any(|e| e.as_deref().is_some_and(|s| !anim_expr_ok(s))) {
        return false;
    }
    let enable = anim
        .ranges
        .iter()
        .map(|[a, b]| format!("between(t,{:.4},{:.4})", a - 0.001, b + 0.001))
        .collect::<Vec<_>>()
        .join("+");
    let lw = w + 4;
    let lh = h + 4;
    // Place on an output-sized transparent canvas, then add a 2 px transparent
    // ring: perspective repeats edge pixels, and the ring keeps those clear
    // even when the clip runs past the frame edge.
    parts.push(format!(
        "color=c=black@0.0:s={w}x{h}:r={fps}:d={dur:.4},format=rgba[{tag}cv]"
    ));
    parts.push(format!(
        "[{tag}cv][{input}]overlay=x='(W-w)/2+{w}*{pos_x}':y='(H-h)/2+{h}*{pos_y}':format=rgb:shortest=1,format=rgba,pad={lw}:{lh}:2:2:color=black@0.0[{tag}pl]"
    ));
    let mut chain: Vec<String> = Vec::new();
    let moves = [&anim.x, &anim.y, &anim.sx, &anim.sy, &anim.r]
        .iter()
        .any(|e| e.is_some());
    if moves {
        // perspective has no time variable: frame index / fps (the canvas
        // above fixes the frame rate, so this is exact).
        let tt = format!("(in/{fps})");
        let sub = |e: &Option<String>, d: &str| {
            e.as_deref().unwrap_or(d).replace('T', &tt)
        };
        let ox = format!("{w}*({})", sub(&anim.x, "0"));
        let oy = format!("{h}*({})", sub(&anim.y, "0"));
        let sx = sub(&anim.sx, "1");
        let sy = sub(&anim.sy, "1");
        let rad = format!("(({})*PI/180)", sub(&anim.r, "0"));
        let cx = lw as f64 / 2.0 + w as f64 * pos_x;
        let cy = lh as f64 / 2.0 + h as f64 * pos_y;
        let mut corners = Vec::new();
        for (i, (px, py)) in [(0.0, 0.0), (lw as f64, 0.0), (0.0, lh as f64), (lw as f64, lh as f64)]
            .iter()
            .enumerate()
        {
            let dx = px - cx;
            let dy = py - cy;
            corners.push(format!(
                "x{i}='{cx:.3}+{ox}+cos({rad})*({sx})*({dx:.3})-sin({rad})*({sy})*({dy:.3})':y{i}='{cy:.3}+{oy}+sin({rad})*({sx})*({dx:.3})+cos({rad})*({sy})*({dy:.3})'"
            ));
        }
        chain.push(format!(
            "perspective={}:sense=destination:eval=frame:enable='{enable}'",
            corners.join(":")
        ));
    }
    if anim.a.is_some() || anim.b.is_some() {
        let a = anim.a.as_deref().unwrap_or("1");
        let b = anim.b.as_deref().unwrap_or("1");
        let ch = |c: &str| {
            if anim.b.is_some() {
                format!("min(255,{c}(X,Y)*({b}))")
            } else {
                format!("{c}(X,Y)")
            }
        };
        chain.push(format!(
            "geq=r='{}':g='{}':b='{}':a='alpha(X,Y)*({a})':enable='{enable}'",
            ch("r"),
            ch("g"),
            ch("b")
        ));
    }
    if chain.is_empty() {
        chain.push("null".into());
    }
    parts.push(format!("[{tag}pl]{}[{output}]", chain.join(",")));
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GradeSegment {
    pub start: f64,
    pub end: f64,
    pub grade_cube: Option<String>,
    pub grade_sharpen: f64,
    pub grade_clarity: f64,
    pub grade_grain: f64,
    pub grade_vignette: f64,
    pub grade_mask_expr: Option<String>,
}

impl Default for ClipEffects {
    fn default() -> Self {
        Self {
            brightness: 0.0,
            contrast: 1.0,
            saturation: 1.0,
            sharpness: 0.0,
            temperature: 0.0,
            tint: 0.0,
            vignette_amount: 0.0,
            soft_blur: 0.0,
            pos_x: 0.0,
            pos_y: 0.0,
            volume: 1.0,
            audio_fade_in: 0.0,
            audio_fade_out: 0.0,
            audio_enhance: false,
            voice_effect: "none".into(),
            blend_mode: "normal".into(),
            scale: 1.0,
            rotation: 0.0,
            opacity: 1.0,
            mirror_h: false,
            mirror_v: false,
            reverse: false,
            speed: 1.0,
            crop_x: 0.0,
            crop_y: 0.0,
            crop_w: 1.0,
            crop_h: 1.0,
            mask_enabled: false,
            mask_feather: 0.0,
            mask_shape: "box".into(),
            motion_blur: 0.0,
            effect: "none".into(),
            fade_in: 0.0,
            fade_out: 0.0,
            pip_x: 0.05,
            pip_y: 0.05,
            scale_keyframes: vec![],
            opacity_keyframes: vec![],
            grade_cube: None,
            grade_sharpen: 0.0,
            grade_clarity: 0.0,
            grade_grain: 0.0,
            grade_vignette: 0.0,
            grade_mask_expr: None,
            grade_segments: Vec::new(),
            anim: None,
            look_chain: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextStyle {
    #[serde(default = "default_text_content")]
    pub content: String,
    #[serde(default = "default_font_family")]
    pub font_family: String,
    #[serde(default = "default_font_size")]
    pub font_size: f64,
    #[serde(default = "default_white")]
    pub color: String,
    #[serde(default = "default_black")]
    pub stroke_color: String,
    #[serde(default)]
    pub stroke_width: f64,
    #[serde(default = "default_shadow_color")]
    pub shadow_color: String,
    #[serde(default = "default_shadow_blur")]
    pub shadow_blur: f64,
    #[serde(default = "default_shadow_x")]
    pub shadow_offset_x: f64,
    #[serde(default = "default_shadow_y")]
    pub shadow_offset_y: f64,
    #[serde(default = "default_black")]
    pub background_color: String,
    #[serde(default)]
    pub background_opacity: f64,
    #[serde(default = "default_half")]
    pub x: f64,
    #[serde(default = "default_half")]
    pub y: f64,
    #[serde(default)]
    pub rotation: f64,
    #[serde(default = "default_align")]
    pub align: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub letter_spacing: f64,
    #[serde(default = "default_line_height")]
    pub line_height: f64,
    #[serde(default = "default_one")]
    pub opacity: f64,
}

fn default_text_content() -> String {
    "Text".into()
}
fn default_font_family() -> String {
    "Segoe UI".into()
}
fn default_font_size() -> f64 {
    72.0
}
fn default_white() -> String {
    "#ffffff".into()
}
fn default_black() -> String {
    "#000000".into()
}
fn default_shadow_color() -> String {
    "rgba(0,0,0,0.65)".into()
}
fn default_shadow_blur() -> f64 {
    10.0
}
fn default_shadow_x() -> f64 {
    2.0
}
fn default_shadow_y() -> f64 {
    3.0
}
fn default_half() -> f64 {
    0.5
}
fn default_align() -> String {
    "center".into()
}
fn default_line_height() -> f64 {
    1.25
}
fn default_one() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineClip {
    pub id: String,
    pub media_path: String,
    pub track_index: usize,
    pub track_kind: String,
    #[serde(default)]
    pub has_audio: bool,
    pub start: f64,
    pub duration: f64,
    pub in_point: f64,
    pub out_point: f64,
    pub effects: ClipEffects,
    #[serde(default)]
    pub text: Option<TextStyle>,
    #[serde(default)]
    pub is_still: bool,
    #[serde(default)]
    pub still_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeResult {
    pub video_path: String,
    pub still_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub clips: Vec<TimelineClip>,
    pub output_path: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub background_blur: bool,
    pub audio_extract_only: bool,
    /// Internal (piece-wise export): render picture only, no audio.
    #[serde(default)]
    pub video_only: bool,
    /// Internal: exact output length (a piece may end in an empty gap).
    #[serde(default)]
    pub duration_override: Option<f64>,
    /// Internal: the one clip that gets the blurred background plate.
    #[serde(default)]
    pub blur_plate_clip: Option<String>,
    /// Internal: skip the NVENC try once it is known to fail.
    #[serde(default)]
    pub force_cpu: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbe {
    pub path: String,
    pub duration: f64,
    /// Upright display width (swap applied when rotation is ±90/270).
    pub width: u32,
    /// Upright display height.
    pub height: u32,
    #[serde(default)]
    pub coded_width: u32,
    #[serde(default)]
    pub coded_height: u32,
    /// Display-matrix / rotate tag degrees: 0, 90, -90, 180, 270.
    #[serde(default)]
    pub rotation: i32,
    pub has_video: bool,
    pub has_audio: bool,
    pub codec: String,
    pub fps: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyReadyEvent {
    pub source_path: String,
    pub preview_path: String,
    pub stage: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegResult {
    pub success: bool,
    pub message: String,
    pub output_path: Option<String>,
}

fn resolve_ffmpeg_path(app: &AppHandle) -> Result<PathBuf, String> {
    // 1) Resource / sidecar locations used by Tauri bundling
    if let Ok(dir) = app.path_resolver_resource_dir() {
        let candidates = [
            dir.join("ffmpeg.exe"),
            dir.join("ffmpeg-x86_64-pc-windows-msvc.exe"),
            dir.join("binaries").join("ffmpeg-x86_64-pc-windows-msvc.exe"),
        ];
        for c in candidates {
            if c.exists() {
                return Ok(c);
            }
        }
    }

    // 2) Next to the running executable (dev + release)
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let candidates = [
                parent.join("ffmpeg.exe"),
                parent.join("ffmpeg-x86_64-pc-windows-msvc.exe"),
            ];
            for c in candidates {
                if c.exists() {
                    return Ok(c);
                }
            }
        }
    }

    // 3) Dev-time binaries folder relative to CARGO_MANIFEST_DIR
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join("ffmpeg-x86_64-pc-windows-msvc.exe");
    if dev.exists() {
        return Ok(dev);
    }

    Err("Bundled ffmpeg.exe not found. Ensure externalBin sidecar is present.".into())
}

trait PathResolverExt {
    fn path_resolver_resource_dir(&self) -> Result<PathBuf, String>;
}

impl PathResolverExt for AppHandle {
    fn path_resolver_resource_dir(&self) -> Result<PathBuf, String> {
        use tauri::Manager;
        self.path()
            .resource_dir()
            .map_err(|e| format!("resource_dir: {e}"))
    }
}

pub fn probe_media(app: &AppHandle, path: &str) -> Result<MediaProbe, String> {
    let ffmpeg = resolve_ffmpeg_path(app)?;
    let output = Command::new(&ffmpeg)
        .args(["-hide_banner", "-i", path])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Failed to run ffmpeg probe: {e}"))?;

    let stderr = String::from_utf8_lossy(&output.stderr);
    parse_probe(path, &stderr)
}

fn parse_rotation_line(line: &str) -> Option<i32> {
    let lower = line.to_ascii_lowercase();
    if lower.contains("rotation of") {
        let after = lower.split("rotation of").nth(1)?;
        let tok = after
            .split_whitespace()
            .next()?
            .trim_matches(|c: char| !c.is_ascii_digit() && c != '-' && c != '.');
        let v: f64 = tok.parse().ok()?;
        return Some(v.round() as i32);
    }
    if lower.contains("rotate") && (lower.contains(':') || lower.contains('=')) {
        // e.g. "rotate          : -90" or "TAG:rotate=-90"
        for part in lower.split([':', '=']) {
            let t = part.trim().trim_matches(|c: char| {
                !c.is_ascii_digit() && c != '-' && c != '.'
            });
            if t.is_empty() || t == "rotate" {
                continue;
            }
            if let Ok(v) = t.parse::<f64>() {
                if v.abs() <= 360.0 {
                    return Some(v.round() as i32);
                }
            }
        }
    }
    None
}

fn normalize_rotation(deg: i32) -> i32 {
    let mut r = deg % 360;
    if r > 180 {
        r -= 360;
    }
    if r < -180 {
        r += 360;
    }
    // Snap near-misses to cardinal angles
    for cand in [0, 90, -90, 180, -180, 270, -270] {
        if (r - cand).abs() <= 1 {
            return if cand == 270 {
                -90
            } else if cand == -270 {
                90
            } else if cand == -180 {
                180
            } else {
                cand
            };
        }
    }
    r
}

fn parse_probe(path: &str, stderr: &str) -> Result<MediaProbe, String> {
    let mut duration = 0.0_f64;
    let mut coded_width = 0_u32;
    let mut coded_height = 0_u32;
    let mut rotation = 0_i32;
    let mut has_video = false;
    let mut has_audio = false;
    let mut codec = String::from("unknown");
    let mut fps = 30.0_f64;

    for line in stderr.lines() {
        if line.contains("Duration:") {
            if let Some(seg) = line.split("Duration:").nth(1) {
                let time = seg.split(',').next().unwrap_or("").trim();
                duration = parse_timecode(time);
            }
        }
        if let Some(r) = parse_rotation_line(line) {
            rotation = normalize_rotation(r);
        }
        if line.contains("Video:") {
            has_video = true;
            if let Some(after) = line.split("Video:").nth(1) {
                codec = after
                    .split(',')
                    .next()
                    .unwrap_or("unknown")
                    .trim()
                    .to_string();
                for token in after.split(',') {
                    let t = token.trim();
                    if let Some((w, h)) = t.split_once('x') {
                        if let (Ok(ww), Ok(hh)) = (
                            w.split_whitespace().last().unwrap_or("").parse::<u32>(),
                            h.split_whitespace()
                                .next()
                                .unwrap_or("")
                                .parse::<u32>(),
                        ) {
                            if ww > 0 && hh > 0 {
                                coded_width = ww;
                                coded_height = hh;
                            }
                        }
                    }
                    if t.contains("fps") {
                        if let Some(f) = t.split_whitespace().next() {
                            if let Ok(v) = f.parse::<f64>() {
                                fps = v;
                            }
                        }
                    }
                }
            }
        }
        if line.contains("Audio:") {
            has_audio = true;
        }
    }

    if duration <= 0.0 && !has_video && !has_audio {
        return Err(format!("Could not probe media: {path}\n{stderr}"));
    }

    let swap = matches!(rotation.abs(), 90 | 270);
    let (width, height) = if swap {
        (coded_height, coded_width)
    } else {
        (coded_width, coded_height)
    };

    Ok(MediaProbe {
        path: path.to_string(),
        duration,
        width,
        height,
        coded_width,
        coded_height,
        rotation,
        has_video,
        has_audio,
        codec,
        fps,
    })
}

fn parse_timecode(tc: &str) -> f64 {
    let parts: Vec<&str> = tc.split(':').collect();
    if parts.len() != 3 {
        return 0.0;
    }
    let h: f64 = parts[0].parse().unwrap_or(0.0);
    let m: f64 = parts[1].parse().unwrap_or(0.0);
    let s: f64 = parts[2].parse().unwrap_or(0.0);
    h * 3600.0 + m * 60.0 + s
}

fn lerp_keyframes(keys: &[Keyframe], t: f64, fallback: f64) -> f64 {
    if keys.is_empty() {
        return fallback;
    }
    let mut sorted = keys.to_vec();
    sorted.sort_by(|a, b| a.time.partial_cmp(&b.time).unwrap_or(std::cmp::Ordering::Equal));
    if t <= sorted[0].time {
        return sorted[0].value;
    }
    if t >= sorted[sorted.len() - 1].time {
        return sorted[sorted.len() - 1].value;
    }
    for w in sorted.windows(2) {
        if t >= w[0].time && t <= w[1].time {
            let span = (w[1].time - w[0].time).max(1e-6);
            let u = (t - w[0].time) / span;
            return w[0].value + (w[1].value - w[0].value) * u;
        }
    }
    fallback
}

/// Scale keyframes that really change → (FFmpeg expression of clip time
/// `it`, smallest value). None when the scale is constant.
fn scale_kf_expr(keys: &[Keyframe]) -> Option<(String, f64)> {
    if keys.len() < 2 {
        return None;
    }
    let mut k = keys.to_vec();
    k.sort_by(|a, b| a.time.partial_cmp(&b.time).unwrap_or(std::cmp::Ordering::Equal));
    let vmin = k.iter().map(|x| x.value).fold(f64::INFINITY, f64::min).max(0.05);
    let vmax = k.iter().map(|x| x.value).fold(f64::NEG_INFINITY, f64::max);
    if vmax - vmin < 0.001 {
        return None;
    }
    let last = k[k.len() - 1].value.max(0.05);
    let mut expr = format!("{last}");
    for i in (0..k.len() - 1).rev() {
        let (a, b) = (&k[i], &k[i + 1]);
        let span = (b.time - a.time).max(1e-6);
        expr = format!(
            "if(lt(it\\,{bt})\\,{av}+({dv})*(it-{at})/{span}\\,{expr})",
            bt = b.time,
            av = a.value.max(0.05),
            dv = b.value.max(0.05) - a.value.max(0.05),
            at = a.time,
        );
    }
    expr = format!("if(lt(it\\,{t0})\\,{v0}\\,{expr})", t0 = k[0].time, v0 = k[0].value.max(0.05));
    Some((expr, vmin))
}

/// Animated zoom (scale keyframes): `src` is the clip already fitted and
/// scaled to its smallest keyframe value. It is placed on a transparent
/// canvas, then zoompan zooms that canvas around the clip's centre per frame
/// (a filter's output size can't change mid-stream, so scale can't animate).
#[allow(clippy::too_many_arguments)]
fn push_zoom_layer(
    parts: &mut Vec<String>,
    src: &str,
    out: &str,
    w: u32,
    h: u32,
    fps: f64,
    pos_x: f64,
    pos_y: f64,
    dur: f64,
    expr: &str,
    vmin: f64,
) {
    let cx = w as f64 * (0.5 + pos_x);
    let cy = h as f64 * (0.5 + pos_y);
    parts.push(format!(
        "color=c=black@0:s={w}x{h}:r={fps}:d={d:.4},format=rgba[{out}cv]",
        d = dur + 0.5
    ));
    parts.push(format!(
        "[{out}cv][{src}]overlay=x=(W-w)/2+W*{pos_x}:y=(H-h)/2+H*{pos_y}:format=auto:shortest=1,fps={fps},\
zoompan=z='max(1\\,({expr})/{vmin})':x='{cx}-{cx}/zoom':y='{cy}-{cy}/zoom':d=1:s={w}x{h}:fps={fps},format=rgba[{out}]"
    ));
}

static GRADE_LABEL_SEQ: AtomicU64 = AtomicU64::new(0);

/// Write a baked grade LUT to the temp dir (deduplicated by content hash) and
/// return the path escaped for use inside an FFmpeg filter argument.
fn write_grade_cube(cube: &str) -> Result<String, String> {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    cube.hash(&mut h);
    let dir = std::env::temp_dir().join("novablend-grade");
    std::fs::create_dir_all(&dir).map_err(|e| format!("grade dir: {e}"))?;
    let path = dir.join(format!("{:016x}.cube", h.finish()));
    if !path.exists() {
        let tmp = path.with_extension("cube.part");
        std::fs::write(&tmp, cube).map_err(|e| format!("write LUT: {e}"))?;
        std::fs::rename(&tmp, &path).map_err(|e| format!("rename LUT: {e}"))?;
    }
    let s = path.to_string_lossy().replace('\\', "/");
    if s.contains('\'') {
        return Err("LUT temp path contains a quote".into());
    }
    // C:/x → C\:/x (same escaping as drawtext fontfile), quoted for spaces.
    Ok(format!("'{}'", s.replace(':', "\\:")))
}

/// Adjust-tab grade, applied to the untouched source frame (before crop /
/// transforms) in the same order as the WebGL preview:
/// sharpen → clarity → 3D LUT → particles → vignette, optionally masked.
/// One grade as filters. `window` = (start, end) in the chain's time base
/// (seconds after trim, before speed/reverse); the grade is enabled only then.
fn grade_chain(
    cube: Option<&str>,
    sharpen: f64,
    clarity: f64,
    grain: f64,
    vignette: f64,
    mask_expr: Option<&str>,
    window: Option<(f64, f64)>,
) -> Vec<String> {
    let masked = mask_expr
        .filter(|e| !e.trim().is_empty() && !e.contains('\'') && !e.contains(':'));
    let win = window
        .map(|(a, b)| format!(":enable='between(t,{a:.4},{b:.4})'"))
        .unwrap_or_default();
    // Unmasked: every filter gets the enable window.
    // Masked: the graded branch always runs and only the overlay is windowed.
    let en = if masked.is_some() { String::new() } else { win.clone() };
    let mut g: Vec<String> = Vec::new();
    if sharpen > 0.005 {
        g.push(format!("unsharp=5:5:{:.4}:5:5:0{en}", sharpen.clamp(0.0, 5.0)));
    }
    if clarity > 0.005 {
        g.push(format!("unsharp=13:13:{:.4}:13:13:0{en}", clarity.clamp(0.0, 5.0)));
    }
    if let Some(cube) = cube.filter(|c| !c.trim().is_empty()) {
        match write_grade_cube(cube) {
            Ok(file) => g.push(format!("lut3d=file={file}:interp=tetrahedral{en}")),
            Err(e) => eprintln!("[grade] skipping LUT: {e}"),
        }
    }
    if grain > 0.05 {
        g.push(format!(
            "format=yuv444p,noise=c0s={}:c0f=t+u{en}",
            grain.clamp(0.0, 100.0).round() as i64
        ));
    }
    if vignette.abs() > 0.005 {
        let a = vignette.abs().min(std::f64::consts::FRAC_PI_2);
        if vignette > 0.0 {
            g.push(format!("vignette=angle={a:.5}{en}"));
        } else {
            // negate takes no other options: "negate=enable=..." not "negate:enable=..."
            let neg_en = en.replacen(':', "=", 1);
            g.push(format!("negate{neg_en},vignette=angle={a:.5}{en},negate{neg_en}"));
        }
    }
    if g.is_empty() {
        return g;
    }
    match masked {
        Some(expr) => {
            let n = GRADE_LABEL_SEQ.fetch_add(1, Ordering::Relaxed);
            vec![format!(
                "split=2[gro{n}][grs{n}];[grs{n}]{},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{expr}'[grm{n}];[gro{n}][grm{n}]overlay=format=rgb{win}",
                g.join(",")
            )]
        }
        None => g,
    }
}

fn grade_filters(fx: &ClipEffects, clip_duration: f64) -> Vec<String> {
    if fx.grade_segments.is_empty() {
        return grade_chain(
            fx.grade_cube.as_deref(),
            fx.grade_sharpen,
            fx.grade_clarity,
            fx.grade_grain,
            fx.grade_vignette,
            fx.grade_mask_expr.as_deref(),
            None,
        );
    }
    // Segment times are output seconds; the grade runs before speed/reverse,
    // so map them into the trimmed source's time base.
    let speed = fx.speed.clamp(0.1, 8.0);
    let mut out = Vec::new();
    for seg in &fx.grade_segments {
        let s = seg.start.max(0.0);
        let e = seg.end.min(clip_duration);
        if e - s < 0.0005 {
            continue;
        }
        let whole = s <= 0.0005 && e >= clip_duration - 0.0005;
        let window = if whole {
            None
        } else if fx.reverse {
            Some(((clip_duration - e).max(0.0) * speed, (clip_duration - s).max(0.0) * speed - 0.0001))
        } else {
            Some((s * speed, e * speed - 0.0001))
        };
        out.extend(grade_chain(
            seg.grade_cube.as_deref(),
            seg.grade_sharpen,
            seg.grade_clarity,
            seg.grade_grain,
            seg.grade_vignette,
            seg.grade_mask_expr.as_deref(),
            window,
        ));
    }
    out
}

fn effect_filters(fx: &ClipEffects, clip_duration: f64) -> Vec<String> {
    let mut filters = grade_filters(fx, clip_duration);

    // Crop (normalized → relative)
    let cw = fx.crop_w.clamp(0.05, 1.0);
    let ch = fx.crop_h.clamp(0.05, 1.0);
    let cx = fx.crop_x.clamp(0.0, 1.0 - cw);
    let cy = fx.crop_y.clamp(0.0, 1.0 - ch);
    // With the mask on, the preview keeps the full frame (same size and
    // place) and only hides what is outside the box (CSS clip-path). The mask
    // below does that; cropping here too cut the picture twice.
    if !fx.mask_enabled
        && ((cw - 1.0).abs() > 0.001 || (ch - 1.0).abs() > 0.001 || cx > 0.001 || cy > 0.001)
    {
        filters.push(format!(
            "crop=iw*{cw}:ih*{ch}:iw*{cx}:ih*{cy}"
        ));
    }

    if fx.mirror_h {
        filters.push("hflip".into());
    }
    if fx.mirror_v {
        filters.push("vflip".into());
    }
    if fx.rotation.abs() > 0.01 {
        filters.push(format!(
            "rotate={}:c=black@0:ow=rotw(iw):oh=roth(ih)",
            fx.rotation.to_radians()
        ));
    }

    // Geometric scale is applied after canvas contain-fit in export_timeline
    // so stacked layers match preview (pos/scale), not the old PiP path.
    let mid_t = clip_duration * 0.5;
    let opacity = lerp_keyframes(&fx.opacity_keyframes, mid_t, fx.opacity).clamp(0.0, 1.0);

    // Look from the frontend (same math as the preview). Sharpening is the one
    // part CSS cannot show, so real unsharp is still added below.
    let look_chain = fx
        .look_chain
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty() && look_chain_ok(c));
    if let Some(chain) = look_chain {
        filters.push(chain.to_string());
        if fx.sharpness > 0.02 {
            let amt = fx.sharpness.clamp(0.0, 2.0);
            filters.push(format!("unsharp=5:5:{amt}:5:5:0.0"));
        }
    } else {
        legacy_look_filters(fx, &mut filters);
    }

    effect_filters_tail(fx, filters, opacity, clip_duration)
}

/// Only the filter names/characters the frontend look chain ever produces.
fn look_chain_ok(chain: &str) -> bool {
    if !chain
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "=:.,_'()*+-/ ".contains(c))
    {
        return false;
    }
    // Split on commas outside '...' and check each filter name.
    let mut quoted = false;
    let mut part = String::new();
    let mut heads = Vec::new();
    for c in chain.chars() {
        match c {
            '\'' => {
                quoted = !quoted;
                part.push(c);
            }
            ',' if !quoted => heads.push(std::mem::take(&mut part)),
            _ => part.push(c),
        }
    }
    heads.push(part);
    !quoted
        && heads.iter().all(|p| {
            matches!(
                p.split('=').next().unwrap_or(""),
                "lutrgb" | "colorchannelmixer" | "gblur" | "vignette"
            )
        })
}

/// Looks for projects exported without a frontend look chain (older payloads).
fn legacy_look_filters(fx: &ClipEffects, filters: &mut Vec<String>) {
    // Color adjustments
    let eq = format!(
        "eq=brightness={}:contrast={}:saturation={}",
        fx.brightness.clamp(-1.0, 1.0),
        fx.contrast.clamp(0.0, 3.0),
        fx.saturation.clamp(0.0, 3.0)
    );
    filters.push(eq);

    match fx.effect.as_str() {
        "grayscale" => filters.push("hue=s=0".into()),
        "sepia" => filters.push(
            "colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131".into(),
        ),
        "vignette" => filters.push("vignette=PI/4".into()),
        "sharpen" => filters.push("unsharp=5:5:1.0:5:5:0.0".into()),
        "teal_orange" => {
            filters.push("eq=contrast=1.15:saturation=1.35:brightness=0.03".into());
            filters.push("colorbalance=rs=0.12:gs=-0.04:bs=-0.1:rm=0.08:bm=-0.06".into());
        }
        "cyberpunk" => {
            filters.push("eq=contrast=1.25:saturation=1.55:brightness=0.04".into());
            filters.push("hue=h=200:s=1.2".into());
        }
        "noir" => {
            filters.push("hue=s=0".into());
            filters.push("eq=contrast=1.4:brightness=-0.02".into());
        }
        "warm_glow" => {
            filters.push("eq=brightness=0.06:saturation=1.2".into());
            filters.push(
                "colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131".into(),
            );
        }
        "cold_blue" => {
            filters.push("eq=contrast=1.1:saturation=1.15".into());
            filters.push("hue=h=190:s=1.1".into());
        }
        "vhs" => {
            filters.push("eq=contrast=1.2:saturation=0.85:brightness=0.02".into());
            filters.push("noise=alls=8:allf=t".into());
        }
        "bloom" => {
            filters.push("eq=brightness=0.08:contrast=0.95:saturation=1.1".into());
            filters.push("gblur=sigma=0.6".into());
        }
        "high_sat" => filters.push("eq=contrast=1.15:saturation=1.8:brightness=0.03".into()),
        _ => {}
    }

    // Tunable filter knobs (from FX layer / clip)
    if fx.sharpness > 0.02 {
        let amt = fx.sharpness.clamp(0.0, 2.0);
        filters.push(format!("unsharp=5:5:{amt}:5:5:0.0"));
    }
    if fx.temperature.abs() > 0.02 || fx.tint.abs() > 0.02 {
        let t = fx.temperature.clamp(-1.0, 1.0);
        let n = fx.tint.clamp(-1.0, 1.0);
        filters.push(format!(
            "colorbalance=rs={:.3}:gs={:.3}:bs={:.3}:rm={:.3}:gm={:.3}:bm={:.3}",
            t * 0.28,
            n * 0.14,
            -t * 0.28,
            t * 0.16,
            n * 0.1,
            -t * 0.16
        ));
    }
    if fx.vignette_amount > 0.02 {
        let a = fx.vignette_amount.clamp(0.05, 1.0);
        filters.push(format!("vignette={}", std::f64::consts::PI / 4.0 * a));
    }
    if fx.soft_blur > 0.05 {
        filters.push(format!("gblur=sigma={}", fx.soft_blur.clamp(0.05, 12.0)));
    }
}

fn effect_filters_tail(
    fx: &ClipEffects,
    mut filters: Vec<String>,
    opacity: f64,
    clip_duration: f64,
) -> Vec<String> {
    if fx.fade_in > 0.02 {
        filters.push(format!("fade=t=in:st=0:d={}", fx.fade_in));
    }
    if fx.fade_out > 0.02 && clip_duration > fx.fade_out {
        let st = (clip_duration - fx.fade_out).max(0.0);
        filters.push(format!("fade=t=out:st={st}:d={}", fx.fade_out));
    }

    if fx.motion_blur > 0.01 {
        let t = (fx.motion_blur.clamp(0.0, 1.0) * 20.0).max(1.0);
        filters.push(format!("tmix=frames={t}:weights=1"));
    }

    if fx.mask_enabled {
        let feather = fx.mask_feather.clamp(0.0, 50.0);
        let w = fx.crop_w.clamp(0.02, 1.0);
        let h = fx.crop_h.clamp(0.02, 1.0);
        let x = fx.crop_x.clamp(0.0, 1.0 - w);
        let y = fx.crop_y.clamp(0.0, 1.0 - h);
        if fx.mask_shape == "circle" {
            // Elliptical alpha window using crop rect as bounds
            filters.push(format!(
                "format=rgba,geq=lum='p(X,Y)':a='if(lte(pow((X-W*({x}+{w}/2))/(W*{w}/2),2)+pow((Y-H*({y}+{h}/2))/(H*{h}/2),2),1),255,0)'"
            ));
        } else {
            filters.push(format!(
                "format=rgba,geq=lum='p(X,Y)':a='if(between(X,W*{x},W*({x}+{w}))*between(Y,H*{y},H*({y}+{h})),255,0)'"
            ));
        }
        if feather > 0.5 {
            filters.push(format!("gblur=sigma={}", (feather * 0.35).max(0.5)));
        }
    }

    if opacity < 0.999 {
        filters.push("format=rgba".into());
        filters.push(format!("colorchannelmixer=aa={opacity}"));
    }

    if fx.reverse {
        filters.push("reverse".into());
    }

    let speed = fx.speed.clamp(0.1, 8.0);
    if (speed - 1.0).abs() > 0.001 {
        filters.push(format!("setpts=PTS/{speed}"));
    }

    filters
}

fn push_atempo(filters: &mut Vec<String>, mut factor: f64) {
    // atempo supports 0.5–2.0; chain for wider range
    factor = factor.clamp(0.25, 4.0);
    while factor > 2.0 + 1e-6 {
        filters.push("atempo=2.0".into());
        factor /= 2.0;
    }
    while factor < 0.5 - 1e-6 {
        filters.push("atempo=0.5".into());
        factor /= 0.5;
    }
    if (factor - 1.0).abs() > 0.001 {
        filters.push(format!("atempo={factor:.4}"));
    }
}

fn audio_filters(fx: &ClipEffects) -> Vec<String> {
    let mut filters = Vec::new();
    let speed = fx.speed.clamp(0.25, 4.0);

    match fx.voice_effect.as_str() {
        "chipmunk" => {
            filters.push("asetrate=44100*1.28".into());
            filters.push("aresample=44100".into());
            push_atempo(&mut filters, speed / 1.28);
        }
        "deep" => {
            filters.push("asetrate=44100*0.78".into());
            filters.push("aresample=44100".into());
            push_atempo(&mut filters, speed / 0.78);
        }
        "robot" => {
            filters.push("tremolo=f=16:d=0.65".into());
            filters.push("aphaser=in_gain=0.4:out_gain=0.8:delay=2.5:decay=0.4:speed=0.6".into());
            push_atempo(&mut filters, speed);
        }
        "cave" => {
            filters.push("aecho=0.8:0.88:60|80:0.4|0.3".into());
            push_atempo(&mut filters, speed);
        }
        "radio" => {
            filters.push("highpass=f=400".into());
            filters.push("lowpass=f=2800".into());
            filters.push("volume=1.15".into());
            push_atempo(&mut filters, speed);
        }
        _ => {
            push_atempo(&mut filters, speed);
        }
    }

    if fx.reverse {
        filters.push("areverse".into());
    }
    let vol = fx.volume.clamp(0.0, 10.0); // up to +20 dB
    if (vol - 1.0).abs() > 0.01 {
        filters.push(format!("volume={vol}"));
    }
    if fx.audio_fade_in > 0.02 {
        filters.push(format!("afade=t=in:st=0:d={}", fx.audio_fade_in));
    }
    if fx.audio_fade_out > 0.02 {
        filters.push(format!("afade=t=out:d={}", fx.audio_fade_out));
    }
    filters
}

/// Text for `text='...'` in a filtergraph. Inside the quotes the graph parser
/// keeps everything literally; drawtext then unescapes `\\` and `\:`.
/// - a real newline stays a newline (the old `\n` became the letter "n"),
/// - `'` would end the quotes, so it becomes a typographic apostrophe,
/// - `%` is literal because the filter runs with expansion=none,
/// - trailing blank lines are dropped (they shifted the text up).
fn escape_drawtext(s: &str) -> String {
    s.replace('\r', "")
        .trim_end()
        .replace('\\', "\\\\")
        .replace(':', "\\:")
        .replace('\'', "\u{2019}")
}

fn css_color_to_ffmpeg(color: &str) -> String {
    let c = color.trim();
    if let Some(rest) = c.strip_prefix('#') {
        if rest.len() >= 6 {
            return format!("0x{}", &rest[..6]);
        }
        if rest.len() == 3 {
            let r = rest.chars().nth(0).unwrap();
            let g = rest.chars().nth(1).unwrap();
            let b = rest.chars().nth(2).unwrap();
            return format!("0x{r}{r}{g}{g}{b}{b}");
        }
    }
    if let Some(inner) = c
        .strip_prefix("rgba(")
        .or_else(|| c.strip_prefix("rgb("))
        .and_then(|s| s.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() >= 3 {
            let r: u32 = parts[0].parse().unwrap_or(0);
            let g: u32 = parts[1].parse().unwrap_or(0);
            let b: u32 = parts[2].parse().unwrap_or(0);
            if parts.len() >= 4 {
                let a: f64 = parts[3].parse().unwrap_or(1.0);
                return format!("0x{:02X}{:02X}{:02X}@{}", r, g, b, a.clamp(0.0, 1.0));
            }
            return format!("0x{:02X}{:02X}{:02X}", r, g, b);
        }
    }
    "white".into()
}

fn resolve_fontfile(family: &str) -> Option<String> {
    let fonts = PathBuf::from(r"C:\Windows\Fonts");
    let key = family.to_lowercase();
    let candidates: &[&str] = match key.as_str() {
        "arial" => &["arial.ttf", "arialbd.ttf"],
        "georgia" => &["georgia.ttf"],
        "impact" => &["impact.ttf"],
        "verdana" => &["verdana.ttf"],
        "trebuchet ms" => &["trebuc.ttf"],
        "times new roman" => &["times.ttf"],
        "consolas" => &["consola.ttf"],
        "comic sans ms" => &["comic.ttf"],
        "courier new" => &["cour.ttf"],
        _ => &["segoeui.ttf", "arial.ttf", "tahoma.ttf"],
    };
    for name in candidates {
        let p = fonts.join(name);
        if p.exists() {
            // Quoted + escaped drive colon: 'C\:/Windows/Fonts/arial.ttf'.
            // Unquoted, the graph parser ate the backslash and split the
            // option at "C:" -> "No option name near '/Windows/Fonts/...'".
            let s = p.to_string_lossy().replace('\\', "/");
            return Some(format!("'{}'", s.replace(':', "\\:")));
        }
    }
    None
}

fn build_drawtext_filter(text: &TextStyle, w: u32, h: u32, enable_start: f64, enable_end: f64) -> String {
    let content = escape_drawtext(&text.content);
    let fontsize = text.font_size.max(8.0).round() as i32;
    let fontcolor = css_color_to_ffmpeg(&text.color);
    let bordercolor = css_color_to_ffmpeg(&text.stroke_color);
    let borderw = text.stroke_width.max(0.0).round() as i32;
    let shadowx = text.shadow_offset_x.round() as i32;
    let shadowy = text.shadow_offset_y.round() as i32;
    let shadowcolor = css_color_to_ffmpeg(&text.shadow_color);
    let alpha = text.opacity.clamp(0.05, 1.0);
    let tx = text.x.clamp(0.0, 1.0);
    let ty = text.y.clamp(0.0, 1.0);

    let x_expr = match text.align.as_str() {
        "left" => format!("W*{tx}"),
        "right" => format!("W*{tx}-text_w"),
        _ => format!("W*{tx}-text_w/2"),
    };
    let y_expr = format!("H*{ty}-text_h/2");

    let mut parts = Vec::new();
    if let Some(fontfile) = resolve_fontfile(&text.font_family) {
        parts.push(format!("fontfile={fontfile}"));
    }
    parts.push("expansion=none".into());
    parts.push(format!("text='{content}'"));
    parts.push(format!("fontsize={fontsize}"));
    parts.push(format!("fontcolor={fontcolor}@{alpha}"));
    if borderw > 0 {
        parts.push(format!("borderw={borderw}"));
        parts.push(format!("bordercolor={bordercolor}"));
    }
    if shadowx != 0 || shadowy != 0 || text.shadow_blur > 0.0 {
        parts.push(format!("shadowx={shadowx}"));
        parts.push(format!("shadowy={shadowy}"));
        parts.push(format!("shadowcolor={shadowcolor}"));
    }
    if text.background_opacity > 0.05 {
        let boxcolor = css_color_to_ffmpeg(&text.background_color);
        parts.push("box=1".into());
        parts.push(format!(
            "boxcolor={}@{}",
            boxcolor,
            text.background_opacity.clamp(0.0, 1.0)
        ));
        parts.push("boxborderw=8".into());
    }
    parts.push(format!("x={x_expr}"));
    parts.push(format!("y={y_expr}"));
    parts.push(format!(
        "enable='between(t,{start},{end})'",
        start = enable_start,
        end = enable_end
    ));

    let _ = (w, h);
    format!("drawtext={}", parts.join(":"))
}

fn export_single(app: &AppHandle, req: ExportRequest) -> Result<FfmpegResult, String> {
    if req.clips.is_empty() && !req.video_only {
        return Err("Timeline is empty.".into());
    }

    let ffmpeg = resolve_ffmpeg_path(app)?;
    let w = req.width.max(16);
    let h = req.height.max(16);
    let fps = if req.fps <= 0.0 { 30.0 } else { req.fps };

    // Sort clips by track then start
    let mut clips = req.clips.clone();
    clips.sort_by(|a, b| {
        a.track_index
            .cmp(&b.track_index)
            .then(a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal))
    });

    let mut args: Vec<String> = vec!["-y".into(), "-hide_banner".into()];

    // Unique media inputs (skip text / empty paths). Stills use looped jpg.
    let mut input_map: Vec<(String, bool)> = Vec::new();
    for c in &clips {
        if c.track_kind == "text" {
            continue;
        }
        let path = if c.is_still {
            c.still_path
                .clone()
                .filter(|p| !p.trim().is_empty())
                .unwrap_or_else(|| c.media_path.clone())
        } else {
            c.media_path.clone()
        };
        if path.trim().is_empty() {
            continue;
        }
        if !input_map.iter().any(|(p, _)| p == &path) {
            input_map.push((path, c.is_still));
        }
    }
    if req.audio_extract_only {
        for (p, is_still) in &input_map {
            if *is_still {
                args.extend(["-loop".into(), "1".into(), "-t".into(), "600".into()]);
            }
            args.push("-i".into());
            args.push(p.clone());
        }
        // Extract first clip audio
        let c = &clips[0];
        let idx = input_map
            .iter()
            .position(|(p, _)| p == &c.media_path)
            .unwrap_or(0);
        let dur = (c.out_point - c.in_point).abs().max(0.05);
        args.extend([
            "-map".into(),
            format!("{idx}:a:0?"),
            "-ss".into(),
            format!("{}", c.in_point),
            "-t".into(),
            format!("{dur}"),
            "-vn".into(),
            "-acodec".into(),
            "libmp3lame".into(),
            "-q:a".into(),
            "2".into(),
            req.output_path.clone(),
        ]);
        return run_ffmpeg(app, &ffmpeg, &args, &req.output_path, "libmp3lame", dur, false);
    }

    // One input PER CLIP, opened at the clip's own start (-ss before -i is a
    // fast keyframe seek + exact trim). Before, every clip of a file shared one
    // input and cut its part with trim=start=…: FFmpeg then decoded the whole
    // file from 0 and kept every decoded frame in memory until each clip
    // needed it (15-min HEVC source cut into many clips → 4 GB RAM, stuck at
    // 1 %). Decoder threads per input are capped so many inputs stay light.
    let mut clip_input: Vec<Option<usize>> = vec![None; clips.len()];
    let mut n_inputs = 0usize;
    for (ci, c) in clips.iter().enumerate() {
        if c.track_kind == "text" || (req.video_only && c.track_kind != "video") {
            continue;
        }
        let path = if c.is_still {
            c.still_path
                .clone()
                .filter(|p| !p.trim().is_empty())
                .unwrap_or_else(|| c.media_path.clone())
        } else {
            c.media_path.clone()
        };
        if path.trim().is_empty() {
            continue;
        }
        if c.is_still {
            let len = c.duration.max(0.05) + 1.0;
            args.extend([
                "-loop".into(),
                "1".into(),
                "-t".into(),
                format!("{len:.3}"),
            ]);
        } else {
            let len = (c.out_point - c.in_point).abs().max(0.05) + 0.5;
            args.extend([
                "-threads".into(),
                "2".into(),
                "-ss".into(),
                format!("{:.4}", c.in_point.max(0.0)),
                "-t".into(),
                format!("{len:.4}"),
            ]);
        }
        args.push("-i".into());
        args.push(path);
        clip_input[ci] = Some(n_inputs);
        n_inputs += 1;
    }

    // Build filter_complex
    let mut filter_parts: Vec<String> = Vec::new();
    let mut video_labels: Vec<(String, f64, f64, usize, ClipEffects)> = Vec::new();
    let mut audio_labels: Vec<(String, f64)> = Vec::new();
    let mut blur_plate_used = false;
    let max_video_track = clips
        .iter()
        .filter(|c| c.track_kind == "video")
        .map(|c| c.track_index)
        .max()
        .unwrap_or(0);

    // Base canvas
    filter_parts.push(format!(
        "color=c=black:s={w}x{h}:d=36000:r={fps}[base]"
    ));

    for (ci, clip) in clips.iter().enumerate() {
        if clip.track_kind == "text" {
            continue;
        }
        let Some(in_idx) = clip_input[ci] else {
            continue;
        };
        let trim_dur = (clip.out_point - clip.in_point).abs().max(0.05);
        let speed = clip.effects.speed.clamp(0.1, 8.0);
        let out_dur = if clip.is_still {
            clip.duration.max(0.05)
        } else {
            trim_dur / speed
        };

        if clip.track_kind == "audio" || clip.track_kind == "video" {
            // video branch for video tracks
            if clip.track_kind == "video" {
                let mut chain = if clip.is_still {
                    vec![
                        format!("[{in_idx}:v]"),
                        format!("trim=duration={out_dur}"),
                        "setpts=PTS-STARTPTS".into(),
                    ]
                } else {
                    vec![
                        format!("[{in_idx}:v]"),
                        // Input already starts at in_point (-ss).
                        format!("trim=duration={}", trim_dur),
                        "setpts=PTS-STARTPTS".into(),
                    ]
                };
                chain.extend(effect_filters(&clip.effects, out_dur));

                let mid_t = out_dur * 0.5;
                let user_scale =
                    lerp_keyframes(&clip.effects.scale_keyframes, mid_t, clip.effects.scale)
                        .max(0.05);
                let pos_x = clip.effects.pos_x.clamp(-1.0, 1.0);
                let pos_y = clip.effects.pos_y.clamp(-1.0, 1.0);
                // Zoom animation from scale keyframes (was: one fixed value).
                let kf_zoom = scale_kf_expr(&clip.effects.scale_keyframes);

                // Only one blur plate, under every other layer (back track / first owner)
                // Like the preview: the clip on the back-most track at that
                // moment gets the blurred plate. Before, only the FIRST clip of
                // the whole export got one, the rest were on black.
                let clip_e = clip_end(clip);
                let is_bottom = !clips.iter().any(|o| {
                    o.track_kind == "video"
                        && o.track_index > clip.track_index
                        && o.start < clip_e - 0.01
                        && clip_end(o) > clip.start + 0.01
                });
                let _ = (blur_plate_used, max_video_track, &req.blur_plate_clip);
                let use_blur_plate = req.background_blur && is_bottom;

                if use_blur_plate {
                    blur_plate_used = true;
                    // Full-canvas plate: cover-blur + sharp contain/scale/pos (matches preview)
                    let vlabel = format!("v{ci}");
                    let fg = format!("fg{ci}");
                    let bg = format!("bg{ci}");
                    let composed = format!("vc{ci}");
                    if clip.effects.mask_enabled && chain.len() >= 3 {
                        // The preview blurs the WHOLE frame behind a masked
                        // clip; blurring the masked (mostly transparent)
                        // picture left the plate nearly black.
                        filter_parts.push(format!(
                            "{}{},{},split=2[mk{ci}a][mk{ci}b]",
                            chain[0], chain[1], chain[2]
                        ));
                        let mut main = vec![format!("[mk{ci}a]")];
                        main.extend(chain[3..].iter().cloned());
                        filter_parts.push(format!("{}{}[{fg}raw]", main[0], main[1..].join(",")));
                        let mut plain = clip.effects.clone();
                        plain.mask_enabled = false;
                        plain.crop_x = 0.0;
                        plain.crop_y = 0.0;
                        plain.crop_w = 1.0;
                        plain.crop_h = 1.0;
                        let mut bgc = effect_filters(&plain, out_dur);
                        if bgc.is_empty() {
                            bgc.push("null".into());
                        }
                        filter_parts.push(format!("[mk{ci}b]{}[{bg}raw]", bgc.join(",")));
                    } else {
                        filter_parts.push(format!(
                            "{}{}[{vlabel}]",
                            chain[0],
                            chain[1..].join(",")
                        ));
                        filter_parts.push(format!("[{vlabel}]split=2[{fg}raw][{bg}raw]"));
                    }
                    // Blur at quarter size, then scale up: looks the same,
                    // ~10x cheaper than a full-size 2K/4K gaussian per frame.
                    let qw = ((w / 4).max(2) / 2) * 2;
                    let qh = ((h / 4).max(2) / 2) * 2;
                    filter_parts.push(format!(
                        "[{bg}raw]scale={qw}:{qh}:force_original_aspect_ratio=increase,crop={qw}:{qh},gblur=sigma=4.5,eq=brightness=-0.15,scale={w}:{h}:flags=bilinear[{bg}]"
                    ));
                    let mut fg_chain = format!(
                        "[{fg}raw]scale={w}:{h}:force_original_aspect_ratio=decrease"
                    );
                    let fg_scale = kf_zoom.as_ref().map(|z| z.1).unwrap_or(user_scale);
                    if (fg_scale - 1.0).abs() > 0.001 {
                        fg_chain.push_str(&format!(",scale=iw*{fg_scale}:ih*{fg_scale}"));
                    }
                    fg_chain.push_str(&format!(",setsar=1,format=rgba[{fg}]"));
                    filter_parts.push(fg_chain);
                    let animated = clip.effects.anim.as_ref().is_some_and(|anim| {
                        push_anim_layer(
                            &mut filter_parts,
                            anim,
                            &fg,
                            &format!("{fg}an"),
                            &format!("an{ci}"),
                            w,
                            h,
                            fps,
                            pos_x,
                            pos_y,
                            out_dur,
                        )
                    });
                    if animated {
                        filter_parts.push(format!(
                            "[{bg}][{fg}an]overlay=x=-2:y=-2,format=rgba[{composed}]"
                        ));
                    } else if let Some((expr, vmin)) = &kf_zoom {
                        let z = format!("{fg}kz");
                        push_zoom_layer(
                            &mut filter_parts, &fg, &z, w, h, fps, pos_x, pos_y, out_dur, expr, *vmin,
                        );
                        filter_parts.push(format!(
                            "[{bg}][{z}]overlay=0:0,format=rgba[{composed}]"
                        ));
                    } else {
                        filter_parts.push(format!(
                            "[{bg}][{fg}]overlay=x=(W-w)/2+W*{pos_x}:y=(H-h)/2+H*{pos_y},format=rgba[{composed}]"
                        ));
                    }
                    if clip.start > 0.001 {
                        filter_parts.push(format!(
                            "[{composed}]setpts=PTS+{}/TB[vc{ci}d]",
                            clip.start
                        ));
                        video_labels.push((
                            format!("vc{ci}d"),
                            clip.start,
                            out_dur,
                            clip.track_index,
                            // Plate is already full-frame + positioned — overlay at 0,0
                            {
                                let mut fx = clip.effects.clone();
                                fx.pos_x = 0.0;
                                fx.pos_y = 0.0;
                                fx.scale = 1.0;
                                fx
                            },
                        ));
                    } else {
                        video_labels.push((
                            composed,
                            clip.start,
                            out_dur,
                            clip.track_index,
                            {
                                let mut fx = clip.effects.clone();
                                fx.pos_x = 0.0;
                                fx.pos_y = 0.0;
                                fx.scale = 1.0;
                                fx
                            },
                        ));
                    }
                } else {
                    // Upper layers: contain-fit → user scale → rgba (preview-matched)
                    chain.push(format!(
                        "scale={w}:{h}:force_original_aspect_ratio=decrease"
                    ));
                    let layer_scale = kf_zoom.as_ref().map(|z| z.1).unwrap_or(user_scale);
                    if (layer_scale - 1.0).abs() > 0.001 {
                        chain.push(format!("scale=iw*{layer_scale}:ih*{layer_scale}"));
                    }
                    chain.push("setsar=1".into());
                    chain.push("format=rgba".into());
                    let label = format!("v{ci}");
                    let raw = format!("v{ci}raw");
                    filter_parts.push(format!("{}{}[{raw}]", chain[0], chain[1..].join(",")));
                    // Animated: the layer becomes canvas-sized (placed + moved
                    // inside), so it is overlaid at the fixed (-2, -2) corner.
                    let animated = clip.effects.anim.as_ref().is_some_and(|anim| {
                        push_anim_layer(
                            &mut filter_parts,
                            anim,
                            &raw,
                            &format!("v{ci}an"),
                            &format!("an{ci}"),
                            w,
                            h,
                            fps,
                            pos_x,
                            pos_y,
                            out_dur,
                        )
                    });
                    let zoomed = !animated && kf_zoom.is_some();
                    if zoomed {
                        let (expr, vmin) = kf_zoom.as_ref().unwrap();
                        push_zoom_layer(
                            &mut filter_parts,
                            &raw,
                            &format!("v{ci}kz"),
                            w,
                            h,
                            fps,
                            pos_x,
                            pos_y,
                            out_dur,
                            expr,
                            *vmin,
                        );
                    }
                    let src = if animated {
                        format!("v{ci}an")
                    } else if zoomed {
                        format!("v{ci}kz")
                    } else {
                        raw
                    };
                    if clip.start > 0.001 {
                        filter_parts.push(format!("[{src}]setpts=PTS+{}/TB[{label}]", clip.start));
                    } else {
                        filter_parts.push(format!("[{src}]null[{label}]"));
                    }
                    let mut fx = clip.effects.clone();
                    if animated || zoomed {
                        fx.pos_x = 0.0;
                        fx.pos_y = 0.0;
                    }
                    video_labels.push((label, clip.start, out_dur, clip.track_index, fx));
                }
            }

            // Embedded audio from video clips + dedicated audio-track clips.
            // Only when the source actually has an audio stream (not freeze stills).
            if !clip.is_still
                && !req.video_only
                && clip.has_audio
                && (clip.track_kind == "audio" || clip.track_kind == "video")
            {
                let mut a_chain = vec![
                    format!("[{in_idx}:a]"),
                    format!("atrim=duration={}", trim_dur),
                    "asetpts=PTS-STARTPTS".into(),
                ];
                a_chain.extend(audio_filters(&clip.effects));
                let alabel = format!("a{ci}");
                filter_parts.push(format!(
                    "{}{}[{alabel}]",
                    a_chain[0],
                    a_chain[1..].join(",")
                ));
                audio_labels.push((alabel, clip.start));
            }
        }
    }

    // Overlay videos onto base — match preview z-order: high trackIndex under, low on top
    video_labels.sort_by(|a, b| {
        b.3.cmp(&a.3)
            .then(a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
    });
    let mut current = "base".to_string();
    for (i, (label, start, dur, _track, fx)) in video_labels.iter().enumerate() {
        let next = format!("ov{i}");
        let pos_x = fx.pos_x.clamp(-1.0, 1.0);
        let pos_y = fx.pos_y.clamp(-1.0, 1.0);
        // Preview: top-left = (W - w)/2 + posX*W  (w already includes user scale)
        let x = format!("(W-w)/2+W*{pos_x}");
        let y = format!("(H-h)/2+H*{pos_y}");
        filter_parts.push(format!(
            "[{current}][{label}]overlay=x={x}:y={y}:eof_action=pass:enable='between(t,{start},{end})'[{next}]",
            end = start + dur
        ));
        current = next;
    }

    // Text overlays (drawtext) after video layers
    let text_clips: Vec<&TimelineClip> = clips
        .iter()
        .filter(|c| c.track_kind == "text" || c.text.is_some())
        .collect();
    for (ti, clip) in text_clips.iter().enumerate() {
        let Some(text) = clip.text.as_ref() else {
            continue;
        };
        if text.content.trim().is_empty() {
            continue;
        }
        let speed = clip.effects.speed.clamp(0.1, 8.0);
        let out_dur = (clip.out_point - clip.in_point).abs().max(0.05) / speed;
        let start = clip.start;
        let end = start + out_dur;
        let next = format!("tx{ti}");

        if text.rotation.abs() < 0.5 {
            let dt = build_drawtext_filter(text, w, h, start, end);
            filter_parts.push(format!("[{current}]{dt}[{next}]"));
            current = next;
        } else {
            // Transparent layer → drawtext → rotate → overlay (timed)
            let rad = text.rotation.to_radians();
            let layer = format!("tl{ti}");
            let rotated = format!("tlr{ti}");
            let mut dt_static = build_drawtext_filter(text, w, h, 0.0, 1.0e6);
            if let Some(idx) = dt_static.find(":enable=") {
                dt_static.truncate(idx);
            }
            filter_parts.push(format!(
                "color=c=black@0.0:s={w}x{h}:d={out_dur}:r={fps},format=rgba,{dt_static}[{layer}]"
            ));
            filter_parts.push(format!(
                "[{layer}]rotate={rad}:c=none:ow=rotw(iw):oh=roth(ih),format=rgba[{rotated}]"
            ));
            filter_parts.push(format!(
                "[{current}][{rotated}]overlay=(W-w)/2:(H-h)/2:enable='between(t,{start},{end})'[{next}]"
            ));
            current = next;
        }
    }

    let final_v = current;

    // Mix audio
    let final_a = if req.video_only {
        String::new()
    } else if audio_labels.is_empty() {
        filter_parts.push("anullsrc=r=48000:cl=stereo:d=36000[aout]".into());
        "aout".to_string()
    } else if audio_labels.len() == 1 {
        let (label, start) = &audio_labels[0];
        filter_parts.push(format!(
            "[{label}]adelay={ms}|{ms}[aout]",
            ms = (*start * 1000.0).round() as i64
        ));
        "aout".to_string()
    } else {
        let mut mix_inputs = String::new();
        for (i, (label, start)) in audio_labels.iter().enumerate() {
            let delayed = format!("ad{i}");
            filter_parts.push(format!(
                "[{label}]adelay={ms}|{ms}[{delayed}]",
                ms = (*start * 1000.0).round() as i64
            ));
            mix_inputs.push_str(&format!("[{delayed}]"));
        }
        filter_parts.push(format!(
            "{mix_inputs}amix=inputs={}:dropout_transition=0:normalize=0[aout]",
            audio_labels.len()
        ));
        "aout".to_string()
    };

    // Total duration from timeline end
    let total_dur = req.duration_override.unwrap_or_else(|| timeline_end(&clips)).max(0.05);

    let filter_complex = filter_parts.join(";");
    // Long projects make a filtergraph bigger than the Windows command-line
    // limit (~32 K chars) → pass it as a file (FFmpeg 7+: -/option file).
    let fc_file = std::env::temp_dir().join(format!(
        "novablend_fc_{}_{}.txt",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    std::fs::write(&fc_file, &filter_complex).map_err(|e| format!("write filtergraph: {e}"))?;
    let _fc_guard = TempFileGuard(fc_file.clone());
    args.push("-/filter_complex".into());
    args.push(fc_file.to_string_lossy().to_string());
    args.extend(["-map".into(), format!("[{final_v}]")]);
    if req.video_only {
        args.push("-an".into());
    } else {
        args.extend([
            "-map".into(),
            format!("[{final_a}]"),
            "-c:a".into(),
            "aac".into(),
            "-b:a".into(),
            "192k".into(),
        ]);
    }
    args.extend([
        "-t".into(),
        format!("{total_dur}"),
        "-r".into(),
        format!("{fps}"),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-movflags".into(),
        "+faststart".into(),
    ]);

    // Prefer NVENC, automatically fall back to libx264 if GPU encode fails.
    let mut nvenc_args = args.clone();
    nvenc_args.extend([
        "-c:v".into(),
        "h264_nvenc".into(),
        "-preset".into(),
        "p4".into(),
        "-rc".into(),
        "vbr".into(),
        "-cq".into(),
        "23".into(),
        "-b:v".into(),
        "0".into(),
        req.output_path.clone(),
    ]);

    if EXPORT_CANCELLED.load(Ordering::SeqCst) {
        return Err("Export cancelled.".into());
    }
    let nvenc_try = if req.force_cpu {
        Err("NVENC skipped".to_string())
    } else {
        emit_export_progress(app, 1.0, total_dur, "Starting NVENC export…");
        run_ffmpeg(
            app,
            &ffmpeg,
            &nvenc_args,
            &req.output_path,
            "h264_nvenc",
            total_dur,
            true,
        )
    };
    match nvenc_try {
        Ok(ok) => {
            emit_export_progress(app, 100.0, 0.0, "Export complete");
            Ok(ok)
        }
        Err(nvenc_err) => {
            if EXPORT_CANCELLED.load(Ordering::SeqCst) {
                return Err("Export cancelled.".into());
            }
            if !req.force_cpu {
                emit_export_progress(app, 2.0, total_dur, "NVENC failed — trying CPU…");
            }
            let mut cpu_args = args;
            cpu_args.extend([
                "-c:v".into(),
                "libx264".into(),
                "-preset".into(),
                "veryfast".into(),
                "-crf".into(),
                "20".into(),
                req.output_path.clone(),
            ]);
            match run_ffmpeg(
                app,
                &ffmpeg,
                &cpu_args,
                &req.output_path,
                "libx264",
                total_dur,
                true,
            ) {
                Ok(ok) => {
                    emit_export_progress(app, 100.0, 0.0, "Export complete (CPU)");
                    Ok(FfmpegResult {
                        success: true,
                        message: format!(
                            "Export completed with libx264 (NVENC unavailable). {}",
                            ok.message
                        ),
                        output_path: ok.output_path,
                    })
                }
                Err(_) if EXPORT_CANCELLED.load(Ordering::SeqCst) => {
                    Err("Export cancelled.".into())
                }
                Err(cpu_err) => Err(format!(
                    "Export failed.\n\nNVENC attempt:\n{}\n\nCPU (libx264) attempt:\n{}",
                    summarize_ffmpeg_error(&nvenc_err),
                    summarize_ffmpeg_error(&cpu_err)
                )),
            }
        }
    }
}

fn clip_end(c: &TimelineClip) -> f64 {
    if c.is_still || c.track_kind == "text" {
        return c.start + c.duration.max(0.0);
    }
    let speed = c.effects.speed.clamp(0.1, 8.0);
    c.start + (c.out_point - c.in_point).abs() / speed
}

fn timeline_end(clips: &[TimelineClip]) -> f64 {
    clips.iter().map(clip_end).fold(0.0_f64, f64::max).max(0.1)
}

/// Picture clips (video, image, text) — the ones a piece cut must never split.
fn is_picture_clip(c: &TimelineClip) -> bool {
    c.track_kind == "video" || c.track_kind == "text" || c.text.is_some()
}

/// Split the timeline into pieces at points where no picture clip is cut, so
/// each piece only opens the few clips it shows. One FFmpeg run over the
/// whole project opened every clip at once (dozens of 4K decoders → 4–6 GB
/// RAM, export stuck at 1 %).
fn plan_pieces(clips: &[TimelineClip], total: f64, fps: f64) -> Vec<(f64, f64)> {
    const EPS: f64 = 0.002;
    const MAX_CLIPS: usize = 4;
    const MAX_SECS: f64 = 20.0;
    let pics: Vec<(f64, f64)> = clips
        .iter()
        .filter(|c| is_picture_clip(c))
        .map(|c| (c.start, clip_end(c)))
        .collect();
    let mut cands: Vec<f64> = pics
        .iter()
        .flat_map(|&(a, b)| [a, b])
        .filter(|&t| t > 0.25 && t < total - 0.25)
        .collect();
    cands.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    cands.dedup_by(|a, b| (*a - *b).abs() < EPS);
    let snap = |t: f64| (t * fps).round() / fps;
    let mut cuts = vec![0.0];
    let mut last = 0.0;
    for t in cands {
        if pics.iter().any(|&(a, b)| a < t - EPS && b > t + EPS) {
            continue; // would split a clip
        }
        let in_piece = pics.iter().filter(|&&(a, b)| b > last + EPS && a < t - EPS).count();
        if in_piece >= MAX_CLIPS || t - last >= MAX_SECS {
            let s = snap(t);
            if s - last > 0.1 {
                cuts.push(s);
                last = s;
            }
        }
    }
    let mut out = Vec::new();
    for (i, &a) in cuts.iter().enumerate() {
        let b = cuts.get(i + 1).copied().unwrap_or(total);
        if b - a > 0.02 {
            out.push((a, b));
        }
    }
    out
}

/// Progress mapping while a multi-step export runs (piece i of n …).
struct ExportStage {
    base: f64,
    span: f64,
    started: std::time::Instant,
    label: String,
}
static EXPORT_STAGE: Mutex<Option<ExportStage>> = Mutex::new(None);

fn set_stage(base: f64, span: f64, started: std::time::Instant, label: String) {
    if let Ok(mut g) = EXPORT_STAGE.lock() {
        *g = Some(ExportStage { base, span, started, label });
    }
}
fn clear_stage() {
    if let Ok(mut g) = EXPORT_STAGE.lock() {
        *g = None;
    }
}

/// Mix every clip's audio into one AAC file (audio decoders only: light).
fn export_audio_mix(
    app: &AppHandle,
    ffmpeg: &Path,
    clips: &[TimelineClip],
    total: f64,
    out: &str,
) -> Result<FfmpegResult, String> {
    let mut args: Vec<String> = vec!["-y".into(), "-hide_banner".into()];
    let mut parts: Vec<String> = Vec::new();
    let mut labels: Vec<String> = Vec::new();
    let mut n = 0usize;
    for c in clips {
        if c.is_still
            || !c.has_audio
            || !(c.track_kind == "audio" || c.track_kind == "video")
            || c.media_path.trim().is_empty()
        {
            continue;
        }
        let trim_dur = (c.out_point - c.in_point).abs().max(0.05);
        args.extend([
            "-vn".into(),
            "-ss".into(),
            format!("{:.4}", c.in_point.max(0.0)),
            "-t".into(),
            format!("{:.4}", trim_dur + 0.5),
            "-i".into(),
            c.media_path.clone(),
        ]);
        let mut chain = vec![
            format!("atrim=duration={trim_dur}"),
            "asetpts=PTS-STARTPTS".into(),
        ];
        chain.extend(audio_filters(&c.effects));
        let ms = (c.start.max(0.0) * 1000.0).round() as i64;
        chain.push(format!("adelay={ms}|{ms}"));
        parts.push(format!("[{n}:a]{}[a{n}]", chain.join(",")));
        labels.push(format!("[a{n}]"));
        n += 1;
    }
    let graph = if labels.is_empty() {
        format!("anullsrc=r=48000:cl=stereo:d={total:.3}[aout]")
    } else {
        // Silent bed so the track always lasts the whole video.
        parts.push(format!("anullsrc=r=48000:cl=stereo:d={total:.3}[bed]"));
        format!(
            "{};[bed]{}amix=inputs={}:duration=first:dropout_transition=0:normalize=0[aout]",
            parts.join(";"),
            labels.join(""),
            labels.len() + 1
        )
    };
    let fc_file = std::env::temp_dir().join(format!(
        "novablend_afc_{}_{}.txt",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    std::fs::write(&fc_file, &graph).map_err(|e| format!("write audio graph: {e}"))?;
    let _g = TempFileGuard(fc_file.clone());
    args.extend([
        "-/filter_complex".into(),
        fc_file.to_string_lossy().to_string(),
        "-map".into(),
        "[aout]".into(),
        "-t".into(),
        format!("{total:.4}"),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "192k".into(),
        out.to_string(),
    ]);
    run_ffmpeg(app, ffmpeg, &args, out, "aac", total, true)
}

pub fn export_timeline(app: &AppHandle, req: ExportRequest) -> Result<FfmpegResult, String> {
    EXPORT_CANCELLED.store(false, Ordering::SeqCst);
    if req.audio_extract_only || req.video_only || req.clips.is_empty() {
        return export_single(app, req);
    }
    let fps = if req.fps <= 0.0 { 30.0 } else { req.fps };
    let total = timeline_end(&req.clips);
    let pieces = plan_pieces(&req.clips, total, fps);
    if pieces.len() <= 1 {
        return export_single(app, req);
    }
    let res = export_in_pieces(app, &req, total, fps, &pieces);
    clear_stage();
    res
}

fn export_in_pieces(
    app: &AppHandle,
    req: &ExportRequest,
    total: f64,
    fps: f64,
    pieces: &[(f64, f64)],
) -> Result<FfmpegResult, String> {
    let ffmpeg = resolve_ffmpeg_path(app)?;
    let work = std::env::temp_dir().join(format!(
        "novablend_export_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&work).map_err(|e| format!("export temp dir: {e}"))?;
    struct DirGuard(PathBuf);
    impl Drop for DirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _dir = DirGuard(work.clone());

    let started = std::time::Instant::now();
    const VIDEO_SHARE: f64 = 94.0;
    let n = pieces.len();
    let mut force_cpu = false;
    let mut used_cpu = false;
    let mut list = String::new();
    for (i, &(a, b)) in pieces.iter().enumerate() {
        if EXPORT_CANCELLED.load(Ordering::SeqCst) {
            return Err("Export cancelled.".into());
        }
        // A clip belongs to the piece holding its middle (cuts are snapped to
        // the frame grid, so edges may differ from clip edges by < 1 frame).
        let last = i + 1 == n;
        let sub: Vec<TimelineClip> = req
            .clips
            .iter()
            .filter(|c| is_picture_clip(c))
            .filter(|c| {
                let mid = (c.start + clip_end(c)) * 0.5;
                mid >= a && (mid < b || last)
            })
            .map(|c| {
                let mut c = c.clone();
                c.start = (c.start - a).max(0.0);
                c
            })
            .collect();
        let seg_path = work.join(format!("piece_{i:04}.mp4"));
        set_stage(
            1.0 + VIDEO_SHARE * a / total,
            VIDEO_SHARE * (b - a) / total,
            started,
            format!("Part {}/{}", i + 1, n),
        );
        let piece_req = ExportRequest {
            clips: sub,
            output_path: seg_path.to_string_lossy().to_string(),
            width: req.width,
            height: req.height,
            fps,
            background_blur: req.background_blur,
            audio_extract_only: false,
            video_only: true,
            duration_override: Some(b - a),
            blur_plate_clip: None,
            force_cpu,
        };
        let r = export_single(app, piece_req).map_err(|e| {
            if EXPORT_CANCELLED.load(Ordering::SeqCst) {
                "Export cancelled.".to_string()
            } else {
                format!("Export failed in part {}/{} ({a:.2}s–{b:.2}s):\n{e}", i + 1, n)
            }
        })?;
        if r.message.contains("libx264") {
            // NVENC unavailable: don't try it again for every part.
            force_cpu = true;
            used_cpu = true;
        }
        list.push_str(&format!(
            "file '{}'\n",
            seg_path.to_string_lossy().replace('\\', "/").replace('\'', "'\\''")
        ));
    }

    if EXPORT_CANCELLED.load(Ordering::SeqCst) {
        return Err("Export cancelled.".into());
    }
    set_stage(1.0 + VIDEO_SHARE, 3.0, started, "Audio".into());
    let audio_path = work.join("audio.m4a");
    let audio_out = audio_path.to_string_lossy().to_string();
    export_audio_mix(app, &ffmpeg, &req.clips, total, &audio_out).map_err(|e| {
        if EXPORT_CANCELLED.load(Ordering::SeqCst) {
            "Export cancelled.".to_string()
        } else {
            format!("Audio mix failed:\n{}", summarize_ffmpeg_error(&e))
        }
    })?;

    if EXPORT_CANCELLED.load(Ordering::SeqCst) {
        return Err("Export cancelled.".into());
    }
    set_stage(98.0, 2.0, started, "Joining".into());
    let list_path = work.join("pieces.txt");
    std::fs::write(&list_path, list).map_err(|e| format!("write piece list: {e}"))?;
    let args: Vec<String> = vec![
        "-y".into(),
        "-hide_banner".into(),
        "-f".into(),
        "concat".into(),
        "-safe".into(),
        "0".into(),
        "-i".into(),
        list_path.to_string_lossy().to_string(),
        "-i".into(),
        audio_out,
        "-map".into(),
        "0:v:0".into(),
        "-map".into(),
        "1:a:0".into(),
        "-c".into(),
        "copy".into(),
        "-t".into(),
        format!("{total:.4}"),
        "-movflags".into(),
        "+faststart".into(),
        req.output_path.clone(),
    ];
    run_ffmpeg(app, &ffmpeg, &args, &req.output_path, "join", total, true).map_err(|e| {
        if EXPORT_CANCELLED.load(Ordering::SeqCst) {
            "Export cancelled.".to_string()
        } else {
            format!("Joining parts failed:\n{}", summarize_ffmpeg_error(&e))
        }
    })?;
    clear_stage();
    emit_export_progress(app, 100.0, 0.0, "Export complete");
    let secs = started.elapsed().as_secs_f64();
    Ok(FfmpegResult {
        success: true,
        message: format!(
            "Export completed with {} in {} parts ({:.0}s).",
            if used_cpu { "libx264 (CPU)" } else { "h264_nvenc" },
            n,
            secs
        ),
        output_path: Some(req.output_path.clone()),
    })
}

fn summarize_ffmpeg_error(err: &str) -> String {
    let lines: Vec<&str> = err.lines().collect();
    if lines.len() <= 12 {
        return err.to_string();
    }
    // Keep the most useful tail (actual error) plus a short head.
    let head = lines.iter().take(4).cloned().collect::<Vec<_>>().join("\n");
    let tail = lines
        .iter()
        .rev()
        .take(8)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n");
    format!("{head}\n…\n{tail}")
}

/// Running export's FFmpeg process (0 = none) and the user's cancel request.
static EXPORT_PID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
static EXPORT_CANCELLED: AtomicBool = AtomicBool::new(false);

/// Deletes a temp file when dropped (filtergraph script).
struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Stop the running export (FFmpeg process tree) and skip the CPU retry.
pub fn cancel_export() -> bool {
    EXPORT_CANCELLED.store(true, Ordering::SeqCst);
    let pid = EXPORT_PID.load(Ordering::SeqCst);
    if pid == 0 {
        return false;
    }
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

fn emit_export_progress(app: &AppHandle, percent: f64, eta: f64, message: &str) {
    use tauri::Emitter;
    // Inside a multi-part export: map this step's 0–100 % onto its share of
    // the whole export, and estimate the time left for the whole export.
    let staged = EXPORT_STAGE.lock().ok().and_then(|g| {
        g.as_ref().map(|s| {
            let p = (s.base + percent.clamp(0.0, 100.0) * s.span / 100.0).clamp(0.0, 99.5);
            let el = s.started.elapsed().as_secs_f64();
            let eta = if p > 2.0 { el * (100.0 - p) / p } else { 0.0 };
            (p, eta, format!("{} · {message}", s.label))
        })
    });
    let (percent, eta, message) = match staged {
        Some((p, e, m)) => (p, e, m),
        None => (percent, eta, message.to_string()),
    };
    let message = message.as_str();
    let _ = app.emit(
        "export-progress",
        ExportProgressEvent {
            percent: percent.clamp(0.0, 100.0),
            eta_seconds: eta.max(0.0),
            message: message.to_string(),
        },
    );
}

fn run_ffmpeg(
    app: &AppHandle,
    ffmpeg: &Path,
    args: &[String],
    output: &str,
    encoder: &str,
    duration: f64,
    with_progress: bool,
) -> Result<FfmpegResult, String> {
    if !with_progress {
        let output_proc = Command::new(ffmpeg)
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("Failed to spawn ffmpeg: {e}"))?;
        let stderr = String::from_utf8_lossy(&output_proc.stderr).to_string();
        if !output_proc.status.success() {
            return Err(stderr);
        }
        return Ok(FfmpegResult {
            success: true,
            message: format!("Export completed with {encoder}."),
            output_path: Some(output.to_string()),
        });
    }

    use std::io::{BufRead, BufReader};
    use std::time::Instant;

    let mut prog_args = args.to_vec();
    prog_args.push("-progress".into());
    prog_args.push("pipe:1".into());
    prog_args.push("-nostats".into());

    let mut child = Command::new(ffmpeg)
        .args(&prog_args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg: {e}"))?;
    EXPORT_PID.store(child.id(), Ordering::SeqCst);

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "ffmpeg stdout missing".to_string())?;
    // Read stderr WHILE FFmpeg runs (keep the last lines for errors). Unread,
    // the small Windows pipe filled up (input listing / warnings of a big
    // project) and FFmpeg froze writing to it: export stuck at 1 %.
    let stderr_reader = child.stderr.take().map(|s| {
        std::thread::spawn(move || {
            let mut tail: std::collections::VecDeque<String> = std::collections::VecDeque::new();
            for line in BufReader::new(s).lines().map_while(Result::ok) {
                if tail.len() >= 300 {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
            tail.into_iter().collect::<Vec<_>>().join("\n")
        })
    });
    let started = Instant::now();
    let mut last_emit = Instant::now();
    let mut out_time_us: f64 = 0.0;

    for line in BufReader::new(stdout).lines().flatten() {
        if let Some(v) = line.strip_prefix("out_time_ms=") {
            if let Ok(us) = v.trim().parse::<f64>() {
                out_time_us = us;
            }
        } else if let Some(v) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = v.trim().parse::<f64>() {
                out_time_us = us;
            }
        } else if let Some(v) = line.strip_prefix("out_time=") {
            let parts: Vec<&str> = v.trim().split(':').collect();
            if parts.len() == 3 {
                let h: f64 = parts[0].parse().unwrap_or(0.0);
                let m: f64 = parts[1].parse().unwrap_or(0.0);
                let s: f64 = parts[2].parse().unwrap_or(0.0);
                out_time_us = (h * 3600.0 + m * 60.0 + s) * 1_000_000.0;
            }
        } else if line.starts_with("progress=") && duration > 0.05 && last_emit.elapsed().as_millis() > 350
        {
            let done = (out_time_us / 1_000_000.0).max(0.0).min(duration);
            let percent = ((done / duration) * 100.0).clamp(0.0, 99.0);
            let elapsed = started.elapsed().as_secs_f64().max(0.001);
            let rate = done / elapsed;
            let remaining = if rate > 0.05 {
                ((duration - done) / rate).max(0.0)
            } else {
                0.0
            };
            let eta_label = if remaining >= 60.0 {
                format!(
                    "~{m}m {s}s left",
                    m = (remaining / 60.0).floor() as i64,
                    s = (remaining % 60.0).ceil() as i64
                )
            } else {
                format!("~{:.0}s left", remaining)
            };
            emit_export_progress(
                app,
                percent,
                remaining,
                &format!("{encoder}: {percent:.1}% · {eta_label}"),
            );
            last_emit = Instant::now();
        }
    }

    emit_export_progress(app, 99.5, 0.0, &format!("{encoder}: finalizing…"));
    let status = child.wait();
    EXPORT_PID.store(0, Ordering::SeqCst);
    let status = status.map_err(|e| format!("ffmpeg wait failed: {e}"))?;
    let err = stderr_reader
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    if EXPORT_CANCELLED.load(Ordering::SeqCst) {
        let _ = std::fs::remove_file(output);
        return Err("Export cancelled.".into());
    }
    if !status.success() {
        return Err(if err.trim().is_empty() {
            format!("{encoder} encode failed")
        } else {
            err
        });
    }

    Ok(FfmpegResult {
        success: true,
        message: format!("Export completed with {encoder}."),
        output_path: Some(output.to_string()),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewProgressEvent {
    pub source_path: String,
    pub percent: f64,
    pub eta_seconds: f64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgressEvent {
    pub percent: f64,
    pub eta_seconds: f64,
    pub message: String,
}

/// Folder next to the running .exe (target/debug or target/release).
pub fn exe_workdir() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    exe.parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "Could not resolve application folder".into())
}

pub fn projects_dir() -> Result<PathBuf, String> {
    let dir = exe_workdir()?.join("projects");
    std::fs::create_dir_all(&dir).map_err(|e| format!("projects dir: {e}"))?;
    Ok(dir)
}

pub fn proxies_dir() -> Result<PathBuf, String> {
    let dir = exe_workdir()?.join("proxies");
    std::fs::create_dir_all(&dir).map_err(|e| format!("proxies dir: {e}"))?;
    Ok(dir)
}

fn emit_progress(app: &AppHandle, source: &str, percent: f64, eta: f64, message: &str) {
    use tauri::Emitter;
    let _ = app.emit(
        "preview-progress",
        PreviewProgressEvent {
            source_path: source.to_string(),
            percent: percent.clamp(0.0, 100.0),
            eta_seconds: eta.max(0.0),
            message: message.to_string(),
        },
    );
}

fn run_ffmpeg_with_progress(
    app: &AppHandle,
    ffmpeg: &Path,
    mut args: Vec<String>,
    source: &str,
    duration: f64,
) -> Result<(), String> {
    use std::io::{BufRead, BufReader};
    use std::time::Instant;

    args.push("-progress".into());
    args.push("pipe:1".into());
    args.push("-nostats".into());

    let mut child = Command::new(ffmpeg)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("proxy ffmpeg spawn: {e}"))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "ffmpeg stdout missing".to_string())?;
    let mut stderr_pipe = child.stderr.take();
    let started = Instant::now();
    let mut last_emit = Instant::now();
    let reader = BufReader::new(stdout);
    // FFmpeg names this out_time_ms but the value is MICROSECONDS.
    let mut out_time_us: f64 = 0.0;

    for line in reader.lines().flatten() {
        if let Some(v) = line.strip_prefix("out_time_ms=") {
            if let Ok(us) = v.trim().parse::<f64>() {
                out_time_us = us;
            }
        } else if let Some(v) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = v.trim().parse::<f64>() {
                out_time_us = us;
            }
        } else if let Some(v) = line.strip_prefix("out_time=") {
            // Format: HH:MM:SS.microseconds
            let parts: Vec<&str> = v.trim().split(':').collect();
            if parts.len() == 3 {
                let h: f64 = parts[0].parse().unwrap_or(0.0);
                let m: f64 = parts[1].parse().unwrap_or(0.0);
                let s: f64 = parts[2].parse().unwrap_or(0.0);
                out_time_us = (h * 3600.0 + m * 60.0 + s) * 1_000_000.0;
            }
        } else if line.starts_with("progress=") {
            if duration > 0.05 && last_emit.elapsed().as_millis() > 400 {
                let done = (out_time_us / 1_000_000.0).max(0.0).min(duration);
                let percent = ((done / duration) * 100.0).clamp(0.0, 99.0);
                let elapsed = started.elapsed().as_secs_f64().max(0.001);
                let rate = done / elapsed;
                let remaining = if rate > 0.05 {
                    ((duration - done) / rate).max(0.0)
                } else if percent < 1.0 {
                    duration
                } else {
                    0.0
                };
                let eta_label = if remaining >= 60.0 {
                    format!(
                        "~{m}m {s}s left",
                        m = (remaining / 60.0).floor() as i64,
                        s = (remaining % 60.0).ceil() as i64
                    )
                } else {
                    format!("~{:.0}s left", remaining)
                };
                emit_progress(
                    app,
                    source,
                    percent,
                    remaining,
                    &format!("{percent:.1}% · {eta_label}"),
                );
                last_emit = Instant::now();
            }
        }
    }

    emit_progress(app, source, 99.5, 0.0, "Finalizing preview file…");

    let status = child
        .wait()
        .map_err(|e| format!("proxy ffmpeg wait: {e}"))?;
    if !status.success() {
        let mut err = String::new();
        if let Some(ref mut s) = stderr_pipe {
            let _ = std::io::Read::read_to_string(s, &mut err);
        }
        return Err(if err.trim().is_empty() {
            "ffmpeg proxy encode failed".into()
        } else {
            err
        });
    }
    Ok(())
}

fn proxy_token(path: &str) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    if let Ok(m) = std::fs::metadata(path) {
        m.len().hash(&mut hasher);
        if let Ok(modified) = m.modified() {
            if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                dur.as_secs().hash(&mut hasher);
            }
        }
    }
    format!("{:x}", hasher.finish())
}

fn is_browser_friendly_codec(codec: &str) -> bool {
    let c = codec.to_lowercase();
    c.contains("h264")
        || c.contains("avc")
        || c.contains("vp8")
        || c.contains("vp9")
        || c.contains("av01")
        || c.contains("av1")
}

/// Cached hardware H.264 encoder pick (nvenc → qsv → amf → mf → libx264).
fn selected_h264_encoder(ffmpeg: &Path) -> &'static str {
    use std::sync::OnceLock;
    static ENC: OnceLock<String> = OnceLock::new();
    ENC.get_or_init(|| {
        let candidates: &[(&str, &[&str])] = &[
            (
                "h264_nvenc",
                &[
                    "-f", "lavfi", "-i", "color=c=black:s=320x240:d=0.2",
                    "-frames:v", "2", "-c:v", "h264_nvenc", "-preset", "p1",
                    "-rc", "constqp", "-qp", "28", "-f", "null", "-",
                ],
            ),
            (
                "h264_qsv",
                &[
                    "-f", "lavfi", "-i", "color=c=black:s=320x240:d=0.2",
                    "-frames:v", "2", "-c:v", "h264_qsv", "-preset", "veryfast",
                    "-global_quality", "28", "-f", "null", "-",
                ],
            ),
            (
                "h264_amf",
                &[
                    "-f", "lavfi", "-i", "color=c=black:s=320x240:d=0.2",
                    "-frames:v", "2", "-c:v", "h264_amf", "-quality", "speed",
                    "-rc", "cqp", "-qp_i", "28", "-qp_p", "28", "-f", "null", "-",
                ],
            ),
            (
                "h264_mf",
                &[
                    "-f", "lavfi", "-i", "color=c=black:s=320x240:d=0.2",
                    "-frames:v", "2", "-c:v", "h264_mf", "-f", "null", "-",
                ],
            ),
        ];
        for (name, args) in candidates {
            let ok = Command::new(ffmpeg)
                .args(*args)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                eprintln!("[NovaBlend] preview encoder: {name}");
                return (*name).to_string();
            }
        }
        eprintln!("[NovaBlend] preview encoder: libx264 (CPU fallback)");
        "libx264".to_string()
    })
    .as_str()
}

fn encoder_video_args(encoder: &str) -> Vec<String> {
    match encoder {
        "h264_nvenc" => vec![
            "-c:v".into(), "h264_nvenc".into(),
            "-preset".into(), "p1".into(),
            "-rc".into(), "constqp".into(),
            "-qp".into(), "28".into(),
        ],
        "h264_qsv" => vec![
            "-c:v".into(), "h264_qsv".into(),
            "-preset".into(), "veryfast".into(),
            "-global_quality".into(), "28".into(),
        ],
        "h264_amf" => vec![
            "-c:v".into(), "h264_amf".into(),
            "-quality".into(), "speed".into(),
            "-rc".into(), "cqp".into(),
            "-qp_i".into(), "28".into(),
            "-qp_p".into(), "28".into(),
        ],
        "h264_mf" => vec!["-c:v".into(), "h264_mf".into()],
        _ => vec![
            "-c:v".into(), "libx264".into(),
            "-preset".into(), "ultrafast".into(),
            "-crf".into(), "28".into(),
        ],
    }
}

/// Bake display-matrix into pixels. Empirically phone "rotation of -90" → transpose=1.
fn orientation_vf(rotation: i32, max_short_edge: i32) -> String {
    let r = normalize_rotation(rotation);
    let transpose = match r {
        -90 | 270 => "transpose=1,",
        90 | -270 => "transpose=2,",
        180 | -180 => "transpose=1,transpose=1,",
        _ => "",
    };
    format!(
        "{transpose}scale='if(gt(iw,ih),-2,min({max_short_edge}\\,iw))':'if(gt(iw,ih),min({max_short_edge}\\,ih),-2)':flags=fast_bilinear,format=yuv420p,setsar=1"
    )
}

fn emit_proxy_ready(app: &AppHandle, source: &str, preview: &str, stage: &str, message: &str) {
    use tauri::Emitter;
    let _ = app.emit(
        "proxy-ready",
        ProxyReadyEvent {
            source_path: source.to_string(),
            preview_path: preview.to_string(),
            stage: stage.to_string(),
            message: message.to_string(),
        },
    );
}

fn set_below_normal_priority(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        cmd.creation_flags(BELOW_NORMAL_PRIORITY_CLASS);
    }
    let _ = cmd;
}

fn encode_proxy_window(
    app: &AppHandle,
    ffmpeg: &Path,
    path: &str,
    out: &Path,
    start: f64,
    duration: f64,
    rotation: i32,
    low_priority: bool,
    label: &str,
) -> Result<(), String> {
    let encoder = selected_h264_encoder(ffmpeg);
    // Encode to a temp name and rename at the end, so a stopped or crashed job
    // never leaves a truncated file that later looks like a finished proxy.
    let tmp = out.with_extension("part.mp4");
    let out_str = tmp.to_string_lossy().to_string();
    let vf = orientation_vf(rotation, 540);
    emit_progress(app, path, 1.0, duration, label);
    // The long full-length proxy keeps most of the CPU free for the user
    // (it used to take every core for the whole video length).
    let bg_threads = std::thread::available_parallelism()
        .map(|n| (n.get() / 3).max(2))
        .unwrap_or(2)
        .to_string();

    let mut args: Vec<String> = vec![
        "-y".into(),
        "-hide_banner".into(),
        "-fflags".into(),
        "+fastseek".into(),
        "-noautorotate".into(),
        "-ss".into(),
        format!("{start:.3}"),
        "-t".into(),
        format!("{duration:.3}"),
        "-i".into(),
        path.to_string(),
        "-r".into(),
        "30".into(),
        "-g".into(),
        "30".into(),
        "-vf".into(),
        vf,
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-metadata:s:v:0".into(),
        "rotate=0".into(),
    ];
    args.extend(encoder_video_args(encoder));
    args.extend([
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "96k".into(),
        "-ac".into(),
        "2".into(),
        "-movflags".into(),
        "+faststart".into(),
    ]);
    if low_priority {
        // Decoder threads go before -i, encoder threads before the output.
        let at = args.iter().position(|a| a == "-i").unwrap_or(0);
        args.splice(at..at, ["-threads".to_string(), bg_threads.clone()]);
        args.extend(["-threads".to_string(), bg_threads.clone()]);
    }
    args.push(out_str);
    let result = encode_proxy_run(app, ffmpeg, args, path, duration, low_priority);
    match result {
        Ok(()) => std::fs::rename(&tmp, out).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("proxy rename: {e}")
        }),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn encode_proxy_run(
    app: &AppHandle,
    ffmpeg: &Path,
    args: Vec<String>,
    path: &str,
    duration: f64,
    low_priority: bool,
) -> Result<(), String> {
    if low_priority {
        // Custom spawn with below-normal priority
        use std::io::{BufRead, BufReader};
        use std::time::Instant;
        let mut prog_args = args.clone();
        prog_args.push("-progress".into());
        prog_args.push("pipe:1".into());
        prog_args.push("-nostats".into());
        let mut cmd = Command::new(ffmpeg);
        cmd.args(&prog_args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        set_below_normal_priority(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| format!("proxy spawn: {e}"))?;
        let stdout = child.stdout.take().ok_or("ffmpeg stdout missing")?;
        let mut stderr_pipe = child.stderr.take();
        let started = Instant::now();
        let mut last_emit = Instant::now();
        let mut out_time_us = 0.0_f64;
        for line in BufReader::new(stdout).lines().flatten() {
            if let Some(v) = line.strip_prefix("out_time_ms=") {
                if let Ok(us) = v.trim().parse::<f64>() {
                    out_time_us = us;
                }
            } else if line.starts_with("progress=")
                && duration > 0.05
                && last_emit.elapsed().as_millis() > 400
            {
                let done = (out_time_us / 1_000_000.0).max(0.0).min(duration);
                let percent = ((done / duration) * 100.0).clamp(0.0, 99.0);
                let elapsed = started.elapsed().as_secs_f64().max(0.001);
                let rate = done / elapsed;
                let remaining = if rate > 0.05 {
                    ((duration - done) / rate).max(0.0)
                } else {
                    0.0
                };
                emit_progress(
                    app,
                    path,
                    percent,
                    remaining,
                    &format!("{percent:.1}% · proxy"),
                );
                last_emit = Instant::now();
            }
        }
        let status = child.wait().map_err(|e| format!("proxy wait: {e}"))?;
        if !status.success() {
            let mut err = String::new();
            if let Some(ref mut s) = stderr_pipe {
                let _ = std::io::Read::read_to_string(s, &mut err);
            }
            return Err(if err.trim().is_empty() {
                "proxy encode failed".into()
            } else {
                err
            });
        }
        Ok(())
    } else {
        run_ffmpeg_with_progress(app, ffmpeg, args, path, duration.max(0.1)).map(|_| ())
    }
}

fn write_proxy_thumb(ffmpeg: &Path, proxy: &str, thumb: &Path) {
    let _ = Command::new(ffmpeg)
        .args([
            "-y",
            "-hide_banner",
            "-ss",
            "0.4",
            "-i",
            proxy,
            "-frames:v",
            "1",
            "-q:v",
            "4",
            &thumb.to_string_lossy(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Fast path / manual: H.264 untouched; HEVC builds (or returns) a proxy.
/// Prefer `start_background_proxy` for long phone HEVC (head then full).
pub fn create_preview_proxy(app: &AppHandle, path: &str) -> Result<String, String> {
    let probe = probe_media(app, path)?;
    if !probe.has_video {
        return Ok(path.to_string());
    }
    if is_browser_friendly_codec(&probe.codec) {
        emit_progress(app, path, 100.0, 0.0, "Ready");
        return Ok(path.to_string());
    }

    let token = proxy_token(path);
    let dir = proxies_dir()?;
    let full = dir.join(format!("{token}_preview.mp4"));
    let head = dir.join(format!("{token}_head.mp4"));
    let full_str = full.to_string_lossy().to_string();
    let head_str = head.to_string_lossy().to_string();

    if full.exists() && full.metadata().map(|m| m.len() > 64_000).unwrap_or(false) {
        emit_progress(app, path, 100.0, 0.0, "Ready (cached)");
        return Ok(full_str);
    }
    if head.exists() && head.metadata().map(|m| m.len() > 24_000).unwrap_or(false) {
        emit_progress(app, path, 100.0, 0.0, "Ready · edit head");
        return Ok(head_str);
    }

    let ffmpeg = resolve_ffmpeg_path(app)?;
    let head_dur = probe.duration.min(60.0).max(4.0);
    encode_proxy_window(
        app,
        &ffmpeg,
        path,
        &head,
        0.0,
        head_dur,
        probe.rotation,
        false,
        &format!("Edit head 0–{head_dur:.0}s…"),
    )?;
    write_proxy_thumb(&ffmpeg, &head_str, &dir.join(format!("{token}_thumb.jpg")));
    emit_progress(app, path, 100.0, 0.0, "Ready · edit head");
    emit_proxy_ready(app, path, &head_str, "head", "Edit head ready");
    Ok(head_str)
}

/// Stage A (≤60s head) then Stage B (full, low-priority). Emits `proxy-ready`.
pub fn start_background_proxy(app: &AppHandle, path: &str) -> Result<String, String> {
    let probe = probe_media(app, path)?;
    if !probe.has_video || is_browser_friendly_codec(&probe.codec) {
        emit_progress(app, path, 100.0, 0.0, "Ready");
        emit_proxy_ready(app, path, path, "native", "Using original");
        return Ok(path.to_string());
    }

    let token = proxy_token(path);
    let dir = proxies_dir()?;
    let full = dir.join(format!("{token}_preview.mp4"));
    let head = dir.join(format!("{token}_head.mp4"));
    let full_str = full.to_string_lossy().to_string();
    let head_str = head.to_string_lossy().to_string();
    let thumb = dir.join(format!("{token}_thumb.jpg"));

    if full.exists() && full.metadata().map(|m| m.len() > 64_000).unwrap_or(false) {
        emit_progress(app, path, 100.0, 0.0, "Ready (cached)");
        emit_proxy_ready(app, path, &full_str, "full", "Cached full proxy");
        return Ok(full_str);
    }

    let ffmpeg = resolve_ffmpeg_path(app)?;
    let head_dur = probe.duration.min(60.0).max(4.0);

    if !(head.exists() && head.metadata().map(|m| m.len() > 24_000).unwrap_or(false)) {
        encode_proxy_window(
            app,
            &ffmpeg,
            path,
            &head,
            0.0,
            head_dur,
            probe.rotation,
            false,
            &format!("Edit head 0–{head_dur:.0}s…"),
        )?;
        write_proxy_thumb(&ffmpeg, &head_str, &thumb);
    }
    emit_progress(app, path, 35.0, probe.duration, "Edit head ready — full proxy…");
    emit_proxy_ready(app, path, &head_str, "head", "Edit head ready");

    // Stage B: full proxy at low priority (may take a while; UI already editable)
    if probe.duration > head_dur + 1.0 {
        encode_proxy_window(
            app,
            &ffmpeg,
            path,
            &full,
            0.0,
            probe.duration,
            probe.rotation,
            true,
            "Full edit proxy…",
        )?;
        write_proxy_thumb(&ffmpeg, &full_str, &thumb);
        emit_progress(app, path, 100.0, 0.0, "Ready · full proxy");
        emit_proxy_ready(app, path, &full_str, "full", "Full proxy ready");
        Ok(full_str)
    } else {
        let _ = std::fs::copy(&head, &full);
        emit_progress(app, path, 100.0, 0.0, "Ready · edit proxy");
        emit_proxy_ready(app, path, &head_str, "full", "Proxy ready");
        Ok(head_str)
    }
}

/// Small, keyframe-dense copy used ONLY while the user drags the playhead or
/// a trim edge. Seeking the original (e.g. 2.8K HEVC, keyframe every few
/// seconds) decodes many big frames per jump (~120–260 ms → ~6 fps scrub).
/// Here every 12th frame is a keyframe and frames are ~432p, so a jump is a
/// few ms of decoding. Built once at low priority, cached in the proxies dir.
pub fn create_scrub_copy(app: &AppHandle, path: &str) -> Result<String, String> {
    let token = proxy_token(path);
    let dir = proxies_dir()?;
    let out = dir.join(format!("{token}_scrub.mp4"));
    let out_str = out.to_string_lossy().to_string();
    if out.exists() && out.metadata().map(|m| m.len() > 16_000).unwrap_or(false) {
        return Ok(out_str);
    }
    let probe = probe_media(app, path)?;
    if !probe.has_video {
        return Err("no video stream".into());
    }
    let ffmpeg = resolve_ffmpeg_path(app)?;
    let tmp = out.with_extension("part.mp4");
    let threads = std::thread::available_parallelism()
        .map(|n| (n.get() / 3).max(2))
        .unwrap_or(2)
        .to_string();
    let args: Vec<String> = vec![
        "-y".into(),
        "-hide_banner".into(),
        "-v".into(),
        "error".into(),
        // Software decode measured fastest here (hwaccel auto: 2–3x slower;
        // QSV scaling fails). Below-normal priority keeps the UI responsive.
        "-noautorotate".into(),
        "-i".into(),
        path.to_string(),
        "-an".into(),
        "-sn".into(),
        "-vf".into(),
        orientation_vf(probe.rotation, 432),
        "-fpsmax".into(),
        "30".into(),
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "faster".into(),
        "-tune".into(),
        "fastdecode".into(),
        "-crf".into(),
        "31".into(),
        "-g".into(),
        "12".into(),
        "-bf".into(),
        "0".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-metadata:s:v:0".into(),
        "rotate=0".into(),
        "-movflags".into(),
        "+faststart".into(),
        "-threads".into(),
        threads,
        tmp.to_string_lossy().to_string(),
    ];
    let mut cmd = Command::new(&ffmpeg);
    cmd.args(&args).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    }
    let output = cmd.output().map_err(|e| format!("scrub copy: {e}"))?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&tmp);
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("scrub copy failed: {}", err.lines().last().unwrap_or("")));
    }
    std::fs::rename(&tmp, &out).map_err(|e| format!("scrub copy rename: {e}"))?;
    Ok(out_str)
}

pub fn preview_thumb_path(preview_path: &str) -> Option<String> {
    let name = Path::new(preview_path).file_stem()?.to_string_lossy();
    let token = name
        .strip_suffix("_preview")
        .or_else(|| name.strip_suffix("_head"))?;
    let thumb = proxies_dir().ok()?.join(format!("{token}_thumb.jpg"));
    if thumb.exists() {
        Some(thumb.to_string_lossy().to_string())
    } else {
        None
    }
}

/// Cache token for filmstrip frames: path + size + mtime (same inputs as the
/// waveform cache), so a file replaced at the same path never serves stale thumbs.
fn film_token(path: &str) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    if let Ok(m) = std::fs::metadata(path) {
        m.len().hash(&mut h);
        if let Ok(t) = m.modified() {
            if let Ok(d) = t.duration_since(std::time::UNIX_EPOCH) {
                d.as_secs().hash(&mut h);
            }
        }
    }
    format!("{:x}", h.finish())
}

/// Latest scroll/zoom generation seen from the timeline. Requests tagged with an
/// older generation are dropped before they spawn FFmpeg.
static FILM_GENERATION: AtomicU64 = AtomicU64::new(0);
/// Unique suffix for temp output files (two jobs for the same frame never collide).
static FILM_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// True while the preview is playing: filmstrip work drops to 1 idle-priority
/// process so it never starves playback.
static FILM_PLAYBACK_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Bounded pool for concurrent filmstrip FFmpeg processes.
struct FilmPool {
    in_use: Mutex<usize>,
    cv: Condvar,
    /// Limit while paused: (cpus / 2) clamped to 4..=6.
    max_paused: usize,
}

fn film_pool() -> &'static FilmPool {
    static POOL: OnceLock<FilmPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(8);
        FilmPool {
            in_use: Mutex::new(0),
            cv: Condvar::new(),
            max_paused: (cpus / 2).clamp(4, 6),
        }
    })
}

fn film_playback_active() -> bool {
    FILM_PLAYBACK_ACTIVE.load(Ordering::Acquire)
}

/// No new filmstrip FFmpeg for this long after Play is pressed, so the preview
/// gets the CPU / disk / decoder to seek and start smoothly.
const FILM_PLAY_GRACE: std::time::Duration = std::time::Duration::from_millis(500);
/// When playback last started (None while paused).
static FILM_PLAYBACK_SINCE: Mutex<Option<std::time::Instant>> = Mutex::new(None);

/// Current concurrency limit: 0 during the play-start grace period, 1 while
/// playing, 4-6 while paused.
fn film_slot_limit(pool: &FilmPool) -> usize {
    if !film_playback_active() {
        return pool.max_paused;
    }
    let since = *FILM_PLAYBACK_SINCE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match since {
        Some(t) if t.elapsed() < FILM_PLAY_GRACE => 0,
        _ => 1,
    }
}

/// Preview started / stopped playing. Pausing wakes waiters so the full limit
/// applies at once. (Waiters re-check every 100ms, which ends the grace period.)
pub fn set_film_playback_active(playing: bool) {
    let prev = FILM_PLAYBACK_ACTIVE.swap(playing, Ordering::AcqRel);
    if prev != playing {
        *FILM_PLAYBACK_SINCE
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = playing.then(std::time::Instant::now);
        film_pool().cv.notify_all();
    }
}

/// Returned slot goes back to the pool on drop (also on early return / panic).
struct FilmSlot;

impl Drop for FilmSlot {
    fn drop(&mut self) {
        let pool = film_pool();
        let mut in_use = pool.in_use.lock().unwrap_or_else(|e| e.into_inner());
        *in_use = in_use.saturating_sub(1);
        // notify_all: waiters re-check both staleness and the (possibly changed) limit.
        pool.cv.notify_all();
    }
}

fn film_is_stale(generation: u64) -> bool {
    generation < FILM_GENERATION.load(Ordering::Acquire)
}

/// Record a newer timeline generation and wake waiters so stale ones can bail out.
/// Returns the current (authoritative) generation, which may be higher than the
/// one passed in (e.g. after a frontend reload).
pub fn bump_film_generation(generation: u64) -> u64 {
    let prev = FILM_GENERATION.fetch_max(generation, Ordering::AcqRel);
    if generation > prev {
        film_pool().cv.notify_all();
    }
    prev.max(generation)
}

/// Wait for a free slot. Returns None as soon as the request becomes stale.
fn acquire_film_slot(generation: u64) -> Option<FilmSlot> {
    let pool = film_pool();
    let mut in_use = pool.in_use.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if film_is_stale(generation) {
            return None;
        }
        if *in_use < film_slot_limit(pool) {
            *in_use += 1;
            return Some(FilmSlot);
        }
        // Timed wait as a safety net; generation / playback changes also notify.
        in_use = pool
            .cv
            .wait_timeout(in_use, std::time::Duration::from_millis(100))
            .map(|(g, _)| g)
            .unwrap_or_else(|e| e.into_inner().0);
    }
}

/// Filmstrip FFmpeg runs at idle priority while playing, below-normal otherwise,
/// and never opens a console window.
fn set_film_process_flags(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        let priority = if film_playback_active() {
            IDLE_PRIORITY_CLASS
        } else {
            BELOW_NORMAL_PRIORITY_CLASS
        };
        cmd.creation_flags(CREATE_NO_WINDOW | priority);
    }
    let _ = cmd;
}

/// Grab the nearest keyframe at `time` from `source` into `out` (atomic rename).
fn run_film_ffmpeg(ffmpeg: &Path, source: &str, time: f64, out: &Path) -> bool {
    // Keyframe-only decode first: same single process, ~2.6x faster on long
    // HEVC (1.8 s -> 0.7 s per cell, measured) and slightly less memory.
    // Files without flagged keyframes give nothing that way: retry normally.
    run_film_ffmpeg_once(ffmpeg, source, time, out, true)
        || run_film_ffmpeg_once(ffmpeg, source, time, out, false)
}

fn run_film_ffmpeg_once(ffmpeg: &Path, source: &str, time: f64, out: &Path, key_only: bool) -> bool {
    let seq = FILM_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = out.with_extension(format!("tmp{seq}.jpg"));
    let tmp_str = tmp.to_string_lossy().to_string();
    let ss = format!("{:.3}", time.max(0.0));
    // -noaccurate_seek + input -ss: decode only the keyframe at/before `time`
    // (no P/B-frame walk). Autorotate stays on (FFmpeg default) so phone footage
    // is upright on the strip.
    let mut args: Vec<&str> = vec!["-y", "-hide_banner", "-loglevel", "error", "-noaccurate_seek"];
    if key_only {
        args.extend(["-skip_frame", "nokey"]);
    }
    args.extend([
        "-ss",
        &ss,
        // One keyframe per process: 1 thread is about as fast and halves contention.
        "-threads",
        "1",
        "-i",
        source,
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        "-frames:v",
        "1",
        "-vf",
        "scale=160:-2",
        "-q:v",
        "5",
        &tmp_str,
    ]);
    let mut cmd = Command::new(ffmpeg);
    set_film_process_flags(&mut cmd);
    let ok = cmd
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);

    let written = ok && tmp.metadata().map(|m| m.len() > 200).unwrap_or(false);
    if written && std::fs::rename(&tmp, out).is_ok() {
        return true;
    }
    let _ = std::fs::remove_file(&tmp);
    // Another job may have produced the same frame in the meantime.
    out.metadata().map(|m| m.len() > 200).unwrap_or(false)
}

/// Result of one filmstrip request. `stale` = dropped because a newer timeline
/// generation exists; `generation` is Rust's current (authoritative) value so the
/// frontend can resync after a reload and retry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmFrameResult {
    pub path: Option<String>,
    pub stale: bool,
    pub generation: u64,
}

fn film_hit(out: &Path) -> FilmFrameResult {
    FilmFrameResult {
        path: Some(out.to_string_lossy().to_string()),
        stale: false,
        generation: FILM_GENERATION.load(Ordering::Acquire),
    }
}

fn film_stale() -> FilmFrameResult {
    FilmFrameResult {
        path: None,
        stale: true,
        generation: FILM_GENERATION.load(Ordering::Acquire),
    }
}

/// Extract one filmstrip JPEG via FFmpeg (works for HEVC; HTMLVideo often blacks out).
///
/// - Disk-cache hits return immediately, before any generation check.
/// - `generation`: timeline scroll/zoom generation; stale requests return
///   `stale: true` without spawning FFmpeg.
/// - `fallback_path`: used when `path` has no frame at `time` (e.g. the ~60s HEVC
///   head proxy while the full proxy is still building).
pub fn extract_film_frame(
    app: &AppHandle,
    path: &str,
    time: f64,
    generation: Option<u64>,
    fallback_path: Option<&str>,
) -> Result<FilmFrameResult, String> {
    let out = film_out_path(path, time)?;
    if film_cached(&out) {
        return Ok(film_hit(&out));
    }

    let generation = match generation {
        Some(g) => {
            bump_film_generation(g);
            g
        }
        // Untagged callers are never treated as stale.
        None => u64::MAX,
    };

    // Stale before waiting, and re-checked right after a slot is granted.
    let Some(_slot) = acquire_film_slot(generation) else {
        return Ok(film_stale());
    };
    if film_is_stale(generation) {
        return Ok(film_stale());
    }
    // A job for the same frame (e.g. from an older generation) may have finished
    // while this one waited.
    if out.metadata().map(|m| m.len() > 200).unwrap_or(false) {
        return Ok(film_hit(&out));
    }

    let ffmpeg = resolve_ffmpeg_path(app)?;
    if run_film_ffmpeg(&ffmpeg, path, time, &out) {
        return Ok(film_hit(&out));
    }

    if let Some(fb) = fallback_path.filter(|fb| !fb.is_empty() && *fb != path) {
        if film_is_stale(generation) {
            return Ok(film_stale());
        }
        // Cached under the primary path's key: once the full proxy replaces the
        // head proxy the path (and key) changes and frames are re-read from it.
        if run_film_ffmpeg(&ffmpeg, fb, time, &out) {
            return Ok(film_hit(&out));
        }
    }

    Err(format!("FFmpeg produced no frame at {time:.2}s"))
}

/// Disk-cache file for one filmstrip frame (0.5s buckets). Shared by the
/// single-frame and batch paths.
fn film_out_path(path: &str, time: f64) -> Result<PathBuf, String> {
    let bucket = (time.max(0.0) * 2.0).floor() / 2.0;
    Ok(proxies_dir()?.join(format!("{}_f_{bucket:.1}.jpg", film_token(path))))
}

fn film_cached(out: &Path) -> bool {
    out.metadata().map(|m| m.len() > 200).unwrap_or(false)
}

/* ------------------------------------------------------------------------ */
/* Batch range extraction                                                    */
/* ------------------------------------------------------------------------ */

/// Batch only pays off for close cells: every process costs ~350-450ms to start
/// and parse a long MP4's index, then each keyframe in the range costs ~70ms to
/// decode (measured on an 83-min 1290x2796 HEVC file with 1s keyframes). Past
/// ~4s per cell the batch decodes more keyframes than it saves.
pub const FILM_BATCH_MIN_FRAMES: usize = 3;
pub const FILM_BATCH_MAX_SPAN: f64 = 120.0;
pub const FILM_BATCH_MAX_AVG_GAP: f64 = 4.0;
/// Each batch is split into at most this many contiguous chunks run in parallel
/// (each one still takes a slot from the shared pool).
const FILM_BATCH_MAX_CHUNKS: usize = 4;
/// Aim for about this many cells per chunk.
const FILM_BATCH_CELLS_PER_CHUNK: usize = 4;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmBatchFrame {
    /// Requested time (as sent by the frontend).
    pub time: f64,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmBatchResult {
    pub frames: Vec<FilmBatchFrame>,
    /// Some work was dropped because a newer generation exists (or playback started).
    pub stale: bool,
    /// Rust's current (authoritative) generation.
    pub generation: u64,
}

/// `times` must be sorted ascending.
pub fn film_batch_eligible(times: &[f64]) -> bool {
    if times.len() < FILM_BATCH_MIN_FRAMES {
        return false;
    }
    let span = times[times.len() - 1] - times[0];
    span <= FILM_BATCH_MAX_SPAN && span / (times.len() - 1) as f64 <= FILM_BATCH_MAX_AVG_GAP
}

/// Decode only the keyframes in `[start, end]` of `source` in one FFmpeg process.
/// Returns `(pts_seconds, jpeg)` pairs in `dir` (caller removes it), or `None` if
/// the job was killed because it became stale / playback started.
fn run_film_keyframe_range(
    ffmpeg: &Path,
    source: &str,
    start: f64,
    end: f64,
    generation: u64,
    dir: &Path,
) -> Option<Vec<(f64, PathBuf)>> {
    use std::io::{BufRead, BufReader};

    let pattern = dir.join("k_%05d.jpg").to_string_lossy().to_string();
    let ss = format!("{:.3}", start.max(0.0));
    // Covers the keyframe at/before `end` plus a little slack.
    let dur = format!("{:.3}", (end - start).max(0.0) + 0.6);

    let mut cmd = Command::new(ffmpeg);
    set_film_process_flags(&mut cmd);
    cmd.args([
        "-y",
        "-hide_banner",
        "-nostats",
        "-loglevel",
        "info", // showinfo logs each frame's pts_time at info level
        // Keyframes only, from the keyframe at/before `start`; absolute timestamps.
        "-noaccurate_seek",
        "-skip_frame",
        "nokey",
        "-copyts",
        "-ss",
        &ss,
        "-t",
        &dur,
        "-threads",
        "2",
        "-i",
        source,
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        // 1 output file per decoded keyframe, in the same order as showinfo lines.
        "-fps_mode",
        "passthrough",
        "-vf",
        "showinfo,scale=160:-2",
        "-q:v",
        "5",
        &pattern,
    ])
    .stdout(Stdio::null())
    .stderr(Stdio::piped());

    let mut child = cmd.spawn().ok()?;
    let stderr = child.stderr.take()?;
    let reader = std::thread::spawn(move || {
        let mut pts = Vec::new();
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if !line.contains("showinfo") {
                continue;
            }
            if let Some(rest) = line.split("pts_time:").nth(1) {
                if let Some(v) = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse::<f64>().ok())
                {
                    pts.push(v);
                }
            }
        }
        pts
    });

    // Kill the batch as soon as it is stale or playback starts.
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if film_is_stale(generation) || film_playback_active() {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            Err(_) => break,
        }
    }
    let pts = reader.join().unwrap_or_default();

    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.extension().map(|x| x == "jpg").unwrap_or(false))
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    Some(pts.into_iter().zip(files).collect())
}

/// Keyframe for a requested time: the last one at/before it (what
/// `-noaccurate_seek` gives the single-frame path), else the closest one.
fn pick_keyframe(keyframes: &[(f64, PathBuf)], t: f64) -> Option<&PathBuf> {
    keyframes
        .iter()
        .filter(|(p, _)| *p <= t + 0.25)
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .or_else(|| {
            keyframes
                .iter()
                .min_by(|a, b| (a.0 - t).abs().total_cmp(&(b.0 - t).abs()))
        })
        .map(|(_, f)| f)
}

/// Copy `src` into the shared cache file `out` atomically.
fn commit_film_copy(src: &Path, out: &Path) -> bool {
    if film_cached(out) {
        return true;
    }
    let seq = FILM_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = out.with_extension(format!("tmp{seq}.jpg"));
    if std::fs::copy(src, &tmp).is_ok() && std::fs::rename(&tmp, out).is_ok() {
        return true;
    }
    let _ = std::fs::remove_file(&tmp);
    film_cached(out)
}

/// One contiguous chunk of a batch: 1 slot, 1 FFmpeg process. Returns the frames
/// it committed and whether it was dropped as stale.
fn run_film_batch_chunk(
    ffmpeg: &Path,
    path: &str,
    fallback_path: Option<&str>,
    chunk: &[(f64, PathBuf)],
    generation: u64,
) -> (Vec<FilmBatchFrame>, bool) {
    let mut frames = Vec::new();
    let Some(_slot) = acquire_film_slot(generation) else {
        return (frames, true);
    };
    if film_is_stale(generation) || film_playback_active() {
        return (frames, true);
    }

    // Another job may have produced some of these while we waited.
    let mut todo: Vec<&(f64, PathBuf)> = Vec::new();
    for item in chunk {
        if film_cached(&item.1) {
            frames.push(FilmBatchFrame {
                time: item.0,
                path: item.1.to_string_lossy().to_string(),
            });
        } else {
            todo.push(item);
        }
    }
    if todo.is_empty() {
        return (frames, false);
    }

    let start = todo[0].0;
    let end = todo[todo.len() - 1].0;
    let mut sources = vec![path];
    if let Some(fb) = fallback_path.filter(|fb| !fb.is_empty() && *fb != path) {
        sources.push(fb); // e.g. the HEVC head proxy has no frames past ~60s
    }

    for source in sources {
        let seq = FILM_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let Ok(dir) = proxies_dir().map(|d| d.join(format!("filmbatch_{}_{seq}", std::process::id())))
        else {
            break;
        };
        if std::fs::create_dir_all(&dir).is_err() {
            break;
        }
        let Some(keyframes) = run_film_keyframe_range(ffmpeg, source, start, end, generation, &dir)
        else {
            let _ = std::fs::remove_dir_all(&dir);
            return (frames, true);
        };
        let mut done = 0;
        for (t, out) in todo.iter().map(|x| (x.0, &x.1)) {
            if let Some(src) = pick_keyframe(&keyframes, t) {
                if commit_film_copy(src, out) {
                    done += 1;
                    frames.push(FilmBatchFrame {
                        time: t,
                        path: out.to_string_lossy().to_string(),
                    });
                }
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
        if done > 0 {
            break;
        }
    }
    (frames, false)
}

/// Fill many filmstrip cells of one clip with as few FFmpeg launches as
/// possible. Cache hits return at once; close-together misses are decoded
/// keyframe-only in parallel contiguous chunks (1 process each). Anything
/// ineligible (few / far-apart cells) or requested during playback goes through
/// the single-frame path instead.
pub fn extract_film_batch(
    app: &AppHandle,
    path: &str,
    fallback_path: Option<&str>,
    times: Vec<f64>,
    generation: Option<u64>,
) -> Result<FilmBatchResult, String> {
    let mut times: Vec<f64> = times.into_iter().filter(|t| t.is_finite()).collect();
    times.sort_by(f64::total_cmp);

    let mut frames = Vec::new();
    let mut missing: Vec<(f64, PathBuf)> = Vec::new();
    for t in times {
        let out = film_out_path(path, t)?;
        if film_cached(&out) {
            frames.push(FilmBatchFrame {
                time: t,
                path: out.to_string_lossy().to_string(),
            });
        } else if !missing.iter().any(|(_, o)| *o == out) {
            missing.push((t, out));
        }
    }

    let gen = match generation {
        Some(g) => {
            bump_film_generation(g);
            g
        }
        None => u64::MAX,
    };
    let result = |frames: Vec<FilmBatchFrame>, stale: bool| FilmBatchResult {
        frames,
        stale,
        generation: FILM_GENERATION.load(Ordering::Acquire),
    };
    if missing.is_empty() {
        return Ok(result(frames, false));
    }
    if film_is_stale(gen) {
        return Ok(result(frames, true));
    }

    let miss_times: Vec<f64> = missing.iter().map(|(t, _)| *t).collect();
    if !film_batch_eligible(&miss_times) && !film_playback_active() {
        // Scattered misses (typical in a partly cached area): return the disk
        // hits now and leave the rest to the frontend's single-frame queue,
        // which already runs them in parallel within its usual limit. Doing
        // them here one after another made such areas take ~10 s.
        return Ok(result(frames, false));
    }
    if film_playback_active() {
        // Playing: unchanged (one at a time, idle priority via the pool).
        let mut stale = false;
        for (t, _) in &missing {
            match extract_film_frame(app, path, *t, generation, fallback_path) {
                Ok(r) if r.stale => {
                    stale = true;
                    break;
                }
                Ok(FilmFrameResult { path: Some(p), .. }) => {
                    frames.push(FilmBatchFrame { time: *t, path: p })
                }
                _ => {}
            }
        }
        return Ok(result(frames, stale));
    }

    let ffmpeg = resolve_ffmpeg_path(app)?;
    let n_chunks = missing
        .len()
        .div_ceil(FILM_BATCH_CELLS_PER_CHUNK)
        .clamp(1, FILM_BATCH_MAX_CHUNKS);
    let per_chunk = missing.len().div_ceil(n_chunks);

    let mut stale = false;
    std::thread::scope(|scope| {
        let handles: Vec<_> = missing
            .chunks(per_chunk)
            .map(|chunk| {
                let ffmpeg = &ffmpeg;
                scope.spawn(move || run_film_batch_chunk(ffmpeg, path, fallback_path, chunk, gen))
            })
            .collect();
        for h in handles {
            if let Ok((f, s)) = h.join() {
                frames.extend(f);
                stale |= s;
            }
        }
    });

    Ok(result(frames, stale))
}

fn waveforms_dir() -> Result<PathBuf, String> {
    let dir = exe_workdir()?.join("waveforms");
    std::fs::create_dir_all(&dir).map_err(|e| format!("waveforms dir: {e}"))?;
    Ok(dir)
}

fn wave_cache_key(path: &str, start: f64, duration: f64, buckets: usize) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    if let Ok(m) = std::fs::metadata(path) {
        m.len().hash(&mut h);
        if let Ok(t) = m.modified() {
            if let Ok(d) = t.duration_since(std::time::UNIX_EPOCH) {
                d.as_secs().hash(&mut h);
            }
        }
    }
    ((start * 100.0) as i64).hash(&mut h);
    ((duration * 100.0) as i64).hash(&mut h);
    buckets.hash(&mut h);
    // v2: absolute peaks (v1 was normalised per window).
    "wave-v2-abs".hash(&mut h);
    format!("{:x}", h.finish())
}

static WAVE_SLOTS: std::sync::Mutex<u32> = std::sync::Mutex::new(2);

fn with_wave_slot<R>(f: impl FnOnce() -> R) -> R {
    loop {
        {
            let mut n = WAVE_SLOTS.lock().unwrap_or_else(|e| e.into_inner());
            if *n > 0 {
                *n -= 1;
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
    let result = f();
    let mut n = WAVE_SLOTS.lock().unwrap_or_else(|e| e.into_inner());
    *n += 1;
    result
}

/// CapCut-style windowed peaks — never loads the whole media file into memory.
pub fn get_waveform_window(
    app: &AppHandle,
    path: &str,
    start_sec: f64,
    duration_sec: f64,
    buckets: usize,
) -> Result<Vec<f32>, String> {
    let buckets = buckets.clamp(8, 4096);
    let start = start_sec.max(0.0);
    let duration = duration_sec.max(0.05).min(120.0);
    let key = wave_cache_key(path, start, duration, buckets);
    let cache = waveforms_dir()?.join(format!("{key}.bin"));
    if cache.exists() {
        if let Ok(bytes) = std::fs::read(&cache) {
            if bytes.len() == buckets * 4 {
                let mut out = Vec::with_capacity(buckets);
                for chunk in bytes.chunks_exact(4) {
                    out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                }
                return Ok(out);
            }
        }
    }

    let ffmpeg = resolve_ffmpeg_path(app)?;
    let peaks = with_wave_slot(|| -> Result<Vec<f32>, String> {
        let ss = format!("{start:.3}");
        let td = format!("{duration:.3}");
        let mut child = Command::new(&ffmpeg)
            .args([
                "-v", "error",
                "-ss", &ss,
                "-t", &td,
                "-i", path,
                "-vn",
                "-ac", "1",
                "-ar", "4000",
                "-f", "s16le",
                "pipe:1",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("waveform ffmpeg: {e}"))?;
        let mut stdout = child.stdout.take().ok_or("waveform stdout")?;
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut stdout, &mut bytes)
            .map_err(|e| format!("waveform read: {e}"))?;
        let _ = child.wait();
        if bytes.len() < 4 {
            return Err("No audio in window".into());
        }
        let sample_count = bytes.len() / 2;
        let mut peaks = vec![0.0f32; buckets];
        let block = (sample_count as f64 / buckets as f64).max(1.0);
        for i in 0..buckets {
            let a = (i as f64 * block) as usize;
            let b = (((i + 1) as f64 * block) as usize).min(sample_count);
            let mut peak = 0.0f32;
            for j in a..b {
                let off = j * 2;
                if off + 1 >= bytes.len() {
                    break;
                }
                let s = i16::from_le_bytes([bytes[off], bytes[off + 1]]);
                let v = (s as f32).abs() / 32768.0;
                if v > peak {
                    peak = v;
                }
            }
            peaks[i] = peak;
        }
        // Absolute levels (0..1 of full scale): the timeline draws them on a
        // dB scale, so loud/quiet parts and the clip volume stay comparable.
        Ok(peaks)
    })?;

    let mut flat = Vec::with_capacity(peaks.len() * 4);
    for p in &peaks {
        flat.extend_from_slice(&p.to_le_bytes());
    }
    let _ = std::fs::write(&cache, flat);
    Ok(peaks)
}

/// Grab one frame at `time` and build a short preview video + still jpg (extendable).
pub fn create_freeze_clip(
    app: &AppHandle,
    source: &str,
    time: f64,
    duration: f64,
    fps: f64,
) -> Result<FreezeResult, String> {
    let ffmpeg = resolve_ffmpeg_path(app)?;
    let dir = proxies_dir()?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    // Pictures that can be transparent (PNG, WebP, GIF…) keep their alpha:
    // PNG still (export) + VP9-with-alpha WebM preview (the WebView plays its
    // transparency). JPG / MP4 have no alpha and made it a black box.
    let alpha_image = time <= 0.0005
        && Path::new(source)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| {
                matches!(
                    e.to_ascii_lowercase().as_str(),
                    "png" | "apng" | "webp" | "gif" | "tif" | "tiff" | "ico" | "avif"
                )
            })
            .unwrap_or(false);
    let still = dir.join(format!(
        "freeze_{stamp}.{}",
        if alpha_image { "png" } else { "jpg" }
    ));
    let out = dir.join(format!(
        "freeze_{stamp}.{}",
        if alpha_image { "webm" } else { "mp4" }
    ));
    let t = time.max(0.0);
    let dur = duration.clamp(0.2, 30.0);
    let rate = if fps <= 0.0 { 30.0 } else { fps };

    let still_str = still.to_string_lossy().to_string();
    let out_str = out.to_string_lossy().to_string();
    let ss = format!("{t:.3}");
    let dur_s = format!("{dur:.3}");
    let rate_s = format!("{rate}");

    // 1) Still frame. A picture (JPG/PNG…) has a single frame: "-ss" before
    // the input skips it and nothing is written, so images are read without
    // it (time 0 = no seek; the first frame is the one wanted anyway).
    let grab = |seek: bool| -> Result<bool, String> {
        let _ = std::fs::remove_file(&still);
        let mut args: Vec<&str> = vec!["-y", "-hide_banner"];
        if seek {
            args.extend(["-ss", ss.as_str()]);
        }
        args.extend(["-i", source, "-frames:v", "1"]);
        if !alpha_image {
            args.extend(["-q:v", "2"]);
        }
        args.push(still_str.as_str());
        let status = Command::new(&ffmpeg)
            .args(&args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| format!("freeze still spawn: {e}"))?;
        Ok(status.success()
            && std::fs::metadata(&still).map(|m| m.len() > 0).unwrap_or(false))
    };
    if !grab(t > 0.0005)? {
        return Err("Could not capture freeze frame from this clip.".into());
    }

    // 2) Short preview video (browser); timeline length can exceed this via isStill
    let status2 = if alpha_image {
        Command::new(&ffmpeg)
            .args([
                "-y",
                "-hide_banner",
                "-loop",
                "1",
                "-i",
                &still_str,
                "-t",
                &dur_s,
                "-r",
                &rate_s,
                "-vf",
                "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuva420p",
                "-c:v",
                "libvpx-vp9",
                "-pix_fmt",
                "yuva420p",
                "-b:v",
                "0",
                "-crf",
                "32",
                "-deadline",
                "realtime",
                "-cpu-used",
                "8",
                "-auto-alt-ref",
                "0",
                "-an",
                &out_str,
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| format!("freeze encode spawn: {e}"))?
    } else {
        Command::new(&ffmpeg)
        .args([
            "-y",
            "-hide_banner",
            "-loop",
            "1",
            "-i",
            &still_str,
            "-t",
            &dur_s,
            "-r",
            &rate_s,
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-an",
            &out_str,
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .status()
        .map_err(|e| format!("freeze encode spawn: {e}"))?
    };
    if !status2.success() || !out.exists() {
        return Err("Could not build freeze clip.".into());
    }

    Ok(FreezeResult {
        video_path: out_str,
        still_path: still_str,
    })
}

/// Extract audio from a media file into the proxies folder (no Save dialog).
pub fn extract_media_audio(
    app: &AppHandle,
    source: &str,
    in_point: f64,
    out_point: f64,
) -> Result<String, String> {
    let ffmpeg = resolve_ffmpeg_path(app)?;
    let dir = proxies_dir()?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let out = dir.join(format!("audio_{stamp}.mp3"));
    let out_str = out.to_string_lossy().to_string();
    let start = in_point.max(0.0);
    let dur = (out_point - in_point).abs().max(0.05);
    let ss = format!("{start:.3}");
    let t = format!("{dur:.3}");

    let status = Command::new(&ffmpeg)
        .args([
            "-y",
            "-hide_banner",
            "-ss",
            &ss,
            "-i",
            source,
            "-t",
            &t,
            "-vn",
            "-acodec",
            "libmp3lame",
            "-q:a",
            "2",
            &out_str,
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .status()
        .map_err(|e| format!("extract audio spawn: {e}"))?;
    if !status.success() || !out.exists() {
        return Err("Could not extract audio from this clip.".into());
    }
    Ok(out_str)
}
