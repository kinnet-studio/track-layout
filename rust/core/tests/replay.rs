//! Replays what the TypeScript code did, as recorded by rust/tests/record.ts.
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use track_layout_core::{
    Bounds, Change, Curve, End, Hit, LayingSession, LineStyle, OnSegment, Point, SegmentStyle,
    SpatialIndex, Store, TrackGraph,
};

#[derive(Deserialize)]
struct Curves {
    curves: Vec<CurveRecord>,
    pairs: Vec<PairRecord>,
}

/// `split`, `bounds` and `curvature` are null where TypeScript throws.
#[derive(Deserialize)]
struct CurveRecord {
    points: Vec<Point>,
    at: [Point; 3],
    derivative: [Point; 3],
    length: f64,
    split: Option<[Vec<Point>; 2]>,
    bounds: Option<[Point; 2]>,
    // A null entry is NaN, which JSON can't hold.
    curvature: Option<[Option<f64>; 3]>,
}

#[derive(Deserialize)]
struct PairRecord {
    a: Vec<Point>,
    b: Vec<Point>,
    hits: Vec<(f64, f64)>,
}

#[derive(Deserialize)]
struct Storage {
    stores: Vec<Vec<StoreStep>>,
    indexes: Vec<Vec<IndexStep>>,
}

/// `listing` is every (number, value) in order, after the step.
#[derive(Deserialize)]
struct StoreStep {
    op: String,
    n: u32,
    ok: bool,
    listing: Vec<(u32, usize)>,
}

/// `found` and `all` are searches made after the step.
#[derive(Deserialize)]
struct IndexStep {
    op: String,
    item: u32,
    bounds: [f64; 4],
    ok: bool,
    area: [f64; 4],
    found: Vec<u32>,
    all: Vec<u32>,
}

fn rectangle([min_x, min_y, max_x, max_y]: [f64; 4]) -> Bounds {
    Bounds {
        min: [min_x, min_y],
        max: [max_x, max_y],
    }
}

fn load<T: DeserializeOwned>(name: &str) -> T {
    let path = format!("{}/tests/records/{name}", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{path}: {e}; run `bun rust/tests/generate.ts` first"));
    serde_json::from_str(&text).unwrap()
}

#[track_caller]
fn close(actual: f64, expected: f64, what: &str) {
    let tolerance = f64::max(1e-8, 1e-12 * expected.abs());
    assert!(
        (actual - expected).abs() <= tolerance,
        "{what}: {actual} != {expected}"
    );
}

#[track_caller]
fn close_points(actual: &[Point], expected: &[Point], what: &str) {
    assert_eq!(actual.len(), expected.len(), "{what}: count");
    for (a, e) in actual.iter().zip(expected) {
        close(a[0], e[0], what);
        close(a[1], e[1], what);
    }
}

#[test]
fn curves_match_typescript() {
    let records: Curves = load("curves.json");
    assert_eq!((records.curves.len(), records.pairs.len()), (60, 60));

    for (i, record) in records.curves.iter().enumerate() {
        let curve = Curve::new(&record.points).unwrap();
        close(curve.length(), record.length, &format!("curve {i} length"));
        for (k, t) in [0.0, 0.37, 1.0].into_iter().enumerate() {
            let what = format!("curve {i} at t={t}");
            close_points(&[curve.at(t)], &[record.at[k]], &what);
            close_points(&[curve.derivative(t)], &[record.derivative[k]], &what);
            if let Some(curvature) = record.curvature {
                match curvature[k] {
                    Some(expected) => close(curve.curvature(t), expected, &what),
                    None => assert!(curve.curvature(t).is_nan(), "{what}: not NaN"),
                }
            }
        }
        if let Some([first, second]) = &record.split {
            let (a, b) = curve.split(0.3);
            close_points(a.points(), first, &format!("curve {i} first half"));
            close_points(b.points(), second, &format!("curve {i} second half"));
        }
        if let Some(expected) = record.bounds {
            let bounds = curve.bounds();
            close_points(
                &[bounds.min, bounds.max],
                &expected,
                &format!("curve {i} bounds"),
            );
        }
    }

    for (i, pair) in records.pairs.iter().enumerate() {
        let a = Curve::new(&pair.a).unwrap();
        let b = Curve::new(&pair.b).unwrap();
        let hits = a.intersections(&b);
        assert_eq!(
            hits.len(),
            pair.hits.len(),
            "pair {i}: {hits:?} != {:?}",
            pair.hits
        );
        for (hit, expected) in hits.iter().zip(&pair.hits) {
            assert!(
                (hit.0 - expected.0).abs() <= 1e-9 && (hit.1 - expected.1).abs() <= 1e-9,
                "pair {i}: {hit:?} != {expected:?}"
            );
        }
    }
}

#[test]
fn storage_matches_typescript() {
    let records: Storage = load("storage.json");
    assert_eq!((records.stores.len(), records.indexes.len()), (20, 20));

    for (i, script) in records.stores.iter().enumerate() {
        assert_eq!(script.len(), 200);
        let mut store = Store::new(10);
        for (step, record) in script.iter().enumerate() {
            let what = format!("store {i} step {step}");
            match record.op.as_str() {
                "insert" => assert_eq!(store.insert(step), record.n, "{what}"),
                "insertAt" => {
                    let inserted = store.insert_with_number(record.n, step);
                    assert_eq!(inserted.is_ok(), record.ok, "{what}");
                }
                "remove" => assert_eq!(store.remove(record.n).is_some(), record.ok, "{what}"),
                op => panic!("{what}: unknown operation {op}"),
            }
            let listing: Vec<(u32, usize)> = store
                .numbers()
                .into_iter()
                .map(|n| (n, *store.get(n).unwrap()))
                .collect();
            assert_eq!(listing, record.listing, "{what}");
        }
    }

    for (i, script) in records.indexes.iter().enumerate() {
        assert_eq!(script.len(), 200);
        let mut index = SpatialIndex::new();
        for (step, record) in script.iter().enumerate() {
            let what = format!("index {i} step {step}");
            let bounds = rectangle(record.bounds);
            match record.op.as_str() {
                "insert" => index.insert(bounds, record.item),
                "remove" => assert_eq!(index.remove(bounds, record.item), record.ok, "{what}"),
                op => panic!("{what}: unknown operation {op}"),
            }
            assert_eq!(index.search(rectangle(record.area)), record.found, "{what}");
            let everything = rectangle([-1e9, -1e9, 1e9, 1e9]);
            assert_eq!(index.search(everything), record.all, "{what}");
        }
    }
}

/// Snapping to a curve allows for TypeScript's sampling error (D1).
const SNAP_TOLERANCE: f64 = 0.1;

#[derive(Deserialize)]
struct Session {
    name: String,
    tolerance: f64,
    steps: Vec<Step>,
}

/// `result`, `events` and `state` are what TypeScript gave.
#[derive(Deserialize)]
struct Step {
    /// Tolerances the recorder worked out for single values, by path: how far
    /// TypeScript's sampled projection can put `t`, a tangent or a curvature.
    #[serde(default)]
    slack: HashMap<String, f64>,
    op: String,
    args: Vec<Value>,
    result: Value,
    events: Vec<Value>,
    state: Value,
}

#[derive(Deserialize)]
struct Save {
    name: String,
    json: String,
}

fn number(value: &Value) -> u32 {
    value.as_u64().expect("a whole number") as u32
}

fn float(value: &Value) -> f64 {
    value.as_f64().expect("a number")
}

fn point(value: &Value) -> Point {
    [float(&value[0]), float(&value[1])]
}

fn style(value: &Value) -> SegmentStyle {
    let text = |v: &Value| v.as_str().map(str::to_string);
    let line = &value["lineStyle"];
    SegmentStyle {
        track_style: text(&value["trackStyle"]).unwrap(),
        electrified: value["electrified"].as_bool().unwrap(),
        catenary_side: value["catenarySide"].as_i64().map(|side| side as i8),
        bed: value["bed"].as_bool().unwrap(),
        bed_width: value["bedWidth"].as_f64(),
        line_style: line.is_object().then(|| LineStyle {
            preset: text(&line["preset"]),
            pattern: text(&line["pattern"]),
            color: line["color"].as_u64().map(|color| color as u32),
            width: line["width"].as_f64(),
        }),
    }
}

fn hit(hit: Hit) -> Value {
    let (kind, on) = match hit {
        Hit::Joint {
            joint,
            point,
            tangent,
            curvature,
            track_end,
        } => {
            return json!({
                "type": "joint",
                "number": joint,
                "point": point,
                "tangent": tangent,
                "curvature": curvature,
                "trackEnd": track_end,
            })
        }
        Hit::Curve(on) => ("curve", on),
        Hit::Edge(on) => ("edge", on),
    };
    json!({
        "type": kind,
        "number": on.segment,
        "point": on.point,
        "elevation": on.elevation,
        "sloped": on.sloped,
        "t": on.t,
        "tangent": on.tangent,
        "curvature": on.curvature,
    })
}

fn hovered(end: &End) -> Value {
    let on_segment = |kind: &str, on: OnSegment, elevation: f64| {
        json!({
            "type": kind,
            "point": on.point,
            "elevation": elevation,
            "segment": on.segment,
            "t": on.t,
            "tangent": on.tangent,
            "curvature": on.curvature,
            "sloped": on.sloped,
        })
    };
    let at_joint = |kind: &str, joint: u32, tangent: Point, curvature: f64| {
        json!({
            "type": kind,
            "point": end.point(),
            "elevation": end.elevation(),
            "joint": joint,
            "tangent": tangent,
            "curvature": curvature,
        })
    };
    match *end {
        End::Free { point, elevation } => {
            json!({ "type": "new", "point": point, "elevation": elevation })
        }
        End::BesideTrack { on, elevation } => on_segment("contrained", on, elevation),
        End::BranchCurve(on) => on_segment("branchCurve", on, on.elevation),
        End::TrackEnd {
            joint,
            tangent,
            curvature,
            ..
        } => at_joint("extendingTrack", joint, tangent, curvature),
        End::BranchJoint {
            joint,
            tangent,
            curvature,
            ..
        } => at_joint("branchJoint", joint, tangent, curvature),
    }
}

/// What the drawing tool holds.
fn held(laying: &LayingSession) -> Value {
    let preview = laying.preview().map(|preview| {
        json!({
            "controls": preview.controls,
            "reversed": preview.reversed,
            "from": preview.from,
            "to": preview.to,
            "gradient": preview.gradient,
        })
    });
    json!({
        "start": laying.start().map(hovered),
        "end": laying.end().map(hovered),
        "preview": preview,
        "tension": laying.tension(),
        "straightLine": laying.straight_line(),
        "gauge": laying.gauge(),
        "elevation": laying.elevation(),
        "elevationStep": laying.elevation_step(),
    })
}

/// Makes one recorded call on the core and gives its result.
fn apply(
    graph: &mut TrackGraph,
    laying: &mut LayingSession,
    protected: &mut HashSet<u32>,
    step: &Step,
) -> Value {
    let args = &step.args;
    let is_protected = |n| protected.contains(&n);
    let result = match step.op.as_str() {
        "create_joint" => graph
            .create_joint(point(&args[0]), point(&args[1]), float(&args[2]))
            .map(|n| json!(n)),
        "connect_joints" => {
            let controls: Vec<Point> = args[2].as_array().unwrap().iter().map(point).collect();
            let (a, b) = (number(&args[0]), number(&args[1]));
            graph
                .connect_joints(a, b, &controls, float(&args[3]))
                .map(|n| json!(n))
        }
        "split_segment" => graph
            .split_segment(number(&args[0]), float(&args[1]), &is_protected)
            .map(|n| json!(n)),
        "remove_segment" => graph
            .remove_segment(number(&args[0]), &is_protected)
            .map(|()| Value::Null),
        "set_joint_elevation" => graph
            .set_joint_elevation(number(&args[0]), float(&args[1]), &is_protected)
            .map(|()| Value::Null),
        "set_segment_protected" => {
            let n = number(&args[0]);
            if args[1].as_bool().unwrap() {
                protected.insert(n);
            } else {
                protected.remove(&n);
            }
            Ok(Value::Null)
        }
        "set_new_segment_style" => {
            graph.new_segment_style = style(&args[0]);
            Ok(Value::Null)
        }
        "set_projection_buffer" => {
            graph.projection_buffer = float(&args[0]);
            Ok(Value::Null)
        }
        "clear" => {
            graph.clear();
            Ok(Value::Null)
        }
        "load_json" => {
            graph.load_json(&args[0].to_string()).unwrap();
            Ok(Value::Null)
        }
        "project" => graph
            .project(point(&args[0]))
            .map(|found| found.map_or(Value::Null, hit)),
        "crossings" => Ok(graph
            .crossings(number(&args[0]))
            .iter()
            .map(|c| json!([c.other, c.t, c.other_t]))
            .collect()),
        "hover_start" => laying
            .hover_start(graph, point(&args[0]))
            .map(|()| held(laying)),
        "hover_end" => laying
            .hover_end(graph, point(&args[0]))
            .map(|()| held(laying)),
        "commit" => laying.commit(graph, &is_protected).map(|laid| {
            json!({
                "segment": laid.segment,
                "startJoint": laid.start_joint,
                "endJoint": laid.end_joint,
                "endPoint": laid.end_point,
            })
        }),
        "cancel" => {
            laying.cancel();
            Ok(held(laying))
        }
        "set_tension" => laying.set_tension(float(&args[0])).map(|()| held(laying)),
        "set_straight_line" => {
            laying.set_straight_line(args[0].as_bool().unwrap());
            Ok(held(laying))
        }
        "flip_start_tangent" => {
            laying.flip_start_tangent();
            Ok(held(laying))
        }
        "flip_end_tangent" => {
            laying.flip_end_tangent();
            Ok(held(laying))
        }
        "set_gauge" => laying.set_gauge(float(&args[0])).map(|()| held(laying)),
        "set_elevation" => laying.set_elevation(float(&args[0])).map(|()| held(laying)),
        "set_elevation_step" => laying
            .set_elevation_step(float(&args[0]))
            .map(|()| held(laying)),
        "raise" => {
            laying.raise();
            Ok(held(laying))
        }
        "lower" => {
            laying.lower();
            Ok(held(laying))
        }
        op => panic!("unknown operation {op}"),
    };
    match result {
        Ok(value) => json!({ "ok": value }),
        Err(refusal) => {
            // TypeScript names only some of its refusals.
            let mut refused = json!({ "refused": true });
            if step.result.get("reason").is_some() {
                refused["reason"] = json!(refusal.name());
            }
            refused
        }
    }
}

/// The changes as TypeScript's observers report them.
fn events(changes: Vec<Change>) -> Vec<Value> {
    let events = |change| match change {
        Change::Added(n) => vec![json!(["add", n])],
        Change::Removed(n) => vec![json!(["remove", n])],
        Change::ElevationChanged(n) => vec![json!(["elevation", n])],
        Change::Replaced => vec![json!(["replaced"])],
        Change::Split {
            old,
            t,
            first,
            second,
            joint,
        } => vec![
            json!(["remove", old]),
            json!(["add", first]),
            json!(["add", second]),
            json!(["split", {
                "oldSegmentNumber": old,
                "splitT": t,
                "firstNewSegment": first,
                "secondNewSegment": second,
                "newJointNumber": joint,
            }]),
        ],
    };
    changes.into_iter().flat_map(events).collect()
}

/// The first place the two differ. Numbers may differ by what `tolerance`
/// gives for their path, everything else not at all.
fn difference(
    actual: &Value,
    expected: &Value,
    path: &str,
    tolerance: &dyn Fn(&str) -> f64,
) -> Option<String> {
    let differs = || Some(format!("{path}: {actual} != TypeScript's {expected}"));
    match (actual, expected) {
        (Value::Number(a), Value::Number(e)) => {
            let gap = (a.as_f64().unwrap() - e.as_f64().unwrap()).abs();
            (gap > tolerance(path)).then(differs).flatten()
        }
        (Value::Array(a), Value::Array(e)) if a.len() == e.len() => a
            .iter()
            .zip(e)
            .enumerate()
            .find_map(|(i, (a, e))| difference(a, e, &format!("{path}[{i}]"), tolerance)),
        (Value::Object(a), Value::Object(e)) if a.keys().eq(e.keys()) => a
            .iter()
            .find_map(|(k, a)| difference(a, &e[k], &format!("{path}.{k}"), tolerance)),
        _ if actual == expected => None,
        _ => differs(),
    }
}

/// What heights, settings and everything else but coordinates agree to.
const EXACT: f64 = 1e-6;

/// Whether a session's own tolerance applies: a looser one must not hide an
/// error of a centimetre in a height.
fn is_coordinate(path: &str) -> bool {
    [
        ".point",
        ".endPoint",
        ".controls",
        ".position",
        ".controlPoints",
    ]
    .iter()
    .any(|name| path.contains(name))
}

/// Runs a session on the core, comparing each step, and gives the graph.
fn replay(session: &Session) -> TrackGraph {
    let mut graph = TrackGraph::new();
    let mut laying = LayingSession::new();
    let mut protected = HashSet::new();
    for (i, step) in session.steps.iter().enumerate() {
        let result = apply(&mut graph, &mut laying, &mut protected, step);
        let state: Value = serde_json::from_str(&graph.to_json()).unwrap();
        let tolerance = |path: &str| {
            let snapped = step.op == "project"
                && step.result["ok"]["type"] != "joint"
                && (path.contains(".point") || path.ends_with(".elevation"));
            if let Some(&slack) = step.slack.get(path) {
                slack
            } else if snapped {
                SNAP_TOLERANCE
            } else if is_coordinate(path) {
                session.tolerance
            } else {
                session.tolerance.min(EXACT)
            }
        };
        let found = difference(&result, &step.result, "result", &tolerance)
            .or_else(|| {
                let events = Value::Array(events(graph.take_changes()));
                let expected = Value::Array(step.events.clone());
                difference(&events, &expected, "events", &tolerance)
            })
            .or_else(|| difference(&state, &step.state, "state", &tolerance));
        if let Some(found) = found {
            let args: String = json!(step.args).to_string().chars().take(200).collect();
            panic!(
                "session \"{}\", step {i} ({} {args}): {found}",
                session.name, step.op
            );
        }
    }
    graph
}

#[test]
fn graph_sessions_match_typescript() {
    let sessions: Vec<Session> = load("graph-sessions.json");
    assert!(sessions.len() > 300);
    for session in &sessions {
        replay(session);
    }
}

#[test]
fn laying_sessions_match_typescript() {
    let sessions: Vec<Session> = load("laying-sessions.json");
    assert!(sessions.len() > 700);
    for session in &sessions {
        replay(session);
    }
}

#[test]
fn typescript_saves_round_trip() {
    let saves: Vec<Save> = load("round-trip.json");
    assert!(!saves.is_empty());
    for save in saves {
        let mut graph = TrackGraph::new();
        graph.load_json(&save.json).unwrap();
        let written: Value = serde_json::from_str(&graph.to_json()).unwrap();
        let expected: Value = serde_json::from_str(&save.json).unwrap();
        if let Some(found) = difference(&written, &expected, "save", &|_| 0.0) {
            panic!("session \"{}\": {found}", save.name);
        }
    }
}

/// For `bun rust/tests/check-saves.ts`, which opens them in TypeScript.
#[test]
#[ignore = "writes files for check-saves.ts"]
fn write_saves() {
    let sessions: Vec<Session> = load("graph-sessions.json");
    let folder = format!("{}/tests/records/from-rust", env!("CARGO_MANIFEST_DIR"));
    // Saves left from an earlier run would be checked as if they were new.
    let _ = std::fs::remove_dir_all(&folder);
    std::fs::create_dir_all(&folder).unwrap();
    for session in &sessions {
        let name = session.name.replace(|c: char| !c.is_alphanumeric(), "-");
        let save = replay(session).to_json();
        std::fs::write(format!("{folder}/{name}.json"), save).unwrap();
    }
}
