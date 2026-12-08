//! Windows' player under `media_windows.rs` (the Mac's is AVFoundation, in `media.rs`): Media
//! Foundation's media engine plays a video or a sound, on a thread of its own, the audio to the
//! default output. A video's engine runs in frame-server mode on a Direct3D 11 device (the GPU's,
//! else WARP's): each new frame is copied into a texture, read back, and handed over as a gpui
//! picture. The app's side sends it what to do (play, pause, seek, how loud) and reads where it's at
//! from a state it keeps up to date.

use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use gpui::RenderImage;
use windows::Win32::Foundation::{HMODULE, RECT, S_OK};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING, D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Media::MediaFoundation::{
    CLSID_MFMediaEngineClassFactory, IMFAttributes, IMFDXGIDeviceManager, IMFMediaEngine,
    IMFMediaEngineClassFactory, IMFMediaEngineNotify, IMFMediaEngineNotify_Impl, MF_MEDIA_ENGINE_AUDIOONLY,
    MF_MEDIA_ENGINE_CALLBACK, MF_MEDIA_ENGINE_DXGI_MANAGER, MF_MEDIA_ENGINE_PRELOAD_AUTOMATIC,
    MF_MEDIA_ENGINE_READY_HAVE_METADATA, MF_MEDIA_ENGINE_VIDEO_OUTPUT_FORMAT, MF_VERSION, MFCreateAttributes,
    MFCreateDXGIDeviceManager, MFSTARTUP_FULL, MFStartup,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows::core::{BSTR, Interface, Result, implement};

/// A frame is read back at most this on its longest side.
const LARGEST: u32 = 1920;

/// What the engine was last seen doing.
#[derive(Clone, Default)]
pub struct State {
    /// Its length and size are known.
    pub ready: bool,
    /// Why it can't play, once it can't.
    pub failed: Option<String>,
    pub at: f64,
    pub length: f64,
    pub paused: bool,
    pub ended: bool,
    /// The picture's own size.
    pub natural: Option<(f32, f32)>,
    /// The latest frame, and how many there have been.
    pub frame: Option<Arc<RenderImage>>,
    pub frames: u64,
    /// How many asks it has carried out.
    pub heard: u64,
}

pub enum Ask {
    Play,
    Pause,
    Seek(f64),
    Volume(f64),
    Muted(bool),
}

/// A player's engine. Dropped, its thread shuts the engine down and ends.
pub struct Engine {
    tx: Sender<(u64, Ask)>,
    sent: u64,
    state: Arc<Mutex<State>>,
}

impl Engine {
    /// An engine for `url` (an address or a file's path), loading at once, paused.
    pub fn open(url: String, video: bool) -> Engine {
        let (tx, rx) = channel();
        let state = Arc::new(Mutex::new(State { paused: true, length: f64::NAN, ..Default::default() }));
        let kept = state.clone();
        let spawned = std::thread::Builder::new().name("media".into()).spawn(move || run(url, video, rx, kept));
        if let Err(e) = spawned {
            state.lock().map(|mut s| s.failed = Some(e.to_string())).ok();
        }
        Engine { tx, sent: 0, state }
    }

    pub fn ask(&mut self, ask: Ask) {
        self.sent += 1;
        let _ = self.tx.send((self.sent, ask));
    }

    /// Its state, and whether it has carried out every ask sent (until then it may still say it's
    /// paused after a Play).
    pub fn state(&self) -> (State, bool) {
        let s = self.state.lock().map(|s| s.clone()).unwrap_or_default();
        let settled = s.heard >= self.sent;
        (s, settled)
    }
}

#[implement(IMFMediaEngineNotify)]
struct Notify;

impl IMFMediaEngineNotify_Impl for Notify_Impl {
    // What it does is read on the engine's own thread, between asks: nothing to hear here.
    fn EventNotify(&self, _event: u32, _param1: usize, _param2: u32) -> Result<()> {
        Ok(())
    }
}

fn run(url: String, video: bool, rx: Receiver<(u64, Ask)>, state: Arc<Mutex<State>>) {
    // SAFETY: COM on this thread of its own, for as long as it runs.
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    // SAFETY: Media Foundation's calls, on this thread, with what they ask for.
    if let Err(e) = unsafe { play(&url, video, &rx, &state) } {
        log::warn!("Media {url}: {e}");
        if let Ok(mut s) = state.lock() {
            s.failed = Some(e.message());
        }
    }
}

/// The Direct3D device a video is decoded and its frames drawn on: the GPU's, else WARP's.
unsafe fn device() -> Result<(ID3D11Device, ID3D11DeviceContext)> {
    let mut last = None;
    for kind in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
        match unsafe { make_device(kind) } {
            Ok(d) => return Ok(d),
            Err(e) => last = Some(e),
        }
    }
    Err(last.expect("tried"))
}

unsafe fn make_device(kind: D3D_DRIVER_TYPE) -> Result<(ID3D11Device, ID3D11DeviceContext)> {
    let (mut device, mut context) = (None, None);
    unsafe {
        D3D11CreateDevice(
            None,
            kind,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
    }
    Ok((device.expect("device"), context.expect("context")))
}

/// Where a video's frames go: a texture the engine draws into and a copy to read back.
struct Gpu {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    _manager: IMFDXGIDeviceManager,
    target: Option<(u32, u32, ID3D11Texture2D, ID3D11Texture2D)>,
}

unsafe fn play(url: &str, video: bool, rx: &Receiver<(u64, Ask)>, state: &Mutex<State>) -> Result<()> {
    unsafe {
        MFStartup(MF_VERSION, MFSTARTUP_FULL)?;
        let factory: IMFMediaEngineClassFactory = CoCreateInstance(&CLSID_MFMediaEngineClassFactory, None, CLSCTX_INPROC_SERVER)?;
        let mut attributes: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut attributes, 3)?;
        let attributes = attributes.expect("attributes");
        let notify: IMFMediaEngineNotify = Notify.into();
        attributes.SetUnknown(&MF_MEDIA_ENGINE_CALLBACK, &notify)?;
        let mut gpu = None;
        if video {
            let (device, context) = device()?;
            let _ = device.cast::<ID3D11Multithread>()?.SetMultithreadProtected(true);
            let (mut token, mut manager) = (0u32, None);
            MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
            let manager = manager.expect("manager");
            manager.ResetDevice(&device, token)?;
            attributes.SetUnknown(&MF_MEDIA_ENGINE_DXGI_MANAGER, &manager)?;
            attributes.SetUINT32(&MF_MEDIA_ENGINE_VIDEO_OUTPUT_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM.0 as u32)?;
            gpu = Some(Gpu { device, context, _manager: manager, target: None });
        }
        let flags = if video { 0 } else { MF_MEDIA_ENGINE_AUDIOONLY.0 as u32 };
        let engine = factory.CreateInstance(flags, &attributes)?;
        engine.SetPreload(MF_MEDIA_ENGINE_PRELOAD_AUTOMATIC)?;
        engine.SetSource(&BSTR::from(url))?;
        let ended = serve(&engine, gpu.as_mut(), rx, state);
        let _ = engine.Shutdown();
        ended
    }
}

/// Carries out asks as they come and keeps the state up to date, until the player is gone.
unsafe fn serve(engine: &IMFMediaEngine, mut gpu: Option<&mut Gpu>, rx: &Receiver<(u64, Ask)>, state: &Mutex<State>) -> Result<()> {
    let mut heard = 0;
    let mut frames = 0;
    loop {
        // SAFETY: the engine's calls, on its thread.
        let paused = unsafe { engine.IsPaused().as_bool() };
        // While it plays, often enough for every frame of a 60 fps video.
        let wait = Duration::from_millis(if paused { 30 } else { 8 });
        let mut next = match rx.recv_timeout(wait) {
            Ok(a) => Some(a),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        };
        while let Some((n, ask)) = next {
            unsafe {
                let _ = match ask {
                    Ask::Play => engine.Play(),
                    Ask::Pause => engine.Pause(),
                    Ask::Seek(to) => engine.SetCurrentTime(to),
                    Ask::Volume(v) => engine.SetVolume(v),
                    Ask::Muted(m) => engine.SetMuted(m),
                };
            }
            heard = n;
            next = rx.try_recv().ok();
        }
        let mut s = State { heard, frames, ..Default::default() };
        unsafe {
            s.ready = engine.GetReadyState() >= MF_MEDIA_ENGINE_READY_HAVE_METADATA.0 as u16;
            s.length = engine.GetDuration();
            s.at = engine.GetCurrentTime();
            s.paused = engine.IsPaused().as_bool();
            s.ended = engine.IsEnded().as_bool();
            if let Ok(e) = engine.GetError() {
                let code = e.GetErrorCode();
                let detail = e.GetExtendedErrorCode().err().map(|e| format!("{:#010x}", e.code().0)).unwrap_or_default();
                s.failed = Some(format!("{} ({detail})", match code {
                    1 => "Stopped",
                    2 => "A network error",
                    3 => "It couldn't be decoded",
                    4 => "This kind of file can't play here",
                    _ => "It couldn't play",
                }));
            }
            if let Some(g) = gpu.as_deref_mut() {
                let (mut w, mut h) = (0u32, 0u32);
                if engine.GetNativeVideoSize(Some(&mut w), Some(&mut h)).is_ok() && w > 0 && h > 0 {
                    s.natural = Some((w as f32, h as f32));
                    let mut pts = 0i64;
                    // S_OK when there's a new frame, S_FALSE when not: the wrapper hears both as Ok.
                    let fresh = (Interface::vtable(engine).OnVideoStreamTick)(Interface::as_raw(engine), &mut pts) == S_OK;
                    if fresh {
                        match frame_of(engine, g, w, h) {
                            Ok(f) => {
                                frames += 1;
                                s.frames = frames;
                                s.frame = Some(f);
                            }
                            Err(e) => log::warn!("Media frame: {e}"),
                        }
                    }
                }
            }
        }
        let Ok(mut kept) = state.lock() else { return Ok(()) };
        if s.frame.is_none() {
            s.frame = kept.frame.clone();
        }
        *kept = s;
    }
}

/// The engine's frame for now, read back as a picture at its size (at most LARGEST on its longest
/// side).
unsafe fn frame_of(engine: &IMFMediaEngine, g: &mut Gpu, w: u32, h: u32) -> Result<Arc<RenderImage>> {
    let k = (LARGEST as f32 / w.max(h) as f32).min(1.);
    let (tw, th) = (((w as f32 * k) as u32).max(2) & !1, ((h as f32 * k) as u32).max(2) & !1);
    unsafe {
        if g.target.as_ref().is_none_or(|t| (t.0, t.1) != (tw, th)) {
            let mut desc = D3D11_TEXTURE2D_DESC {
                Width: tw,
                Height: th,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut target = None;
            g.device.CreateTexture2D(&desc, None, Some(&mut target))?;
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            let mut staging = None;
            g.device.CreateTexture2D(&desc, None, Some(&mut staging))?;
            g.target = Some((tw, th, target.expect("texture"), staging.expect("staging")));
        }
        let (_, _, target, staging) = g.target.as_ref().expect("target");
        let rect = RECT { left: 0, top: 0, right: tw as i32, bottom: th as i32 };
        engine.TransferVideoFrame(target, None, &rect, None)?;
        g.context.CopyResource(staging, target);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        g.context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        let row = tw as usize * 4;
        let mut bytes = vec![0u8; row * th as usize];
        let from = mapped.pData as *const u8;
        for y in 0..th as usize {
            std::ptr::copy_nonoverlapping(from.add(y * mapped.RowPitch as usize), bytes.as_mut_ptr().add(y * row), row);
        }
        g.context.Unmap(staging, 0);
        // Opaque: the engine leaves alpha as it likes.
        for px in bytes.chunks_exact_mut(4) {
            px[3] = 255;
        }
        let buffer = image::RgbaImage::from_raw(tw, th, bytes).expect("frame's size");
        // BGRA, as gpui's pictures are kept.
        Ok(Arc::new(RenderImage::new(vec![image::Frame::new(buffer)])))
    }
}
