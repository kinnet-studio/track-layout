# Rust Track Graph, Stage 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Godot addon the track graph, snapping, laying and save/load that today exist only in TypeScript, as version 0.3.0.

**Architecture:** All logic goes in `rust/core`, which returns results and an ordered list of changes and knows nothing of Godot. `rust/godot` wraps it in two `RefCounted` classes that turn changes into signals. A Bun recorder runs the TypeScript graph and Rust tests replay the recordings.

**Tech Stack:** Rust 2021, serde/serde_json, godot-rust 0.4.5 (`api-4-3`), Bun 1.3.13, Godot 4.3.

**Spec:** `docs/superpowers/specs/2026-12-23-rust-track-graph-core-design.md`

## Global Constraints

- TypeScript at `d84b23e` is the specification, except the spec's ten numbered "Deliberate differences" (cited below as D1 to D10).
- Nothing under `src/` or `test/` changes. The npm package is untouched.
- `query_curve`, `sample_segment`, `sample_centerline` and `sample_turnout` keep their signatures and results; `TrackLayoutRust` is unchanged.
- `rust/core` has no Godot or WASM types. Its only dependencies are `serde` (with `derive`) and `serde_json`.
- Coordinates are planar `x`, `y` in metres as `f64`; never `Vector2` in the Godot API.
- Heights are metres, rounded to 0.01, within -200 to 200. Default gauge 1.067. Default projection buffer 0.5.
- `@ue-too/curve` and `@ue-too/math` are 0.19.0. Their readable source is in `sourcesContent` of `node_modules/@ue-too/*/index.js.map`.
- New Rust files are formatted with rustfmt. Don't reformat `lib.rs`, `quadrature.rs` or `turnout.rs`.
- Run cargo from the repository root with `--manifest-path rust/Cargo.toml`.
- Commits follow the repository's conventional style. Don't merge to `main`: that publishes the addon.

## Review Focus

1. **A damaged or hostile save** (huge or fractional numbers, a connection to a joint that isn't there): refused or loaded, never a crash or a runaway allocation. Task 5.
2. **A double click on commit:** the second commit is refused as `incomplete` and lays nothing. Task 7.
3. **A pointer that is NaN or infinite** (a ray that missed the ground): refused, and the hover and graph stay as they were. Tasks 4 and 7.
4. **Track laid right on top of 3 km of existing track:** finishes in under a second, not a runaway subdivision. Task 3.
5. **A signal handler that clears the graph in the middle of a commit's signals:** no crash, the remaining signals still arrive in order, `graph_replaced` comes last. Task 9.

## Files

| File | Responsibility |
| --- | --- |
| `rust/core/src/vector.rs` | `Point` maths ported from `PointCal` |
| `rust/core/src/curve.rs` | `Curve`: evaluate, split, curvature, bounds, intersections, projection |
| `rust/core/src/store.rs` | Numbered storage with the TypeScript allocation and listing order |
| `rust/core/src/spatial.rs` | R-tree with the TypeScript insertion and search order |
| `rust/core/src/graph.rs` | Joints, segments, edits, change list |
| `rust/core/src/snap.rs` | Projection onto the graph, crossings |
| `rust/core/src/save.rs` | Save format, validation, style defaults |
| `rust/core/src/preview.rs` | Preview curve shapes |
| `rust/core/src/laying.rs` | The laying session |
| `rust/core/tests/replay.rs` | Replays recordings |
| `rust/tests/record.ts` | Records TypeScript sessions |
| `rust/godot/src/graph.rs`, `laying.rs`, `convert.rs` | Godot classes and Dictionary conversion |
| `rust/godot-demo/graph_smoke.gd` | In-Godot acceptance scenario |

---

### Task 1: Curve operations

**Files:** Create `rust/core/src/vector.rs`, `rust/core/src/curve.rs`; modify `rust/core/src/lib.rs`; create `rust/tests/record.ts`; modify `rust/tests/generate.ts`, `.gitignore`, `.prettierignore`; test `rust/core/tests/replay.rs`.

**Interfaces — Produces:**

```rust
pub type Point = [f64; 2];                       // vector.rs, re-exported
pub fn unit(a: Point) -> Point;                  // [0,0] for a zero vector
pub fn angle_between(a: Point, b: Point) -> f64; // atan2(cross, dot)
pub fn aligned(direction: Point, tangent: Point) -> bool; // directionAlignedToTangent

pub struct Bounds { pub min: Point, pub max: Point }
pub struct Projection { pub point: Point, pub t: f64 }
#[derive(Clone)] pub struct Curve { /* 2 to 4 control points */ }
impl Curve {
    pub fn new(points: &[Point]) -> Result<Curve>;
    pub fn points(&self) -> &[Point];
    pub fn at(&self, t: f64) -> Point;
    pub fn derivative(&self, t: f64) -> Point;
    pub fn curvature(&self, t: f64) -> f64;      // NaN when stationary
    pub fn length(&self) -> f64;                 // 24-point quadrature
    pub fn split(&self, t: f64) -> (Curve, Curve);
    pub fn bounds(&self) -> Bounds;
    pub fn intersections(&self, other: &Curve) -> Vec<(f64, f64)>; // (self t, other t)
    pub fn project(&self, p: Point) -> Projection;
}
```

- [ ] **Step 1: Record reference data.** `rust/tests/record.ts` exports `recordAll(): Promise<void>`, writing to `rust/core/tests/records/` (git- and prettier-ignored). `generate.ts` awaits it, so both workflows get recordings without a new step. Write `curves.json`: 60 seeded curves of 2, 3 and 4 points, 1 to 300 m long, each with `split(0.3)` control points, `AABB`, `curvature` and `derivative` at 0, 0.37 and 1; and 60 pairs with `getCurveIntersections`, including crossing twice, touching, disjoint and sharing an end.
- [ ] **Step 2: Write the failing tests.** In `replay.rs`, `curves_match_typescript`: values within 1e-8 (relative 1e-12), the same number of intersections in the same order, `t` within 1e-9. A missing recording fails with "run `bun rust/tests/generate.ts` first". In `curve.rs`:

```rust
#[test] fn projection_is_exact_on_long_track() {            // D1
    for length in [100.0, 1000.0, 3000.0] {
        let c = Curve::new(&[[0., 0.], [length / 2., 0.], [length, 0.]]).unwrap();
        for i in 0..500 {
            let x = length * (i as f64 + 0.37) / 500.0;
            assert!((c.project([x, 0.4]).point[0] - x).abs() < 1e-3);
        }
    }
}
#[test] fn projection_clamps_to_the_ends() {
    let c = Curve::new(&[[0., 0.], [50., 0.], [100., 0.]]).unwrap();
    assert_eq!(c.project([-20., 5.]).t, 0.0);
    assert_eq!(c.project([140., 5.]).t, 1.0);
}
```

- [ ] **Step 3: Run** `bun install --frozen-lockfile && bun rust/tests/generate.ts && cargo test --manifest-path rust/Cargo.toml -p track-layout-core`. Expected: compile failure, `Curve` not found.
- [ ] **Step 4: Implement.** Port `split`, `AABB` (with `getExtrema` and `solveCubic`), `curvature` and `getIntersectionsBetweenCurves` operation for operation, including its 0.5 m threshold and duplicate rules. `project` keeps the 500-step scan, then golden-section searches between the best sample's neighbours until the bracket is under 0.5 mm along the curve; on a tie the lower `t` wins.
- [ ] **Step 5: Run the same command.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(rust): curve split, bounds, intersections and accurate projection`.

### Task 2: Numbered storage and spatial index

**Files:** Create `rust/core/src/store.rs`, `rust/core/src/spatial.rs`; modify `record.ts`, `replay.rs`.

**Interfaces — Consumes:** `Bounds`. **Produces:**

```rust
pub struct Store<T> { /* .. */ }
impl<T> Store<T> {
    pub fn new(capacity: u32) -> Self;            // the graph uses 10
    pub fn insert(&mut self, value: T) -> u32;
    pub fn insert_with_number(&mut self, n: u32, value: T) -> Result<()>;
    pub fn remove(&mut self, n: u32) -> Option<T>;
    pub fn get(&self, n: u32) -> Option<&T>;
    pub fn get_mut(&mut self, n: u32) -> Option<&mut T>;
    pub fn numbers(&self) -> Vec<u32>;            // TypeScript listing order
}
pub struct SpatialIndex { /* .. */ }
impl SpatialIndex {
    pub fn new() -> Self;                         // 4 entries per node
    pub fn insert(&mut self, bounds: Bounds, segment: u32);
    pub fn remove(&mut self, bounds: Bounds, segment: u32) -> bool;
    pub fn search(&self, bounds: Bounds) -> Vec<u32>;
}
```

- [ ] **Step 1: Record** `storage.json`: 20 seeded scripts of 200 operations each on `GenericEntityManager(10)` and on `RTree`, with the returned number, listing order or search result after each.
- [ ] **Step 2: Write the failing tests.** `storage_matches_typescript` replays both exactly, order included. In `store.rs`, `reuses_numbers_oldest_first`: fill 0 to 9, remove 3 then 1, and the next two inserts return 3 then 1; `removal_moves_the_last_into_the_gap`: after inserting 0 to 3 and removing 1, `numbers()` is `[0, 3, 2]`.
- [ ] **Step 3: Run** the core tests. Expected: compile failure.
- [ ] **Step 4: Implement.** Storage is a FIFO queue of free numbers, doubling capacity when full, with a swap-remove list. Port the R-tree's split, subtree choice, removal and reinsertion as they are.
- [ ] **Step 5: Run.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(rust): numbered storage and spatial index`.

### Task 3: Graph edits

**Files:** Create `rust/core/src/graph.rs`; modify `lib.rs`.

**Interfaces — Consumes:** Tasks 1 and 2. **Produces:**

```rust
pub struct Joint {
    pub position: Point, pub tangent: Point, pub elevation: f64,
    pub connections: Vec<(u32, u32)>,             // (joint, segment), insertion order
    pub along: Vec<u32>, pub against: Vec<u32>,   // direction.tangent / reverseTangent
}
pub struct Segment {
    pub curve: Curve, pub start: u32, pub end: u32,
    pub from: f64, pub to: f64, pub gauge: f64,
    pub splits: Vec<f64>, pub style: SegmentStyle,
}
pub struct SegmentStyle {                         // the TypeScript SegmentStyleFields
    pub track_style: String, pub electrified: bool, pub catenary_side: Option<i8>,
    pub bed: bool, pub bed_width: Option<f64>, pub line_style: Option<LineStyle>,
}
pub struct LineStyle {
    pub preset: Option<String>, pub pattern: Option<String>,
    pub color: Option<u32>, pub width: Option<f64>,
}
pub enum Change {
    Added(u32), Removed(u32),
    Split { old: u32, t: f64, first: u32, second: u32, joint: u32 },
    ElevationChanged(u32), Replaced,
}
pub enum Refusal {
    UnknownJoint, UnknownSegment, OutOfRange, ProtectedSegment, SoleConnection,
    AlreadyJoined, SlopedSegment, BadParameter, SameEnds, BadControlPoints, BadValue,
    Incomplete, ExtendAngle, GaugeMismatch, SlopedBranch, StaleHover, GraphRefused, BadSave,
}
impl Refusal { pub fn name(&self) -> &'static str; } // lower camel case, e.g. "sameEnds"

pub type Protected<'a> = &'a dyn Fn(u32) -> bool;
impl TrackGraph {
    pub fn new() -> Self;
    pub fn joint(&self, n: u32) -> Option<&Joint>;
    pub fn segment(&self, n: u32) -> Option<&Segment>;
    pub fn joint_numbers(&self) -> Vec<u32>;
    pub fn segment_numbers(&self) -> Vec<u32>;
    pub fn is_track_end(&self, joint: u32) -> bool;       // jointIsEndingTrack
    pub fn create_joint(&mut self, position: Point, tangent: Point, elevation: f64) -> Result<u32, Refusal>;
    pub fn connect_joints(&mut self, a: u32, b: u32, controls: &[Point], gauge: f64) -> Result<u32, Refusal>;
    pub fn split_segment(&mut self, segment: u32, t: f64, protected: Protected) -> Result<u32, Refusal>;
    pub fn remove_segment(&mut self, segment: u32, protected: Protected) -> Result<(), Refusal>;
    pub fn set_joint_elevation(&mut self, joint: u32, metres: f64, protected: Protected) -> Result<(), Refusal>;
    pub fn clear(&mut self);
    pub fn take_changes(&mut self) -> Vec<Change>;
    pub fn revision(&self, entity: Entity) -> Option<u64>;
}
pub enum Entity { Joint(u32), Segment(u32) }
```

`TrackGraph` also has three public fields: `new_segment_style: SegmentStyle`, `projection_buffer: f64` and `snap_distance: Option<f64>`. `revision` is unique for each creation and changes when a segment's height changes or a joint's height or connections change; numbers are reused but revisions never are.

- [ ] **Step 1: Write the failing tests** in `graph.rs`. Use a helper `line(&mut graph, a, b) -> u32` that makes both joints and a midpoint control.

    | Test | Asserts |
    | --- | --- |
    | `connects_and_files_directions` | (0,0) to (100,0): start `along == [1]`, end `against == [0]`, changes `[Added(0)]` |
    | `refuses_bad_connections` | unknown joint `UnknownJoint`; the same pair twice `AlreadyJoined`; joint to itself, and two joints 0.5 mm apart, `SameEnds`; three controls `BadControlPoints`; gauge 0 or a NaN `BadValue`; the graph is unchanged after each |
    | `connect_does_not_check_tangent_gauge_or_slope` | a 45° departure at gauge 1.435 from a 1.067 track to a joint 5 m higher returns `Ok` |
    | `splits_flat_track` | at 0.25: new joint at (25,0), gauge and style on both halves, the exact change is one `Split`, and the old number is gone |
    | `refuses_split` | `t` of 0, 1 and NaN `BadParameter`; sloped `SlopedSegment`; protected `ProtectedSegment` |
    | `removes_and_drops_bare_joints` | both joints are gone, changes `[Removed(0)]` |
    | `keeps_the_single_side_of_a_switch` | `SoleConnection` for the stem, `Ok` for a leg |
    | `changes_height_in_place` | the segment number is kept, one `ElevationChanged` per segment; 200.004 is accepted as 200; 201 is `OutOfRange`; the present height gives no changes |
    | `revision_survives_number_reuse` | remove then lay again on the same number: the revision differs |
    | `laying_over_long_track_is_quick` | two coincident 3 km segments: `connect_joints` returns in under 1 s in a release build, and the test is ignored in debug builds |

- [ ] **Step 2: Run** the core tests. Expected: compile failure.
- [ ] **Step 3: Implement**, porting `track.ts` and `_computeSplits`. Validate everything before the first mutation (D9). `connect_joints` excludes, as *segment* numbers, the numbers of the joints neighbouring both ends: this is the known oddity the spec keeps. `split_segment` excludes nothing and `set_joint_elevation` excludes the real segments at both joints, as TypeScript does.
- [ ] **Step 4: Run** the core tests, then `cargo test --release` for the timing test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(rust): track graph edits with a change list`.

### Task 4: Snapping and crossings

**Files:** Create `rust/core/src/snap.rs`; modify `lib.rs`.

**Interfaces — Produces:**

```rust
pub enum Hit {
    Joint { joint: u32, point: Point, tangent: Point, curvature: f64, track_end: bool },
    Curve(OnSegment),
    Edge(OnSegment),
}
pub struct OnSegment {
    pub segment: u32, pub t: f64, pub point: Point,
    pub tangent: Point, pub curvature: f64,
    pub elevation: f64, pub sloped: bool,
}
pub struct Crossing { pub other: u32, pub t: f64, pub other_t: f64 }
impl TrackGraph {
    pub fn project(&self, p: Point) -> Result<Option<Hit>, Refusal>; // BadValue if not finite
    pub fn crossings(&self, segment: u32) -> Vec<Crossing>;
}
```

- [ ] **Step 1: Write the failing tests:** `priority_is_joint_then_curve_then_edge`; `gauge_sets_the_reach` (on a 100 m line, (50, 0.5) is a curve hit, (50, 0.6) an edge hit whose point is (50, 1.067), (50, 5) nothing); `bed_width_widens_joint_and_edge_reach`; `finds_wide_beds_beyond_ten_metres` (D2: two 30 m beds, pointer 25 m off, is an edge hit); `snap_distance_replaces_the_reach` (D3: 20 m on a 3 km line, pointer 15 m off its middle is a curve hit; 15 m from its end is a joint hit); `reports_the_nearest_segments_height` (D10: overlapping segments at 0 m and 10 m, 0.2 m apart); `refuses_a_non_finite_pointer`; and all ten cases of `test/track-crossings.test.ts` with their values.
- [ ] **Step 2: Run.** Expected: compile failure.
- [ ] **Step 3: Implement** from `project`, `pointOnJoint`, `projectOnCurve`, `onTrackSegmentEdge` and `getCrossings`. The search half-width is the greater of 10 m, the snap distance, and the widest reach any segment in the graph can have. Ties go to the first in index order.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(rust): snapping and crossings`.

### Task 5: Save format

**Files:** Create `rust/core/src/save.rs`; modify `rust/core/Cargo.toml`, `lib.rs`, `.gitignore` (stop ignoring `rust/Cargo.lock`); commit `rust/Cargo.lock`.

**Interfaces — Produces:** `TrackGraph::to_json(&self) -> String`; `TrackGraph::load_json(&mut self, json: &str) -> Result<(), String>` (the message); `normalize_style(SegmentStyle) -> SegmentStyle`, used for `new_segment_style` too.

- [ ] **Step 1: Write the failing tests:** `round_trips` (parsed values equal; compare JSON values as numbers, since `100` and `100.0` are the same); `loads_the_banana_scene` from `test/fixtures/banana-scene-b26692b.json` after multiplying heights by 10, expecting the defaults `golden-scene.test.ts` lists; `keeps_styles` (each style field, with `lineStyle` normalised as `normalizeLineStyle` does); `continues_numbering_after_a_load` (numbers with gaps past 10); `refuses_bad_saves_and_keeps_the_graph` (every rejection in `test/serialization.test.ts`, with the TypeScript message and the graph's JSON unchanged); `loading_reports_replaced_only`; and for damaged saves `refuses_absurd_numbers` (a joint or segment number that is fractional or above 1,000,000 gives "… must be a whole number up to 1000000") and `survives_dangling_connections` (a connection to a missing joint loads, and splitting, removing, projecting and crossing on it return without a panic).
- [ ] **Step 2: Run.** Expected: compile failure.
- [ ] **Step 3: Implement.** Validate the parsed `serde_json::Value` in the order `validateSerializedTrackData` does, build a new graph, then swap it in. Settings (`new_segment_style`, `projection_buffer`, `snap_distance`) survive a load. Omit absent optional fields.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(rust): load and save the web's track format`.

### Task 6: Replay graph sessions

**Files:** Modify `rust/tests/record.ts`, `rust/core/tests/replay.rs`.

**Interfaces — Produces:** `graph-sessions.json`, an array of `{ name, tolerance, steps }`; a step is `{ op, args, result, events, state }`, where `op` is a core method name, `result` is `{ ok }` or `{ refused: true }`, `state` is `graph.serialize()`, and `events` lists `["remove", n]`, `["add", n]`, `["split", info]`, `["elevation", n]` from the curve manager plus the graph's split event. Task 8 adds laying operations to the same format.

- [ ] **Step 1: Record** scripted sessions, one per rule in the spec and per method in Task 3, plus sloped track laid across flat track (for `splits`), and 300 random sessions of 20 steps with seeds 1 to 300. The generator skips any step that would hit D5 to D10.
- [ ] **Step 2: Write the test** `graph_sessions_match_typescript`: after every step compare the outcome, the events (a `Split` expands to remove, add, add, split) and the whole state. Numbers, lists and their order exactly; floats to 1e-6. A failure prints the session name, step index and the first differing path.
- [ ] **Step 3: Also record** `round-trip.json`: for each scripted session, TypeScript's own JSON; Rust loads and saves it to equal values. In the other direction, the ignored test `write_saves` writes Rust saves to `rust/core/tests/records/from-rust/`, and `bun rust/tests/check-saves.ts` (create it) validates and reloads each in TypeScript and expects equal output.
- [ ] **Step 4: Run** generate, `cargo test -p track-layout-core`, `cargo test -p track-layout-core write_saves -- --ignored`, then `bun rust/tests/check-saves.ts`. Expected: all pass, the last printing how many saves it checked. Fix the core, not the recording, for any mismatch; if TypeScript itself is at fault, stop and ask the owner about a new deliberate difference.
- [ ] **Step 5: Commit** `test(rust): replay TypeScript graph sessions`.

### Task 7: Previews and the laying session

**Files:** Create `rust/core/src/preview.rs`, `rust/core/src/laying.rs`; modify `lib.rs`.

**Interfaces — Consumes:** `TrackGraph`, `Hit`. **Produces:**

```rust
pub enum End {                                    // NewJointType
    Free { point: Point, elevation: f64 },
    BesideTrack { on: OnSegment, elevation: f64 },
    TrackEnd { joint: u32, .. }, BranchJoint { joint: u32, .. },
    BranchCurve(OnSegment),
}
pub struct Preview {
    pub controls: Vec<Point>, pub reversed: bool, // previewStartAndEndSwitched
    pub from: f64, pub to: f64,                   // heights at controls' first and last
    pub gradient: Option<f64>,                    // percent, laid start to end
}
pub struct Laid { pub segment: u32, pub start_joint: u32, pub end_joint: u32, pub end_point: Point }
impl LayingSession {
    pub fn new() -> Self;                         // tension 1.0, gauge 1.067, step 1.0
    pub fn hover_start(&mut self, graph: &TrackGraph, p: Point) -> Result<(), Refusal>;
    pub fn hover_end(&mut self, graph: &TrackGraph, p: Point) -> Result<(), Refusal>;
    pub fn start(&self) -> Option<&End>;
    pub fn end(&self) -> Option<&End>;
    pub fn preview(&self) -> Option<&Preview>;
    pub fn commit(&mut self, graph: &mut TrackGraph, protected: Protected) -> Result<Laid, Refusal>;
    pub fn cancel(&mut self);
    pub fn set_tension(&mut self, v: f64) -> Result<(), Refusal>;
    pub fn set_straight_line(&mut self, on: bool);
    pub fn flip_start_tangent(&mut self);
    pub fn flip_end_tangent(&mut self);
    pub fn set_gauge(&mut self, v: f64) -> Result<(), Refusal>;
    pub fn set_elevation(&mut self, metres: f64) -> Result<(), Refusal>;
    pub fn set_elevation_step(&mut self, metres: f64) -> Result<(), Refusal>;
    pub fn raise(&mut self);
    pub fn lower(&mut self);
}
```

Each setter has a getter of the bare name (`tension()`, `straight_line()`, `gauge()`, `elevation()`, `elevation_step()`).

- [ ] **Step 1: Write the failing tests.** Port every case of `test/preview-curve-calculator.test.ts`, and of `test/curve-engine.test.ts` from "CurveCreationEngine start-joint snapping" on, leaving out its deletion, events, `insertJointIntoTrackSegment` and console output groups and the two mocked `graphRefused` cases. Add:

    | Test | Asserts |
    | --- | --- |
    | `existing_joint_keeps_its_height` (D7) | joint at 5 m, tool at 0: extending previews 5 to 0; a branch from a 5 m segment to a 5 m joint is laid; a branch from a 5 m joint to a free end at 0 is `SlopedBranch` |
    | `refuses_the_same_ends` (D8) | start and end on one joint, and two free ends 0.5 mm apart: `SameEnds`, graph unchanged |
    | `refuses_a_stale_hover` (D9) | the end segment is removed after the hover, and again with its number reused: `StaleHover`, the start segment is not split |
    | `a_second_commit_lays_nothing` | `Incomplete`, one segment in all |
    | `ignores_a_non_finite_pointer` | `BadValue`; `start()`, `end()` and `preview()` as before |
    | `joins_two_crossing_tracks_with_a_curve` | middle to middle of two crossing 200 m lines: both split, 5 segments, changes `Split, Split, Added` |

- [ ] **Step 2: Run.** Expected: compile failure.
- [ ] **Step 3: Implement.** `preview.rs` ports `PreviewCurveCalculator`, including how it un-flips tangents. `commit` checks in this order: `Incomplete`, `StaleHover` (compare `revision` from the hover), `SameEnds` (one joint, or ends within 1 mm), then TypeScript's order. It clears both hovers whether it lays or refuses. `raise` and `lower` move `elevation` by `stepHeight`, do nothing while the start is a `BranchCurve` or `BranchJoint`, and also move the hovered end (or the start when there is no end) if it is `Free` or `BesideTrack`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(rust): laying previews and refusals`.

### Task 8: Replay laying sessions

**Files:** Modify `rust/tests/record.ts`, `rust/core/tests/replay.rs`.

- [ ] **Step 1: Record** `laying-sessions.json` in Task 6's format with operations `hover_start`, `hover_end` (result includes the end's type, and the preview's controls, `reversed`, heights and gradient), `commit` (result includes the refusal name), `set_tension`, `set_straight_line`, `flip_start_tangent`, `flip_end_tangent`, `set_gauge`, `set_elevation`. Two sets: scripted, covering every start and end pair in the table in `new-joint.ts` and every refusal TypeScript can give, on track up to 100 m with `tolerance: 0.1`; and 300 random sessions of 15 steps, all at height 0, recorded with `BCurve.prototype.getProjection` replaced by the refined search from Task 1, with `tolerance: 0.002`. Restore the method afterwards.
- [ ] **Step 2: Write the test** `laying_sessions_match_typescript`: names and structure exactly, coordinates within the session's tolerance, `t` within the tolerance divided by the segment's length.
- [ ] **Step 3: Run** generate and the core tests. Expected: PASS after fixing the core as in Task 6, step 4.
- [ ] **Step 4: Commit** `test(rust): replay TypeScript laying sessions`.

### Task 9: `TrackGraphRust` in Godot

**Files:** Create `rust/godot/src/graph.rs`, `rust/godot/src/convert.rs`, `rust/godot-demo/graph_smoke.gd`; modify `rust/godot/src/lib.rs`, `rust/godot-demo/smoke.gd`, `rust/release/package_release.py`, `rust/release/test_package_release.py`.

**Interfaces — Produces** (GDScript view):

```gdscript
create_joint(x: float, y: float, tangent_x: float, tangent_y: float, elevation: float) -> Dictionary # {ok, joint}
connect_joints(a: int, b: int, controls: PackedFloat64Array, gauge: float) -> Dictionary             # {ok, segment}
split_segment(segment: int, t: float) -> Dictionary    # {ok, joint, first, second}
remove_segment(segment: int) -> Dictionary             # {ok}
set_joint_elevation(joint: int, metres: float) -> Dictionary
set_segment_protected(segment: int, protected: bool) -> void
clear() -> void
joint_numbers() -> PackedInt64Array
segment_numbers() -> PackedInt64Array
get_joint(joint: int) -> Dictionary      # {} if unknown; x, y, tangent_x, tangent_y, elevation, connections {joint: segment}, along, against
get_segment(segment: int) -> Dictionary  # {} if unknown; controls, start, end, from, to, gauge, splits, style
project(x: float, y: float) -> Dictionary # {hit: ""} or hit "joint" / "curve" / "edge" with the Hit fields
crossings(segment: int) -> Array[Dictionary] # {other, t, other_t}
save_json() -> String
load_json(json: String) -> Dictionary    # {ok} or {ok: false, reason: "badSave", message}
var snap_distance: float                 # 0 = unset
var projection_buffer: float
var new_segment_style: Dictionary        # keys as in the save format
signal segment_added(segment: int)
signal segment_removed(segment: int)
signal segment_split(old: int, first: int, second: int, joint: int, t: float)
signal segment_elevation_changed(segment: int)
signal graph_replaced()
```

For Task 10, Rust side: `TrackGraphRust { pub(crate) graph: TrackGraph, .. }`, `pub(crate) fn is_protected(&self, n: u32) -> bool`, and `pub(crate) fn publish(this: Gd<Self>)`, which queues `take_changes()` and delivers. A protected mark is dropped when its segment goes or the graph is replaced.

- [ ] **Step 1: Write the failing scenario** `graph_smoke.gd`, a script with `static func run() -> Array[String]` returning failures; `smoke.gd` calls it and fails on any. Check: each method above once; a refusal is `{ok: false, reason: "alreadyJoined"}` and prints no `ERROR:`; a split emits only `segment_split`; a handler on `segment_split` that removes the first half sees `segment_removed` after every handler has had `segment_split`; a handler that calls `clear()` on the first signal of a multi-segment `set_joint_elevation` leaves the remaining signals delivered in order with `graph_replaced` last; a save loaded into a second graph saves to an equal parsed value. `package_release.py` stages `graph_smoke.gd` beside `smoke.gd`; extend its unit test to say so.
- [ ] **Step 2: Build and run** as in `rust/README.md` "For the Godot verification project on Linux", with Godot 4.3. Expected: FAIL, `TrackGraphRust` not registered.
- [ ] **Step 3: Implement.** Edits are `#[func(gd_self)]`: hold the mutable borrow only for the core call, then call `publish`. `publish` appends to a queue; if a delivery is already running it returns, otherwise it pops and emits one at a time with no borrow held. Negative or oversized numbers are `unknownJoint` or `unknownSegment`. `badValue`, `badControlPoints` and `badParameter` also log a Godot error; test those only in Rust, since the smoke run rejects any `ERROR:` line.
- [ ] **Step 4: Build and run again.** Expected: a `TRACK_RESULT` line and exit code 0. Run `python -m unittest discover -s rust/release -p 'test_*.py'`: PASS.
- [ ] **Step 5: Commit** `feat(godot): TrackGraphRust`.

### Task 10: `TrackLayingRust` and the runway scenario

**Files:** Create `rust/godot/src/laying.rs`; modify `rust/godot/src/lib.rs`, `rust/godot-demo/graph_smoke.gd`.

**Interfaces — Consumes:** Task 7's `LayingSession`, Task 9's `publish`. **Produces:**

```gdscript
static func for_graph(graph: TrackGraphRust) -> TrackLayingRust
hover_start(x: float, y: float) -> Dictionary  # {ok, end: {type, x, y, elevation, joint?, segment?, t?}}
hover_end(x: float, y: float) -> Dictionary
get_preview() -> Dictionary  # {} if none; controls, reversed, from, to, gradient (null if too short), start, end
commit() -> Dictionary       # {ok, segment, start_joint, end_joint, x, y}
cancel() -> void
flip_start_tangent() -> void
flip_end_tangent() -> void
raise() -> void
lower() -> void
var tension: float; var straight_line: bool; var gauge: float; var elevation: float; var elevation_step: float
```

`type` is one of `free`, `besideTrack`, `trackEnd`, `branchJoint`, `branchCurve`. A `TrackLayingRust.new()` with no graph refuses every call with `noGraph`. An invalid property value is ignored with a Godot error.

- [ ] **Step 1: Write the failing scenario** in `graph_smoke.gd`, with `snap_distance = 20`: lay a runway (0,0) to (3000,0); hover (1500.4, 12) and get `branchCurve` at x 1500.4 within 0.01; lay a taxiway from there to (1700,-300) and extend it; lay a second taxiway across the extension; join the two with a connecting curve, middle to middle; expect `crossings` to list the crossing and `sample_centerline` to accept every segment's `controls`. Then a double `commit` gives `incomplete`, a start and end on one joint gives `sameEnds`, and after `clear()` between hover and commit `staleHover`. Save, load into a new graph, and compare numbers and parsed JSON.
- [ ] **Step 2: Build and run.** Expected: FAIL, `TrackLayingRust` not registered.
- [ ] **Step 3: Implement.** Hold a `Gd<TrackGraphRust>`; end every borrow of both objects before calling `publish`.
- [ ] **Step 4: Build and run.** Expected: `TRACK_RESULT`, exit 0, no `ERROR:`.
- [ ] **Step 5: Commit** `feat(godot): TrackLayingRust`.

### Task 11: Version, CI and documentation

**Files:** Modify `rust/core/Cargo.toml`, `rust/godot/Cargo.toml`, `rust/wasm/Cargo.toml`, `rust/Cargo.lock`, `rust/README.md`, `rust/release/README.md`, `.github/workflows/rust-poc.yml`, `.github/workflows/godot-release.yml`.

- [ ] **Step 1: Set all three crates to 0.3.0.** `python rust/release/package_release.py version` prints `0.3.0`.
- [ ] **Step 2: Workflows.** Pass `--locked` to every cargo test and build. Add `rust/Cargo.lock`, `rust/godot-demo/graph_smoke.gd` and `rust/tests/**` to the release workflow's pull request paths. In `rust-poc.yml`, after the core tests, add `cargo +stable test --release` for the timing test, then `write_saves` and `check-saves.ts`.
- [ ] **Step 3: Documentation.** In `rust/README.md`: both classes' methods, signals and refusal names; that `connect_joints` doesn't check tangents, gauges or slopes; one nominal gauge for airfields, with pavement width kept by the app and moved on `segment_split`; and a GDScript example that lays, branches and saves, copied from code that `graph_smoke.gd` runs. Replace the sentences saying snapping and graphs are not ported. In `rust/release/README.md`: the 0.3.0 file name and that dependencies are now locked.
- [ ] **Step 4: Run everything:** `bun run format:check`, `bun run typecheck`, `bun test`, generate, the core tests in debug and release, both save directions, the WASM build and `node rust/tests/node-run.mjs`, the Godot smoke run, the release unit tests. All pass. `git diff --stat d84b23e -- src test` prints nothing.
- [ ] **Step 5: Commit** `chore(rust): Godot addon 0.3.0`, and push the branch. Windows and macOS are only proven by the release workflow, which runs on a pull request; opening one is the owner's call.
