# Rust geometry POC

The TypeScript package and existing renderers remain unchanged. This workspace
ports a narrowly scoped geometry kernel and exposes the **same Rust code** to
WebAssembly and native Godot 4.3+ (GDExtension). No Rust or WASM build is required
to install or build the existing npm package.

## Workspace

- `core`: dependency-free planar Bézier and turnout geometry.
- `wasm`: thin wasm-bindgen adapter.
- `godot`: thin GDExtension adapter, registered as `TrackLayoutRust`.
- `tests`: reference fixtures generated from the existing `BCurve` and
  `sampleSegment` implementations, plus an independent dense polyline reference.
- `godot-demo`: headless native verification project (no interactive editor yet).

## Wire API

All numeric arrays are Float64Array in JavaScript and PackedFloat64Array in
Godot. Control points are planar world coordinates in metres:
`[x0,y0,x1,y1,...]`, two to four points. Parameters are in [0,1]. Inputs outside
the supported finite coordinate range (±1e12 m) are rejected. The WASM API
throws on invalid input; the Godot API logs an error and returns an empty array.

| Function                               | Output                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `query_curve(controls, ts)`            | Six values per t: world x, world y, dx/dt, dy/dt, signed curvature, horizontal length at t                                 |
| `sample_segment(controls, from, to)`   | Six values per point: scene x, scene y = −world y, height, t, normal x, normal y (matching the existing Three.js renderer) |
| `sample_centerline(controls, spacing)` | Header [ds, total horizontal length], then four values per point: world x, world y, t, station                             |

The first two operations reproduce the current geometry conventions, including
24-point Gauss-Legendre integration for query length, the seven interior chord
checks, 0.02 m chord-error threshold, depth cap of 14, linear elevation in t and
stationary tangent fallback of the existing renderer. The threshold is an
adaptive sampling heuristic, not a proof of maximum error at all positions.
The Rust query does not reproduce the TS six-decimal length cache; curvature on
a nonstationary straight line is explicitly zero, and stationary curvature
returns NaN.

The new centerline API is intended for later integration with Earthwork:
it integrates horizontal arc length in 64 panels, inverts the cumulative length
with bisection, includes both endpoints, and uses an equal station interval
`ds = total/ceil(total/spacing)` no greater than the requested spacing. It is
a numerical approximation, not TS `advanceByDistance` or a new 3D grade model.
Zero-length centerlines are rejected; output is limited to 100,000 points.
This API works for one segment; concatenation across a track graph, vertical
alignment, snapping and general intersection detection are not ported here.

## Planar turnout API (v0.2.0)

`sample_turnout(spec)` produces one common toe and two routes, a straight
through route and a diverging circular-arc cubic approximation. The same
function is exported to Godot and WASM. The input is nine floats:

`[toe_x, toe_y, tangent_x, tangent_y, radius_m, signed_angle_deg, gauge_m, railhead_width_m, spacing_m]`

Distances are in metres, gauge is the distance between inner rail faces, and
a positive angle diverges toward the left normal (−dy, dx) in the geometry
plane. The tangent need not have unit length. For example,
`[0,0,1,0,150,12,1.067,0.065,0.25]` creates a 1067 mm gauge turnout.
Supported bounds: radius 30–2000 m, absolute angle 3–30°, gauge 0.5–2 m,
railhead width 0.035–0.15 m, spacing 0.05–2 m. A layout is rejected if the
branch inner rail cannot cross and clear the straight outer rail before exit.

The version-1 wire format has a 22-float header:

| Indices | Meaning                                                           |
| ------- | ----------------------------------------------------------------- |
| 0–1     | Schema version (1), number of sample rows                         |
| 2–3     | Straight and branch centerline lengths                            |
| 4       | Visual blade heel station on straight route                       |
| 5–6     | Approximate centerline intersection of crossing rails (frog x, y) |
| 7–9     | Half rail-center separation, divergence sign, visual blade throw  |
| 10–13   | Straight line control points                                      |
| 14–21   | Diverging cubic control points                                    |

Each subsequent row contains ten floats:
`[straight_station, branch_station, straight_x, straight_y, branch_x, branch_y, straight_nx, straight_ny, branch_nx, branch_ny]`.
The rows include both endpoints and share the same longitudinal projection;
branch samples are equally spaced by arc length, no farther apart than the
requested spacing. Normals are unit vectors. Both routes can be passed to
the existing curve APIs using the control points in the header.

This is a geometric starting point for a **visual simulation**, not a
construction-ready turnout or catalog standard. Frog position, switch heel
and throw are approximate; flangeways, guard rails, actual blade shapes,
vertical profile, lock/interlocking state and train routing are left to
subsequent work. The API is additive; previous calls are unchanged.

## Build and verify

From the repository root:

```sh
bun install --frozen-lockfile
bun rust/tests/generate.ts
cargo test --manifest-path rust/Cargo.toml -p track-layout-core
rustup target add wasm32-unknown-unknown
wasm-pack build rust/wasm --target nodejs --release --no-opt --out-dir pkg
mkdir -p rust/browser-dist rust/bench-results
bun build rust/tests/suite.ts --target browser --format esm --outfile rust/browser-dist/suite.mjs
node rust/tests/node-run.mjs
```

The separate Rust POC workflow tests optimized WASM in Node, Chromium and
Firefox, and the Linux native extension in Godot 4.3. Reference data is generated
from the pinned JS dependencies on every run (no checked-in generated fixtures).
Sample and query benchmarks include the WASM call and allocation of its packed
output, compared with the existing TS implementation flattened into arrays.
The TS implementation reuses BCurve objects and their warmed length cache.
Native Godot reports absolute timings rather than pretending a cross-runner
comparison is a controlled speedup. See the workflow artifacts for results.

For the Godot verification project on Linux:

```sh
cargo build --release --manifest-path rust/Cargo.toml -p track-layout-godot
mkdir -p rust/godot-demo/addons/track-layout/bin rust/godot-demo/.godot
cp rust/target/release/libtrack_layout_godot.so rust/godot-demo/addons/track-layout/bin/
echo res://addons/track-layout/track-layout.gdextension > rust/godot-demo/.godot/extension_list.cfg
godot --headless --path rust/godot-demo --script res://smoke.gd
```

On macOS and Windows build the corresponding native library and place it in
the same addon bin directory; those platforms are not validated by this POC.
A Godot game can copy the addon and call `ClassDB.instantiate("TrackLayoutRust")`.
A future combined demo can pass the uniform world (x,y) positions to Earthwork's
heightfield sampler, and the heights plus ds to its profile solver.
