// Clocks windows speaker input and stream
use super::AudioDevice;
use anyhow::Result;
use futures_util::Stream;
use std::collections::VecDeque;
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::task::{Poll, Waker};
use std::thread;
use std::time::Duration;
use tracing::{error, warn};
use wasapi::{get_default_device, DeviceCollection, Direction, SampleType, StreamMode, WaveFormat};

pub fn get_input_devices() -> Result<Vec<AudioDevice>> {
    let mut devices = Vec::new();

    let default_device = get_default_device(&Direction::Capture).ok();
    let default_id = default_device.as_ref().and_then(|d| d.get_id().ok());

    let collection = DeviceCollection::new(&Direction::Capture)?;
    let count = collection.get_nbr_devices()?;

    for i in 0..count {
        if let Ok(device) = collection.get_device_at_index(i) {
            let name = device
                .get_friendlyname()
                .unwrap_or_else(|_| format!("Microphone {}", i));
            let id = device
                .get_id()
                .unwrap_or_else(|_| format!("windows_input_{}", i));
            let is_default = default_id.as_ref().map(|def| def == &id).unwrap_or(false);

            devices.push(AudioDevice {
                id,
                name,
                is_default,
            });
        }
    }

    Ok(devices)
}

pub fn get_output_devices() -> Result<Vec<AudioDevice>> {
    let mut devices = Vec::new();

    let default_device = get_default_device(&Direction::Render).ok();
    let default_id = default_device.as_ref().and_then(|d| d.get_id().ok());

    let collection = DeviceCollection::new(&Direction::Render)?;
    let count = collection.get_nbr_devices()?;

    for i in 0..count {
        if let Ok(device) = collection.get_device_at_index(i) {
            let name = device
                .get_friendlyname()
                .unwrap_or_else(|_| format!("Speaker {}", i));
            let id = device
                .get_id()
                .unwrap_or_else(|_| format!("windows_output_{}", i));
            let is_default = default_id.as_ref().map(|def| def == &id).unwrap_or(false);

            devices.push(AudioDevice {
                id,
                name,
                is_default,
            });
        }
    }

    Ok(devices)
}

fn find_device_by_id(direction: &Direction, device_id: &str) -> Option<wasapi::Device> {
    let collection = match DeviceCollection::new(direction) {
        Ok(c) => c,
        Err(e) => {
            error!(
                "[find_device_by_id] Failed to create device collection: {}",
                e
            );
            return None;
        }
    };

    let count = match collection.get_nbr_devices() {
        Ok(c) => c,
        Err(e) => {
            error!("[find_device_by_id] Failed to get device count: {}", e);
            return None;
        }
    };

    for i in 0..count {
        if let Ok(device) = collection.get_device_at_index(i) {
            if let Ok(id) = device.get_id() {
                if id == device_id {
                    return Some(device);
                }
            }
        }
    }

    error!(
        "[find_device_by_id] No matching device found for ID: {}",
        device_id
    );
    None
}

/// How long the capture thread waits for a WASAPI buffer event before checking
/// for shutdown again. Loopback capture fires no events while nothing is
/// playing, so a timeout is normal and must not end the capture.
const EVENT_WAIT_MS: u32 = 200;
/// Longest wait for the capture thread to open the device.
const INIT_TIMEOUT: Duration = Duration::from_secs(5);
/// About 2.7 s at 48 kHz. If the consumer falls behind, the oldest audio is dropped.
const MAX_QUEUED_SAMPLES: usize = 131_072;
/// Consecutive read failures before the device is treated as gone
/// (unplugged headphones, default device switched, driver reset).
const MAX_CONSECUTIVE_READ_ERRORS: u32 = 20;

/// Initializes COM for the capture thread and releases it when the thread ends.
struct ComGuard {
    initialized: bool,
}

impl ComGuard {
    fn new() -> Self {
        // S_FALSE (already initialized) still needs a matching uninitialize.
        let initialized = wasapi::initialize_mta().is_ok();
        Self { initialized }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.initialized {
            wasapi::deinitialize();
        }
    }
}

pub struct SpeakerInput {
    device_id: Option<String>,
}

impl SpeakerInput {
    pub fn new(device_id: Option<String>) -> Result<Self> {
        // Store the device_id for later use in stream()
        let device_id = device_id.filter(|id| !id.is_empty() && id != "default");
        Ok(Self { device_id })
    }

    /// Starts the capture thread and waits (up to `INIT_TIMEOUT`) for it to
    /// open the device. Blocking: call from a blocking thread, not the UI thread.
    pub fn stream(self) -> SpeakerStream {
        let shared = Arc::new(Shared {
            queue: Mutex::new(VecDeque::new()),
            state: Mutex::new(WakerState {
                waker: None,
                shutdown: false,
                closed: false,
            }),
        });
        let (init_tx, init_rx) = mpsc::channel();

        let thread_shared = shared.clone();
        let device_id = self.device_id;
        let spawn_result = thread::Builder::new()
            .name("clocks-wasapi-capture".into())
            .spawn(move || {
                let _com = ComGuard::new();
                if let Err(e) = capture_audio_loop(&thread_shared, init_tx, device_id) {
                    error!("Clocks audio capture loop failed: {}", e);
                }
                // However the loop ended, let the consumer see the end of the stream.
                thread_shared.close();
            });

        let actual_sample_rate = match spawn_result {
            Err(e) => {
                error!("Failed to start audio capture thread: {}", e);
                shared.close();
                0
            }
            Ok(_detached) => match init_rx.recv_timeout(INIT_TIMEOUT) {
                Ok(Ok(rate)) => rate,
                Ok(Err(e)) => {
                    error!("Clocks audio initialization failed: {}", e);
                    shared.request_shutdown();
                    0
                }
                Err(_) => {
                    error!("Clocks audio initialization timed out");
                    shared.request_shutdown();
                    0
                }
            },
        };

        // A rate of 0 makes the caller's sample-rate check reject the stream
        // with an error, instead of capturing at a guessed rate.
        SpeakerStream {
            shared,
            actual_sample_rate,
        }
    }
}

struct WakerState {
    waker: Option<Waker>,
    /// Set by the consumer: the capture thread should stop.
    shutdown: bool,
    /// Set by the capture thread when it has stopped for any reason.
    closed: bool,
}

struct Shared {
    queue: Mutex<VecDeque<f32>>,
    state: Mutex<WakerState>,
}

impl Shared {
    fn lock_state(&self) -> MutexGuard<'_, WakerState> {
        // The state is plain flags, still valid after a panic elsewhere.
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn lock_queue(&self) -> MutexGuard<'_, VecDeque<f32>> {
        self.queue.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn should_stop(&self) -> bool {
        self.lock_state().shutdown
    }

    fn request_shutdown(&self) {
        self.lock_state().shutdown = true;
    }

    fn wake(&self) {
        let waker = self.lock_state().waker.take();
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    fn close(&self) {
        let waker = {
            let mut state = self.lock_state();
            state.closed = true;
            state.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

pub struct SpeakerStream {
    shared: Arc<Shared>,
    actual_sample_rate: u32,
}

impl SpeakerStream {
    pub fn sample_rate(&self) -> u32 {
        self.actual_sample_rate
    }
}

fn open_render_device(device_id: Option<&str>) -> Result<wasapi::Device> {
    if let Some(id) = device_id {
        if let Some(device) = find_device_by_id(&Direction::Render, id) {
            return Ok(device);
        }
        warn!("Selected output device not found; using the default output device");
    }
    Ok(get_default_device(&Direction::Render)?)
}

fn capture_audio_loop(
    shared: &Shared,
    init_tx: mpsc::Sender<Result<u32>>,
    device_id: Option<String>,
) -> Result<()> {
    let init_result = (|| -> Result<_> {
        let device = open_render_device(device_id.as_deref())?;
        let mut audio_client = device.get_iaudioclient()?;

        let device_format = audio_client.get_mixformat()?;
        let actual_rate = device_format.get_samplespersec();

        let desired_format =
            WaveFormat::new(32, 32, &SampleType::Float, actual_rate as usize, 1, None);

        // The default period (usually 10 ms) wakes this thread about 100 times
        // a second; the minimum period can be 3 ms, which costs more CPU on
        // weak machines for no benefit to speech capture.
        let (default_period, _min_period) = audio_client.get_device_period()?;

        let mode = StreamMode::EventsShared {
            autoconvert: true,
            buffer_duration_hns: default_period,
        };

        audio_client.initialize_client(&desired_format, &Direction::Capture, &mode)?;

        let h_event = audio_client.set_get_eventhandle()?;
        let capture_client = audio_client.get_audiocaptureclient()?;

        audio_client.start_stream()?;

        Ok((audio_client, h_event, capture_client, actual_rate))
    })();

    let (audio_client, h_event, capture_client, sample_rate) = match init_result {
        Ok(parts) => parts,
        Err(e) => {
            let message = e.to_string();
            let _ = init_tx.send(Err(e));
            return Err(anyhow::anyhow!(message));
        }
    };

    if init_tx.send(Ok(sample_rate)).is_err() {
        // The caller gave up waiting; nobody will read this stream.
        let _ = audio_client.stop_stream();
        return Ok(());
    }

    let mut raw = VecDeque::new();
    let mut samples: Vec<f32> = Vec::new();
    let mut consecutive_errors = 0u32;

    while !shared.should_stop() {
        // Timeout just means no audio is playing right now. Keep waiting.
        if h_event.wait_for_event(EVENT_WAIT_MS).is_err() {
            continue;
        }

        raw.clear();
        if let Err(e) = capture_client.read_from_device_to_deque(&mut raw) {
            consecutive_errors += 1;
            if consecutive_errors == 1 {
                warn!("Clocks failed to read audio data: {}", e);
            }
            if consecutive_errors >= MAX_CONSECUTIVE_READ_ERRORS {
                let _ = audio_client.stop_stream();
                return Err(anyhow::anyhow!(
                    "Audio device stopped responding ({}). It may have been unplugged or changed.",
                    e
                ));
            }
            // Avoid a busy loop while the device is failing.
            thread::sleep(Duration::from_millis(50));
            continue;
        }
        consecutive_errors = 0;

        if raw.len() < 4 {
            continue;
        }

        samples.clear();
        let (front, back) = raw.as_slices();
        decode_f32_le(front, back, &mut samples);
        if samples.is_empty() {
            continue;
        }

        let dropped = {
            let mut queue = shared.lock_queue();
            queue.extend(samples.iter().copied());
            let excess = queue.len().saturating_sub(MAX_QUEUED_SAMPLES);
            if excess > 0 {
                queue.drain(..excess);
            }
            excess
        };
        if dropped > 0 {
            warn!("Windows audio buffer overflow - dropped {} samples", dropped);
        }

        shared.wake();
    }

    let _ = audio_client.stop_stream();
    Ok(())
}

/// Decodes little-endian f32 samples from a byte ring buffer split in two slices.
fn decode_f32_le(front: &[u8], back: &[u8], out: &mut Vec<f32>) {
    out.reserve((front.len() + back.len()) / 4);
    let mut carry = [0u8; 4];
    let mut carried = 0usize;
    for &byte in front.iter().chain(back.iter()) {
        carry[carried] = byte;
        carried += 1;
        if carried == 4 {
            out.push(f32::from_le_bytes(carry));
            carried = 0;
        }
    }
}

// Stopping the stream signals the capture thread and returns right away. The
// thread notices within `EVENT_WAIT_MS` and exits by itself, so dropping never
// blocks an async worker thread.
impl Drop for SpeakerStream {
    fn drop(&mut self) {
        self.shared.request_shutdown();
    }
}

// Stream of f32 audio samples from the speaker
impl Stream for SpeakerStream {
    type Item = f32;

    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> Poll<Option<Self::Item>> {
        if let Some(sample) = self.shared.lock_queue().pop_front() {
            return Poll::Ready(Some(sample));
        }

        {
            let mut state = self.shared.lock_state();
            if state.closed || state.shutdown {
                return Poll::Ready(None);
            }
            state.waker = Some(cx.waker().clone());
        }

        // Samples may have arrived between the first check and storing the waker.
        match self.shared.lock_queue().pop_front() {
            Some(sample) => Poll::Ready(Some(sample)),
            None => Poll::Pending,
        }
    }
}
