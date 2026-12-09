mod ffmpeg_engine;
mod media_server;

use ffmpeg_engine::{ExportRequest, FfmpegResult, FreezeResult, MediaProbe};
use tauri::AppHandle;

#[tauri::command]
fn probe_media(app: AppHandle, path: String) -> Result<MediaProbe, String> {
    ffmpeg_engine::probe_media(&app, &path)
}

/// Light copy used only while scrubbing (see ffmpeg_engine::create_scrub_copy).
#[tauri::command]
async fn create_scrub_copy(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg_engine::create_scrub_copy(&app, &path))
        .await
        .map_err(|e| format!("scrub copy task failed: {e}"))?
}

#[tauri::command]
async fn create_preview_proxy(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::create_preview_proxy(&app, &path)
    })
    .await
    .map_err(|e| format!("proxy task failed: {e}"))?
}

#[tauri::command]
async fn start_background_proxy(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::start_background_proxy(&app, &path)
    })
    .await
    .map_err(|e| format!("background proxy task failed: {e}"))?
}

#[tauri::command]
fn preview_thumb_path(preview_path: String) -> Option<String> {
    ffmpeg_engine::preview_thumb_path(&preview_path)
}

#[tauri::command]
async fn extract_film_frame(
    app: AppHandle,
    path: String,
    time: f64,
    generation: Option<u64>,
    fallback_path: Option<String>,
) -> Result<ffmpeg_engine::FilmFrameResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::extract_film_frame(
            &app,
            &path,
            time,
            generation,
            fallback_path.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("film frame task failed: {e}"))?
}

/// Fill several filmstrip cells of one clip with few FFmpeg launches (paused only).
#[tauri::command]
async fn extract_film_batch(
    app: AppHandle,
    path: String,
    fallback_path: Option<String>,
    times: Vec<f64>,
    generation: Option<u64>,
) -> Result<ffmpeg_engine::FilmBatchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::extract_film_batch(
            &app,
            &path,
            fallback_path.as_deref(),
            times,
            generation,
        )
    })
    .await
    .map_err(|e| format!("film batch task failed: {e}"))?
}

/// Timeline scrolled/zoomed: drop queued filmstrip jobs from older generations.
/// Returns Rust's current generation (authoritative; frontend resyncs to it).
#[tauri::command]
fn bump_film_generation(generation: u64) -> u64 {
    ffmpeg_engine::bump_film_generation(generation)
}

/// Preview playback on/off: throttles filmstrip extraction while playing.
#[tauri::command]
fn set_film_playback_active(playing: bool) {
    ffmpeg_engine::set_film_playback_active(playing);
}

#[tauri::command]
fn get_projects_dir() -> Result<String, String> {
    ffmpeg_engine::projects_dir().map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn get_app_workdir() -> Result<String, String> {
    ffmpeg_engine::exe_workdir().map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn get_media_server_url() -> Result<String, String> {
    media_server::base_url()
}

#[tauri::command]
fn resolve_media_url(path: String) -> Result<String, String> {
    media_server::resolve_url(&path)
}

#[tauri::command]
async fn get_waveform_window(
    app: AppHandle,
    path: String,
    start_sec: f64,
    duration_sec: f64,
    buckets: usize,
) -> Result<Vec<f32>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::get_waveform_window(&app, &path, start_sec, duration_sec, buckets)
    })
    .await
    .map_err(|e| format!("waveform task failed: {e}"))?
}

#[tauri::command]
async fn export_timeline(app: AppHandle, request: ExportRequest) -> Result<FfmpegResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::export_timeline(&app, request)
    })
    .await
    .map_err(|e| format!("export task failed: {e}"))?
}

/// Stop the running export (kills its FFmpeg, no CPU retry).
#[tauri::command]
fn cancel_export() -> bool {
    ffmpeg_engine::cancel_export()
}

#[tauri::command]
async fn extract_audio(app: AppHandle, request: ExportRequest) -> Result<FfmpegResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut req = request;
        req.audio_extract_only = true;
        ffmpeg_engine::export_timeline(&app, req)
    })
    .await
    .map_err(|e| format!("extract task failed: {e}"))?
}

#[tauri::command]
fn split_hint(playhead: f64, clip_start: f64, clip_in: f64, clip_out: f64) -> Result<(f64, f64), String> {
    if playhead <= clip_start {
        return Err("Playhead is before the clip.".into());
    }
    let local = playhead - clip_start;
    let split_src = clip_in + local;
    if split_src <= clip_in || split_src >= clip_out {
        return Err("Playhead is outside the clip range.".into());
    }
    Ok((split_src, split_src))
}

#[tauri::command]
async fn create_freeze_clip(
    app: AppHandle,
    path: String,
    time: f64,
    duration: f64,
    fps: f64,
) -> Result<FreezeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::create_freeze_clip(&app, &path, time, duration, fps)
    })
    .await
    .map_err(|e| format!("freeze task failed: {e}"))?
}

#[tauri::command]
async fn extract_media_audio(
    app: AppHandle,
    path: String,
    in_point: f64,
    out_point: f64,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ffmpeg_engine::extract_media_audio(&app, &path, in_point, out_point)
    })
    .await
    .map_err(|e| format!("extract audio task failed: {e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|_app| {
            media_server::start()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            probe_media,
            create_preview_proxy,
            create_scrub_copy,
            start_background_proxy,
            preview_thumb_path,
            extract_film_frame,
            extract_film_batch,
            bump_film_generation,
            set_film_playback_active,
            get_projects_dir,
            get_app_workdir,
            get_media_server_url,
            resolve_media_url,
            get_waveform_window,
            export_timeline,
            cancel_export,
            extract_audio,
            split_hint,
            create_freeze_clip,
            extract_media_audio
        ])
        .run(tauri::generate_context!())
        .expect("error while running NovaBlend Studio");
}
