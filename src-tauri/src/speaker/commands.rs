// Clocks AI Speech Detection, and capture system audio (speaker output) as a stream of f32 samples.
use crate::speaker::{AudioDevice, SpeakerInput};
use anyhow::Result;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use futures_util::StreamExt;
use hound::{WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::Cursor;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Listener, Manager};
use tauri_plugin_shell::ShellExt;
use tracing::{error, warn};

/// Longest manual recording, whatever the configured maximum.
const MAX_CONTINUOUS_SECS: u64 = 600;

// VAD Configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VadConfig {
    pub enabled: bool,
    pub hop_size: usize,
    pub sensitivity_rms: f32,
    pub peak_threshold: f32,
    pub silence_chunks: usize,
    pub min_speech_chunks: usize,
    pub pre_speech_chunks: usize,
    pub noise_gate_threshold: f32,
    pub max_recording_duration_secs: u64,
}

impl Default for VadConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            hop_size: 1024,
            sensitivity_rms: 0.012, // Much less sensitive - only real speech
            peak_threshold: 0.035,  // Higher threshold - filters clicks/noise
            silence_chunks: 45,     // ~1.0s of silence before stopping
            min_speech_chunks: 7,   // ~0.16s - captures short answers
            pre_speech_chunks: 12,  // ~0.27s - enough to catch word start
            noise_gate_threshold: 0.003, // Stronger noise filtering
            max_recording_duration_secs: 180, // 3 minutes default
        }
    }
}

/// Sent by the frontend when the user turned on on-device speech recognition.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct LocalSttOptions {
    #[serde(default)]
    pub enabled: bool,
}

#[tauri::command]
pub async fn start_system_audio_capture(
    app: AppHandle,
    vad_config: Option<VadConfig>,
    device_id: Option<String>,
    local_stt: Option<LocalSttOptions>,
) -> Result<(), String> {
    let state = app.state::<crate::AudioState>();

    // Reserve the capture slot before any slow work (model load, opening the
    // device), so a second start fails fast and a stop can cancel this one.
    let generation = {
        let guard = state
            .stream_task
            .lock()
            .map_err(|e| format!("Failed to acquire lock: {}", e))?;
        if guard.is_some() || state.starting.swap(true, Ordering::SeqCst) {
            warn!("Capture already running");
            return Err("Capture already running".to_string());
        }
        state.generation.fetch_add(1, Ordering::SeqCst) + 1
    };
    let result = start_capture_reserved(&app, generation, vad_config, device_id, local_stt).await;
    state.starting.store(false, Ordering::SeqCst);
    result
}

/// True while no stop arrived since this start reserved the slot.
fn start_still_wanted(app: &AppHandle, generation: u64) -> bool {
    app.state::<crate::AudioState>()
        .generation
        .load(Ordering::SeqCst)
        == generation
}

async fn start_capture_reserved(
    app: &AppHandle,
    generation: u64,
    vad_config: Option<VadConfig>,
    device_id: Option<String>,
    local_stt: Option<LocalSttOptions>,
) -> Result<(), String> {
    let app = app.clone();
    let state = app.state::<crate::AudioState>();

    // Update VAD config if provided
    if let Some(config) = vad_config {
        let mut vad_cfg = state
            .vad_config
            .lock()
            .map_err(|e| format!("Failed to acquire VAD config lock: {}", e))?;
        *vad_cfg = config;
    }

    // On-device STT replaces the energy VAD + STT round trip in auto-detect
    // mode. Load it before opening the device; any problem falls back to the
    // existing path and tells the frontend why.
    let vad_enabled = state
        .vad_config
        .lock()
        .map_err(|e| format!("Failed to read VAD config: {}", e))?
        .enabled;
    let local_engine = if vad_enabled && local_stt.is_some_and(|o| o.enabled) {
        match crate::local_stt::engine(&app).await {
            Ok(engine) => Some(engine),
            Err(reason) => {
                warn!("On-device STT unavailable, using the STT provider: {}", reason);
                let _ = app.emit("local-stt-fallback", reason);
                None
            }
        }
    } else {
        None
    };

    if !start_still_wanted(&app, generation) {
        return Ok(());
    }

    // Opening the device waits for the driver (up to 5 s on Windows), so do
    // it on a blocking thread instead of an async worker.
    let stream = tauri::async_runtime::spawn_blocking(move || {
        SpeakerInput::new_with_device(device_id).map(|input| input.stream())
    })
    .await
    .map_err(|e| format!("Failed to open system audio: {}", e))?
    .map_err(|e| {
        error!("Failed to create speaker input: {}", e);
        format!("Failed to access system audio: {}", e)
    })?;
    let sr = stream.sample_rate();

    // Validate sample rate
    if !(8000..=96000).contains(&sr) {
        error!("Invalid sample rate: {}", sr);
        return Err(if sr == 0 {
            "Could not open the audio output device. Check that speakers or headphones are connected."
                .to_string()
        } else {
            format!("Invalid sample rate: {}. Expected 8000-96000 Hz", sr)
        });
    }

    // Stop was pressed while the device was opening: dropping the stream
    // releases it.
    if !start_still_wanted(&app, generation) {
        return Ok(());
    }

    let app_clone = app.clone();
    let vad_config = state
        .vad_config
        .lock()
        .map_err(|e| format!("Failed to read VAD config: {}", e))?
        .clone();

    let local_session = match local_engine.map(|engine| super::local::prepare(engine, sr)) {
        Some(Ok(session)) => Some(session),
        Some(Err(reason)) => {
            warn!("On-device STT unavailable, using the STT provider: {}", reason);
            let _ = app.emit("local-stt-fallback", reason);
            None
        }
        None => None,
    };

    // Stop was pressed while the speech engine was preparing.
    if !start_still_wanted(&app, generation) {
        return Ok(());
    }

    // Mark as capturing BEFORE spawning task
    *state
        .is_capturing
        .lock()
        .map_err(|e| format!("Failed to set capturing state: {}", e))? = true;

    // Emit capture started event
    let _ = app_clone.emit("capture-started", sr);

    // Hold the slot lock while spawning and storing the task, so the task's
    // own cleanup (which takes this lock) cannot run before it is stored.
    let mut task_slot = state
        .stream_task
        .lock()
        .map_err(|e| format!("Failed to store task: {}", e))?;
    if !start_still_wanted(&app, generation) {
        return Ok(());
    }
    let task = tokio::spawn(async move {
        // Clears the slot and tells the UI when the capture ends by itself
        // (device lost, stream ended), including on panic. On abort it does
        // nothing, because stop_system_audio_capture bumps the generation first.
        let mut end = CaptureEndGuard {
            app: app_clone.clone(),
            generation,
            finished_normally: false,
        };
        if let Some(session) = local_session {
            super::local::run_local_capture(app_clone.clone(), stream, session).await;
        } else if vad_config.enabled {
            run_vad_capture(app_clone.clone(), stream, sr, vad_config).await;
        } else {
            // A manual recording ends by itself on Stop & Send or the time
            // limit. That is not a lost device, so free the slot quietly.
            end.finished_normally =
                run_continuous_capture(app_clone.clone(), stream, sr, vad_config).await;
        }
        drop(end);
    });
    *task_slot = Some(task);

    Ok(())
}

struct CaptureEndGuard {
    app: AppHandle,
    generation: u64,
    /// The capture ended as intended (manual recording stopped or hit its
    /// limit): free the slot without reporting an error.
    finished_normally: bool,
}

impl Drop for CaptureEndGuard {
    fn drop(&mut self) {
        let state = self.app.state::<crate::AudioState>();
        // A stop or a newer start already owns the slot.
        if state.generation.load(Ordering::SeqCst) != self.generation {
            return;
        }
        if let Ok(mut guard) = state.stream_task.lock() {
            *guard = None;
        }
        if let Ok(mut capturing) = state.is_capturing.lock() {
            *capturing = false;
        }
        if self.finished_normally {
            return;
        }
        warn!("System audio capture ended without a stop request");
        let _ = self.app.emit(
            "capture-ended",
            "System audio capture stopped. The audio device may have been unplugged or changed.",
        );
    }
}

// VAD-enabled capture - OPTIMIZED for real-time speech detection
async fn run_vad_capture(
    app: AppHandle,
    stream: impl StreamExt<Item = f32> + Unpin,
    sr: u32,
    config: VadConfig,
) {
    let mut stream = stream;
    let mut buffer: VecDeque<f32> = VecDeque::new();
    let mut pre_speech: VecDeque<f32> =
        VecDeque::with_capacity(config.pre_speech_chunks * config.hop_size);
    let mut speech_buffer = Vec::new();
    let mut in_speech = false;
    let mut silence_chunks = 0;
    let mut speech_chunks = 0;
    let max_samples = sr as usize * 30; // 30s safety cap per utterance

    while let Some(sample) = stream.next().await {
        buffer.push_back(sample);

        // Process in fixed chunks for VAD analysis
        while buffer.len() >= config.hop_size {
            let mut mono = Vec::with_capacity(config.hop_size);
            for _ in 0..config.hop_size {
                if let Some(v) = buffer.pop_front() {
                    mono.push(v);
                }
            }

            // Apply noise gate BEFORE VAD (critical for accuracy)
            let mono = apply_noise_gate(&mono, config.noise_gate_threshold);

            let (rms, peak) = calculate_audio_metrics(&mono);
            let is_speech = rms > config.sensitivity_rms || peak > config.peak_threshold;

            if is_speech {
                if !in_speech {
                    // Speech START detected
                    in_speech = true;
                    speech_chunks = 0;

                    // Include pre-speech buffer for natural sound
                    speech_buffer.extend(pre_speech.drain(..));

                    let _ = app.emit("speech-start", ());
                }

                speech_chunks += 1;
                speech_buffer.extend_from_slice(&mono);
                silence_chunks = 0; // Reset silence counter on any speech

                // Safety cap: force emit if exceeds 30s
                if speech_buffer.len() > max_samples {
                    let normalized_buffer = normalize_audio_level(&speech_buffer, 0.1);
                    if let Ok(b64) = samples_to_wav_b64(sr, &normalized_buffer) {
                        // let duration = speech_buffer.len() as f32 / sr as f32;
                        let _ = app.emit("speech-detected", b64);
                    }
                    speech_buffer.clear();
                    in_speech = false;
                    speech_chunks = 0;
                }
            } else {
                // Silence detected
                if in_speech {
                    silence_chunks += 1;

                    // Continue collecting during silence (important for natural speech)
                    speech_buffer.extend_from_slice(&mono);

                    // Check if silence duration exceeds threshold
                    if silence_chunks >= config.silence_chunks {
                        // Verify minimum speech duration
                        if speech_chunks >= config.min_speech_chunks && !speech_buffer.is_empty() {
                            // Trim trailing silence (keep ~0.15s for natural ending)
                            let silence_duration_samples = silence_chunks * config.hop_size;
                            let keep_silence_samples = (sr as usize) * 15 / 100; // 0.15s
                            let trim_amount =
                                silence_duration_samples.saturating_sub(keep_silence_samples);

                            if speech_buffer.len() > trim_amount {
                                speech_buffer.truncate(speech_buffer.len() - trim_amount);
                            }

                            // Emit complete speech segment
                            let normalized_buffer = normalize_audio_level(&speech_buffer, 0.1);
                            if let Ok(b64) = samples_to_wav_b64(sr, &normalized_buffer) {
                                // let duration = speech_buffer.len() as f32 / sr as f32;
                                let _ = app.emit("speech-detected", b64);
                            } else {
                                error!("Failed to encode speech to WAV");
                                let _ = app.emit("audio-encoding-error", "Failed to encode speech");
                            }
                        } else {
                            let _ = app.emit(
                                "speech-discarded",
                                "Audio too short (likely background noise)",
                            );
                        }

                        // Reset for next speech detection
                        speech_buffer.clear();
                        in_speech = false;
                        silence_chunks = 0;
                        speech_chunks = 0;
                    }
                } else {
                    // Not in speech yet - maintain rolling pre-speech buffer
                    pre_speech.extend(mono.into_iter());

                    // Trim excess (maintain fixed size)
                    while pre_speech.len() > config.pre_speech_chunks * config.hop_size {
                        pre_speech.pop_front();
                    }

                    // Periodically shrink capacity to prevent memory bloat
                    if pre_speech.len() == config.pre_speech_chunks * config.hop_size {
                        pre_speech.shrink_to_fit();
                    }
                }
            }
        }
    }
}

// Continuous capture (VAD disabled). Returns false only when the audio stream
// ended by itself (device lost), true for a stop or a size/time limit.
async fn run_continuous_capture(
    app: AppHandle,
    stream: impl StreamExt<Item = f32> + Unpin,
    sr: u32,
    config: VadConfig,
) -> bool {
    let mut stream_ended = false;
    let mut stream = stream;
    // Cap at 10 minutes whatever the setting says: a longer clip is hundreds
    // of MB once encoded, which a low-memory laptop cannot hold.
    let max_secs = config.max_recording_duration_secs.min(MAX_CONTINUOUS_SECS);
    let max_samples = (sr as u64 * max_secs) as usize;

    // Grows as audio arrives; preallocating the maximum reserved up to
    // ~700 MB up front for long settings.
    let mut audio_buffer = Vec::with_capacity((sr as usize) * 10);
    let start_time = Instant::now();
    let max_duration = Duration::from_secs(max_secs);

    // Atomic flag for manual stop, plus a notify so a stop is seen right away
    // even when no audio is arriving.
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_flag_for_listener = stop_flag.clone();
    let stop_notify = Arc::new(tokio::sync::Notify::new());
    let stop_notify_for_listener = stop_notify.clone();

    // Listen for manual stop event
    let stop_listener = app.listen("manual-stop-continuous", move |_| {
        stop_flag_for_listener.store(true, Ordering::Release);
        stop_notify_for_listener.notify_one();
    });
    // Removes the listener on every exit, including when the task is aborted.
    struct UnlistenOnDrop(AppHandle, tauri::EventId);
    impl Drop for UnlistenOnDrop {
        fn drop(&mut self) {
            self.0.unlisten(self.1);
        }
    }
    let _unlisten = UnlistenOnDrop(app.clone(), stop_listener);
    let progress_every = sr as usize;

    // Emit recording started
    let _ = app.emit(
        "continuous-recording-start",
        config.max_recording_duration_secs,
    );

    // Accumulate audio until stop, the size cap, the time cap, or the stream ends.
    while !stop_flag.load(Ordering::Acquire) {
        tokio::select! {
            sample_opt = stream.next() => {
                match sample_opt {
                    Some(sample) => {
                        audio_buffer.push(sample);

                        // Once a second: progress, and the time check (no
                        // clock read per sample).
                        if audio_buffer.len() % progress_every == 0 {
                            let elapsed = start_time.elapsed();
                            let _ = app.emit("recording-progress", elapsed.as_secs());
                            if elapsed >= max_duration {
                                break;
                            }
                        }

                        // Check size limit (safety)
                        if audio_buffer.len() >= max_samples {
                            break;
                        }
                    },
                    None => {
                        warn!("Audio stream ended unexpectedly");
                        stream_ended = true;
                        break;
                    }
                }
            }
            _ = stop_notify.notified() => {}
        }
    }

    // Process and emit audio
    if !audio_buffer.is_empty() {
        // let duration = start_time.elapsed().as_secs_f32();

        // Apply noise gate
        let cleaned_audio = apply_noise_gate(&audio_buffer, config.noise_gate_threshold);
        let cleaned_audio = normalize_audio_level(&cleaned_audio, 0.1);

        match samples_to_wav_b64(sr, &cleaned_audio) {
            Ok(b64) => {
                let _ = app.emit("speech-detected", b64);
            }
            Err(e) => {
                error!("Failed to encode continuous audio: {}", e);
                let _ = app.emit("audio-encoding-error", e);
            }
        }
    } else {
        warn!("No audio captured in continuous mode");
        let _ = app.emit("audio-encoding-error", "No audio recorded");
    }

    let _ = app.emit("continuous-recording-stopped", ());
    !stream_ended
}

// Apply noise gate
fn apply_noise_gate(samples: &[f32], threshold: f32) -> Vec<f32> {
    const KNEE_RATIO: f32 = 3.0; // Compression ratio for soft knee

    samples
        .iter()
        .map(|&s| {
            let abs = s.abs();
            if abs < threshold {
                s * (abs / threshold).powf(1.0 / KNEE_RATIO)
            } else {
                s
            }
        })
        .collect()
}

// Calculate RMS and peak (optimized)
fn calculate_audio_metrics(chunk: &[f32]) -> (f32, f32) {
    let mut sumsq = 0.0f32;
    let mut peak = 0.0f32;

    for &v in chunk {
        let a = v.abs();
        peak = peak.max(a);
        sumsq += v * v;
    }

    let rms = (sumsq / chunk.len() as f32).sqrt();
    (rms, peak)
}

fn normalize_audio_level(samples: &[f32], target_rms: f32) -> Vec<f32> {
    if samples.is_empty() {
        return Vec::new();
    }

    let sum_squares: f32 = samples.iter().map(|&s| s * s).sum();
    let current_rms = (sum_squares / samples.len() as f32).sqrt();

    if current_rms < 0.001 {
        return samples.to_vec();
    }

    let gain = (target_rms / current_rms).min(10.0);

    samples
        .iter()
        .map(|&s| {
            let amplified = s * gain;
            if amplified.abs() > 1.0 {
                amplified.signum() * (1.0 - (-amplified.abs()).exp())
            } else {
                amplified
            }
        })
        .collect()
}

// Convert samples to WAV base64 (with proper error handling)
fn samples_to_wav_b64(sample_rate: u32, mono_f32: &[f32]) -> Result<String, String> {
    // Validate sample rate
    if !(8000..=96000).contains(&sample_rate) {
        error!("Invalid sample rate: {}", sample_rate);
        return Err(format!(
            "Invalid sample rate: {}. Expected 8000-96000 Hz",
            sample_rate
        ));
    }

    // Validate buffer
    if mono_f32.is_empty() {
        return Err("Empty audio buffer".to_string());
    }

    let mut cursor = Cursor::new(Vec::new());
    let spec = WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };

    let mut writer = WavWriter::new(&mut cursor, spec).map_err(|e| {
        error!("Failed to create WAV writer: {}", e);
        e.to_string()
    })?;

    for &s in mono_f32 {
        let clamped = s.clamp(-1.0, 1.0);
        let sample_i16 = (clamped * i16::MAX as f32) as i16;
        writer.write_sample(sample_i16).map_err(|e| e.to_string())?;
    }

    writer.finalize().map_err(|e| e.to_string())?;

    Ok(B64.encode(cursor.into_inner()))
}

#[tauri::command]
pub async fn stop_system_audio_capture(app: AppHandle) -> Result<(), String> {
    let state = app.state::<crate::AudioState>();

    // Abort task in separate scope (Send trait fix)
    {
        let mut guard = state
            .stream_task
            .lock()
            .map_err(|e| format!("Failed to acquire task lock: {}", e))?;

        // Cancels a start that is still opening the device, and tells the
        // running task's end guard that this stop was requested.
        state.generation.fetch_add(1, Ordering::SeqCst);

        if let Some(task) = guard.take() {
            task.abort();
        }
    }

    // LONGER delay for proper cleanup (300ms instead of 150ms)
    tokio::time::sleep(tokio::time::Duration::from_millis(300)).await;

    // Mark as not capturing
    *state
        .is_capturing
        .lock()
        .map_err(|e| format!("Failed to update capturing state: {}", e))? = false;

    // Additional cleanup delay (CRITICAL for mic indicator)
    tokio::time::sleep(tokio::time::Duration::from_millis(200)).await;

    // Emit stopped event
    let _ = app.emit("capture-stopped", ());
    Ok(())
}

/// Manual stop for continuous recording
#[tauri::command]
pub async fn manual_stop_continuous(app: AppHandle) -> Result<(), String> {
    let _ = app.emit("manual-stop-continuous", ());

    tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;

    Ok(())
}

#[tauri::command]
pub fn check_system_audio_access(_app: AppHandle) -> Result<bool, String> {
    match SpeakerInput::new() {
        Ok(_) => Ok(true),
        Err(e) => {
            error!("System audio access check failed: {}", e);
            Ok(false)
        }
    }
}

#[tauri::command]
pub async fn request_system_audio_access(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        app.shell()
            .command("open")
            .args(["x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture"])
            .spawn()
            .map_err(|e| {
                error!("Failed to open system preferences: {}", e);
                e.to_string()
            })?;
    }
    #[cfg(target_os = "windows")]
    {
        app.shell()
            .command("ms-settings:sound")
            .spawn()
            .map_err(|e| {
                error!("Failed to open sound settings: {}", e);
                e.to_string()
            })?;
    }
    #[cfg(target_os = "linux")]
    {
        let commands = ["pavucontrol", "gnome-control-center sound"];
        let mut opened = false;

        for cmd in &commands {
            if app.shell().command(cmd).spawn().is_ok() {
                opened = true;
                break;
            }
        }

        if !opened {
            warn!("Failed to open audio settings on Linux");
        }
    }

    Ok(())
}

// VAD Configuration Management
#[tauri::command]
pub async fn get_vad_config(app: AppHandle) -> Result<VadConfig, String> {
    let state = app.state::<crate::AudioState>();
    let config = state
        .vad_config
        .lock()
        .map_err(|e| format!("Failed to get VAD config: {}", e))?
        .clone();
    Ok(config)
}

#[tauri::command]
pub async fn update_vad_config(app: AppHandle, config: VadConfig) -> Result<(), String> {
    // Validate config
    if config.sensitivity_rms < 0.0 || config.sensitivity_rms > 1.0 {
        return Err("Invalid sensitivity_rms: must be 0.0-1.0".to_string());
    }
    if config.max_recording_duration_secs > 3600 {
        return Err("Invalid max_recording_duration_secs: must be <= 3600 (1 hour)".to_string());
    }

    let state = app.state::<crate::AudioState>();
    *state
        .vad_config
        .lock()
        .map_err(|e| format!("Failed to update VAD config: {}", e))? = config;

    Ok(())
}

#[tauri::command]
pub async fn get_capture_status(app: AppHandle) -> Result<bool, String> {
    let state = app.state::<crate::AudioState>();
    let is_capturing = *state
        .is_capturing
        .lock()
        .map_err(|e| format!("Failed to get capture status: {}", e))?;
    Ok(is_capturing)
}

// Async so it does not run on the UI thread: opening the device can take
// seconds on Windows.
#[tauri::command]
pub async fn get_audio_sample_rate(_app: AppHandle) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let input = SpeakerInput::new().map_err(|e| {
            error!("Failed to create speaker input: {}", e);
            format!("Failed to access system audio: {}", e)
        })?;
        Ok(input.stream().sample_rate())
    })
    .await
    .map_err(|e| format!("Failed to read sample rate: {}", e))?
}

#[tauri::command]
pub fn get_input_devices() -> Result<Vec<AudioDevice>, String> {
    crate::speaker::list_input_devices().map_err(|e| {
        error!("Failed to get input devices: {}", e);
        format!("Failed to get input devices: {}", e)
    })
}

#[tauri::command]
pub fn get_output_devices() -> Result<Vec<AudioDevice>, String> {
    crate::speaker::list_output_devices().map_err(|e| {
        error!("Failed to get output devices: {}", e);
        format!("Failed to get output devices: {}", e)
    })
}
