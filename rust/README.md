# Rust core and Godot addon

The TypeScript package and existing renderers remain unchanged. This workspace
ports the track geometry, the track graph and the drawing tool to Rust. The
geometry goes to both WebAssembly and native Godot 4.3+ (GDExtension); the graph
and drawing tool are in the Godot addon only, for now. No Rust or WASM build is
required to install or build the existing npm package.

To use the addon in a game, see [release/README.md](release/README.md) for the
download, and [Track graph and drawing tool](#track-graph-and-drawing-tool).

## Workspace

- `core`: planar Bézier and turnout geometry, the track graph, snapping, the
  drawing tool and the save format. Depends only on `serde` and `serde_json`.
- `wasm`: thin wasm-bindgen adapter.
- `godot`: thin GDExtension adapter, registered as `TrackLayoutRust`,
  `TrackGraphRust` and `TrackLayingRust`.
- `tests`: reference fixtures generated from the existing `BCurve` and
  `sampleSegment` implementations, plus an independent dense polyline reference,
  and recordings of TypeScript sessions that the Rust tests replay.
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
This API works for one segment; concatenation across segments and vertical
alignment are not provided. Snapping and the track graph are separate, below.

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

## Track graph and drawing tool

`TrackGraphRust` holds joints and the segments of track between them.
`TrackLayingRust` lays track in it as a player draws: a start, an end, a
preview, a commit.

- Coordinates are planar `x`, `y` in metres, passed as `float` (64-bit), never
  `Vector2`. A 3D game maps them to its own ground plane.
- Joints and segments are known by number. A number is reused after its joint or
  segment has gone.
- A joint has one tangent, and every segment there leaves along it or against
  it. A sharp turn between two tracks is a separate connecting curve, laid from
  the middle of one to the middle of the other. Lay it with
  [the helper below](#cases-that-can-surprise), or it can come out as a hairpin.
- A crossing never connects tracks. Two joints have at most one segment between
  them.
- Sloped track can't be split or branched from, and a branch must be level.

### Replies and refusals

Most editing methods return a `Dictionary`: `{ok: true, ...}`, or
`{ok: false, reason: "..."}` when nothing was changed. Always look at `ok`
before the other keys. A refusal is normal play and logs nothing, except for
wrong arguments: `badValue`, `badControlPoints`, `badParameter` and a height
that isn't finite also log a Godot error. An edit of a joint or segment that
doesn't exist answers `unknownJoint` or `unknownSegment`; reading one gives an
empty result.

| `reason`           | Meaning                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `unknownJoint`     | There is no joint with that number.                                                                                 |
| `unknownSegment`   | There is no segment with that number.                                                                               |
| `outOfRange`       | A height outside -200 to 200 m, or not a finite number.                                                             |
| `badValue`         | A coordinate, tangent or gauge that is not finite, absurdly large, or a gauge of 0 or less.                         |
| `badControlPoints` | `connect_joints` wasn't given `[x, y]` or `[x0, y0, x1, y1]`.                                                       |
| `badParameter`     | A split position outside 0 to 1, or within 1 mm of an end of the segment.                                           |
| `alreadyJoined`    | A segment already joins those two places.                                                                           |
| `sameEnds`         | The track would start and end at the same joint or point.                                                           |
| `protectedSegment` | The edit would remove, split or raise a segment you marked as protected.                                            |
| `soleConnection`   | Removing it would leave a switch with no track on one side and two or more on the other. Remove one of those first. |
| `slopedSegment`    | A sloped segment can't be split.                                                                                    |
| `slopedBranch`     | A branch has to be level: both ends at one height, and not off sloped track.                                        |
| `extendAngle`      | Track carrying on from the end of a track has to leave in its direction.                                            |
| `gaugeMismatch`    | The track to join or branch off has another gauge than the tool's.                                                  |
| `incomplete`       | No start and end to lay: `commit` before both were hovered or twice in a row, or `hover_end` before `hover_start`.  |
| `staleHover`       | What an end snapped to has changed or gone since it was hovered. Hover again.                                       |
| `graphRefused`     | Reserved for a branch the graph can't split. The checks before a commit should mean you never see it.               |
| `badSave`          | `load_json` was given data it can't load. `message` says what is wrong.                                             |
| `noGraph`          | The drawing tool was made without a graph.                                                                          |

### `TrackGraphRust`

Make one with `TrackGraphRust.new()`.

| Method                                                | What it does                                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create_joint(x, y, tangent_x, tangent_y, elevation)` | Makes a joint with no track. Returns `{ok, joint}`.                                                                                                                            |
| `connect_joints(a, b, controls, gauge)`               | Lays a segment between joints `a` and `b`. `controls` is a `PackedFloat64Array` of the one or two control points between them. Returns `{ok, segment}`.                        |
| `split_segment(segment, t)`                           | Puts a joint into a level segment, `t` between 0 and 1. Returns `{ok, joint, first, second}`.                                                                                  |
| `remove_segment(segment)`                             | Removes a segment, and its joints if nothing else meets them. Returns `{ok}`.                                                                                                  |
| `set_joint_elevation(joint, metres)`                  | Moves a joint and the ends of its segments to a height, rounded to 0.01 m. Returns `{ok}`.                                                                                     |
| `set_segment_protected(segment, protected)`           | Marks a segment (say one with a building on it) so that it can't be removed, split or raised. Returns nothing. Marks are dropped by `clear` and `load_json`, and aren't saved. |
| `clear()`                                             | Removes all joints and segments. Settings stay.                                                                                                                                |
| `joint_numbers()`, `segment_numbers()`                | All numbers, as `PackedInt64Array`, in no particular order.                                                                                                                    |
| `get_joint(joint)`                                    | `{x, y, tangent_x, tangent_y, elevation, connections, along, against}`, or `{}`. See below.                                                                                    |
| `get_segment(segment)`                                | `{controls, start, end, from, to, gauge, splits, style}`, or `{}`. See below.                                                                                                  |
| `project(x, y)`                                       | What is under a point. See below.                                                                                                                                              |
| `crossings(segment)`                                  | Where other segments cross this one: an array of `{other, t, other_t}`, ordered by `t`.                                                                                        |
| `save_json()`                                         | The graph as a `String`, in the same format as the web package's.                                                                                                              |
| `load_json(json)`                                     | Replaces the graph with a saved one. Returns `{ok}`, or `{ok: false, reason: "badSave", message}` and keeps the present graph.                                                 |

`connect_joints` is the low-level call. It **does not check tangents, gauges or
slopes**, so it can make track that no train could run on. The drawing tool
checks gauges and slopes, and follows the tangents except in straight-line mode
and off tight curves (see [Cases that can surprise](#cases-that-can-surprise)). `set_joint_elevation` doesn't
check the laying rules either: it can leave a switch with a sloped branch.

In `get_joint`, `connections` maps each neighbouring joint to the segment that
leads there, and `along` and `against` list the neighbouring joints whose
segments leave along and against the tangent. In `get_segment`, `start` and
`end` are joints, `from` and `to` the heights there, and `splits` the values of
`t` where the segment is divided for height. Sloped track is divided between its
crossings with any other track, and flat track between its crossings with sloped
track. The values are worked out when a segment is laid, comes from a split or
changes height, not when other track is laid across it later. `controls` is all
the control points, ready for `TrackLayoutRust.sample_centerline`.

`project` returns `{hit: ""}` when there is nothing near (or for a point that
isn't finite). Otherwise `hit` is:

- `"joint"`: `joint`, `x`, `y`, `tangent_x`, `tangent_y`, `curvature`, and
  `track_end`, true if only one segment meets the joint.
- `"curve"`: on a segment. `segment`, `t`, `x`, `y`, `tangent_x`, `tangent_y`,
  `curvature`, `elevation`, `sloped`.
- `"edge"`: beside a segment. The same keys, with `x`, `y` where a new track
  would run alongside it.

An edge hit needs a point farther from the segment than `snap_distance`, but
nearer than half the width of both tracks together plus `projection_buffer`. A
track's width is its `bedWidth`, or its gauge if it has no bed. So with a
`snap_distance` of 20 and the default widths there are no edge hits. To get
them, lower `snap_distance`, or set a wide bed in `new_segment_style` for both
tracks. With `{"bed": true, "bedWidth": 45}`, points from 20 to 45.5 m away snap
to a line 45 m away.

A tangent gives a direction only; don't rely on its length.

| Property            | Meaning                                                                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snap_distance`     | How near, in metres, a point snaps to a joint or segment. 0 (the default) means unset: half the gauge or bed width, which is very small on a large map. Negative or non-finite values become 0. |
| `projection_buffer` | Extra metres for snapping beside track, and to joints while `snap_distance` is 0. Default 0.5. Negative and NaN become 0.                                                                       |
| `new_segment_style` | Style of segments laid from now on. Setting it replaces the whole style; absent or unknown values get their defaults. The addon only stores it, for your drawing and the web's.                 |

The style keys are those of the save format: `trackStyle` (`"ballasted"` or
`"slab"`), `electrified`, `catenarySide` (1 or -1), `bed`, `bedWidth` (at least
1 m, default 3, only with a bed) and `lineStyle`, with `preset` (`"tunnel"`,
`"bridge"`, `"planned"`, `"disused"`), `pattern` (`"solid"`, `"dashed"`,
`"dotted"`, `"dash-dot"`), `color` (0 to 0xFFFFFF) and `width` (1 to 8).

| Signal                                        | Sent                                                             |
| --------------------------------------------- | ---------------------------------------------------------------- |
| `segment_added(segment)`                      | For each new segment.                                            |
| `segment_removed(segment)`                    | For each removed segment.                                        |
| `segment_split(old, first, second, joint, t)` | Instead of one removal and two additions.                        |
| `segment_elevation_changed(segment)`          | For each segment whose heights changed.                          |
| `graph_replaced()`                            | Once after `load_json` or `clear`, instead of a signal for each. |

Signals come after the whole edit, so a handler sees the finished graph. A
handler may edit the graph; the signals of that edit wait until the present ones
have been delivered. So a number in a signal may by then be gone.

Two things to get right in handlers:

- In `segment_split`, **a half can have the same number as `old`**. Take your
  data for `old` out before putting data in for `first` and `second`.
- **A handler that captures the graph or the drawing tool keeps it alive for
  ever**, because the graph holds the handler. Capture `weakref(graph)` or
  `weakref(laying)` and call `get_ref()` in the handler.

### `TrackLayingRust`

Make one for a graph with `TrackLayingRust.for_graph(graph)`.

| Method                                       | What it does                                                                                                                                                                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hover_start(x, y)`                          | Puts the start at a point, or on the track there, and drops the end. Returns `{ok, end}`.                                                                                                                                                                    |
| `hover_end(x, y)`                            | Puts the end, and makes the preview. Returns `{ok, end}`.                                                                                                                                                                                                    |
| `get_preview()`                              | `{controls, reversed, from, to, gradient, start, end}`, or `{}` if there is none.                                                                                                                                                                            |
| `commit()`                                   | Lays the preview. Returns `{ok, segment, start_joint, end_joint, x, y}`, with the point where the track ended. Both hovers are dropped, also after a refusal.                                                                                                |
| `cancel()`                                   | Drops both hovers and the preview.                                                                                                                                                                                                                           |
| `flip_start_tangent()`, `flip_end_tangent()` | Leaves the start, or reaches the end, the other way. A flip stays on for later hovers until called again, except that one which gives a tangent back its stored direction is used only once. See [below](#cases-that-can-surprise) for when to flip the end. |
| `raise()`, `lower()`                         | Moves `elevation` to the next step, and with it the hovered end (or the start, while there is no end). Existing track keeps its height; a branch start stops both.                                                                                           |

The `end` in a hover's reply has `type`, `x`, `y`, `elevation`. `type` is
`"free"` (away from track), `"besideTrack"` (alongside, joining nothing),
`"trackEnd"` (carries on from the end of a track), `"branchJoint"` (at a joint
with more track) or `"branchCurve"` (in the middle of a segment, which the
commit splits). The joint types add `joint`; `besideTrack` and `branchCurve` add
`segment` and `t`.

In the preview, `controls` is all the control points, with heights `from` at the
first and `to` at the last. If `reversed`, they run from the end to the start.
`gradient` is the rise from start to end in percent, or `null` for a preview
shorter than 0.01 m.

| Property         | Default | Meaning                                                                                         |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `gauge`          | 1.067   | Metres. Track joins only track of the same gauge.                                               |
| `tension`        | 1.0     | How far curves follow their tangents, 0.1 to 3 in steps of 0.1. Clamped to the range.           |
| `straight_line`  | false   | Lay straight track, along the start's tangent if it has one. The end's direction isn't checked. |
| `elevation`      | 0       | Height of ends off existing track, from the next hover on. Clamped to -200 to 200 m.            |
| `elevation_step` | 1       | How far `raise` and `lower` go, at least 0.01 m.                                                |

A non-finite number, a gauge of 0 or less or too small a step logs an error and
leaves the property as it was. The properties stay from one piece of track to
the next.

#### Cases that can surprise

**A curve between two tracks can be a hairpin.** With both ends on track, the
tool turns the start to face the end, but turns the end to face the start only
if it is a `trackEnd`. A `branchCurve`, `branchJoint` or `besideTrack` end is
reached in the direction its track was drawn in. That is the wrong way for about
half of all connecting curves: they overshoot and double back, and `commit` lays
them all the same. `flip_end_tangent()` puts that right, but at such an end the
flip stays on after `commit` and would spoil the next curve. This helper tries
both ways, uses the one with the gentler bend, and takes the flip back:

```gdscript
## Calls `laying.get_preview` or `laying.commit` with the end turned round if
## that makes a gentler curve, then turns it back.
static func with_gentler_end(laying: TrackLayingRust, action: Callable) -> Dictionary:
	var plain := laying.get_preview()
	# Anywhere else the tool chooses the end's direction itself.
	if plain.is_empty() or plain.start.type == "free" or plain.end.type in ["free", "trackEnd"]:
		return action.call()
	laying.flip_end_tangent()
	var turned := laying.get_preview()
	var gentler := not turned.is_empty() and sharpest_bend(turned.controls) < sharpest_bend(plain.controls)
	if not gentler:
		laying.flip_end_tangent()
	var result: Dictionary = action.call()
	# The flip outlives a commit, so it has to be taken back here.
	if gentler:
		laying.flip_end_tangent()
	return result

static func sharpest_bend(controls: PackedFloat64Array) -> float:
	var places := PackedFloat64Array()
	for i in 101:
		places.append(i / 100.0)
	var points := TrackLayoutRust.new().query_curve(controls, places)
	var sharpest := 0.0
	for i in range(4, points.size(), 6):
		# The curvature is NaN where a curve stops and turns back.
		sharpest = INF if is_nan(points[i]) else maxf(sharpest, absf(points[i]))
	return sharpest
```

Draw `with_gentler_end(laying, laying.get_preview)` while the player is aiming,
and lay with `with_gentler_end(laying, laying.commit)`. It works for any pair of
ends, and leaves alone those where the tool chooses the direction. It redraws
the preview, so a start flip that is used only once is lost. Where it chooses, it
overrides a flip of the end that the player made. The end may still be flipped
while signal handlers run during the commit, so don't lay track with the same
tool in them.

**Closing a gap needs a flip.** Laying from existing track to the end of a track
that faces the start gives `extendAngle` until you call `flip_end_tangent()`.
Call it after the last `hover_end`, and after any `raise`, `lower`,
`flip_start_tangent`, `tension` or `straight_line` change, just before `commit`:
depending on which way the joint's tangent is stored, the flip may hold for the
present preview only. A refused `commit` drops the hovers, so hover both ends
again before flipping.

**Straight-line mode can lay a kinked join.** It doesn't check the direction in
which the new track meets the track at its end; only a `trackEnd` is refused,
and only from 90 degrees. Join track with `straight_line` off. Also, with both
ends snapped to track, the preview stops short, on the straight line from the
start, but `commit` lays track all the way to the snapped point.

**Track laid from or to a point on a tight curve has a kink there**, usually of a
few degrees. It is larger for longer track and for a lower `tension`: 2 km of
track off a tight curve can have more than 20 degrees.

### Airfields

Track of different gauges doesn't join, so use **one nominal gauge** for all
runways and taxiways. Keep the pavement width in your own data, by segment
number, and move it in `segment_split`.

`save_json` holds none of your own data. Save it yourself, by segment number:
joints and segments keep their numbers through a save and load. Put it back
after `load_json`, which sends `graph_replaced`, where the example below clears
its widths.

An exit from the very end of a runway carries the runway on, so it is refused
with `extendAngle` if its other end lies at 90 degrees or more from the runway's
direction. Within `snap_distance` of the end you always get that joint, because
a joint wins over a segment even if the segment is nearer. So start an exit that
turns back farther in than that. Letting `snap_distance` follow the camera zoom
keeps its reach the same on the screen, and lets a player zoom in to place such
an exit.

### Example

This lays a runway, branches a taxiway off it, saves and loads, keeping widths
and drawing points by segment number. It is run by `godot-demo/graph_smoke.gd`,
so copy it into a script and call `airfield_example()`.

```gdscript
## Pavement widths by segment number, kept right as the graph changes.
static func pavement_widths(graph: TrackGraphRust) -> Dictionary:
	var widths := {}
	graph.segment_split.connect(func(old: int, first: int, second: int, _joint: int, _t: float):
		if not widths.has(old):
			return
		# A half can have the old number, so take the width out first.
		var width: float = widths[old]
		widths.erase(old)
		widths[first] = width
		widths[second] = width)
	graph.segment_removed.connect(func(segment: int): widths.erase(segment))
	graph.graph_replaced.connect(func(): widths.clear())
	return widths

## Points to draw each segment with, by segment number.
static func centerlines(graph: TrackGraphRust) -> Dictionary:
	var lines := {}
	var track := TrackLayoutRust.new()
	# A handler that captured `graph` itself would keep it alive for ever.
	var weak: WeakRef = weakref(graph)
	var redraw := func(segment: int):
		# A handler that ran before this one may have removed it.
		var found: Dictionary = weak.get_ref().get_segment(segment)
		if not found.is_empty():
			lines[segment] = track.sample_centerline(found.controls, 5.0)
	graph.segment_added.connect(redraw)
	graph.segment_split.connect(func(old: int, first: int, second: int, _joint: int, _t: float):
		lines.erase(old)
		redraw.call(first)
		redraw.call(second))
	graph.segment_removed.connect(func(segment: int): lines.erase(segment))
	graph.graph_replaced.connect(func():
		lines.clear()
		for segment in weak.get_ref().segment_numbers():
			redraw.call(segment))
	return lines

static func airfield_example() -> Dictionary:
	var graph := TrackGraphRust.new()
	# How near a click must be to snap to a joint or to track, in metres.
	graph.snap_distance = 20
	var widths := pavement_widths(graph)
	var lines := centerlines(graph)
	var laying := TrackLayingRust.for_graph(graph)

	# The runway, as two clicks: a start and an end.
	laying.hover_start(0, 0)
	laying.hover_end(3000, 0)
	var runway := laying.commit()
	if runway.ok:
		widths[runway.segment] = 45.0

	# A taxiway that branches off the runway. The start snaps to the runway,
	# which the commit splits in two.
	laying.hover_start(1500, 5)
	laying.hover_end(1700, -300)
	# Draw this while the player is still aiming.
	var preview := laying.get_preview()
	var aim := PackedFloat64Array()
	if not preview.is_empty():
		aim = TrackLayoutRust.new().sample_centerline(preview.controls, 5.0)
	var taxiway := laying.commit()
	if taxiway.ok:
		widths[taxiway.segment] = 23.0
	else:
		print("Refused: ", taxiway.reason)

	# Save, and load into another graph.
	var saved := graph.save_json()
	var loaded := TrackGraphRust.new()
	var loaded_lines := centerlines(loaded)
	var reply := loaded.load_json(saved)
	if not reply.ok:
		print("Not loaded: ", reply.message)

	return {
		"graph": graph, "widths": widths, "lines": lines, "aim": aim,
		"loaded": loaded, "loaded_lines": loaded_lines,
	}
```

## Build and verify

From the repository root:

```sh
bun install --frozen-lockfile
bun rust/tests/generate.ts
cargo test --locked --manifest-path rust/Cargo.toml -p track-layout-core
# The timed tests run only in release builds.
cargo test --locked --release --manifest-path rust/Cargo.toml -p track-layout-core
# Saves written by Rust, opened in TypeScript.
cargo test --locked --release --manifest-path rust/Cargo.toml -p track-layout-core --test replay write_saves -- --ignored --exact
bun rust/tests/check-saves.ts
cargo test --locked --release --manifest-path rust/Cargo.toml -p track-layout-godot
rustup target add wasm32-unknown-unknown
wasm-pack build rust/wasm --target nodejs --release --no-opt --out-dir pkg -- --locked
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
cargo build --locked --release --manifest-path rust/Cargo.toml -p track-layout-godot
mkdir -p rust/godot-demo/addons/track-layout/bin rust/godot-demo/.godot
cp rust/target/release/libtrack_layout_godot.so rust/godot-demo/addons/track-layout/bin/
echo res://addons/track-layout/track-layout.gdextension > rust/godot-demo/.godot/extension_list.cfg
godot --headless --path rust/godot-demo --script res://smoke.gd
```

On macOS and Windows build the corresponding native library and place it in
the same addon bin directory; this workflow doesn't test those platforms, the
release workflow does.
A Godot game can copy the addon and use its three classes by name.
A future combined demo can pass the uniform world (x,y) positions to Earthwork's
heightfield sampler, and the heights plus ds to its profile solver.
