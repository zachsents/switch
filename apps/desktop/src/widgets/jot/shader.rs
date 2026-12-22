//! A fragment shader over its box, drawn with wgpu off screen on the app's one device (`model3d.rs`),
//! a frame at a time while it's in sight, handed to gpui as pictures. What's wrong in it is said once,
//! at its line.

use std::sync::Arc;
use std::time::Instant;

use gpui::{AnyElement, App, Corners, IntoElement, RenderImage, Styled, Window, canvas, px};
use switch_ui::look::u;
use switch_view::event::Event;
use switch_view::ui::Frame;
use switch_view::view::View;

use super::draw::Pen;
use super::paint::whole;
use crate::widgets::page::sig_of;

const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Bgra8Unorm;
/// More pixels a side than this is only slower.
const MOST: f32 = 2048.;

struct Made {
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
}

struct Target {
    size: (u32, u32),
    texture: wgpu::Texture,
    readback: wgpu::Buffer,
    row: u32,
}

#[derive(Default)]
struct Shown {
    sig: u64,
    made: Option<Made>,
    target: Option<Target>,
    image: Option<Arc<RenderImage>>,
    /// What it was drawn with, when it stands still.
    last: Vec<f32>,
    ran: f64,
    since: Option<Instant>,
}

pub fn shader(v: &View, wgsl: &str, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let st = p.at(&v.id).state("shader", window, cx, |_, _| Shown::default());
    let sig = sig_of(wgsl);
    if st.read(cx).sig != sig {
        let made = make(wgsl);
        let wrong = st.update(cx, |s, _| {
            s.sig = sig;
            s.last.clear();
            match made {
                Ok(m) => {
                    s.made = Some(m);
                    None
                }
                Err(e) => {
                    s.made = None;
                    Some(e)
                }
            }
        });
        if let Some((message, line)) = wrong {
            let (p, id) = (p.clone(), v.id.clone());
            cx.defer(move |cx| p.send(&id, Event::Fault { message, line }, cx));
        }
    }
    let (p, id, radius) = (p.clone(), v.id.clone(), v.style.radius);
    canvas(
        |_, _, _| {},
        move |b, _, window, cx| {
            if b.size.width <= px(0.) || b.size.height <= px(0.) || !window.content_mask().bounds.intersects(&b) {
                st.update(cx, |s, _| s.since = None);
                return;
            }
            let zoom = p.look.zoom;
            let (w, h) = (f32::from(b.size.width), f32::from(b.size.height));
            let scale = window.scale_factor().min(MOST / w.max(h));
            let size = ((w * scale).round().max(1.) as u32, (h * scale).round().max(1.) as u32);
            let still = p.still;
            let t = st.update(cx, |s, _| {
                let now = Instant::now();
                if let Some(was) = s.since.replace(now)
                    && !still
                {
                    s.ran += (now - was).as_secs_f64();
                }
                s.ran
            });
            let frame = Frame { t, w: w / zoom, h: h / zoom, scale: scale * zoom };
            let Ok(uniform) = p.me.update(cx, |h, cx| h.shader(&id, frame, cx)) else { return };
            let stale = {
                let s = st.read(cx);
                s.image.is_none() || s.last != uniform || s.target.as_ref().is_none_or(|t| t.size != size)
            };
            if stale {
                let got = st.update(cx, |s, _| {
                    let made = s.made.as_ref()?;
                    let got = draw(made, &mut s.target, size, &uniform);
                    s.last = uniform;
                    Some(got)
                });
                match got {
                    Some(Ok(image)) => {
                        if let Some(old) = st.update(cx, |s, _| s.image.replace(image)) {
                            let _ = window.drop_image(old);
                        }
                    }
                    Some(Err(message)) => {
                        st.update(cx, |s, _| s.made = None);
                        let (p, id) = (p.clone(), id.clone());
                        cx.defer(move |cx| p.send(&id, Event::Fault { message, line: None }, cx));
                    }
                    None => {}
                }
            }
            let s = st.read(cx);
            let going = s.made.is_some() && !still;
            if let Some(i) = s.image.clone() {
                let r = u(radius).to_pixels(window.rem_size());
                let _ = window.paint_image(b, b, Corners::all(r), i, 0, false);
            }
            if going {
                window.request_animation_frame();
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
    .into_any_element()
}

/// Its module and pipeline, or what's wrong in it and on which line.
fn make(wgsl: &str) -> Result<Made, (String, Option<u32>)> {
    use futures::executor::block_on;
    let Some((device, _)) = crate::model3d::device() else { return Err(("There's no GPU to draw it".into(), None)) };
    let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("widget"), source: wgpu::ShaderSource::Wgsl(wgsl.into()) });
    let wrong = block_on(scope.pop());
    let told = block_on(module.get_compilation_info());
    if let Some(m) = told.messages.iter().find(|m| m.message_type == wgpu::CompilationMessageType::Error) {
        return Err((m.message.clone(), m.location.map(|l| l.line_number)));
    }
    if let Some(e) = wrong {
        return Err((e.to_string(), None));
    }
    let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("widget"),
        entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None },
            count: None,
        }],
    });
    let whole = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("widget"), bind_group_layouts: &[Some(&layout)], immediate_size: 0 });
    let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("widget"),
        layout: Some(&whole),
        vertex: wgpu::VertexState { module: &module, entry_point: Some("sh_vs"), compilation_options: Default::default(), buffers: &[] },
        primitive: Default::default(),
        depth_stencil: None,
        multisample: Default::default(),
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some("sh_fs"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState { format: FORMAT, blend: None, write_mask: wgpu::ColorWrites::ALL })],
        }),
        multiview_mask: None,
        cache: None,
    });
    match block_on(scope.pop()) {
        Some(e) => Err((e.to_string(), None)),
        None => Ok(Made { pipeline, layout }),
    }
}

fn draw(made: &Made, target: &mut Option<Target>, size: (u32, u32), uniform: &[f32]) -> Result<Arc<RenderImage>, String> {
    use wgpu::util::DeviceExt;
    let Some((device, queue)) = crate::model3d::device() else { return Err("There's no GPU to draw it".into()) };
    let (w, h) = size;
    let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
    if target.as_ref().is_none_or(|t| t.size != size) {
        let row = (w * 4).next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        *target = Some(Target {
            size,
            row,
            texture: device.create_texture(&wgpu::TextureDescriptor {
                label: Some("widget"),
                size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: FORMAT,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            }),
            readback: device.create_buffer(&wgpu::BufferDescriptor { label: Some("widget"), size: u64::from(row * h), usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false }),
        });
    }
    let t = target.as_ref().expect("just made");
    // Whole rows of 16 bytes, as a uniform's struct is.
    let mut values = uniform.to_vec();
    values.resize(values.len().max(4).next_multiple_of(4), 0.);
    let buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("widget"), contents: bytemuck::cast_slice(&values), usage: wgpu::BufferUsages::UNIFORM });
    let bind = device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("widget"), layout: &made.layout, entries: &[wgpu::BindGroupEntry { binding: 0, resource: buffer.as_entire_binding() }] });
    let mut encoder = device.create_command_encoder(&Default::default());
    {
        let view = t.texture.create_view(&Default::default());
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("widget"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &view, resolve_target: None, depth_slice: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(&made.pipeline);
        pass.set_bind_group(0, &bind, &[]);
        pass.draw(0..3, 0..1);
    }
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo { texture: &t.texture, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
        wgpu::TexelCopyBufferInfo { buffer: &t.readback, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(t.row), rows_per_image: Some(h) } },
        wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
    );
    queue.submit([encoder.finish()]);
    if let Some(e) = futures::executor::block_on(scope.pop()) {
        *target = None;
        return Err(e.to_string());
    }
    let slice = t.readback.slice(..);
    slice.map_async(wgpu::MapMode::Read, |_| {});
    let _ = device.poll(wgpu::PollType::wait_indefinitely());
    let mut pixels = vec![0u8; (w * h * 4) as usize];
    if let Ok(mapped) = slice.get_mapped_range() {
        for (y, row) in pixels.chunks_exact_mut((w * 4) as usize).enumerate() {
            let start = y * t.row as usize;
            row.copy_from_slice(&mapped[start..start + (w * 4) as usize]);
        }
    }
    t.readback.unmap();
    pixels.as_chunks_mut::<4>().0.iter_mut().for_each(|p| whole(p));
    let frame = image::Frame::new(image::RgbaImage::from_raw(w, h, pixels).ok_or("Its picture didn't come")?);
    Ok(Arc::new(RenderImage::new(vec![frame])))
}
