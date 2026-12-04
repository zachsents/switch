// A model in a studio, as the render extension's studio scene lights one, live: a paper sweep behind
// and under it (its key light's soft shadow and the contact shadow where it meets the floor), the
// studio's lights as spherical Gaussians (a key with its shadow, fill, rim, top and a low grazing one,
// turned with the camera like a photographer's), physically based materials (GGX), a printed part's
// layer lines, and AgX's tone mapping at an exposure metered to the material.

const PI = 3.141592653589793;
const LIGHTS = 5u;
const SHADOW_SIZE = 2048.0;
const UNDER_SIZE = 512.0;

struct Light {
    // Toward the light, and its sharpness.
    dir: vec4<f32>,
    // Its amplitude; w: 1 for the key, whose shadow is mapped.
    color: vec4<f32>,
};

struct Globals {
    view_proj: mat4x4<f32>,
    inv_view_proj: mat4x4<f32>,
    shadow_proj: mat4x4<f32>,
    under_proj: mat4x4<f32>,
    // The camera; w: the exposure, a multiplier.
    eye: vec4<f32>,
    // The floor's height, the model's radius, millimetres a unit, how dark the key's shadow is.
    ground: vec4<f32>,
    // The penumbra's width per depth (shadow map units), the depth bias, the under map's depth range.
    shadow: vec4<f32>,
    bg_top: vec4<f32>,
    bg_bottom: vec4<f32>,
    // The ambient light from above and from the floor.
    sky: vec4<f32>,
    floor_light: vec4<f32>,
    lights: array<Light, 5>,
};

struct Part {
    color: vec4<f32>,
    // Roughness, metalness, layer height (mm, 0 none), the layers' relief.
    surface: vec4<f32>,
    // Light through it (subsurface, as wrap), a clear coat.
    extra: vec4<f32>,
};

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var shadow_map: texture_depth_2d;
@group(0) @binding(2) var shadow_sampler: sampler_comparison;

// A point of a Vogel disk of n points, turned by `turn` radians: an even spread for any n.
fn vogel(i: u32, n: u32, turn: f32) -> vec2<f32> {
    let r = sqrt((f32(i) + 0.5) / f32(n));
    let a = f32(i) * 2.39996323 + turn;
    return vec2<f32>(cos(a), sin(a)) * r;
}

fn noise(at: vec2<f32>) -> f32 {
    return 6.2831853 * fract(52.9829189 * fract(dot(at, vec2<f32>(0.06711056, 0.00583715))));
}

// How lit a point is by the key (1 lit, 0 in shadow): its blockers' depth sets how soft (PCSS), so
// a shadow is crisp where a part meets the floor and soft where it's far above it.
fn key_light(p: vec3<f32>, at: vec2<f32>, taps: u32) -> f32 {
    let ls = g.shadow_proj * vec4<f32>(p, 1.0);
    let uv = vec2<f32>(ls.x * 0.5 + 0.5, 0.5 - ls.y * 0.5);
    let z = ls.z - g.shadow.y;
    if (uv.x <= 0.0 || uv.y <= 0.0 || uv.x >= 1.0 || uv.y >= 1.0 || z >= 1.0) {
        return 1.0;
    }
    let texel = 1.0 / SHADOW_SIZE;
    let turn = noise(at);
    var found = 0.0;
    var depth = 0.0;
    for (var i = 0u; i < 16u; i++) {
        let o = vogel(i, 16u, turn) * 64.0 * texel;
        let c = vec2<i32>(clamp((uv + o) * SHADOW_SIZE, vec2<f32>(0.0), vec2<f32>(SHADOW_SIZE - 1.0)));
        let d = textureLoad(shadow_map, c, 0);
        if (d < z) {
            found += 1.0;
            depth += d;
        }
    }
    if (found == 0.0) {
        return 1.0;
    }
    let blocker = depth / found;
    let width = clamp((z - blocker) * g.shadow.x, 1.5 * texel, 110.0 * texel);
    var lit = 0.0;
    for (var i = 0u; i < taps; i++) {
        lit += textureSampleCompareLevel(shadow_map, shadow_sampler, uv + vogel(i, taps, turn) * width, z);
    }
    return lit / f32(taps);
}

// Spherical Gaussians (Matt Pettineo's "SG Series"): irradiance from one, and GGX's specular under one.

fn sg_irradiance(axis: vec3<f32>, lambda: f32, amp: vec3<f32>, n: vec3<f32>) -> vec3<f32> {
    let mu = dot(axis, n);
    let c0 = 0.36;
    let c1 = 1.0 / (4.0 * c0);
    let eml = exp(-lambda);
    let em2l = eml * eml;
    let rl = 1.0 / lambda;
    let scale = 1.0 + 2.0 * em2l - rl;
    let bias = (eml - em2l) * rl - em2l;
    let x = sqrt(max(1.0 - scale, 1e-6));
    let x0 = c0 * mu;
    let x1 = c1 * x;
    let s = x0 + x1;
    var y = saturate(mu);
    if (abs(x0) <= x1) {
        y = s * s / x;
    }
    return max(scale * y + bias, 0.0) * amp * (2.0 * PI * rl);
}

fn sg_inner(a_axis: vec3<f32>, a_lambda: f32, a_amp: f32, b_axis: vec3<f32>, b_lambda: f32, b_amp: vec3<f32>) -> vec3<f32> {
    let um = length(a_lambda * a_axis + b_lambda * b_axis);
    let expo = exp(um - a_lambda - b_lambda) * a_amp * b_amp;
    return 2.0 * PI * expo * (1.0 - exp(-2.0 * um)) / max(um, 1e-6);
}

fn ggx_v1(m2: f32, nx: f32) -> f32 {
    return 1.0 / (nx + sqrt(m2 + (1.0 - m2) * nx * nx));
}

fn sg_specular(axis: vec3<f32>, lambda: f32, amp: vec3<f32>, n: vec3<f32>, v: vec3<f32>, alpha: f32, f0: vec3<f32>) -> vec3<f32> {
    let m2 = alpha * alpha;
    let nv = saturate(dot(n, v));
    // GGX's distribution as a Gaussian, warped from half vectors to light directions.
    let w_axis = reflect(-v, n);
    let w_lambda = (2.0 / m2) / (4.0 * max(nv, 1e-4));
    var out = sg_inner(w_axis, w_lambda, 1.0 / (PI * m2), axis, lambda, amp);
    let nl = saturate(dot(n, w_axis));
    let h = normalize(w_axis + v);
    out *= ggx_v1(m2, nl) * ggx_v1(m2, nv);
    out *= f0 + (vec3<f32>(1.0) - f0) * pow(1.0 - saturate(dot(w_axis, h)), 5.0);
    return max(out * nl, vec3<f32>(0.0));
}

// The split sum's environment BRDF (Karis's fit).
fn env_brdf(f0: vec3<f32>, rough: f32, nv: f32) -> vec3<f32> {
    let c0 = vec4<f32>(-1.0, -0.0275, -0.572, 0.022);
    let c1 = vec4<f32>(1.0, 0.0425, 1.04, -0.04);
    let r = rough * c0 + c1;
    let a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
    let ab = vec2<f32>(-1.04, 1.04) * a004 + r.zw;
    return f0 * ab.x + ab.y;
}

// The ambient light, from the sky above to the lit floor below: its radiance one way, and the
// irradiance it gives a surface facing `n` (a linear gradient's cosine convolution), over π.
fn ambient(d: vec3<f32>) -> vec3<f32> {
    return mix(g.floor_light.rgb, g.sky.rgb, 0.5 + 0.5 * d.y);
}

fn ambient_diffuse(n: vec3<f32>) -> vec3<f32> {
    let a = 0.5 * (g.sky.rgb + g.floor_light.rgb);
    let b = 0.5 * (g.sky.rgb - g.floor_light.rgb);
    return a + (2.0 / 3.0) * b * n.y;
}

// AgX (Blender's view transform), Benjamin Wrensch's fit, to display values.
fn agx(c: vec3<f32>) -> vec3<f32> {
    let into = mat3x3<f32>(
        vec3<f32>(0.842479062253094, 0.0423282422610123, 0.0423756549057051),
        vec3<f32>(0.0784335999999992, 0.878468636469772, 0.0784336),
        vec3<f32>(0.0792237451477643, 0.0791661274605434, 0.879142973793104),
    );
    let back = mat3x3<f32>(
        vec3<f32>(1.19687900512017, -0.0528968517574562, -0.0529716355144438),
        vec3<f32>(-0.0980208811401368, 1.15190312990417, -0.0980434501171241),
        vec3<f32>(-0.0990297440797205, -0.0989611768448433, 1.15107367264116),
    );
    let lo = -12.47393;
    let hi = 4.026069;
    var x = into * max(c, vec3<f32>(1e-10));
    x = clamp(log2(x), vec3<f32>(lo), vec3<f32>(hi));
    x = (x - lo) / (hi - lo);
    let x2 = x * x;
    let x4 = x2 * x2;
    x = 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
    return saturate(back * x);
}

fn hash(x: f32) -> f32 {
    return fract(sin(x * 12.9898 + 4.1414) * 43758.5453);
}

// ---- model
// The model.

@group(1) @binding(0) var<uniform> part: Part;
@group(1) @binding(1) var picture: texture_2d<f32>;
@group(1) @binding(2) var picture_sampler: sampler;

struct VertexIn {
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec4<f32>,
    @location(3) uv: vec2<f32>,
};

struct VertexOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec4<f32>,
    @location(3) uv: vec2<f32>,
};

@vertex
fn vs(v: VertexIn) -> VertexOut {
    var out: VertexOut;
    out.clip = g.view_proj * vec4<f32>(v.position, 1.0);
    out.world = v.position;
    out.normal = v.normal;
    out.color = v.color;
    out.uv = v.uv;
    return out;
}

@fragment
fn fs(in: VertexOut, @builtin(front_facing) front: bool) -> @location(0) vec4<f32> {
    let at = in.clip;
    var n = normalize(in.normal);
    if (!front) {
        n = -n;
    }
    let up = vec3<f32>(0.0, 1.0, 0.0);
    // A printed part's layers, along its print's up: each a rounded bead whose normal sweeps from
    // down and out to up and out, a crease between, and each layer's own slight tone; faded out
    // once a layer is under a few pixels, before it aliases.
    let layer = part.surface.z;
    let mm = (in.world.y - g.ground.x) * g.ground.z;
    let zl = mm / max(layer, 1e-4);
    let period = 1.0 / max(fwidth(zl), 1e-5);
    var tone = 1.0;
    var rough_add = 0.0;
    if (layer > 0.0) {
        let vis = smoothstep(2.0, 6.0, period);
        let wall = smoothstep(0.08, 0.5, 1.0 - abs(n.y));
        let index = floor(zl);
        let f = zl - index;
        let bead = 2.0 * f - 1.0;
        let strength = part.surface.w * vis * wall * (0.75 + 0.5 * hash(index));
        let tilt = clamp(1.15 * bead * strength, -1.2, 1.2);
        n = normalize(n + up * tan(tilt) * length(n.xz));
        let crease = smoothstep(0.7, 1.0, abs(bead));
        tone = 1.0 + wall * vis * ((hash(index * 1.7 + 3.0) - 0.5) * 0.1 - 0.12 * crease);
        rough_add = wall * vis * (hash(index * 2.3 + 1.0) - 0.5) * 0.08;
    }
    let base = part.color * in.color * textureSample(picture, picture_sampler, in.uv);
    let albedo = base.rgb * tone;
    let rough = clamp(part.surface.x + rough_add, 0.045, 1.0);
    let alpha = rough * rough;
    let metal = part.surface.y;
    let diffuse_color = albedo * (1.0 - metal);
    let f0 = mix(vec3<f32>(0.04), albedo, metal);
    let v = normalize(g.eye.xyz - in.world);
    let nv = saturate(dot(n, v));
    let wrap = part.extra.x;
    let coat = part.extra.y;
    let lit_by_key = key_light(in.world + n * g.ground.y * 0.004, at.xy, 16u);
    var diffuse = ambient_diffuse(n);
    var specular = vec3<f32>(0.0);
    var coat_spec = vec3<f32>(0.0);
    for (var i = 0u; i < LIGHTS; i++) {
        let l = g.lights[i];
        let axis = l.dir.xyz;
        let lambda = l.dir.w;
        var amp = l.color.rgb;
        if (l.color.w > 0.5) {
            amp *= lit_by_key;
        }
        // Light through the material softens where it falls off.
        let soft = normalize(mix(n, axis, wrap * 0.5));
        diffuse += mix(sg_irradiance(axis, lambda, amp, n), sg_irradiance(axis, lambda, amp, soft) * vec3<f32>(1.0, 0.82, 0.68), wrap) / PI;
        specular += sg_specular(axis, lambda, amp, n, v, alpha, f0);
        if (coat > 0.0) {
            coat_spec += sg_specular(axis, lambda, amp, n, v, 0.06 * 0.06, vec3<f32>(0.04));
        }
    }
    let r = reflect(-v, n);
    let ambient_spec = mix(ambient(r), ambient_diffuse(r), rough) * env_brdf(f0, rough, nv);
    var color = diffuse_color * diffuse + specular + ambient_spec;
    if (coat > 0.0) {
        let coat_f = 0.04 + 0.96 * pow(1.0 - nv, 5.0);
        color = color * (1.0 - coat * coat_f) + coat * (coat_spec + ambient(r) * env_brdf(vec3<f32>(0.04), 0.06, nv));
    }
    return vec4<f32>(agx(color * g.eye.w), 1.0);
}

// ---- sweep
// The sweep: the paper behind and under the model, its shadow on it.

@group(1) @binding(0) var under_map: texture_depth_2d;

struct BackOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) ndc: vec2<f32>,
};

@vertex
fn vs_back(@builtin(vertex_index) i: u32) -> BackOut {
    let x = f32((i << 1u) & 2u) * 2.0 - 1.0;
    let y = f32(i & 2u) * 2.0 - 1.0;
    var out: BackOut;
    out.clip = vec4<f32>(x, y, 1.0, 1.0);
    out.ndc = vec2<f32>(x, y);
    return out;
}

// How much of a point on the floor the model shuts in: its underside's height over each of a
// disk's points (`under_map`, seen from beneath), nearer and lower darker.
fn contact(p: vec3<f32>, at: vec2<f32>, radius: f32) -> f32 {
    let turn = noise(at + vec2<f32>(17.0, 5.0));
    var shut = 0.0;
    let reach = g.shadow.z;
    for (var i = 0u; i < 16u; i++) {
        let o = vogel(i, 16u, turn) * radius;
        let q = g.under_proj * vec4<f32>(p.x + o.x, g.ground.x, p.z + o.y, 1.0);
        let uv = vec2<f32>(q.x * 0.5 + 0.5, 0.5 - q.y * 0.5);
        if (uv.x <= 0.0 || uv.y <= 0.0 || uv.x >= 1.0 || uv.y >= 1.0) {
            continue;
        }
        let d = textureLoad(under_map, vec2<i32>(uv * UNDER_SIZE), 0);
        if (d < 1.0) {
            shut += exp(-d * reach / (radius * 1.2));
        }
    }
    return shut / 16.0;
}

@fragment
fn fs_back(in: BackOut) -> @location(0) vec4<f32> {
    let at = in.clip;
    let down = 0.5 - 0.5 * in.ndc.y;
    var color = mix(g.bg_top.rgb, g.bg_bottom.rgb, down);
    let near = g.inv_view_proj * vec4<f32>(in.ndc, 0.0, 1.0);
    let far = g.inv_view_proj * vec4<f32>(in.ndc, 1.0, 1.0);
    let origin = near.xyz / near.w;
    let dir = normalize(far.xyz / far.w - origin);
    let floor_y = g.ground.x;
    if (g.eye.y > floor_y && dir.y < 0.0) {
        let p = origin + dir * ((floor_y - origin.y) / dir.y);
        let r = g.ground.y;
        let shadow = 1.0 - key_light(p, at.xy, 64u);
        let shut = 0.65 * contact(p, at.xy, r * 0.06) + 0.35 * contact(p, at.xy, r * 0.3);
        color *= (1.0 - g.ground.w * shadow) * (1.0 - 0.6 * shut);
    }
    // A step of grain, so the paper's gentle gradient never bands.
    color += (fract(52.9829189 * fract(dot(at.xy, vec2<f32>(0.06711056, 0.00583715)))) - 0.5) / 255.0;
    return vec4<f32>(color, 0.0);
}

// ---- depth
// Depth alone: the key's shadow map, and the model seen from under the floor.

@group(0) @binding(0) var<uniform> depth_proj: mat4x4<f32>;

@vertex
fn vs_depth(@location(0) position: vec3<f32>) -> @builtin(position) vec4<f32> {
    return depth_proj * vec4<f32>(position, 1.0);
}
