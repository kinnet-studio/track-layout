# One Rust track graph for Godot and the web: design

- **Date:** 2026-12-23
- **Status:** Approach and order approved in conversation; written spec awaiting the owner's review
- **Source:** track-layout `main` at `d84b23e` (npm 0.15.3, Godot addon 0.2.0)
- **Releases:** Godot addon 0.3.0 (stage 1), npm 0.16.0 (stage 2), both triggered by the owner

## Why

The track graph, branching, snapping, laying and save/load exist only in TypeScript. The Rust core, which the Godot addon is built from, has curve sampling and turnout geometry and nothing else. The owner is starting a Godot prototype of an airfield where players draw their own runways and taxiways, and it needs those features. Clapham Godot already had to write its own, smaller graph.

The end state is **one** implementation, in Rust, used by both Godot and the npm package.

## Goals

1. **Stage 1, Godot first.** The addon gains the graph, splitting, snapping, laying with previews and refusals, crossings, and save/load. The npm package does not change. The airfield prototype can start when this stage is done.
2. **Stage 2, the web.** The npm package runs on the same Rust core through WebAssembly, and the TypeScript copy of that logic is deleted. Ordinary use of the package stays the same, and stays synchronous.

Each stage is useful and releasable by itself.

## Non-goals

- Stations, platforms, catenary, duplicate to side, and all Pixi and three.js drawing. They stay in TypeScript.
- Route finding, trains, signalling, and anything airport-specific (runway direction, aircraft, automatic connecting curves). The airfield prototype owns those.
- Changing Clapham Godot. It can adopt 0.3.0 later.
- A Godot web export. The addon still ships desktop libraries only.

## What would make this a failure

- Two graphs that drift apart, or a stage 2 that never removes the TypeScript copy.
- A web app that has to wait for an asynchronous load before it can make a `TrackGraph`.
- A layout saved on one side that the other side can't open.

## Approaches

| Approach                                     | Trade-off                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| A. Port to Rust, leave the web on TypeScript | No risk to npm users, but two copies to keep in step for good.                         |
| **B. One Rust core, web included (chosen)**  | One copy in the end. Touches a published package, so stage 2 carries most of the risk. |
| C. Rewrite in GDScript                       | Quickest, but a third copy, and not part of the addon.                                 |

The owner chose B, and chose Godot before the web so the riskier stage doesn't hold up the airfield prototype.

## Stage 1: the Rust core and Godot addon 0.3.0

### What is ported

The TypeScript behaviour at `d84b23e` is the specification, except where [Deliberate differences](#deliberate-differences) says otherwise.

| Behaviour                                                        | TypeScript source                                                       |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Joints, segments, connect, split, remove, joint heights          | `src/tracks/track.ts`, `trackjoint-manager.ts`, `trackcurve-manager.ts` |
| Number allocation and listing order                              | `src/shared/entity-manager.ts`                                          |
| Spatial index, including its search order                        | `src/shared/r-tree.ts`                                                  |
| Snapping to a joint, a curve or a curve's edge, in that priority | `TrackGraph.project` and what it calls                                  |
| Crossings between segments                                       | `TrackCurveManager.getCrossings`                                        |
| Where a segment is split into height pieces (the saved `splits`) | `TrackCurveManager._computeSplits`                                      |
| Curve intersection, bounding box, projection, curvature          | `@ue-too/curve` 0.19.0                                                  |
| Preview curves, tension, tangent flips, straight-line mode       | `src/editing/new-joint.ts`                                              |
| Laying rules, height steps and gradient                          | `src/editing/curve-engine.ts`                                           |
| Save format, its validation and style defaults                   | `src/tracks/types.ts`, `segment-style.ts`, `heights.ts`                 |

Not ported, because they only serve drawing: draw data, draw order and offset polylines. `branchToNewJoint`, `extendTrackFromJoint` and `createNewTrackSegment` wait for stage 2; `connectJoints` covers them.

Rules worth stating, since they shape what an app can do. The laying tool enforces all of them, except that in straight-line mode it doesn't check the direction in which track meets its end (a track end is refused only from 90 degrees), as in TypeScript. So track is joined in curved mode. Off a tight curve, curved mode also leaves a small kink, as in TypeScript. `connect_joints` is the low-level call: as in TypeScript, it does not check tangents, gauges or slopes, and its documentation says so.

- A joint has one tangent. Every segment at it leaves along the tangent or against it, so a sharp turn at a crossing is not a joint: it is a separate connecting curve between the two tracks, laid from the middle of one to the middle of the other. This also suits taxiways.
- A crossing never connects tracks.
- Two joints have at most one segment between them.
- A sloped segment can't be split or branched from, and a branch can't change height.
- Track of different gauges doesn't join. An airfield should therefore use one nominal gauge and keep pavement width in its own data.
- The last segment on the single-track side of a switch can't be removed while the other side has more than one.

### Deliberate differences

1. **Accurate projection.** `BCurve.getProjection` samples 500 points and its refinement often stops early, so the error grows with length. Measured on straight segments with the pointer exactly on the centreline:

    | Length  | Largest error | Snap reach at 1.067 m gauge |
    | ------- | ------------- | --------------------------- |
    | 100 m   | 0.08 m        | 0.53 m                      |
    | 1,000 m | 0.82 m        | 0.53 m                      |
    | 3,000 m | 2.45 m        | 0.53 m                      |

    So on a long runway the pointer can sit on the line and not snap. The Rust core keeps the sampling pass and then refines to within 1 mm along the curve.

2. **Search reach.** Snapping looks for segments within a fixed 10 m, which cuts off wide track beds. The Rust core looks as far as the widest possible snap.
3. **Optional snap distance.** Reach is half a gauge or bed width today, which is tiny on a map kilometres across. An app can set one distance in metres that joint and curve hits use instead. Unset, the present rules apply. Edge snapping is considered only beyond that distance.
4. **Refusals say why.** Where TypeScript warns on the console and returns `null` or `false`, the core returns a named reason. Laying keeps the existing `CurveRefusal` names.
5. **Splitting needs `0 < t < 1`.** TypeScript accepts the ends and makes a zero-length segment; the core refuses, and also refuses a split point within 1 mm of either end.
6. **Loading is all or nothing.** The core validates first. Bad data is refused with the validator's message and the current graph is untouched.

7. **An existing joint keeps its real height.** TypeScript gives a joint you lay from or to the tool's current height, so with a joint at 5 m and the tool at 0 m the preview shows level track, and a 5 m slope is laid. It also refuses a level branch between a 5 m segment and a 5 m joint. The core uses the joint's own height in the preview, the checks and the result. Raising or lowering the tool never moves an end that sits on existing track, whether a joint or the middle of a segment; TypeScript moves the latter, and the lay is then refused. The rule that a branch can't change height stays, and still gives `slopedBranch`.
8. **No loops or zero-length track.** TypeScript accepts a segment from a joint back to itself, or between two ends at the same point. A longer snap distance makes that an easy slip, so both laying and `connect_joints` refuse it, with the new reason `sameEnds`.
9. **A refusal changes nothing.** TypeScript can split the start segment and then fail to join the end. The core checks everything first. If the graph changed after a hover so that its joint or segment is gone or different, the lay is refused as `staleHover`, even if the number has been reused.

10. **A snap to a curve or its edge reports that segment's own height.** When several segments are within reach, TypeScript returns the nearest one but keeps the height of the first it looked at. The core returns the nearest segment's height.

11. **The search for crossings has a limit.** TypeScript's time grows without bound when two very long tracks lie on top of each other. The core stops after a fixed amount of work and reports what it has found. Segments up to 60 km long are unaffected, however much they overlap.

12. **Values that can't make track are refused.** TypeScript accepts any number for a joint's place, tangent and height and for a gauge. The core refuses non-finite and absurdly large values, heights outside the allowed range, a gauge of zero or less, and more or fewer control points than a preview can produce.

13. **Moving the start drops the old end.** In TypeScript, hovering a new start after an end keeps the end and its preview, so a commit would lay the old shape from the new start. The web's own tool never does this, but an app calling the core directly could. The core drops the end and the preview.

14. **A curve between two tracks takes the gentler direction.** Where the end is on a branch point or beside track, TypeScript reaches it in the direction in which that track was drawn, so about half of all connecting curves overshoot and double back (207 degrees of turning at a 1.6 m radius, against 90 degrees at 63 m, for two tracks crossing at 90 degrees). The core compares the sharpest bend both ways, counting a curve that turns back on itself as infinitely sharp, and takes the gentler, and `flip_end_tangent` gives the other. The shorter curve would be the wrong test: where tracks cross at a narrow angle, the hairpin can be shorter. The replayed sessions apply the same rule to TypeScript's own preview.

Known oddity, kept as it is: when laying, `connectJoints` and the preview pass _joint_ numbers where _segment_ numbers are meant, when they exclude neighbours from the crossing check. It affects only `splits` on sloped track. Fixing it changes saved output, so it is a separate change after stage 2.

### Structure

- `rust/core` holds all the logic, with no Godot or WASM types. It is split into modules by responsibility: curve, spatial index, graph, laying, save format. The present geometry and turnout functions keep their signatures and results.
- Every editing call finishes, then reports an ordered list of what changed (segment added, removed, split, height changed, with the numbers involved). A split is recorded as a split, with the old and both new numbers, so stage 2 can produce both of today's TypeScript event streams from it: the curve manager's remove, add, add, and the graph's single split. The adapters turn that list into Godot signals or, in stage 2, TypeScript observers. The core has no callbacks for changes.
- Protection ("this segment has a platform on it") is asked for at the time of the edit, so each adapter can supply it its own way.
- The core gains `serde` and `serde_json` for the save format. `rust/Cargo.lock` is committed, so all four platform builds use the same dependencies.

### Godot API

`TrackLayoutRust` is unchanged. Two new `RefCounted` classes:

**`TrackGraphRust`**

- **Editing:** `create_joint`, `connect_joints`, `split_segment`, `remove_segment`, `set_joint_elevation`, `set_segment_protected`, `clear`.
- **Reading:** `joint_numbers`, `segment_numbers`, `get_joint`, `get_segment`, `project`, `crossings`.
- **Settings:** `snap_distance` (0 means unset), `projection_buffer`, and the style for new segments.
- **Saving:** `save_json`, `load_json`.
- **Signals:** `segment_added`, `segment_removed`, `segment_split`, `segment_elevation_changed`, `graph_replaced` (once after a load or clear, in place of one signal per segment). A split emits only `segment_split`, not a removal and two additions, so an app that keeps data by segment number (such as pavement width) can move it to the two halves.

**`TrackLayingRust`**, made for one graph

- `hover_start`, `hover_end`, `get_preview`, `commit`, `cancel`.
- `tension`, `straight_line`, `flip_start_tangent`, `flip_end_tangent`, `gauge`, `elevation`, `elevation_step`, `raise`, `lower`.

Conventions:

- An editing call returns a `Dictionary`: `{ok: true, ...}` with the new numbers, or `{ok: false, reason: "..."}`. A refusal is not a Godot error. A wrong argument (a non-finite number, a wrong count of control points) logs a Godot error as well.
- Coordinates are planar `x`, `y` in metres, as on the web; a 3D game maps them to its own ground plane. They cross as 64-bit floats, never `Vector2`, which is 32-bit.
- Signals fire after the edit is complete, and a handler may read or edit the graph. If it edits, the new signals wait until the current ones have all been delivered, so every handler sees changes in the order they happened.
- `get_preview` returns control points, start and end heights, gradient, and what each end snapped to. Sampling a segment or preview for drawing uses the existing `sample_centerline` with those control points.

### Save format

The JSON is exactly what `TrackGraph.serialize()` writes today: `{joints, segments}`, with the same names, numbers and heights in metres. There is no version field and this work adds none. Style fields that Godot doesn't draw (`trackStyle`, `lineStyle`, `bed` and so on) are kept and written back.

### Proving it matches

1. **Replayed edits.** A Bun script runs scripted sessions (lay, extend, branch, split, remove, change heights, save, load) against the TypeScript graph and records the result of every step. Rust tests replay them. They cover each rule above, each refusal, number reuse after removals, and the existing banana scene.
    - Numbers, connections, directions, refusals and event order must match exactly. Event order is compared with the curve manager's stream plus the graph's split events.
    - Steps that hit differences 5 to 10 are left out of the comparison and tested in Rust on their own.
    - Coordinates and `t` must match to 1e-6 where the script gives exact inputs.
    - Steps that snap to a curve allow for difference 1: segments in those scripts are at most 100 m and positions must agree to 0.1 m.
2. **Random sessions.** A seeded generator makes several hundred short sessions of the same kind, to find cases nobody listed.
3. **Round trips.** A layout saved by each side loads in the other and saves again unchanged.
4. **Long track.** Rust-only tests for the projection accuracy and the snap distance on 3 km segments.
5. **In Godot 4.3, on all four platforms.** The existing headless check also lays a 3 km runway, branches a taxiway off its middle, lays a connecting curve between two crossing taxiways, hits a refusal, edits from inside a signal handler, saves and loads.

Records are generated on each run, like the present fixtures, while the TypeScript graph exists.

### Done when

- All of the above pass, the existing checks still pass, and nothing under `src/` has changed.
- `rust/README.md` documents the new classes with a short GDScript example.
- The crates are at 0.3.0. **Merging that version to `main` publishes the addon automatically**, so the merge is the owner's to make.

## Stage 2: npm 0.16.0 on the same core

Stage 2 gets its own implementation plan, written after stage 1 lands. This section fixes what it must achieve.

### Loading

- The WebAssembly binary is embedded in the package's JavaScript and started synchronously the first time it is needed. `new TrackGraph()` works as it does now, with no setup call, in browsers, Node, Bun and bundlers.
- Chromium 159 was measured to allow this on the main thread up to 8 MB. The binary must stay under 1 MB. Firefox and WebKit are to be verified in CI.
- Sites with a strict Content Security Policy must allow `'wasm-unsafe-eval'`. The README and release notes say so.
- An app that never touches the graph does not start the WebAssembly.

### What moves and what stays

- `TrackGraph` and `CurveCreationEngine` keep their public methods, types and observers, and pass the work to the core.
- `TrackCurveManager`, reached through `graph.trackCurveManager`, keeps the drawing side in TypeScript (draw data, draw order, offsets), fed by the core's changes.
- Stations, platforms, duplicate to side, catenary, Pixi and three.js stay as they are and read from the graph as before.
- A segment's `BCurve` is one stable object for as long as the segment lives, since the renderers hold on to it.
- The replaced TypeScript graph, projection, crossing, preview and validation code is deleted in the same release.

### Changes users can notice

- Objects from `getJoint` and similar calls are read-only copies. Changing one no longer changes the graph.
- Observers fire in the same order as now, but after the whole edit is complete, so a listener sees the finished graph and not a half-done one.
- `TrackCurveManager` and `TrackJointManager` can't be constructed on their own.
- The [deliberate differences](#deliberate-differences) from stage 1 apply on the web too: better snapping on long track, previews that show an existing joint's real height, connecting curves that take the gentler direction, and the new refusals `sameEnds` and `staleHover`.
- An edit made inside an observer has its events delivered after the current ones.

These go in an "Upgrading from 0.15" section of the README.

### Proving it

- The full existing test suite passes. A test may change only if it builds an internal manager by itself, replaces an internal graph method with a mock, or asserts something listed just above; the pull request lists every such test and why.
- The stage 1 records are frozen into the repository before the TypeScript graph is deleted, so the core keeps being checked against the original behaviour.
- The packed npm package is loaded and used in Chromium, Firefox, WebKit, Node and a Vite build.
- Hovering and laying in a 2,000-segment layout is no slower than 0.15.3 on the same machine.

### Build

Working on the package will need a Rust toolchain; using it won't. The binary is built in CI and by a `bun run` script and is not committed. The npm release workflow builds it before testing and packing.

## Left to the builder

Module and type names inside the core, the exact fields of the Godot dictionaries (within the conventions above), how protection is passed, the refinement method for projection, and how the core's data crosses into JavaScript.
