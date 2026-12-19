//! The dictation helper on Windows: the app itself run as `switch-gpui --dictation`, one per
//! dictation, speaking `native/dictation.swift`'s protocol to `dictation.rs` (JSON lines on stdout:
//! ready, level, volatile, final, error; it stops when its stdin closes). It hears the default
//! microphone through WASAPI (cpal) and turns it into words on this machine with whisper.cpp
//! (whisper-rs): the phrase under way is read again about twice a second (its words are volatile)
//! and is final once a pause ends it. Whisper's model (base, English's own where the language is
//! English) is fetched the first time and kept in the app's data folder, as macOS fetches its
//! dictation model the first time.
//!
//! `SWITCH_DICTATION_WAV=<file.wav>`: the file is heard instead of the microphone, at its own pace
//! and then silence, for tests where there's no microphone.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use web_time::Instant;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::{Value, json};
use sha2::Digest;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

/// Whisper hears 16 kHz mono.
const RATE: usize = 16_000;
/// A phrase is read again once this much more of it is heard.
const AGAIN: usize = RATE / 2;
/// A pause this long after words ends the phrase.
const PAUSE: usize = RATE * 8 / 10;
/// A phrase longer than this is ended where it is.
const LONGEST: usize = RATE * 25;
/// A 30 ms frame this loud (RMS) is speech.
const SPEECH: f32 = 0.012;

/// A model: its file, where it's fetched from, its SHA-256 and size.
struct Model {
    file: &'static str,
    sha256: &'static str,
    bytes: u64,
}

const COMMIT: &str = "5359861c739e955e79d9a303bcbc70fb988958b1";
const ENGLISH: Model = Model { file: "ggml-base.en.bin", sha256: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002", bytes: 147_964_211 };
const EVERY: Model = Model { file: "ggml-base.bin", sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe", bytes: 147_951_465 };

static OUT: Mutex<()> = Mutex::new(());

/// Prints one line of the protocol.
fn emit(line: Value) {
    let _held = OUT.lock();
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

struct Failure {
    kind: &'static str,
    message: String,
}

fn failed(message: impl Into<String>) -> Failure {
    Failure { kind: "failed", message: message.into() }
}

/// Runs a dictation to its end; the process's exit code.
pub fn run() -> i32 {
    whisper_rs::install_logging_hooks();
    match listen() {
        Ok(()) => 0,
        Err(f) => {
            emit(json!({ "event": "error", "kind": f.kind, "message": f.message }));
            1
        }
    }
}

/// What's heard so far, at 16 kHz mono, and whether it's over.
#[derive(Default)]
struct Heard {
    samples: Vec<f32>,
}

fn listen() -> Result<(), Failure> {
    // Closing stdin is the app saying the user stopped.
    let stopped = Arc::new(AtomicBool::new(false));
    {
        let stopped = stopped.clone();
        std::thread::spawn(move || {
            let mut sink = [0u8; 256];
            let mut input = std::io::stdin().lock();
            while matches!(input.read(&mut sink), Ok(n) if n > 0) {}
            stopped.store(true, Ordering::SeqCst);
        });
    }
    let heard = Arc::new(Mutex::new(Heard::default()));
    let wav = std::env::var_os("SWITCH_DICTATION_WAV").map(PathBuf::from);
    // The microphone is looked for before the model, so a machine with none says so at once.
    let device = match &wav {
        Some(_) => None,
        None => Some(microphone()?),
    };
    let (language, model) = language();
    let path = fetch(model)?;
    let context = WhisperContext::new_with_params(&path, WhisperContextParameters::default())
        .map_err(|e| failed(format!("The speech model couldn't be read: {e}")))?;
    let mut state = context.create_state().map_err(|e| failed(e.to_string()))?;
    // Held for as long as it listens.
    let _stream = match (&wav, device) {
        (Some(file), _) => {
            feed_file(file, heard.clone(), stopped.clone())?;
            None
        }
        (None, Some(device)) => Some(record(&device, heard.clone())?),
        (None, None) => None,
    };
    emit(json!({ "event": "ready" }));
    let threads = std::thread::available_parallelism().map(|n| n.get().min(8)).unwrap_or(4) as i32;
    let mut read = |samples: &[f32]| -> Result<String, Failure> {
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_language(Some(language.as_str()));
        params.set_n_threads(threads);
        params.set_no_context(true);
        params.set_suppress_blank(true);
        params.set_suppress_nst(true);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_special(false);
        params.set_print_timestamps(false);
        // At least a second, as whisper.cpp wants.
        let mut padded = samples.to_vec();
        if padded.len() < RATE + RATE / 10 {
            padded.resize(RATE + RATE / 10, 0.);
        }
        state.full(params, &padded).map_err(|e| failed(e.to_string()))?;
        let words: Vec<String> = state.as_iter().filter_map(|s| s.to_str_lossy().ok().map(|t| t.to_string())).collect();
        Ok(tidy(&words.join("")))
    };
    let mut start = 0usize;
    let mut last_read = 0usize;
    let mut volatile = String::new();
    loop {
        std::thread::sleep(Duration::from_millis(100));
        let over = stopped.load(Ordering::SeqCst);
        let samples: Vec<f32> = {
            let h = heard.lock().map_err(|e| failed(e.to_string()))?;
            h.samples[start.min(h.samples.len())..].to_vec()
        };
        let spoke = speech_in(&samples);
        let quiet_end = trailing_quiet(&samples);
        let ends = over || (spoke.is_some() && quiet_end >= PAUSE) || samples.len() >= LONGEST;
        if ends {
            if spoke.is_some() {
                let text = read(&samples)?;
                if !text.is_empty() {
                    emit(json!({ "event": "final", "text": text }));
                } else if !volatile.is_empty() {
                    emit(json!({ "event": "final", "text": "" }));
                }
            }
            volatile.clear();
            start += samples.len();
            last_read = 0;
            if over {
                return Ok(());
            }
            continue;
        }
        match spoke {
            // Nothing said yet: the quiet before is let go, but for a moment of it.
            None => {
                if samples.len() > RATE {
                    start += samples.len() - RATE / 3;
                    last_read = 0;
                }
            }
            Some(_) if samples.len() >= last_read + AGAIN => {
                last_read = samples.len();
                let text = read(&samples)?;
                if text != volatile {
                    emit(json!({ "event": "volatile", "text": text }));
                    volatile = text;
                }
            }
            Some(_) => {}
        }
    }
}

/// Whisper's words without its notes on what isn't speech ("[BLANK_AUDIO]", "(music)").
fn tidy(text: &str) -> String {
    let mut out = String::new();
    let mut depth = 0;
    for c in text.chars() {
        match c {
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    let out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    // Alone in parentheses: a note too.
    if out.starts_with('(') && out.ends_with(')') && !out[1..].contains('(') { String::new() } else { out }
}

/// RMS of each 30 ms frame.
fn frames(samples: &[f32]) -> impl DoubleEndedIterator<Item = f32> + '_ {
    samples.chunks(RATE * 3 / 100).map(|f| (f.iter().map(|s| s * s).sum::<f32>() / f.len().max(1) as f32).sqrt())
}

/// Where speech first is, if anywhere: three frames of it in a row.
fn speech_in(samples: &[f32]) -> Option<usize> {
    let mut run = 0;
    for (i, rms) in frames(samples).enumerate() {
        run = if rms > SPEECH { run + 1 } else { 0 };
        if run >= 3 {
            return Some(i);
        }
    }
    None
}

/// How much quiet ends it, in samples.
fn trailing_quiet(samples: &[f32]) -> usize {
    frames(samples).rev().take_while(|rms| *rms <= SPEECH).count() * (RATE * 3 / 100)
}

/// The language to hear, from the system's, and the model for it.
fn language() -> (String, &'static Model) {
    let locale = sys_locale::get_locale().unwrap_or_else(|| "en-US".into());
    let code = locale.split(['-', '_']).next().unwrap_or("en").to_lowercase();
    if code == "en" {
        return (code, &ENGLISH);
    }
    let known = whisper_rs::get_lang_id(&code).is_some();
    (if known { code } else { "en".into() }, if known { &EVERY } else { &ENGLISH })
}

/// The model's file, fetched the first time and checked.
fn fetch(model: &Model) -> Result<PathBuf, Failure> {
    let dir = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir).join("Switch").join("speech");
    let path = dir.join(model.file);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() == model.bytes) {
        return Ok(path);
    }
    std::fs::create_dir_all(&dir).map_err(|e| failed(e.to_string()))?;
    let url = format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/{COMMIT}/{}", model.file);
    let part = path.with_extension(format!("part{}", std::process::id()));
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| failed(e.to_string()))?;
    let fetched = runtime.block_on(async {
        use futures::StreamExt;
        let response = reqwest::get(&url).await.and_then(|r| r.error_for_status()).map_err(|e| e.to_string())?;
        let mut file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut hash = sha2::Sha256::new();
        let mut body = response.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            hash.update(&chunk);
            file.write_all(&chunk).map_err(|e| e.to_string())?;
        }
        let got: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if got != model.sha256 {
            return Err("the download didn't match".to_string());
        }
        Ok(())
    });
    if let Err(e) = fetched {
        let _ = std::fs::remove_file(&part);
        return Err(failed(format!("The speech model couldn't be fetched: {e}")));
    }
    std::fs::rename(&part, &path).map_err(|e| failed(e.to_string()))?;
    Ok(path)
}

/// The default microphone, or why there's none to use.
fn microphone() -> Result<cpal::Device, Failure> {
    let device = cpal::default_host().default_input_device().ok_or(Failure { kind: "no-input", message: "No microphone found.".into() })?;
    device.default_input_config().map_err(|e| why(&e))?;
    Ok(device)
}

/// What a microphone's failure is, as the app tells it.
fn why(e: &cpal::Error) -> Failure {
    match e.kind() {
        // Windows' privacy settings keep the microphone from desktop apps: WASAPI's E_ACCESSDENIED,
        // which cpal passes on as a backend error with its code.
        _ if e.to_string().contains("-2147024891") => Failure { kind: "denied", message: "The microphone isn't allowed.".into() },
        cpal::ErrorKind::PermissionDenied => Failure { kind: "denied", message: "The microphone isn't allowed.".into() },
        cpal::ErrorKind::DeviceNotAvailable => Failure { kind: "no-input", message: "No microphone found.".into() },
        _ => failed(e.to_string()),
    }
}

/// Hears the microphone into `heard`, saying how loud it is as it goes.
fn record(device: &cpal::Device, heard: Arc<Mutex<Heard>>) -> Result<cpal::Stream, Failure> {
    let config = device.default_input_config().map_err(|e| why(&e))?;
    let format = config.sample_format();
    let config: cpal::StreamConfig = config.config();
    let channels = config.channels as usize;
    let mut to16 = Resampler::new(config.sample_rate as usize);
    let mut loud = Loudness::default();
    let mut take = move |mono: Vec<f32>| {
        loud.hear(&mono);
        let out = to16.push(&mono);
        if let Ok(mut h) = heard.lock() {
            h.samples.extend(out);
        }
    };
    let error = |e: cpal::Error| log::warn!("Microphone: {e}");
    macro_rules! stream {
        ($t:ty, $f:expr) => {
            device.build_input_stream::<$t, _, _>(config.clone(), move |data: &[$t], _| take(mono_of(data, channels, $f)), error, None)
        };
    }
    let stream = match format {
        cpal::SampleFormat::F32 => stream!(f32, |s: f32| s),
        cpal::SampleFormat::I16 => stream!(i16, |s: i16| s as f32 / 32768.),
        cpal::SampleFormat::I32 => stream!(i32, |s: i32| s as f32 / 2_147_483_648.),
        cpal::SampleFormat::U16 => stream!(u16, |s: u16| (s as f32 - 32768.) / 32768.),
        other => return Err(failed(format!("The microphone's sound ({other}) can't be read."))),
    }
    .map_err(|e| why(&e))?;
    stream.play().map_err(|e| why(&e))?;
    Ok(stream)
}

/// The first channel of interleaved samples (a microphone's voice), as f32.
fn mono_of<T: Copy>(data: &[T], channels: usize, f: impl Fn(T) -> f32) -> Vec<f32> {
    data.chunks(channels.max(1)).map(|c| f(c[0])).collect()
}

/// Hears a WAV file instead of the microphone, at its own pace, then silence until stopped.
fn feed_file(file: &Path, heard: Arc<Mutex<Heard>>, stopped: Arc<AtomicBool>) -> Result<(), Failure> {
    let reader = hound::WavReader::open(file).map_err(|e| failed(format!("{}: {e}", file.display())))?;
    let spec = reader.spec();
    let channels = spec.channels as usize;
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.into_samples::<f32>().filter_map(Result::ok).collect(),
        hound::SampleFormat::Int => {
            let scale = (1i64 << (spec.bits_per_sample - 1)) as f32;
            reader.into_samples::<i32>().filter_map(Result::ok).map(|s| s as f32 / scale).collect()
        }
    };
    let mono = mono_of(&samples, channels, |s| s);
    let mut to16 = Resampler::new(spec.sample_rate as usize);
    let all = to16.push(&mono);
    std::thread::spawn(move || {
        let step = RATE / 20;
        let began = Instant::now();
        let mut at = 0;
        let mut loud = Loudness::default();
        while !stopped.load(Ordering::SeqCst) {
            let chunk: Vec<f32> = if at < all.len() { all[at..(at + step).min(all.len())].to_vec() } else { vec![0.; step] };
            at += step;
            loud.hear(&chunk);
            if let Ok(mut h) = heard.lock() {
                h.samples.extend(chunk);
            }
            // In step with the clock, as a microphone is.
            let due = began + Duration::from_secs_f64(at as f64 / RATE as f64);
            std::thread::sleep(due.saturating_duration_since(Instant::now()));
        }
    });
    Ok(())
}

/// Sound at any rate to 16 kHz: averaged over each output sample's span (so what's above 8 kHz
/// doesn't fold back), read off between neighbours.
struct Resampler {
    step: f64,
    at: f64,
    held: Vec<f32>,
}

impl Resampler {
    fn new(rate: usize) -> Self {
        Resampler { step: rate as f64 / RATE as f64, at: 0., held: vec![] }
    }

    fn push(&mut self, input: &[f32]) -> Vec<f32> {
        self.held.extend_from_slice(input);
        let width = self.step.ceil().max(1.) as usize;
        let mut out = vec![];
        while (self.at as usize) + width < self.held.len() {
            let i = self.at as usize;
            let span = &self.held[i..i + width];
            out.push(span.iter().sum::<f32>() / width as f32);
            self.at += self.step;
        }
        let used = self.at as usize;
        self.held.drain(..used);
        self.at -= used as f64;
        out
    }
}

/// How loud it is, said about 20 times a second, from 0 (quieter than a room) to 1 (a shout), as
/// the Mac's helper says it.
#[derive(Default)]
struct Loudness {
    last: Option<Instant>,
    power: f32,
    count: usize,
}

impl Loudness {
    fn hear(&mut self, samples: &[f32]) {
        self.power += samples.iter().map(|s| s * s).sum::<f32>();
        self.count += samples.len();
        if self.last.is_some_and(|t| t.elapsed() < Duration::from_millis(50)) || self.count == 0 {
            return;
        }
        self.last = Some(Instant::now());
        let db = 10. * (self.power / self.count as f32).max(1e-10).log10();
        let level = ((db + 60.) / 50.).clamp(0., 1.);
        emit(json!({ "event": "level", "level": (level * 100.).round() / 100. }));
        self.power = 0.;
        self.count = 0;
    }
}
