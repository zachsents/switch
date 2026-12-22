//! A 3D file in a chat, to turn (the desktop's `ui/model.tsx`): STL, 3MF, GLB, glTF, OBJ, or a
//! USDZ as the GLB the core makes its light copy, drawn with wgpu off screen and handed to gpui as
//! pictures. Dragging turns it, a pinch zooms, and
//! scrolling scrolls the chat past it; a click opens it full screen (`viewer.rs`), where the wheel
//! zooms it too. It's fetched as the core's light copy, so a 100 MB scan
//! arrives as a few MB. One model at a time is live, the one the pointer is over; the rest are
//! pictures of it. All of them are drawn with the app's one GPU device, in the render extension's
//! studio (`model3d.wgsl`): a printed part's plastic with its layer lines, or clay, a metal, what a
//! glTF says; soft studio light and shadows on a paper sweep. Printing files are Z-up, in mm.

use std::collections::HashMap;
use std::f32::consts::{PI, TAU};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use bytemuck::{Pod, Zeroable};
use glam::{Mat3, Mat4, Vec3};
use gpui::{
    AnyElement, App, AppContext, AsyncApp, Bounds, ClickEvent, Context, Corners, ElementId, Entity, Global,
    ImageSource, InteractiveElement, IntoElement, MouseButton, MouseDownEvent,
    ObjectFit, ParentElement, PinchEvent, Pixels, Point, Render, RenderImage, ScrollEvent,
    StatefulInteractiveElement, Styled, StyledImage, WeakEntity, Window, canvas, div, img, prelude::*, px, svg,
};
use wgpu::util::DeviceExt;

use switch_ui::look::{Look, u};
use switch_ui::marks;
use crate::nav::Beat;
use crate::net::Net;

/// Where a model shows: in a chat, in a gallery's strip at its height (4:3), filling
/// a slider's frame, or at a width and the shape it takes from where it's first seen.
pub enum ModelSize {
    Chat,
    Tall(gpui::Pixels),
    Fill,
    Wide(gpui::Pixels),
}

/// The picture of a model at rest, in pixels.
const PICTURE: (u32, u32) = (840, 640);
const FOV: f32 = 35.;
/// How long a model no one has drawn stays loaded.
const KEEP: Duration = Duration::from_secs(10 * 60);
/// OrbitControls' damping, and the change under which it stops drawing.
const DAMPING: f32 = 0.05;
const EPS: f32 = 1e-6;
const CANT: &str = "Can't load";
const SAMPLES: u32 = 4;
const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Bgra8Unorm;
const DEPTH: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;

/// A 3D file to turn, by its blob route (e.g. "/blobs/<hash>") and its name.
pub fn model_view(route: &str, name: &str, size: ModelSize, _window: &mut Window, cx: &mut App) -> AnyElement {
    let view = Models::view(route, name, &Show::default(), cx);
    let frame = match size {
        // `max-w-full` in a chat: narrower than it, it shrinks rather than being cut.
        ModelSize::Chat => div().flex_none().w(u(320.)).h(u(240.)).max_w_full(),
        ModelSize::Tall(h) => div().flex_none().w(h * (4. / 3.)).h(h),
        ModelSize::Fill => div().size_full(),
        // As wide as its frame and as tall as the model needs at that width, from 2:1 down to 1:1;
        // 2:1 until it's in.
        ModelSize::Wide(w) => {
            let shape = match &view.read(cx).load {
                Load::Ready(loaded) => loaded.shape.clamp(1., 2.),
                _ => 2.,
            };
            div().flex_none().w(w).h(w / shape)
        }
    };
    frame.child(view).into_any_element()
}

// The model, read.

/// A corner of a triangle as the GPU takes it: its place, its normal, its colour (linear, times the
/// part's) and where it is on the part's picture.
#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct Vertex {
    position: [f32; 3],
    normal: [f32; 3],
    color: [f32; 4],
    uv: [f32; 2],
}

/// How a model is shown, as a widget's Model asks: a material by name, a colour over the
/// material's own, and a print's layer height in mm (0: none). None of them: a printing file as
/// printed PLA, a glTF as it says.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Show {
    pub material: Option<String>,
    pub color: Option<u32>,
    pub layer: Option<f32>,
    /// Which way is up in its file, `y` or `z`; none, as its format has it.
    pub up: Option<char>,
    /// It turns by itself, until it's held.
    pub spin: bool,
}

/// A surface: how rough, how metal, its print's layers (height in mm, 0 none, and their relief),
/// how much light goes into it (subsurface, as wrap) and a clear coat.
#[derive(Clone, Copy, Debug)]
struct Finish {
    roughness: f32,
    metalness: f32,
    layer: f32,
    relief: f32,
    wrap: f32,
    coat: f32,
}

const PLAIN: Finish = Finish { roughness: 0.5, metalness: 0., layer: 0., relief: 0., wrap: 0., coat: 0. };

/// The render extension's materials (`printed_material.py`'s presets, `scene.py`'s plain ones):
/// each one's colour and finish. Printed plastics have layers.
fn material(name: &str) -> (u32, Finish) {
    let printed = |roughness, relief, wrap| Finish { roughness, layer: 0.2, relief, wrap, ..PLAIN };
    let metal = |roughness| Finish { roughness, metalness: 1., ..PLAIN };
    match name.to_lowercase().as_str() {
        "petg" => (0x8b8e92, printed(0.2, 0.45, 0.1)),
        "silk" => (0xb9bcc2, Finish { metalness: 0.6, ..printed(0.26, 0.5, 0.) }),
        "asa" | "abs" => (0x8b8e92, printed(0.66, 0.7, 0.)),
        "resin" => (0xd9d6cf, Finish { roughness: 0.32, wrap: 0.08, ..PLAIN }),
        "clay" => (0xb08a6e, Finish { roughness: 0.9, wrap: 0.1, ..PLAIN }),
        "terracotta" => (0xc0643c, Finish { roughness: 0.85, wrap: 0.15, ..PLAIN }),
        "ceramic" | "porcelain" => (0xefece4, Finish { roughness: 0.12, coat: 0.6, ..PLAIN }),
        "aluminum" | "aluminium" => (0xc9ccd0, metal(0.3)),
        "steel" => (0xb8bbbf, metal(0.24)),
        "chrome" => (0xe6e8ea, metal(0.04)),
        "brass" => (0xd1a54a, metal(0.2)),
        "copper" => (0xd08a5e, metal(0.18)),
        "gold" => (0xf2c060, metal(0.14)),
        "silver" => (0xe8e8e6, metal(0.12)),
        "rubber" => (0x1b1b1c, Finish { roughness: 0.85, ..PLAIN }),
        "wax" => (0xefe3c9, Finish { roughness: 0.42, wrap: 0.6, ..PLAIN }),
        "plastic" => (0x8b8e92, Finish { roughness: 0.32, ..PLAIN }),
        // PLA, matte as most prints are.
        _ => (0xd9d6cf, printed(0.6, 0.7, 0.03)),
    }
}

/// Triangles that share a material.
#[derive(Clone)]
struct Part {
    vertices: Vec<Vertex>,
    color: [f32; 4],
    finish: Finish,
    picture: Option<image::RgbaImage>,
    double_sided: bool,
}

#[derive(Clone)]
struct Mesh {
    parts: Vec<Part>,
    /// A printing file's (STL, 3MF, OBJ): millimetres, printed.
    printed: bool,
    /// Millimetres a unit of it.
    units: f32,
}

impl Mesh {
    fn triangles(&self) -> usize {
        self.parts.iter().map(|p| p.vertices.len() / 3).sum()
    }

    /// Its one colour, when it's all one (no picture, no colours of its corners).
    fn one_color(&self) -> Option<[f32; 4]> {
        let first = self.parts.first()?.color;
        let one = self.parts.iter().all(|p| p.color == first && p.picture.is_none() && p.vertices.iter().all(|v| v.color == WHITE));
        one.then_some(first)
    }
}

/// The model in the material asked for: a printing file in printed PLA unless asked otherwise (its
/// own colours kept, a 3MF's); a glTF in its own unless a material is asked for.
fn dress(mesh: &mut Mesh, show: &Show) {
    if !mesh.printed && show.material.is_none() && show.color.is_none() {
        return;
    }
    let (hex, mut finish) = material(show.material.as_deref().unwrap_or("pla"));
    if let Some(layer) = show.layer {
        finish.layer = layer.max(0.);
    }
    if !mesh.printed && show.layer.is_none() {
        finish.layer = 0.;
    }
    let tint = linear(show.color.unwrap_or(hex));
    for part in &mut mesh.parts {
        let colored = part.picture.is_some() || part.vertices.iter().any(|v| v.color != WHITE);
        part.finish = finish;
        if show.color.is_some() || !colored {
            part.color = tint;
        }
        if show.color.is_some() {
            for v in &mut part.vertices {
                v.color = WHITE;
            }
            part.picture = None;
        }
    }
}

/// An sRGB colour, linear.
fn linear(hex: u32) -> [f32; 4] {
    let c = |v: u32| {
        let s = (v & 0xff) as f32 / 255.;
        if s <= 0.04045 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) }
    };
    [c(hex >> 16), c(hex >> 8), c(hex), 1.]
}

const WHITE: [f32; 4] = [1., 1., 1., 1.];

fn extension(name: &str) -> String {
    name.rsplit('.').next().unwrap_or_default().to_lowercase()
}

/// A triangle's corners with its own normal, in the order that faces out.
fn flat(out: &mut Vec<Vertex>, p: [Vec3; 3], colors: [[f32; 4]; 3]) {
    let n = (p[1] - p[0]).cross(p[2] - p[0]).normalize_or_zero();
    for i in 0..3 {
        out.push(Vertex { position: p[i].into(), normal: n.into(), color: colors[i], uv: [0., 0.] });
    }
}

/// A printing file's triangles, dressed later.
fn printed(vertices: Vec<Vertex>) -> Mesh {
    Mesh { parts: vec![Part { vertices, color: WHITE, finish: PLAIN, picture: None, double_sided: false }], printed: true, units: 1. }
}

/// The model's triangles, upright.
fn parse(data: &[u8], name: &str, up: Option<char>) -> Option<Mesh> {
    let ext = extension(name);
    // A GLB by its bytes whatever it's named: the core's light copy of a USDZ is one.
    let (mut mesh, own) = if ext == "glb" || ext == "gltf" || data.starts_with(b"glTF") {
        (gltf_mesh(data)?, 'y')
    } else if ext == "obj" {
        (obj_mesh(data)?, 'y')
    } else {
        (if ext == "3mf" { three_mf(data)? } else { stl(data)? }, 'z')
    };
    if up.unwrap_or(own) != 'z' {
        return Some(mesh);
    }
    // Printing files are Z-up: turned -90° about X.
    for part in &mut mesh.parts {
        for v in &mut part.vertices {
            let [x, y, z] = v.position;
            v.position = [x, z, -y];
            let [x, y, z] = v.normal;
            v.normal = [x, z, -y];
        }
    }
    Some(mesh)
}

fn stl(data: &[u8]) -> Option<Mesh> {
    let mut cursor = Cursor::new(data);
    let reader = stl_io::create_stl_reader(&mut cursor).ok()?;
    let mut vertices = Vec::new();
    for t in reader {
        let t = t.ok()?;
        flat(&mut vertices, t.vertices.map(|v| Vec3::from(v.0)), [WHITE; 3]);
    }
    Some(printed(vertices))
}

fn obj_mesh(data: &[u8]) -> Option<Mesh> {
    let options = tobj::LoadOptions { triangulate: true, single_index: true, ..Default::default() };
    let (models, _) = tobj::load_obj_buf(&mut Cursor::new(data), &options, |_| Err(tobj::LoadError::OpenFileFailed)).ok()?;
    let mut vertices = Vec::new();
    for m in models {
        let m = m.mesh;
        let at = |i: u32| Vec3::new(m.positions[i as usize * 3], m.positions[i as usize * 3 + 1], m.positions[i as usize * 3 + 2]);
        for tri in m.indices.chunks_exact(3) {
            let p = [at(tri[0]), at(tri[1]), at(tri[2])];
            if m.normals.is_empty() {
                flat(&mut vertices, p, [WHITE; 3]);
                continue;
            }
            for (k, &i) in tri.iter().enumerate() {
                let i = i as usize * 3;
                let normal = [m.normals[i], m.normals[i + 1], m.normals[i + 2]];
                vertices.push(Vertex { position: p[k].into(), normal, color: WHITE, uv: [0., 0.] });
            }
        }
    }
    Some(printed(vertices))
}

fn gltf_mesh(data: &[u8]) -> Option<Mesh> {
    let (doc, buffers, images) = gltf::import_slice(data).ok()?;
    let scene = doc.default_scene().or_else(|| doc.scenes().next())?;
    let mut parts = Vec::new();
    for node in scene.nodes() {
        gltf_node(&node, Mat4::IDENTITY, &buffers, &images, &mut parts);
    }
    // glTF is in metres.
    Some(Mesh { parts, printed: false, units: 1000. })
}

fn gltf_node(node: &gltf::Node, parent: Mat4, buffers: &[gltf::buffer::Data], images: &[gltf::image::Data], parts: &mut Vec<Part>) {
    let world = parent * Mat4::from_cols_array_2d(&node.transform().matrix());
    if let Some(mesh) = node.mesh() {
        let normal_matrix = Mat3::from_mat4(world).inverse().transpose();
        let mirrored = world.determinant() < 0.;
        for primitive in mesh.primitives() {
            if primitive.mode() != gltf::mesh::Mode::Triangles {
                continue;
            }
            let reader = primitive.reader(|b| buffers.get(b.index()).map(|d| &d.0[..]));
            let Some(positions) = reader.read_positions() else { continue };
            let positions: Vec<Vec3> = positions.map(|p| world.transform_point3(Vec3::from(p))).collect();
            let normals: Option<Vec<Vec3>> = reader.read_normals().map(|n| n.map(|n| (normal_matrix * Vec3::from(n)).normalize_or_zero()).collect());
            let uvs: Option<Vec<[f32; 2]>> = reader.read_tex_coords(0).map(|t| t.into_f32().collect());
            let colors: Option<Vec<[f32; 4]>> = reader.read_colors(0).map(|c| c.into_rgba_f32().collect());
            let indices: Vec<u32> = match reader.read_indices() {
                Some(i) => i.into_u32().collect(),
                None => (0..positions.len() as u32).collect(),
            };
            let mut vertices = Vec::with_capacity(indices.len());
            for tri in indices.chunks_exact(3) {
                let tri = if mirrored { [tri[0], tri[2], tri[1]] } else { [tri[0], tri[1], tri[2]] }.map(|i| i as usize);
                let p = tri.map(|i| positions[i]);
                let face = (p[1] - p[0]).cross(p[2] - p[0]).normalize_or_zero();
                for (k, &i) in tri.iter().enumerate() {
                    vertices.push(Vertex {
                        position: p[k].into(),
                        normal: normals.as_ref().map_or(face, |n| n[i]).into(),
                        color: colors.as_ref().map_or(WHITE, |c| c[i]),
                        uv: uvs.as_ref().map_or([0., 0.], |t| t[i]),
                    });
                }
            }
            let material = primitive.material();
            let pbr = material.pbr_metallic_roughness();
            let picture = pbr.base_color_texture().and_then(|t| images.get(t.texture().source().index())).and_then(rgba_of);
            parts.push(Part {
                vertices,
                color: pbr.base_color_factor(),
                finish: Finish { roughness: pbr.roughness_factor(), metalness: pbr.metallic_factor(), ..PLAIN },
                picture,
                double_sided: material.double_sided(),
            });
        }
    }
    for child in node.children() {
        gltf_node(&child, world, buffers, images, parts);
    }
}

/// A glTF picture as 8-bit RGBA.
fn rgba_of(i: &gltf::image::Data) -> Option<image::RgbaImage> {
    use gltf::image::Format;
    let px: Vec<u8> = match i.format {
        Format::R8G8B8A8 => i.pixels.clone(),
        Format::R8G8B8 => i.pixels.chunks_exact(3).flat_map(|c| [c[0], c[1], c[2], 255]).collect(),
        Format::R8G8 => i.pixels.chunks_exact(2).flat_map(|c| [c[0], c[0], c[0], c[1]]).collect(),
        Format::R8 => i.pixels.iter().flat_map(|&c| [c, c, c, 255]).collect(),
        _ => return None,
    };
    image::RgbaImage::from_raw(i.width, i.height, px)
}

// 3MF, as three.js's 3MFLoader reads it: every model part's objects by id (the root model last),
// colours from base materials and colour groups, components and build items with their transforms.

struct Tri3mf {
    v: [usize; 3],
    p: [Option<usize>; 3],
    pid: Option<String>,
}

struct Object3mf {
    pid: Option<String>,
    pindex: Option<usize>,
    vertices: Vec<Vec3>,
    triangles: Vec<Tri3mf>,
    components: Vec<(String, Mat4)>,
}

enum Resolved {
    Mesh(Vec<([Vec3; 3], [[f32; 4]; 3])>),
    Components(Vec<(String, Mat4)>),
}

/// A 3MF transform, "m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32".
fn transform_of(s: &str) -> Mat4 {
    let t: Vec<f32> = s.split_whitespace().filter_map(|v| v.parse().ok()).collect();
    if t.len() < 12 {
        return Mat4::IDENTITY;
    }
    Mat4::from_cols_array(&[t[0], t[1], t[2], 0., t[3], t[4], t[5], 0., t[6], t[7], t[8], 0., t[9], t[10], t[11], 1.])
}

/// "#RRGGBB" or "#RRGGBBAA", linear.
fn color_of(s: &str) -> [f32; 4] {
    s.get(1..7).and_then(|h| u32::from_str_radix(h, 16).ok()).map_or(WHITE, linear)
}

fn three_mf(data: &[u8]) -> Option<Mesh> {
    let mut zip = zip::ZipArchive::new(Cursor::new(data)).ok()?;
    let names: Vec<String> = zip.file_names().map(String::from).collect();
    let is_model = |n: &str| n.starts_with("3D/") && n.ends_with(".model");
    let root = names.iter().filter(|n| is_model(n) && !n[3..].contains('/')).next_back()?.clone();
    let mut order: Vec<&String> = names.iter().filter(|n| is_model(n) && n[3..].contains('/')).collect();
    order.push(&root);
    let mut objects: HashMap<String, Resolved> = HashMap::new();
    let mut items = Vec::new();
    for name in order {
        let mut text = Vec::new();
        zip.by_name(name).ok()?.read_to_end(&mut text).ok()?;
        let built = model_part(&text, &mut objects)?;
        if *name == root {
            items = built;
        }
    }
    let mut vertices = Vec::new();
    for (id, transform) in items {
        emit(&id, transform, &objects, &mut vertices);
    }
    Some(printed(vertices))
}

fn emit(id: &str, at: Mat4, objects: &HashMap<String, Resolved>, out: &mut Vec<Vertex>) {
    match objects.get(id) {
        Some(Resolved::Mesh(tris)) => {
            let mirrored = at.determinant() < 0.;
            for (p, c) in tris {
                let p = p.map(|v| at.transform_point3(v));
                if mirrored { flat(out, [p[0], p[2], p[1]], [c[0], c[2], c[1]]) } else { flat(out, p, *c) }
            }
        }
        Some(Resolved::Components(parts)) => {
            for (child, t) in parts {
                emit(child, at * *t, objects, out);
            }
        }
        None => {}
    }
}

/// One model part's objects, into `objects`; its build items.
fn model_part(text: &[u8], objects: &mut HashMap<String, Resolved>) -> Option<Vec<(String, Mat4)>> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_reader(text);
    let mut buf = Vec::new();
    let mut materials: HashMap<String, Vec<[f32; 4]>> = HashMap::new();
    let mut groups: HashMap<String, Vec<[f32; 4]>> = HashMap::new();
    let mut raw: Vec<(String, Object3mf)> = Vec::new();
    let mut items = Vec::new();
    let mut group: Option<(bool, String)> = None;
    let mut in_build = false;
    loop {
        let event = reader.read_event_into(&mut buf).ok()?;
        let (e, open) = match &event {
            Event::Start(e) => (e, true),
            Event::Empty(e) => (e, false),
            Event::End(e) => {
                match e.local_name().as_ref() {
                    b"basematerials" | b"colorgroup" => group = None,
                    b"build" => in_build = false,
                    _ => {}
                }
                buf.clear();
                continue;
            }
            Event::Eof => break,
            _ => {
                buf.clear();
                continue;
            }
        };
        let attrs: HashMap<Vec<u8>, String> = e
            .attributes()
            .filter_map(|a| a.ok())
            .map(|a| (a.key.local_name().as_ref().to_vec(), String::from_utf8_lossy(&a.value).into_owned()))
            .collect();
        let get = |k: &[u8]| attrs.get(k);
        let num = |k: &[u8]| attrs.get(k).and_then(|v| v.trim().parse::<usize>().ok());
        let float = |k: &[u8]| attrs.get(k).and_then(|v| v.trim().parse::<f32>().ok()).unwrap_or(0.);
        match e.local_name().as_ref() {
            b"basematerials" | b"colorgroup" => {
                let is_group = e.local_name().as_ref() == b"colorgroup";
                let id = get(b"id").cloned().unwrap_or_default();
                if is_group { groups.entry(id.clone()).or_default() } else { materials.entry(id.clone()).or_default() };
                group = open.then_some((is_group, id));
            }
            b"base" => {
                if let Some((false, id)) = &group {
                    materials.entry(id.clone()).or_default().push(color_of(get(b"displaycolor").map_or("", |s| s)));
                }
            }
            b"color" => {
                if let Some((true, id)) = &group {
                    groups.entry(id.clone()).or_default().push(color_of(get(b"color").map_or("", |s| s)));
                }
            }
            b"object" => {
                let object = Object3mf { pid: get(b"pid").cloned(), pindex: num(b"pindex"), vertices: Vec::new(), triangles: Vec::new(), components: Vec::new() };
                raw.push((get(b"id").cloned().unwrap_or_default(), object));
            }
            b"vertex" => {
                if let Some((_, o)) = raw.last_mut() {
                    o.vertices.push(Vec3::new(float(b"x"), float(b"y"), float(b"z")));
                }
            }
            b"triangle" => {
                if let Some((_, o)) = raw.last_mut() {
                    let v = [num(b"v1").unwrap_or(0), num(b"v2").unwrap_or(0), num(b"v3").unwrap_or(0)];
                    o.triangles.push(Tri3mf { v, p: [num(b"p1"), num(b"p2"), num(b"p3")], pid: get(b"pid").cloned() });
                }
            }
            b"component" => {
                if let Some((_, o)) = raw.last_mut() {
                    o.components.push((get(b"objectid").cloned().unwrap_or_default(), get(b"transform").map_or(Mat4::IDENTITY, |t| transform_of(t))));
                }
            }
            b"build" => in_build = open,
            b"item" if in_build => {
                items.push((get(b"objectid").cloned().unwrap_or_default(), get(b"transform").map_or(Mat4::IDENTITY, |t| transform_of(t))));
            }
            _ => {}
        }
        buf.clear();
    }
    for (id, o) in raw {
        if !o.components.is_empty() && o.triangles.is_empty() {
            objects.insert(id, Resolved::Components(o.components));
            continue;
        }
        let at = |i: usize| o.vertices.get(i).copied().unwrap_or(Vec3::ZERO);
        let tris = o
            .triangles
            .iter()
            .map(|t| {
                let pid = t.pid.as_ref().or(o.pid.as_ref());
                let first = t.p[0].or(o.pindex);
                let colors = match pid {
                    Some(pid) if materials.contains_key(pid) => [materials[pid].get(first.unwrap_or(0)).copied().unwrap_or(WHITE); 3],
                    Some(pid) if groups.contains_key(pid) => {
                        let c = |i: Option<usize>| i.and_then(|i| groups[pid].get(i).copied()).unwrap_or(WHITE);
                        [c(first), c(t.p[1].or(first)), c(t.p[2].or(first))]
                    }
                    _ => [WHITE; 3],
                };
                (t.v.map(at), colors)
            })
            .collect();
        objects.insert(id, Resolved::Mesh(tris));
    }
    Some(items)
}

/// Centred on the origin: where its middle was, and its size, as a radius.
fn centre(mesh: &mut Mesh) -> (Vec3, f32) {
    let (mut min, mut max) = (Vec3::splat(f32::INFINITY), Vec3::splat(f32::NEG_INFINITY));
    for v in mesh.parts.iter().flat_map(|p| &p.vertices) {
        min = min.min(v.position.into());
        max = max.max(v.position.into());
    }
    if min.x > max.x {
        return (Vec3::ZERO, 1e-3);
    }
    let middle = (min + max) / 2.;
    shift(mesh, middle);
    (middle, ((max - min).length() / 2.).max(1e-3))
}

/// Moved so `middle` is at the origin.
fn shift(mesh: &mut Mesh, middle: Vec3) {
    for v in mesh.parts.iter_mut().flat_map(|p| &mut p.vertices) {
        v.position = (Vec3::from(v.position) - middle).into();
    }
}

/// Where the camera looks from, from above and to the side.
fn side() -> Vec3 {
    Vec3::new(0.6, 0.8, 0.7).normalize()
}

/// The camera's right and up as it looks from `side()`.
fn axes() -> (Vec3, Vec3) {
    let ahead = -side();
    let right = ahead.cross(Vec3::Y).normalize();
    (right, right.cross(ahead))
}

/// At most this many of a model's points frame it.
const FRAMED: usize = 4096;

/// A spread of the model's points, for framing it.
fn points_of(mesh: &Mesh) -> Vec<Vec3> {
    let n: usize = mesh.parts.iter().map(|p| p.vertices.len()).sum();
    let step = (n / FRAMED).max(1);
    mesh.parts.iter().flat_map(|p| &p.vertices).step_by(step).map(|v| Vec3::from(v.position)).collect()
}

/// Where the camera starts, from `side()`: what it looks at (panned so the model's outline is
/// centred) and its place from there (as near as holds every point in a frame of `aspect`, with a
/// little room round it); and how wide that outline is for how tall.
fn home(points: &[Vec3], radius: f32, aspect: f32) -> (Vec3, Vec3, f32) {
    let (right, up) = axes();
    let ahead = -side();
    let tall = (FOV / 2.).to_radians().tan();
    let mut target = Vec3::ZERO;
    let mut distance = radius / (FOV / 2.).to_radians().sin();
    let mut shape = 1.5;
    for _ in 0..4 {
        let eye = target + side() * distance;
        let (mut x0, mut x1, mut y0, mut y1) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
        for p in points {
            let v = *p - eye;
            let z = v.dot(ahead).max(radius * 0.01);
            let (x, y) = (v.dot(right) / z, v.dot(up) / z);
            x0 = x0.min(x);
            x1 = x1.max(x);
            y0 = y0.min(y);
            y1 = y1.max(y);
        }
        if x0 > x1 {
            break;
        }
        let (ex, ey) = (((x1 - x0) / 2.).max(1e-6), ((y1 - y0) / 2.).max(1e-6));
        shape = ex / ey;
        target += (right * (x0 + x1) / 2. + up * (y0 + y1) / 2.) * distance;
        distance *= (ex / (tall * aspect)).max(ey / tall) * 1.12;
    }
    (side() * distance, target, shape)
}

/// The points as they stand at each eighth of a turn: what frames a model that turns by itself, so none of it
/// leaves its frame on the way round.
fn all_round(points: &[Vec3]) -> Vec<Vec3> {
    (0..8).map(|k| Mat3::from_rotation_y(k as f32 * TAU / 8.)).flat_map(|turn| points.iter().map(move |p| turn * *p)).collect()
}

/// Where a blob's light copy is (a model on the core); any other route, where it is.
fn light_of(route: &str) -> String {
    let (path, query) = route.split_once('?').map_or((route, None), |(p, q)| (p, Some(q)));
    let hash = path.strip_prefix("/blobs/").unwrap_or_default();
    let mut out = path.to_string();
    if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        out.push_str("/light");
    }
    if let Some(q) = query {
        out.push('?');
        out.push_str(q);
    }
    out
}

// The GPU.

/// The shader: what every pass shares, then the model's, the sweep's and the depth passes' own
/// (`// ---- ` between them), each pass a module of the shared part and its own.
const SHADER: &str = include_str!("model3d.wgsl");

fn module(device: &wgpu::Device, part: &str) -> wgpu::ShaderModule {
    let sections: Vec<&str> = SHADER.split("// ---- ").collect();
    let own = sections.iter().find(|s| s.starts_with(part)).and_then(|s| s.split_once('\n')).map_or("", |(_, rest)| rest);
    let source = if part == "depth" { own.to_string() } else { format!("{}\n{own}", sections[0]) };
    device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some(part), source: wgpu::ShaderSource::Wgsl(source.into()) })
}

const SHADOW: u32 = 2048;
const UNDER: u32 = 512;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct Globals {
    view_proj: [[f32; 4]; 4],
    inv_view_proj: [[f32; 4]; 4],
    shadow_proj: [[f32; 4]; 4],
    under_proj: [[f32; 4]; 4],
    eye: [f32; 4],
    ground: [f32; 4],
    shadow: [f32; 4],
    bg_top: [f32; 4],
    bg_bottom: [f32; 4],
    sky: [f32; 4],
    floor_light: [f32; 4],
    lights: [[f32; 4]; 10],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct PartUniform {
    color: [f32; 4],
    surface: [f32; 4],
    extra: [f32; 4],
}

/// One of the studio's lights, as the render extension's studio sets them up: where it is from the
/// camera (degrees round from it, positive to its right, and up), how wide it looks (half its
/// angle, radians), the irradiance it gives, and its colour.
struct StudioLight {
    azimuth: f32,
    elevation: f32,
    half_angle: f32,
    irradiance: f32,
    color: [f32; 3],
}

/// The render extension's studio (key, fill, rim, top and graze) as its hero shot sees them, the
/// camera 28° left of the front.
const STUDIO: [StudioLight; 5] = [
    StudioLight { azimuth: -17., elevation: 45., half_angle: 0.36, irradiance: 1.9, color: [1., 0.99, 0.97] },
    StudioLight { azimuth: 88., elevation: 25., half_angle: 0.42, irradiance: 0.6, color: [0.95, 0.97, 1.] },
    StudioLight { azimuth: 193., elevation: 40., half_angle: 0.21, irradiance: 1.4, color: [1., 1., 1.] },
    StudioLight { azimuth: 0., elevation: 85., half_angle: 0.38, irradiance: 0.8, color: [1., 1., 1.] },
    StudioLight { azimuth: -72., elevation: 8., half_angle: 0.14, irradiance: 0.4, color: [1., 0.99, 0.97] },
];

/// The paper sweep, top and bottom of the frame, as display colours: light grey paper, or the dark
/// scene's charcoal.
const PAPER: [u32; 2] = [0xb4b5b8, 0xcfd0d2];
const PAPER_DARK: [u32; 2] = [0x2c2d30, 0x222326];

fn display(hex: u32) -> [f32; 4] {
    let c = |v: u32| (v & 0xff) as f32 / 255.;
    [c(hex >> 16), c(hex >> 8), c(hex), 1.]
}

/// Where the frame looks from and how it's exposed.
struct Scene {
    eye: Vec3,
    target: Vec3,
    aspect: f32,
    dark: bool,
    /// The exposure, in stops.
    ev: f32,
}

/// The app's one GPU device: every picture and the live model are drawn with it off screen.
struct Gpu {
    name: String,
    device: wgpu::Device,
    queue: wgpu::Queue,
    culled: wgpu::RenderPipeline,
    both_sides: wgpu::RenderPipeline,
    sweep: wgpu::RenderPipeline,
    depth: wgpu::RenderPipeline,
    globals_layout: wgpu::BindGroupLayout,
    part_layout: wgpu::BindGroupLayout,
    under_layout: wgpu::BindGroupLayout,
    depth_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    compare: wgpu::Sampler,
    white: wgpu::TextureView,
}

base::kept! {
    static GPU: OnceLock<Option<Gpu>> = OnceLock::new();
}

fn gpu() -> Option<&'static Gpu> {
    GPU.get_or_init(Gpu::new).as_ref()
}

/// The same device, for what else is drawn with wgpu off screen (a widget's shader).
pub fn device() -> Option<(&'static wgpu::Device, &'static wgpu::Queue)> {
    gpu().map(|g| (&g.device, &g.queue))
}

/// A model's buffers on the GPU, while it's drawn, and the floor under it seen from beneath.
struct Uploaded {
    parts: Vec<(wgpu::Buffer, u32, wgpu::BindGroup, bool)>,
    under: wgpu::BindGroup,
    under_proj: Mat4,
    floor: f32,
    radius: f32,
    units: f32,
}

/// What a draw of one size draws into and reads back from.
struct Targets {
    size: (u32, u32),
    msaa: wgpu::TextureView,
    resolved: wgpu::Texture,
    depth: wgpu::TextureView,
    shadow: wgpu::TextureView,
    shadow_proj: wgpu::Buffer,
    shadow_bind: wgpu::BindGroup,
    readback: wgpu::Buffer,
    row: u32,
    globals: wgpu::Buffer,
    globals_bind: wgpu::BindGroup,
}

/// A frame drawn, and the median brightness of the model's own pixels in it (display, 0 to 1).
struct Drawn {
    image: Arc<RenderImage>,
    luma: Option<f32>,
}

impl Gpu {
    fn new() -> Option<Gpu> {
        // Metal on a Mac; Direct3D 12 on Windows, on its software adapter (WARP) where there's no GPU.
        let backends = if cfg!(windows) { wgpu::Backends::DX12 } else { wgpu::Backends::METAL };
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor { backends, ..wgpu::InstanceDescriptor::new_without_display_handle() });
        let ask = |fallback| {
            futures::executor::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                force_fallback_adapter: fallback,
                ..Default::default()
            }))
        };
        let adapter = ask(false).or_else(|_| if cfg!(windows) { ask(true) } else { ask(false) }).ok()?;
        let (device, queue) = futures::executor::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("models"),
            required_limits: adapter.limits(),
            ..Default::default()
        }))
        .ok()?;
        device.on_uncaptured_error(Arc::new(|e| log::error!("model drawing: {e}")));
        let uniform = |binding, visibility| wgpu::BindGroupLayoutEntry {
            binding,
            visibility,
            ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None },
            count: None,
        };
        let depth_texture = |binding| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Depth, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
            count: None,
        };
        let globals_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("globals"),
            entries: &[
                uniform(0, wgpu::ShaderStages::VERTEX_FRAGMENT),
                depth_texture(1),
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Comparison), count: None },
            ],
        });
        let part_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("part"),
            entries: &[
                uniform(0, wgpu::ShaderStages::FRAGMENT),
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None },
            ],
        });
        let under_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("under"), entries: &[depth_texture(0)] });
        let depth_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("depth"), entries: &[uniform(0, wgpu::ShaderStages::VERTEX)] });
        let layout = |groups: &[&wgpu::BindGroupLayout]| {
            let groups: Vec<Option<&wgpu::BindGroupLayout>> = groups.iter().map(|g| Some(*g)).collect();
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("model"), bind_group_layouts: &groups, immediate_size: 0 })
        };
        let model_layout = layout(&[&globals_layout, &part_layout]);
        let model_shader = module(&device, "model");
        let attributes = wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3, 2 => Float32x4, 3 => Float32x2];
        let vertices = wgpu::VertexBufferLayout { array_stride: std::mem::size_of::<Vertex>() as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &attributes };
        let depth_state = |write: bool, compare| Some(wgpu::DepthStencilState { format: DEPTH, depth_write_enabled: Some(write), depth_compare: Some(compare), stencil: Default::default(), bias: Default::default() });
        let color = [Some(wgpu::ColorTargetState { format: FORMAT, blend: None, write_mask: wgpu::ColorWrites::ALL })];
        let pipeline = |cull_mode| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("model"),
                layout: Some(&model_layout),
                vertex: wgpu::VertexState { module: &model_shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[Some(vertices.clone())] },
                primitive: wgpu::PrimitiveState { cull_mode, ..Default::default() },
                depth_stencil: depth_state(true, wgpu::CompareFunction::Less),
                multisample: wgpu::MultisampleState { count: SAMPLES, ..Default::default() },
                fragment: Some(wgpu::FragmentState { module: &model_shader, entry_point: Some("fs"), compilation_options: Default::default(), targets: &color }),
                multiview_mask: None,
                cache: None,
            })
        };
        let culled = pipeline(Some(wgpu::Face::Back));
        let both_sides = pipeline(None);
        let sweep_shader = module(&device, "sweep");
        let sweep = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("sweep"),
            layout: Some(&layout(&[&globals_layout, &under_layout])),
            vertex: wgpu::VertexState { module: &sweep_shader, entry_point: Some("vs_back"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: depth_state(false, wgpu::CompareFunction::Always),
            multisample: wgpu::MultisampleState { count: SAMPLES, ..Default::default() },
            fragment: Some(wgpu::FragmentState { module: &sweep_shader, entry_point: Some("fs_back"), compilation_options: Default::default(), targets: &color }),
            multiview_mask: None,
            cache: None,
        });
        let depth_shader = module(&device, "depth");
        let positions = wgpu::vertex_attr_array![0 => Float32x3];
        let depth = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("depth"),
            layout: Some(&layout(&[&depth_layout])),
            vertex: wgpu::VertexState {
                module: &depth_shader,
                entry_point: Some("vs_depth"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout { array_stride: std::mem::size_of::<Vertex>() as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &positions })],
            },
            primitive: Default::default(),
            depth_stencil: Some(wgpu::DepthStencilState {
                format: DEPTH,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::Less),
                stencil: Default::default(),
                bias: wgpu::DepthBiasState { constant: 2, slope_scale: 2.5, clamp: 0. },
            }),
            multisample: Default::default(),
            fragment: None,
            multiview_mask: None,
            cache: None,
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("picture"),
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let compare = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("shadow"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            compare: Some(wgpu::CompareFunction::LessEqual),
            ..Default::default()
        });
        let white = Self::picture(&device, &queue, &image::RgbaImage::from_pixel(1, 1, image::Rgba([255; 4])));
        Some(Gpu { name: adapter.get_info().name, device, queue, culled, both_sides, sweep, depth, globals_layout, part_layout, under_layout, depth_layout, sampler, compare, white })
    }

    fn picture(device: &wgpu::Device, queue: &wgpu::Queue, p: &image::RgbaImage) -> wgpu::TextureView {
        device
            .create_texture_with_data(
                queue,
                &wgpu::TextureDescriptor {
                    label: Some("picture"),
                    size: wgpu::Extent3d { width: p.width(), height: p.height(), depth_or_array_layers: 1 },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rgba8UnormSrgb,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                },
                wgpu::util::TextureDataOrder::LayerMajor,
                p.as_raw(),
            )
            .create_view(&Default::default())
    }

    fn depth_target(&self, size: u32) -> wgpu::TextureView {
        self.device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("depth map"),
                size: wgpu::Extent3d { width: size, height: size, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: DEPTH,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&Default::default())
    }

    fn matrix(&self, m: Mat4) -> (wgpu::Buffer, wgpu::BindGroup) {
        let buffer = self.device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("depth projection"),
            contents: bytemuck::cast_slice(&m.to_cols_array()),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        });
        let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("depth projection"),
            layout: &self.depth_layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: buffer.as_entire_binding() }],
        });
        (buffer, bind)
    }

    /// The model's depth into `target`, seen through what `bind` holds.
    fn depth_pass(&self, encoder: &mut wgpu::CommandEncoder, target: &wgpu::TextureView, bind: &wgpu::BindGroup, parts: &[(wgpu::Buffer, u32, wgpu::BindGroup, bool)]) {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("depth"),
            color_attachments: &[],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: target,
                depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(1.), store: wgpu::StoreOp::Store }),
                stencil_ops: None,
            }),
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(&self.depth);
        pass.set_bind_group(0, bind, &[]);
        for (buffer, count, _, _) in parts {
            pass.set_vertex_buffer(0, buffer.slice(..));
            pass.draw(0..*count, 0..1);
        }
    }

    fn upload(&self, mesh: &Mesh, floor: f32, radius: f32, units: f32) -> Uploaded {
        let parts: Vec<(wgpu::Buffer, u32, wgpu::BindGroup, bool)> = mesh
            .parts
            .iter()
            .filter(|p| !p.vertices.is_empty())
            .map(|p| {
                let buffer = self.device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("vertices"),
                    contents: bytemuck::cast_slice(&p.vertices),
                    usage: wgpu::BufferUsages::VERTEX,
                });
                let uniform = self.device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("part"),
                    contents: bytemuck::bytes_of(&PartUniform {
                        color: p.color,
                        surface: [p.finish.roughness, p.finish.metalness, p.finish.layer, p.finish.relief],
                        extra: [p.finish.wrap, p.finish.coat, 0., 0.],
                    }),
                    usage: wgpu::BufferUsages::UNIFORM,
                });
                let picture = p.picture.as_ref().map(|i| Self::picture(&self.device, &self.queue, i));
                let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("part"),
                    layout: &self.part_layout,
                    entries: &[
                        wgpu::BindGroupEntry { binding: 0, resource: uniform.as_entire_binding() },
                        wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(picture.as_ref().unwrap_or(&self.white)) },
                        wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                    ],
                });
                (buffer, p.vertices.len() as u32, bind, p.double_sided)
            })
            .collect();
        // The model seen from under the floor, looking up: its underside's height over each point
        // of the floor, for the shadow where it meets it.
        let reach = radius * 2.2;
        let wide = radius * 1.6;
        let view = glam::camera::rh::view::look_at_mat4(Vec3::new(0., floor, 0.), Vec3::new(0., floor + 1., 0.), Vec3::Z);
        let under_proj = glam::camera::rh::proj::directx::orthographic(-wide, wide, -wide, wide, 0., reach) * view;
        let map = self.depth_target(UNDER);
        let (_, bind) = self.matrix(under_proj);
        let mut encoder = self.device.create_command_encoder(&Default::default());
        self.depth_pass(&mut encoder, &map, &bind, &parts);
        self.queue.submit([encoder.finish()]);
        let under = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("under"),
            layout: &self.under_layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&map) }],
        });
        Uploaded { parts, under, under_proj, floor, radius, units }
    }

    fn targets(&self, (w, h): (u32, u32)) -> Targets {
        let texture = |samples, format, usage| {
            self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("model frame"),
                size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: samples,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage,
                view_formats: &[],
            })
        };
        let msaa = texture(SAMPLES, FORMAT, wgpu::TextureUsages::RENDER_ATTACHMENT).create_view(&Default::default());
        let resolved = texture(1, FORMAT, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC);
        let depth = texture(SAMPLES, DEPTH, wgpu::TextureUsages::RENDER_ATTACHMENT).create_view(&Default::default());
        let shadow = self.depth_target(SHADOW);
        let (shadow_proj, shadow_bind) = self.matrix(Mat4::IDENTITY);
        let row = (w * 4).div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT) * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let readback = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("model readback"),
            size: (row * h) as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let globals = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("globals"),
            size: std::mem::size_of::<Globals>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let globals_bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("globals"),
            layout: &self.globals_layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: globals.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&shadow) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.compare) },
            ],
        });
        Targets { size: (w, h), msaa, resolved, depth, shadow, shadow_proj, shadow_bind, readback, row, globals, globals_bind }
    }

    /// The model in the studio from `scene`'s camera, as a picture gpui draws (BGRA, opaque).
    fn draw(&self, model: &Uploaded, scene: &Scene, size: (u32, u32), targets: &mut Option<Targets>) -> Drawn {
        if targets.as_ref().is_none_or(|t| t.size != size) {
            *targets = Some(self.targets(size));
        }
        let t = targets.as_ref().expect("targets");
        let r = model.radius;
        let (eye, target) = (scene.eye, scene.target);
        let view = glam::camera::rh::view::look_at_mat4(eye, target, Vec3::Y);
        let projection = glam::camera::rh::proj::directx::perspective(FOV.to_radians(), scene.aspect, r / 100., r * 100.);
        let view_proj = projection * view;
        // The studio turns with the camera, as a photographer's lights do: placed round from it.
        let toward = Vec3::new(eye.x - target.x, 0., eye.z - target.z).try_normalize().unwrap_or(Vec3::Z);
        let right = Vec3::Y.cross(toward);
        let mut lights = [[0f32; 4]; 10];
        let mut key = Vec3::Y;
        for (i, l) in STUDIO.iter().enumerate() {
            let (az, el) = (l.azimuth.to_radians(), l.elevation.to_radians());
            let dir = ((toward * az.cos() + right * az.sin()) * el.cos() + Vec3::Y * el.sin()).normalize();
            let sharpness = 1. / (1. - l.half_angle.cos());
            // An amplitude whose irradiance, faced square on, is the light's.
            let amp = l.irradiance * sharpness / TAU / (1. - (-2. * sharpness).exp());
            lights[i * 2] = dir.extend(sharpness).into();
            lights[i * 2 + 1] = [l.color[0] * amp, l.color[1] * amp, l.color[2] * amp, if i == 0 { 1. } else { 0. }];
            if i == 0 {
                key = dir;
            }
        }
        // The key's shadow: the model's depth seen from it, over a box that holds the model.
        let reach = r * 6.;
        let wide = r * 1.02;
        let up = if key.y.abs() > 0.99 { Vec3::Z } else { Vec3::Y };
        let shadow_view = glam::camera::rh::view::look_at_mat4(key * r * 3., Vec3::ZERO, up);
        let shadow_proj = glam::camera::rh::proj::directx::orthographic(-wide, wide, -wide, wide, 0., reach) * shadow_view;
        self.queue.write_buffer(&t.shadow_proj, 0, bytemuck::cast_slice(&shadow_proj.to_cols_array()));
        let (paper, sky, floor_light) = if scene.dark {
            (PAPER_DARK, [0.16, 0.165, 0.17, 0.], [0.03, 0.03, 0.032, 0.])
        } else {
            (PAPER, [0.34, 0.345, 0.35, 0.], [0.05, 0.05, 0.052, 0.])
        };
        let globals = Globals {
            view_proj: view_proj.to_cols_array_2d(),
            inv_view_proj: view_proj.inverse().to_cols_array_2d(),
            shadow_proj: shadow_proj.to_cols_array_2d(),
            under_proj: model.under_proj.to_cols_array_2d(),
            eye: [eye.x, eye.y, eye.z, scene.ev.exp2()],
            ground: [model.floor, r, model.units, if scene.dark { 0.55 } else { 0.5 }],
            // The key's penumbra grows with the gap behind what casts it: 2·tan of its half angle,
            // over the map's width, times its depth range.
            shadow: [reach * 2. * STUDIO[0].half_angle.tan() / (2. * wide), 0.0015, r * 2.2, 0.],
            bg_top: display(paper[0]),
            bg_bottom: display(paper[1]),
            sky,
            floor_light,
            lights,
        };
        self.queue.write_buffer(&t.globals, 0, bytemuck::bytes_of(&globals));
        let mut encoder = self.device.create_command_encoder(&Default::default());
        self.depth_pass(&mut encoder, &t.shadow, &t.shadow_bind, &model.parts);
        let resolved = t.resolved.create_view(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("model"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &t.msaa,
                    depth_slice: None,
                    resolve_target: Some(&resolved),
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Discard },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &t.depth,
                    depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(1.), store: wgpu::StoreOp::Discard }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_bind_group(0, &t.globals_bind, &[]);
            pass.set_pipeline(&self.sweep);
            pass.set_bind_group(1, &model.under, &[]);
            pass.draw(0..3, 0..1);
            for (buffer, count, bind, double_sided) in &model.parts {
                pass.set_pipeline(if *double_sided { &self.both_sides } else { &self.culled });
                pass.set_bind_group(1, bind, &[]);
                pass.set_vertex_buffer(0, buffer.slice(..));
                pass.draw(0..*count, 0..1);
            }
        }
        let (w, h) = size;
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture: &t.resolved, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            wgpu::TexelCopyBufferInfo { buffer: &t.readback, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(t.row), rows_per_image: Some(h) } },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        );
        self.queue.submit([encoder.finish()]);
        let slice = t.readback.slice(..);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        let mut pixels = vec![0u8; (w * h * 4) as usize];
        if let Ok(mapped) = slice.get_mapped_range() {
            for (y, row) in pixels.chunks_exact_mut((w * 4) as usize).enumerate() {
                let start = y * t.row as usize;
                row.copy_from_slice(&mapped[start..start + (w * 4) as usize]);
            }
        }
        t.readback.unmap();
        // The model's pixels are the ones whose alpha it wrote (the paper's is 0): their brightness
        // meters the exposure; then the frame is opaque.
        let mut lumas: Vec<u8> = Vec::new();
        for (i, px) in pixels.chunks_exact_mut(4).enumerate() {
            if px[3] == 255 && i % 3 == 0 {
                lumas.push(((px[2] as u32 * 54 + px[1] as u32 * 183 + px[0] as u32 * 19) >> 8) as u8);
            }
            px[3] = 255;
        }
        let luma = (lumas.len() > 64).then(|| {
            let mid = lumas.len() / 2;
            *lumas.select_nth_unstable(mid).1 as f32 / 255.
        });
        let frame = image::Frame::new(image::RgbaImage::from_raw(w, h, pixels).expect("frame"));
        Drawn { image: Arc::new(RenderImage::new(vec![frame])), luma }
    }
}

/// The stops the render extension's meter would move a model by: the brightness a material of its
/// colour should read at (0.09 + 0.74 of its colour's), against its pixels' median; nothing within
/// 0.6 stops, and at most 1.6 up or 2.6 down.
fn metered(luma: f32, color: [f32; 4]) -> f32 {
    let encode = |c: f32| if c <= 0.0031308 { c * 12.92 } else { 1.055 * c.powf(1. / 2.4) - 0.055 };
    let decode = |c: f32| if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) };
    let shown = 0.2126 * encode(color[0]) + 0.7152 * encode(color[1]) + 0.0722 * encode(color[2]);
    let want = 0.09 + 0.74 * shown;
    let raw = (decode(want) / decode(luma).max(1e-4)).log2().clamp(-2.6, 1.6);
    raw.signum() * (raw.abs() - 0.6).max(0.)
}

// Loading.

enum Source {
    Core(String),
    File(PathBuf),
}

struct Loaded {
    mesh: Mesh,
    /// Its size, how near the camera may come and how far it may go.
    radius: f32,
    /// Where it was moved to be centred (a model swapped in for it is moved the same).
    middle: Vec3,
    /// The floor it stands on, and millimetres a unit of it.
    floor: f32,
    units: f32,
    /// A spread of its points: the camera's place framing it whole comes from them.
    points: Vec<Vec3>,
    /// How wide its outline is for how tall, seen as it starts.
    shape: f32,
    /// Its exposure, in stops.
    ev: f32,
    /// A picture of it at rest, and whether on the dark paper.
    picture: Arc<RenderImage>,
    dark: bool,
}

/// The model read, centred (as `like` was, when it replaces one) and pictured, off the window's thread.
/// How a resting picture is taken: its size in pixels (the frame it was last painted in, else
/// `PICTURE` at the model's shape) and the camera (from what it looks at, and that) when it was
/// turned.
#[derive(Clone, Copy, Default)]
struct Shot {
    size: Option<(u32, u32)>,
    camera: Option<(Vec3, Vec3)>,
}

impl Shot {
    /// The picture's size and camera for a model of this shape and spread.
    fn of(&self, points: &[Vec3], radius: f32, shape: f32) -> ((u32, u32), f32, Vec3, Vec3) {
        // At its own outline's shape (2:1 to 1:1) unless it's painted somewhere, so a frame of that
        // shape holds it edge to edge.
        let size = self.size.unwrap_or_else(|| {
            let aspect = shape.clamp(1., 2.);
            (PICTURE.0, (PICTURE.0 as f32 / aspect).round() as u32)
        });
        let aspect = size.0 as f32 / size.1.max(1) as f32;
        let (eye, target) = self.camera.unwrap_or_else(|| {
            let (eye, target, _) = home(points, radius, aspect);
            (eye, target)
        });
        (size, aspect, eye, target)
    }
}

fn build(data: Vec<u8>, name: &str, show: &Show, dark: bool, like: Option<(Vec3, f32, f32)>, shot: Shot) -> Option<Loaded> {
    // The device is made with the first model, so one the system refuses is that model's error.
    let gpu = gpu()?;
    let mut mesh = parse(&data, name, show.up)?;
    dress(&mut mesh, show);
    let (middle, radius) = match like {
        Some((middle, radius, _)) => {
            shift(&mut mesh, middle);
            (middle, radius)
        }
        None => centre(&mut mesh),
    };
    let floor = mesh.parts.iter().flat_map(|p| &p.vertices).map(|v| v.position[1]).fold(f32::INFINITY, f32::min);
    let floor = if floor.is_finite() { floor } else { -radius };
    let units = mesh.units;
    let points = points_of(&mesh);
    let (_, _, shape) = home(&points, radius, 1.5);
    let (size, aspect, eye, target) = shot.of(&points, radius, shape);
    let uploaded = gpu.upload(&mesh, floor, radius, units);
    // One swapped in keeps the exposure of the one it replaces, so a rebuild never flickers.
    let mut scene = Scene { eye: target + eye, target, aspect, dark, ev: like.map_or(0., |l| l.2) };
    let mut targets = None;
    let mut drawn = gpu.draw(&uploaded, &scene, size, &mut targets);
    if let (Some(luma), Some(color), None) = (drawn.luma, mesh.one_color(), like) {
        let ev = metered(luma, color);
        if ev != 0. {
            scene.ev = ev;
            drawn = gpu.draw(&uploaded, &scene, size, &mut targets);
        }
    }
    Some(Loaded { mesh, radius, middle, floor, units, points, shape, ev: scene.ev, picture: drawn.image, dark })
}

async fn fetch(source: &Source, cx: &mut AsyncApp) -> Result<Vec<u8>, &'static str> {
    match source {
        Source::Core(route) => {
            let job = cx.update(|cx| cx.global::<Net>().fetch_status(light_of(route)));
            match job.await {
                Ok(Ok(data)) => Ok(data),
                Ok(Err(404)) => Err("Gone"),
                _ => Err(CANT),
            }
        }
        Source::File(path) => std::fs::read(path).map_err(|_| CANT),
    }
}

async fn load(source: &Source, name: &str, show: &Show, dark: bool, like: Option<(Vec3, f32, f32)>, shot: Shot, cx: &mut AsyncApp) -> Result<Loaded, &'static str> {
    let asked = Instant::now();
    let data = fetch(source, cx).await?;
    let (fetched, bytes) = (asked.elapsed(), data.len());
    let (name, show) = (name.to_string(), show.clone());
    let loaded = cx.background_spawn(async move { build(data, &name, &show, dark, like, shot).ok_or(CANT) }).await;
    log::debug!("model: {} KB fetched in {} ms, read and pictured in {} ms", bytes / 1024, fetched.as_millis(), (asked.elapsed() - fetched).as_millis());
    loaded
}

enum Load {
    Loading,
    Failed(&'static str),
    Ready(Arc<Loaded>),
}

/// Loaded models by route and look, and the one that's live.
#[derive(Default)]
struct Models {
    views: HashMap<String, Entity<ModelView>>,
    live: Option<WeakEntity<ModelView>>,
    sweeping: bool,
}

impl Global for Models {}

impl Models {
    fn view(route: &str, name: &str, show: &Show, cx: &mut App) -> Entity<ModelView> {
        let key = format!("{route}#{show:?}");
        if let Some(v) = cx.default_global::<Models>().views.get(&key) {
            return v.clone();
        }
        // One sent from here goes on as the view it had while it was being sent.
        // Not a USDZ: drawn only from the core's light copy, never from the file itself.
        let usdz = extension(name) == "usdz";
        let sent = route.strip_prefix("/blobs/").and_then(crate::own::of_blob).filter(|_| !usdz).map(|p| format!("{}#{show:?}", p.to_string_lossy()));
        if let Some(v) = sent.and_then(|k| cx.global::<Models>().views.get(&k).cloned()) {
            cx.global_mut::<Models>().views.insert(key, v.clone());
            return v;
        }
        Self::sweep(cx);
        let source = if crate::own::holds(route) { Source::File(PathBuf::from(route)) } else { Source::Core(route.to_string()) };
        let view = cx.new(|cx| ModelView::new(route, name, show.clone(), source, cx));
        cx.global_mut::<Models>().views.insert(key, view.clone());
        view
    }

    /// Every minute, lets go of models no one has drawn for ten.
    fn sweep(cx: &mut App) {
        if std::mem::replace(&mut cx.default_global::<Models>().sweeping, true) {
            return;
        }
        cx.spawn(async move |cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(60)).await;
                cx.update(|cx| {
                    let views: Vec<(String, Entity<ModelView>)> = cx.global::<Models>().views.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                    for (key, view) in views {
                        let v = view.read(cx);
                        if v.live.is_some() || v.seen.elapsed() < KEEP {
                            continue;
                        }
                        if let Load::Ready(l) = &v.load {
                            cx.drop_image(l.picture.clone(), None);
                        }
                        cx.global_mut::<Models>().views.remove(&key);
                    }
                });
            }
        })
        .detach();
    }
}

/// The model while it's live: on the GPU, its camera turning as OrbitControls turns one.
struct Live {
    model: Uploaded,
    targets: Option<Targets>,
    /// The camera's place from what it looks at.
    eye: Vec3,
    /// What it looks at.
    target: Vec3,
    /// Not turned or zoomed by hand yet: it keeps to its frame's shape as that changes.
    framed: bool,
    /// The shape of the frame it was last fitted to.
    fitted: Option<f32>,
    /// How far round it has turned by itself.
    turned: f32,
    /// The turn still to come, OrbitControls' spherical delta (theta, phi).
    delta: (f32, f32),
    /// Where the camera was when it last moved.
    last: Vec3,
    drag: Option<Point<Pixels>>,
    /// Not held yet, so it may turn by itself, and when it last did.
    framed_spin: bool,
    spun: Option<Instant>,
    height: f32,
    /// Moved since its frame was drawn.
    dirty: bool,
    /// The paper it was last drawn on.
    dark: bool,
    frame: Option<Arc<RenderImage>>,
    /// The measuring run's frames: their gaps and draw times, in ms.
    measured: Vec<(f64, f64)>,
    painted: Option<Instant>,
}

impl Live {
    /// Whether it's seen from anywhere but where it started: by hand, or by itself.
    fn moved(&self) -> bool {
        !self.framed || self.turned != 0.
    }

    fn rotate(&mut self, left: f32, up: f32) {
        self.delta.0 -= left;
        self.delta.1 -= up;
    }

    /// OrbitControls' update with damping: a step of the turn still to come; whether it moved.
    fn update(&mut self) -> bool {
        let r = self.eye.length();
        let mut theta = self.eye.x.atan2(self.eye.z);
        let mut phi = (self.eye.y / r).clamp(-1., 1.).acos();
        theta += self.delta.0 * DAMPING;
        phi = (phi + self.delta.1 * DAMPING).clamp(EPS, PI - EPS);
        self.eye = Vec3::new(r * phi.sin() * theta.sin(), r * phi.cos(), r * phi.sin() * theta.cos());
        self.delta.0 *= 1. - DAMPING;
        self.delta.1 *= 1. - DAMPING;
        let turned = self.last.normalize().angle_between(self.eye.normalize());
        let moved = self.last.distance_squared(self.eye) > EPS || turned * turned > EPS;
        if moved {
            self.last = self.eye;
        }
        moved
    }
}

pub struct ModelView {
    route: String,
    name: String,
    show: Show,
    load: Load,
    /// Another model on its way in to replace this one (a part rebuilt): its route.
    next: Option<String>,
    seen: Instant,
    live: Option<Live>,
    /// Where the camera was left (from what it looks at, and that), so it's as it was when it's live again.
    view: Option<(Vec3, Vec3)>,
    /// The measuring run: live as soon as it's in, turning on its own.
    auto: bool,
    /// Full screen: live as soon as it's in, square-cornered, the wheel zooming it.
    full: bool,
    /// Square-cornered, in a widget's cell; a click doesn't open it full screen.
    cell: bool,
    /// Its widget is building the next one.
    asked: bool,
    /// The frame it was last painted in, in pixels.
    painted: Option<(u32, u32)>,
}

/// A 3D file full screen: a view of its own, live as soon as it's in, from where the chat's was
/// left; the chat's model as it's loaded, when it is.
pub fn full_view(route: &str, name: &str, cx: &mut App) -> Entity<ModelView> {
    let show = Show::default();
    let chat = Models::view(route, name, &show, cx);
    let (loaded, view) = {
        let c = chat.read(cx);
        let loaded = match &c.load {
            Load::Ready(l) => Some(l.clone()),
            _ => None,
        };
        // One still as it started starts full screen at the screen's shape.
        (loaded, c.live.as_ref().filter(|l| !l.framed).map(|l| (l.eye, l.target)).or(c.view))
    };
    let full = cx.new(|cx| {
        let mut v = match loaded {
            Some(l) => ModelView::ready(route, name, show.clone(), l, view),
            None => ModelView::new(route, name, show.clone(), Source::Core(route.to_string()), cx),
        };
        v.full = true;
        v
    });
    full.update(cx, |v, cx| v.wake(None, cx));
    full
}

/// A file's model on this machine, live, as the full screen shows one (Windows' preview window).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn file_view(path: &str, name: &str, cx: &mut App) -> Entity<ModelView> {
    let full = cx.new(|cx| {
        let mut v = ModelView::new(path, name, Show::default(), Source::File(PathBuf::from(path)), cx);
        v.full = true;
        v
    });
    full.update(cx, |v, cx| v.wake(None, cx));
    full
}

/// A model of a widget's (its Model): a view of its own under the widget's part, swapping in the
/// model at `route` when it changes, its camera kept.
pub fn widget_view(view: &Entity<ModelView>, route: &str, name: &str, cx: &mut App) {
    view.update(cx, |v, cx| v.swap(route, name, cx));
}

/// A widget's model view, nothing loaded yet.
pub fn new_widget_view(show: Show, cx: &mut gpui::Context<ModelView>) -> ModelView {
    let mut v = ModelView::ready_none(show);
    v.cell = true;
    cx.observe(&Beat::entity(cx), |this: &mut ModelView, _, cx| {
        if matches!(this.load, Load::Loading) || this.next.is_some() {
            cx.notify();
        }
    })
    .detach();
    v
}

impl ModelView {
    fn ready_none(show: Show) -> Self {
        ModelView { route: String::new(), name: String::new(), show, load: Load::Loading, next: None, seen: Instant::now(), live: None, view: None, auto: false, full: false, cell: false, asked: false, painted: None }
    }

    fn ready(route: &str, name: &str, show: Show, loaded: Arc<Loaded>, view: Option<(Vec3, Vec3)>) -> Self {
        ModelView { route: route.to_string(), name: name.to_string(), show, load: Load::Ready(loaded), next: None, seen: Instant::now(), live: None, view, auto: false, full: false, cell: false, asked: false, painted: None }
    }

    fn new(route: &str, name: &str, show: Show, source: Source, cx: &mut Context<Self>) -> Self {
        cx.observe(&Beat::entity(cx), |this: &mut ModelView, _, cx| {
            if matches!(this.load, Load::Loading) {
                cx.notify();
            }
        })
        .detach();
        let mut v = ModelView { route: route.to_string(), name: name.to_string(), ..Self::ready_none(show) };
        v.fetch(source, None, cx);
        v
    }

    /// Fetches and builds the model from `source`; like one already in, when it replaces it.
    fn fetch(&mut self, source: Source, like: Option<(Vec3, f32, f32)>, cx: &mut Context<Self>) {
        let (name, show, dark) = (self.name.clone(), self.show.clone(), Look::get(cx).dark);
        let route = self.route.clone();
        let asked = Instant::now();
        // A model swapped in is pictured as the one it replaces was: its frame, its camera.
        let shot = if like.is_some() { Shot { size: self.painted, camera: self.camera() } } else { Shot::default() };
        cx.spawn(async move |this, cx| {
            let mut got = load(&source, &name, &show, dark, like, shot, cx).await;
            if got.is_err() {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                got = load(&source, &name, &show, dark, like, shot, cx).await;
            }
            this.update(cx, |v, cx| {
                // Overtaken by a newer one on its way.
                if v.route != route {
                    return;
                }
                v.next = None;
                log::debug!("model: {route} in, {} ms", asked.elapsed().as_millis());
                match got {
                    Ok(l) => {
                        if v.auto {
                            save(&l.picture, "rest");
                        }
                        v.take(Arc::new(l), cx)
                    }
                    Err(m) if matches!(v.load, Load::Ready(_)) => log::warn!("model {route}: {m}"),
                    Err(m) => v.load = Load::Failed(m),
                }
                if v.auto || v.full || v.show.spin {
                    v.wake(None, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// A model in, in place of the one shown (if any): live, it's on the GPU at once, the camera
    /// where it was.
    fn take(&mut self, loaded: Arc<Loaded>, cx: &mut Context<Self>) {
        let swapping = matches!(self.load, Load::Ready(_));
        if let Load::Ready(old) = std::mem::replace(&mut self.load, Load::Ready(loaded.clone())) {
            cx.drop_image(old.picture.clone(), None);
        }
        if let (true, Some(live), Some(gpu)) = (swapping, &mut self.live, gpu()) {
            live.model = gpu.upload(&loaded.mesh, loaded.floor, loaded.radius, loaded.units);
            live.framed = false;
            live.dirty = true;
        }
    }

    /// Shows the model at `route` (a widget's src): fetched and swapped in for the one shown, which
    /// stays until it's in; the first one framed as it starts.
    fn swap(&mut self, route: &str, name: &str, cx: &mut Context<Self>) {
        if route == self.route {
            return;
        }
        self.route = route.to_string();
        self.name = name.to_string();
        if route.is_empty() {
            return;
        }
        let like = match &self.load {
            Load::Ready(l) => Some((l.middle, l.radius, l.ev)),
            _ => None,
        };
        if like.is_some() {
            self.next = Some(route.to_string());
        } else {
            self.load = Load::Loading;
        }
        let source = if crate::own::holds(route) { Source::File(PathBuf::from(route)) } else { Source::Core(route.to_string()) };
        self.fetch(source, like, cx);
        cx.notify();
    }

    /// Whether its widget is building the next one (a mark in its corner says so).
    pub fn set_asked(&mut self, asked: bool) {
        self.asked = asked;
    }

    /// How wide its outline is for how tall, once it's in.
    pub fn shape(&self) -> Option<f32> {
        match &self.load {
            Load::Ready(l) => Some(l.shape),
            _ => None,
        }
    }

    /// Makes this the live model; the last one rests.
    fn wake(&mut self, window: Option<&mut Window>, cx: &mut Context<Self>) {
        if self.live.is_some() {
            return;
        }
        let (Load::Ready(loaded), Some(gpu)) = (&self.load, gpu()) else { return };
        let framed = self.view.is_none();
        let (eye, target) = self.view.unwrap_or_else(|| {
            let (eye, target, _) = home(&loaded.points, loaded.radius, loaded.shape.clamp(1., 2.));
            (eye, target)
        });
        let model = gpu.upload(&loaded.mesh, loaded.floor, loaded.radius, loaded.units);
        let me = cx.entity();
        let last = cx.default_global::<Models>().live.replace(me.downgrade());
        if let Some(last) = last.and_then(|l| l.upgrade()).filter(|l| l.entity_id() != me.entity_id()) {
            last.update(cx, |l, cx| l.rest(window, cx));
        }
        self.live = Some(Live {
            model,
            targets: None,
            eye,
            target,
            framed,
            fitted: None,
            turned: 0.,
            delta: (0., 0.),
            last: eye,
            drag: None,
            framed_spin: true,
            spun: None,
            height: 1.,
            dirty: true,
            dark: Look::get(cx).dark,
            frame: None,
            measured: Vec::new(),
            painted: None,
        });
        cx.notify();
    }

    /// Back to its picture, its buffers off the GPU until it's live again; a picture of it as it
    /// was left, when it was turned.
    fn rest(&mut self, window: Option<&mut Window>, cx: &mut Context<Self>) {
        let Some(live) = self.live.take() else { return };
        // One still as it started takes its frame's shape again when it wakes.
        self.view = live.moved().then_some((live.eye, live.target));
        if let Some(frame) = live.frame {
            cx.drop_image(frame, window);
        }
        cx.notify();
    }

    /// Where the camera is (from what it looks at, and that), once it's been turned.
    fn camera(&self) -> Option<(Vec3, Vec3)> {
        match &self.live {
            Some(l) if l.moved() => Some((l.eye, l.target)),
            Some(_) => None,
            None => self.view,
        }
    }

    /// The resting picture taken again when it's no longer what the frame shows: the theme's paper
    /// changed, or a widget's frame it fills is a size it wasn't taken at.
    fn repicture(&mut self, dark: bool, cx: &mut Context<Self>) {
        let Load::Ready(loaded) = &self.load else { return };
        let taken = loaded.picture.size(0);
        let (w, h) = (taken.width.0 as u32, taken.height.0 as u32);
        let resized = self.cell && self.painted.is_some_and(|(pw, ph)| pw.abs_diff(w) * 8 > w || ph.abs_diff(h) * 8 > h);
        if (loaded.dark == dark && !resized) || self.next.is_some() {
            return;
        }
        let Some(gpu) = gpu() else { return };
        let shot = Shot { size: if self.cell { self.painted } else { None }, camera: self.view };
        let (size, aspect, eye, target) = shot.of(&loaded.points, loaded.radius, loaded.shape);
        let uploaded = gpu.upload(&loaded.mesh, loaded.floor, loaded.radius, loaded.units);
        let drawn = gpu.draw(&uploaded, &Scene { eye: target + eye, target, aspect, dark, ev: loaded.ev }, size, &mut None);
        let old = loaded.picture.clone();
        let mut fresh = Loaded { mesh: loaded.mesh.clone(), picture: drawn.image, dark, points: loaded.points.clone(), ..**loaded };
        fresh.dark = dark;
        self.load = Load::Ready(Arc::new(fresh));
        cx.drop_image(old, None);
    }

    fn zoom(&mut self, by: f32, cx: &mut Context<Self>) {
        let (Load::Ready(loaded), Some(live)) = (&self.load, &mut self.live) else { return };
        let r = loaded.radius;
        let distance = (live.eye.length() * by).clamp(r * 0.3, r * 30.);
        live.eye = live.eye.normalize() * distance;
        live.framed = false;
        live.dirty = true;
        cx.notify();
    }

    fn drag_to(&mut self, at: Point<Pixels>, cx: &mut Context<Self>) {
        let Some(live) = &mut self.live else { return };
        let Some(from) = live.drag.replace(at) else { return };
        let (dx, dy) = (f32::from(at.x - from.x), f32::from(at.y - from.y));
        live.framed = false;
        // Both by the height, as OrbitControls does.
        live.rotate(TAU * dx / live.height, TAU * dy / live.height);
        live.update();
        live.dirty = true;
        cx.notify();
    }

    /// Draws the live model into `bounds` at the screen's pixel ratio, and again each frame while
    /// it's still turning.
    fn paint_live(&mut self, bounds: Bounds<Pixels>, corners: Corners<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let dark = Look::get(cx).dark;
        let (Load::Ready(loaded), Some(live), Some(gpu)) = (&self.load, &mut self.live, gpu()) else { return };
        if live.drag.is_some() {
            // Held anywhere, the press turns it until it's let go anywhere.
            let (me, end) = (cx.entity().downgrade(), cx.entity().downgrade());
            switch_ui::kit::hold(
                window,
                cx,
                move |e, _, cx| {
                    me.update(cx, |v, cx| v.drag_to(e.position, cx)).ok();
                },
                move |_, cx| {
                    end.update(cx, |v, cx| {
                        if let Some(live) = &mut v.live {
                            live.drag = None;
                        }
                        cx.notify();
                    })
                    .ok();
                },
            );
        }
        live.height = f32::from(bounds.size.height).max(1.);
        let aspect = f32::from(bounds.size.width) / f32::from(bounds.size.height).max(1.);
        if live.framed && !self.auto && live.fitted != Some(aspect) {
            live.fitted = Some(aspect);
            let (eye, target, _) = if self.show.spin { home(&all_round(&loaded.points), loaded.radius, aspect) } else { home(&loaded.points, loaded.radius, aspect) };
            let turn = Mat3::from_rotation_y(live.turned);
            let (eye, target) = (turn * eye, turn * target);
            if eye.distance_squared(live.eye) > EPS || target.distance_squared(live.target) > EPS {
                live.eye = eye;
                live.target = target;
                live.last = eye;
                live.dirty = true;
            }
        }
        if live.dark != dark {
            live.dark = dark;
            live.dirty = true;
        }
        let scale = window.scale_factor();
        let size = ((f32::from(bounds.size.width) * scale).round().max(1.) as u32, (f32::from(bounds.size.height) * scale).round().max(1.) as u32);
        self.painted = Some(size);
        if self.auto {
            live.rotate(TAU / 300., 0.);
        }
        // Turning by itself: once round every 20 seconds, still in its frame, till it's turned by hand.
        let spinning = self.show.spin && live.framed_spin && window.content_mask().bounds.intersects(&bounds);
        if spinning && let Some(from) = live.spun.replace(Instant::now()) {
            let by = TAU * from.elapsed().as_secs_f32().min(0.1) / 20.;
            let turn = Mat3::from_rotation_y(by);
            live.turned += by;
            (live.eye, live.target) = (turn * live.eye, turn * live.target);
            live.last = live.eye;
            live.dirty = true;
        }
        let moving = live.update() || spinning;
        let stale = live.targets.as_ref().is_none_or(|t| t.size != size);
        if moving || live.dirty || stale || live.frame.is_none() {
            live.dirty = false;
            let started = Instant::now();
            let scene = Scene { eye: live.target + live.eye, target: live.target, aspect, dark, ev: loaded.ev };
            let frame = gpu.draw(&live.model, &scene, size, &mut live.targets).image;
            let drawn = started.elapsed().as_secs_f64() * 1000.;
            let _ = window.paint_image(bounds, bounds, corners, frame.clone(), 0, false);
            if let Some(last) = live.frame.replace(frame) {
                let _ = window.drop_image(last);
            }
            if self.auto {
                let now = Instant::now();
                if let Some(at) = live.painted.replace(now) {
                    live.measured.push(((now - at).as_secs_f64() * 1000., drawn));
                }
                if live.measured.len() == 330 {
                    report(&live.measured[30..], loaded, size, gpu, live.frame.as_ref());
                    cx.quit();
                }
            }
        } else if let Some(frame) = &live.frame {
            let _ = window.paint_image(bounds, bounds, corners, frame.clone(), 0, false);
        }
        if moving || self.auto {
            window.request_animation_frame();
        }
    }
}

impl Render for ModelView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.seen = Instant::now();
        let l = Look::get(cx);
        if self.live.is_none() {
            self.repicture(l.dark, cx);
        }
        // In a chat it's the top of a rounded frame with a hairline round it: gpui clips a frame's
        // children to its box, not its corners, so the picture takes the frame's top corners itself.
        let r = if self.full || self.cell { px(0.) } else { u(18.).to_pixels(window.rem_size()) - px(1.) };
        let corners = Corners { top_left: r, top_right: r, ..Default::default() };
        let (route, name, opens) = (self.route.clone(), self.name.clone(), !self.full && !self.cell);
        // A click that didn't turn it opens it full screen.
        let open = move |e: &ClickEvent, window: &mut Window, cx: &mut App| {
            let (Some(at), true) = (e.mouse_position(), opens) else { return };
            let from = match e {
                ClickEvent::Mouse(m) => m.down.position,
                _ => at,
            };
            if f32::from(at.x - from.x).hypot(f32::from(at.y - from.y)) < 4. {
                let item = crate::viewer::Item { route: route.clone(), name: name.clone(), kind: String::new(), blob: None };
                crate::viewer::open(vec![item], 0, window, cx);
            }
        };
        let base = div().id(ElementId::Name(format!("model:{}:{}", self.route, cx.entity_id()).into())).relative().size_full().on_click(open);
        // A model on its way in over the one shown: a small turning mark in its corner.
        let busy = (self.next.is_some() || self.asked).then(|| {
            div().absolute().top(u(10.)).right(u(10.)).child(svg().path(format!("spin/{}.svg", Beat::step(cx) % 8)).flex_none().size(px(12.)).text_color(l.ink3))
        });
        match &self.load {
            Load::Failed(message) => base
                .flex()
                .items_center()
                .justify_center()
                .gap(u(8.))
                .text_size(u(12.))
                .text_color(l.ink2)
                .child(marks::stop(px(12.), &l))
                .child(*message)
                .into_any_element(),
            Load::Loading => base
                .flex()
                .items_center()
                .justify_center()
                .child(svg().path(format!("spin/{}.svg", Beat::step(cx) % 8)).flex_none().size(px(12.)).text_color(l.ink3))
                .into_any_element(),
            Load::Ready(loaded) if self.live.is_none() => base
                .cursor_grab()
                .on_hover(cx.listener(|this, hovered: &bool, window, cx| {
                    if *hovered {
                        this.wake(Some(window), cx);
                    }
                }))
                .on_mouse_down(MouseButton::Left, cx.listener(|this, _: &MouseDownEvent, window, cx| this.wake(Some(window), cx)))
                .child(img(ImageSource::Render(loaded.picture.clone())).size_full().object_fit(ObjectFit::Cover).rounded_t(r))
                // Its frame's size, so a widget's picture is taken at it.
                .child({
                    let me = cx.entity().downgrade();
                    canvas(
                        |_, _, _| {},
                        move |b, (), window, cx| {
                            let s = window.scale_factor();
                            let size = ((f32::from(b.size.width) * s).round().max(1.) as u32, (f32::from(b.size.height) * s).round().max(1.) as u32);
                            me.update(cx, |v, cx| {
                                if v.painted != Some(size) {
                                    v.painted = Some(size);
                                    cx.notify();
                                }
                            })
                            .ok();
                        },
                    )
                    .absolute()
                    .size_full()
                })
                .children(busy)
                .into_any_element(),
            Load::Ready(_) => {
                let me = cx.entity();
                let dragging = self.live.as_ref().is_some_and(|l| l.drag.is_some());
                base.cursor_grab()
                    .when(dragging, |d| d.cursor_grabbing())
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, e: &MouseDownEvent, _, cx| {
                            if let Some(live) = &mut this.live {
                                live.drag = Some(e.position);
                                live.framed_spin = false;
                                cx.notify();
                            }
                        }),
                    )
                    // A scroll scrolls the chat: only a pinch zooms, or a wheel with Control held;
                    // full screen, the wheel too.
                    .on_pinch(cx.listener(|this, e: &PinchEvent, _, cx| {
                        this.zoom(1. / (1. + e.delta).max(1e-3), cx);
                        cx.stop_propagation();
                    }))
                    .on_scroll(cx.listener(|this, e: &ScrollEvent, window, cx| {
                        if e.modifiers.control || this.full {
                            let dy = f32::from(e.delta.pixel_delta(window.line_height()).y);
                            this.zoom((-dy * 0.01).exp(), cx);
                            cx.stop_propagation();
                        }
                    }))
                    .child(canvas(|_, _, _| {}, move |bounds, (), window, cx| me.update(cx, |v, cx| v.paint_live(bounds, corners, window, cx))).size_full())
                    .children(busy)
                    .into_any_element()
            }
        }
    }
}

// Measuring: `SWITCH_GPUI_MODEL=<file>` opens the model live in a window, turning on its own, and
// prints its frame times; `SWITCH_GPUI_MODEL_ZOOM=2` draws it twice the size, as many pixels as a
// Retina screen's.

fn percentile(v: &mut [f64], p: f64) -> f64 {
    v.sort_by(f64::total_cmp);
    v[((v.len() - 1) as f64 * p).round() as usize]
}

fn report(measured: &[(f64, f64)], loaded: &Loaded, size: (u32, u32), gpu: &Gpu, frame: Option<&Arc<RenderImage>>) {
    let mut gaps: Vec<f64> = measured.iter().map(|m| m.0).collect();
    let mut draws: Vec<f64> = measured.iter().map(|m| m.1).collect();
    eprintln!(
        "model: {} triangles at {}×{} px on {}; over {} frames: frame gap p50 {:.2} ms, p95 {:.2} ms; draw and read back p50 {:.2} ms, p95 {:.2} ms",
        loaded.mesh.triangles(),
        size.0,
        size.1,
        gpu.name,
        measured.len(),
        percentile(&mut gaps, 0.5),
        percentile(&mut gaps, 0.95),
        percentile(&mut draws, 0.5),
        percentile(&mut draws, 0.95),
    );
    if let Some(frame) = frame {
        save(frame, "model");
    }
}

/// A frame saved as `<name>.png` in `$SWITCH_GPUI_SHOT`, when it's set.
fn save(frame: &Arc<RenderImage>, name: &str) {
    let Ok(dir) = std::env::var("SWITCH_GPUI_SHOT") else { return };
    let Some(bytes) = frame.as_bytes(0) else { return };
    let rgba: Vec<u8> = bytes.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0], p[3]]).collect();
    let (w, h) = (frame.size(0).width.0 as u32, frame.size(0).height.0 as u32);
    if let Some(i) = image::RgbaImage::from_raw(w, h, rgba) {
        let path = format!("{dir}/{name}.png");
        if i.save(&path).is_ok() {
            eprintln!("model: {path}");
        }
    }
}

struct Measure {
    route: String,
    name: String,
}

impl Render for Measure {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::get(cx);
        let zoom: f32 = std::env::var("SWITCH_GPUI_MODEL_ZOOM").ok().and_then(|z| z.parse().ok()).unwrap_or(1.);
        window.set_rem_size(px(16. * zoom));
        div().size_full().bg(l.bg).flex().items_center().justify_center().child(model_view(&self.route, &self.name, ModelSize::Chat, window, cx))
    }
}

pub fn measure(path: String, cx: &mut App) {
    let dark = std::env::var("SWITCH_GPUI_APPEARANCE").is_ok_and(|a| a == "dark");
    crate::theme::Held::init(cx);
    cx.set_global(Look::of_side(&crate::theme::Held::theme(cx), dark));
    Beat::init(cx);
    let name = Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // `SWITCH_GPUI_MODEL_SHOW=<material>[,<#colour>]`: shown as a widget's Model asks.
    let asked = std::env::var("SWITCH_GPUI_MODEL_SHOW").unwrap_or_default();
    let mut asked = asked.split(',');
    let show = Show {
        material: asked.next().filter(|m| !m.is_empty()).map(str::to_string),
        color: asked.next().and_then(|c| u32::from_str_radix(c.trim_start_matches('#'), 16).ok()),
        layer: None,
        ..Show::default()
    };
    let view = cx.new(|cx| {
        let mut v = ModelView::new(&path, &name, show.clone(), Source::File(PathBuf::from(&path)), cx);
        v.auto = true;
        v
    });
    // Under the key the measuring window's `model_view` asks for.
    cx.default_global::<Models>().views.insert(format!("{path}#{:?}", Show::default()), view);
    let bounds = Bounds::centered(None, gpui::size(px(960.), px(720.)), cx);
    cx.open_window(
        gpui::WindowOptions { window_bounds: Some(gpui::WindowBounds::Windowed(bounds)), ..Default::default() },
        |_, cx| cx.new(|_| Measure { route: path, name }),
    )
    .detach();
    cx.activate(true);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The core's light copy of a USDZ (a part and its supports), as `switch light` makes it
    /// (packages/core's light-mesh.test.ts checks it's what it makes).
    const USDZ_LIGHT: &[u8] = include_bytes!("../../../packages/core/src/fixtures/supports.light.glb");

    #[test]
    fn a_usdz_reads_as_its_light_copy() {
        let mesh = parse(USDZ_LIGHT, "duck-supports.usdz", None).expect("the light copy of a USDZ reads");
        assert_eq!(mesh.parts.len(), 2);
        assert_eq!(mesh.triangles(), 12 + 4);
        assert!(!mesh.printed);
        // Its parts keep their colours: the part grey, the supports orange.
        let [r, g, b, _] = mesh.parts[1].color;
        assert!(r > 0.9 && g > 0.4 && g < 0.5 && b < 0.05, "{:?}", mesh.parts[1].color);
        // In metres, Y up: the part stands 5 to 25 mm up.
        let top = mesh.parts[0].vertices.iter().map(|v| v.position[1]).fold(f32::MIN, f32::max);
        assert!((top - 0.025).abs() < 1e-4, "{top}");
    }

    #[test]
    fn a_model_that_turns_stays_in_its_frame() {
        let bar: Vec<Vec3> = (0..8).map(|k| Vec3::new(if k & 1 == 0 { -100. } else { 100. }, if k & 2 == 0 { -10. } else { 10. }, if k & 4 == 0 { -10. } else { 10. })).collect();
        let (radius, tall) = (Vec3::new(100., 10., 10.).length(), (FOV / 2.).to_radians().tan());
        for aspect in [0.6, 1., 1.5, 3.] {
            // How far towards its frame's edge it comes, from every side it's seen on its way round.
            let reach = |points: &[Vec3]| {
                let (eye, target, _) = home(points, radius, aspect);
                (0..64).map(|k| Mat3::from_rotation_y(k as f32 * TAU / 64.)).fold(0f32, |most, turn| {
                    let (eye, target) = (turn * eye, turn * target);
                    let ahead = -eye.normalize();
                    let right = ahead.cross(Vec3::Y).normalize();
                    let up = right.cross(ahead);
                    bar.iter().fold(most, |most, p| {
                        let v = *p - target - eye;
                        let z = v.dot(ahead);
                        most.max((v.dot(right) / z).abs() / (tall * aspect)).max((v.dot(up) / z).abs() / tall)
                    })
                })
            };
            let (all, start) = (reach(&all_round(&bar)), reach(&bar));
            assert!(all < 1. && all > 0.8, "{all} at {aspect}");
            assert!(start > 1., "fitted as it starts, a long one leaves it: {start} at {aspect}");
        }
    }
}
