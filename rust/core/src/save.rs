//! The web's save format: `TrackGraph.serialize()` of src/tracks/track.ts,
//! checked as `validateSerializedTrackData` checks it and read as
//! `loadFromSerializedData` reads it. Saves come from players, so anything that
//! could make the core panic or stall is refused here.
use crate::graph::round_hundredths;
use crate::{
    Curve, Joint, LineStyle, Point, Segment, SegmentStyle, TrackGraph, MAX_COORD, MAX_NUMBER,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const LINE_PRESETS: [&str; 4] = ["tunnel", "bridge", "planned", "disused"];
const LINE_PATTERNS: [&str; 4] = ["solid", "dashed", "dotted", "dash-dot"];
const MAX_COLOR: u32 = 0xff_ffff;
const DEFAULT_BED_WIDTH: f64 = 3.0;

#[derive(Serialize)]
struct SavedTrack<'a> {
    joints: Vec<SavedJoint<'a>>,
    segments: Vec<SavedSegment<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedJoint<'a> {
    joint_number: u32,
    position: SavedPoint,
    connections: &'a [(u32, u32)],
    tangent: SavedPoint,
    direction: SavedDirection<'a>,
    elevation: f64,
}

#[derive(Serialize)]
struct SavedPoint {
    x: f64,
    y: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedDirection<'a> {
    tangent: &'a [u32],
    reverse_tangent: &'a [u32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedSegment<'a> {
    segment_number: u32,
    control_points: Vec<SavedPoint>,
    t0_joint: u32,
    t1_joint: u32,
    elevation: SavedElevation,
    gauge: f64,
    splits: &'a [f64],
    track_style: &'a str,
    electrified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    catenary_side: Option<i8>,
    bed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    bed_width: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    line_style: Option<SavedLineStyle<'a>>,
}

#[derive(Serialize)]
struct SavedElevation {
    from: f64,
    to: f64,
}

#[derive(Serialize)]
struct SavedLineStyle<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    preset: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pattern: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<f64>,
}

impl From<Point> for SavedPoint {
    fn from([x, y]: Point) -> SavedPoint {
        SavedPoint { x, y }
    }
}

impl TrackGraph {
    /// The graph in the web's save format.
    pub fn to_json(&self) -> String {
        let joints = self.joint_numbers().into_iter().filter_map(|n| {
            let joint = self.joint(n)?;
            Some(SavedJoint {
                joint_number: n,
                position: joint.position.into(),
                connections: &joint.connections,
                tangent: joint.tangent.into(),
                direction: SavedDirection {
                    tangent: &joint.along,
                    reverse_tangent: &joint.against,
                },
                elevation: joint.elevation,
            })
        });
        let segments = self.segment_numbers().into_iter().filter_map(|n| {
            let segment = self.segment(n)?;
            let style = &segment.style;
            Some(SavedSegment {
                segment_number: n,
                control_points: segment.curve.points().iter().map(|&p| p.into()).collect(),
                t0_joint: segment.start,
                t1_joint: segment.end,
                elevation: SavedElevation {
                    from: segment.from,
                    to: segment.to,
                },
                gauge: segment.gauge,
                splits: &segment.splits,
                track_style: &style.track_style,
                electrified: style.electrified,
                catenary_side: style.catenary_side,
                bed: style.bed,
                bed_width: style.bed_width,
                line_style: style.line_style.as_ref().map(|line| SavedLineStyle {
                    preset: line.preset.as_deref(),
                    pattern: line.pattern.as_deref(),
                    color: line.color,
                    width: line.width,
                }),
            })
        });
        let track = SavedTrack {
            joints: joints.collect(),
            segments: segments.collect(),
        };
        serde_json::to_string(&track).expect("numbers, strings and lists always serialize")
    }

    /// Replaces the graph with a saved one, keeping the settings. A bad save
    /// changes nothing and gives the message to show.
    pub fn load_json(&mut self, json: &str) -> Result<(), String> {
        let data: Value = serde_json::from_str(json).map_err(|_| "Data must be valid JSON")?;
        if !(data.is_object() || data.is_array()) {
            return Err("Data must be a non-null object".into());
        }
        let list = |name: &str| {
            data[name]
                .as_array()
                .ok_or_else(|| format!("Missing or invalid \"{name}\" array"))
        };
        let (joints, segments) = (list("joints")?, list("segments")?);
        let joints = read_joints(joints)?;
        let joint_numbers = joints.iter().map(|&(n, _)| n).collect();
        let segments = read_segments(segments, &joint_numbers)?;
        Ok(self.replace(joints, segments)?)
    }
}

/// The style as segments laid from now on store it: a bed has a width of at
/// least 1 m, no bed has none, and the line style holds only what the web knows.
pub fn normalize_style(style: SegmentStyle) -> SegmentStyle {
    SegmentStyle {
        bed_width: laid_bed_width(&style),
        line_style: style.line_style.and_then(normalize_line_style),
        ..style
    }
}

/// The bed width that `normalize_style` gives, without copying the style.
pub(crate) fn laid_bed_width(style: &SegmentStyle) -> Option<f64> {
    style.bed.then(|| {
        let width = style.bed_width.filter(|width| width.is_finite());
        width.map_or(DEFAULT_BED_WIDTH, |width| width.max(1.0))
    })
}

fn normalize_line_style(style: LineStyle) -> Option<LineStyle> {
    let known =
        |name: Option<String>, names: [&str; 4]| name.filter(|name| names.contains(&name.as_str()));
    let style = LineStyle {
        preset: known(style.preset, LINE_PRESETS),
        pattern: known(style.pattern, LINE_PATTERNS),
        color: style.color.filter(|&color| color <= MAX_COLOR),
        width: style
            .width
            .filter(|width| width.is_finite())
            .map(|width| width.clamp(1.0, 8.0)),
    };
    (style != LineStyle::default()).then_some(style)
}

fn is_whole(value: f64, max: u32) -> bool {
    value.fract() == 0.0 && (0.0..=f64::from(max)).contains(&value)
}

/// A joint or segment number that the stores can hold.
fn number(value: f64, name: &str) -> Result<u32, String> {
    if is_whole(value, MAX_NUMBER) {
        Ok(value as u32)
    } else {
        Err(format!("{name} must be a whole number up to {MAX_NUMBER}"))
    }
}

/// The record's own number, which no earlier record may have.
fn own_number(value: &Value, name: &str, seen: &mut HashSet<u32>) -> Result<u32, String> {
    let value = value
        .as_f64()
        .filter(|&v| v >= 0.0)
        .ok_or_else(|| format!("{name} must be a non-negative number"))?;
    let n = number(value, name)?;
    if seen.insert(n) {
        Ok(n)
    } else {
        Err(format!("{name} {n} is duplicated"))
    }
}

fn point(value: &Value, name: &str) -> Result<Point, String> {
    let (Some(x), Some(y)) = (value["x"].as_f64(), value["y"].as_f64()) else {
        return Err(format!("{name} must be {{x, y}}"));
    };
    if x.abs() <= MAX_COORD && y.abs() <= MAX_COORD {
        Ok([x, y])
    } else {
        Err(format!("{name} must be within +/-1e12 metres"))
    }
}

fn height(value: &Value, name: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|height| (-200.0..=200.0).contains(height))
        .map(round_hundredths)
        .ok_or_else(|| format!("{name} must be a finite height within -200 to 200 m"))
}

fn numbers(value: &Value) -> Option<Vec<f64>> {
    value.as_array()?.iter().map(Value::as_f64).collect()
}

/// A joint's connections, with the order and overwriting of the web's `Map`.
fn connections(value: &Value, name: &str) -> Result<Vec<(u32, u32)>, String> {
    let pairs = value
        .as_array()
        .ok_or_else(|| format!("{name} must be an array of [number, number] pairs"))?;
    let mut connections: Vec<(u32, u32)> = Vec::new();
    // Looked up by neighbour, so that a huge list can't stall the load.
    let mut places = HashMap::new();
    for (i, pair) in pairs.iter().enumerate() {
        let name = format!("{name}[{i}]");
        let (neighbour, segment) = match pair.as_array().map(Vec::as_slice) {
            Some([a, b]) => a.as_f64().zip(b.as_f64()),
            _ => None,
        }
        .ok_or_else(|| format!("{name} must be a [number, number] tuple"))?;
        let (neighbour, segment) = (number(neighbour, &name)?, number(segment, &name)?);
        match places.get(&neighbour) {
            Some(&place) => connections[place] = (neighbour, segment),
            None => {
                places.insert(neighbour, connections.len());
                connections.push((neighbour, segment));
            }
        }
    }
    Ok(connections)
}

/// One side of a joint's direction, deduplicated as the web's `Set` is.
fn side(value: &Value, name: &str) -> Result<Vec<u32>, String> {
    let values = numbers(value).ok_or_else(|| format!("{name} must be a number[]"))?;
    let mut seen = HashSet::new();
    let mut side = Vec::new();
    for value in values {
        let n = number(value, name)?;
        if seen.insert(n) {
            side.push(n);
        }
    }
    Ok(side)
}

fn read_joints(joints: &[Value]) -> Result<Vec<(u32, Joint)>, String> {
    let mut seen = HashSet::new();
    let read = |(i, joint): (usize, &Value)| {
        let name = |field: &str| format!("joints[{i}].{field}");
        let n = own_number(&joint["jointNumber"], &name("jointNumber"), &mut seen)?;
        let position = point(&joint["position"], &name("position"))?;
        let tangent = point(&joint["tangent"], &name("tangent"))?;
        let connections = connections(&joint["connections"], &name("connections"))?;
        let elevation = height(&joint["elevation"], &name("elevation"))?;
        let direction = &joint["direction"];
        if !(direction.is_object() || direction.is_array()) {
            return Err(format!("{} must be an object", name("direction")));
        }
        let along = side(&direction["tangent"], &name("direction.tangent"))?;
        let against = side(
            &direction["reverseTangent"],
            &name("direction.reverseTangent"),
        )?;
        let joint = Joint {
            position,
            tangent,
            elevation,
            connections,
            along,
            against,
        };
        Ok((n, joint))
    };
    joints.iter().enumerate().map(read).collect()
}

fn read_segments(segments: &[Value], joints: &HashSet<u32>) -> Result<Vec<(u32, Segment)>, String> {
    let mut seen = HashSet::new();
    let read = |(i, segment): (usize, &Value)| {
        let name = |field: &str| format!("segments[{i}].{field}");
        let n = own_number(&segment["segmentNumber"], &name("segmentNumber"), &mut seen)?;
        let curve = read_curve(&segment["controlPoints"], &name("controlPoints"))?;

        let joint_field = |field: &str| {
            segment[field]
                .as_f64()
                .ok_or_else(|| format!("{} must be a number", name(field)))
        };
        let (start, end) = (joint_field("t0Joint")?, joint_field("t1Joint")?);
        let existing = |value: f64, field: &str| {
            Some(value)
                .filter(|&v| is_whole(v, MAX_NUMBER) && joints.contains(&(v as u32)))
                .map(|v| v as u32)
                .ok_or_else(|| format!("{} ({value}) references a non-existent joint", name(field)))
        };
        let (start, end) = (existing(start, "t0Joint")?, existing(end, "t1Joint")?);

        let elevation = &segment["elevation"];
        if !(elevation.is_object() || elevation.is_array()) {
            return Err(format!("{} must be {{from, to}}", name("elevation")));
        }
        let from = height(&elevation["from"], &name("elevation"))?;
        let to = height(&elevation["to"], &name("elevation"))?;
        let gauge = segment["gauge"]
            .as_f64()
            .filter(|&gauge| gauge > 0.0)
            .ok_or_else(|| format!("{} must be a positive number", name("gauge")))?;
        let splits = numbers(&segment["splits"])
            .ok_or_else(|| format!("{} must be a number[]", name("splits")))?;

        let segment = Segment {
            curve,
            start,
            end,
            from,
            to,
            gauge,
            splits,
            style: read_style(segment, &format!("segments[{i}]"))?,
        };
        Ok((n, segment))
    };
    segments.iter().enumerate().map(read).collect()
}

fn read_curve(value: &Value, name: &str) -> Result<Curve, String> {
    let points = value
        .as_array()
        .filter(|points| points.len() >= 2)
        .ok_or_else(|| format!("{name} must be an array of at least 2 points"))?;
    // The web's curves can be of any degree; the core's stop at cubic.
    let too_many = || format!("{name} must be an array of at most 4 points");
    if points.len() > 4 {
        return Err(too_many());
    }
    let points: Vec<Point> = points
        .iter()
        .enumerate()
        .map(|(i, p)| point(p, &format!("{name}[{i}]")))
        .collect::<Result<_, _>>()?;
    Curve::new(&points).map_err(|_| too_many())
}

/// Checks the saved style and fills it in as `withStyleDefaults` does. The
/// web's validator doesn't look at the first four fields, so a value of the
/// wrong kind in them is read as absent.
fn read_style(segment: &Value, name: &str) -> Result<SegmentStyle, String> {
    let bed_width = segment
        .get("bedWidth")
        .map(|width| {
            width
                .as_f64()
                .filter(|&width| width > 0.0)
                .ok_or_else(|| format!("{name}.bedWidth must be a positive number"))
        })
        .transpose()?;
    let line_style = segment
        .get("lineStyle")
        .map(|style| read_line_style(style, &format!("{name}.lineStyle")))
        .transpose()?;

    let default = SegmentStyle::default();
    let bed = segment["bed"].as_bool().unwrap_or(default.bed);
    Ok(SegmentStyle {
        track_style: segment["trackStyle"]
            .as_str()
            .map_or(default.track_style, str::to_string),
        electrified: segment["electrified"]
            .as_bool()
            .unwrap_or(default.electrified),
        catenary_side: segment["catenarySide"]
            .as_f64()
            .filter(|side| side.fract() == 0.0 && (-128.0..=127.0).contains(side))
            .map(|side| side as i8),
        bed,
        // Kept even without a bed, unlike `normalize_style`, so that a save the
        // web wrote comes back unchanged.
        bed_width: bed_width.or(bed.then_some(DEFAULT_BED_WIDTH)),
        line_style: line_style.and_then(normalize_line_style),
    })
}

fn read_line_style(value: &Value, name: &str) -> Result<LineStyle, String> {
    let style = value
        .as_object()
        .ok_or_else(|| format!("{name} must be an object"))?;
    let one_of = |key: &str, names: [&str; 4]| {
        style
            .get(key)
            .map(|value| {
                value
                    .as_str()
                    .filter(|value| names.contains(value))
                    .map(str::to_string)
                    .ok_or_else(|| format!("{name}.{key} must be one of {}", names.join(", ")))
            })
            .transpose()
    };
    let preset = one_of("preset", LINE_PRESETS)?;
    let pattern = one_of("pattern", LINE_PATTERNS)?;
    let color = style
        .get("color")
        .map(|color| {
            color
                .as_f64()
                .filter(|&color| is_whole(color, MAX_COLOR))
                .map(|color| color as u32)
                .ok_or_else(|| format!("{name}.color must be an integer from 0 to 0xFFFFFF"))
        })
        .transpose()?;
    let width = style
        .get("width")
        .map(|width| {
            width
                .as_f64()
                .filter(|width| (1.0..=8.0).contains(width))
                .ok_or_else(|| format!("{name}.width must be a number from 1 to 8"))
        })
        .transpose()?;
    Ok(LineStyle {
        preset,
        pattern,
        color,
        width,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Change, Entity, LineStyle, Protected, SegmentStyle, TrackGraph, MAX_NUMBER};
    use serde_json::{json, Value};

    const GAUGE: f64 = 1.067;
    const FREE: Protected = &|_| false;

    /// TypeScript empties its storage before loading rather than making it
    /// anew, so freed numbers queue up behind those that were never used.
    #[test]
    fn numbers_after_a_load_follow_the_graph_loaded_into() {
        let mut graph = TrackGraph::new();
        line(&mut graph, 0.0);
        let saved = graph.to_json();
        graph.load_json(&saved).unwrap();
        assert_eq!(line(&mut graph, 10.0), 1);
        assert_eq!(graph.joint_numbers(), [0, 1, 2, 3]);
        graph.remove_segment(0, FREE).unwrap();
        graph.load_json(&saved).unwrap();
        // Joints 0 and 1 came back, so 4 is still ahead of the freed 2 and 3.
        line(&mut graph, 20.0);
        assert_eq!(graph.joint_numbers(), [0, 1, 4, 5]);

        let mut fresh = TrackGraph::new();
        fresh.load_json(&saved).unwrap();
        line(&mut fresh, 10.0);
        assert_eq!(fresh.joint_numbers(), [0, 1, 2, 3]);
    }

    fn line(graph: &mut TrackGraph, y: f64) -> u32 {
        let a = graph.create_joint([0., y], [1., 0.], 0.0).unwrap();
        let b = graph.create_joint([100., y], [1., 0.], 0.0).unwrap();
        graph.connect_joints(a, b, &[[50., y]], GAUGE).unwrap()
    }

    fn saved(graph: &TrackGraph) -> Value {
        serde_json::from_str(&graph.to_json()).unwrap()
    }

    fn loaded(data: &Value) -> TrackGraph {
        let mut graph = TrackGraph::new();
        graph.load_json(&data.to_string()).unwrap();
        graph
    }

    /// Equality in which 100 and 100.0 are the same number.
    fn assert_same(actual: &Value, expected: &Value, at: &str) {
        match (actual, expected) {
            (Value::Number(a), Value::Number(b)) => assert_eq!(a.as_f64(), b.as_f64(), "{at}"),
            (Value::Array(a), Value::Array(b)) => {
                assert_eq!(a.len(), b.len(), "{at}");
                for (i, (a, b)) in a.iter().zip(b).enumerate() {
                    assert_same(a, b, &format!("{at}[{i}]"));
                }
            }
            (Value::Object(a), Value::Object(b)) => {
                assert!(a.keys().eq(b.keys()), "{at}: {actual} != {expected}");
                for (key, value) in a {
                    assert_same(value, &b[key], &format!("{at}.{key}"));
                }
            }
            _ => assert_eq!(actual, expected, "{at}"),
        }
    }

    /// `validData` of test/serialization.test.ts.
    fn valid() -> Value {
        json!({
            "joints": [
                {
                    "jointNumber": 0,
                    "position": {"x": 0, "y": 0},
                    "connections": [[1, 0]],
                    "tangent": {"x": 1, "y": 0},
                    "direction": {"tangent": [1], "reverseTangent": []},
                    "elevation": 0
                },
                {
                    "jointNumber": 1,
                    "position": {"x": 100, "y": 0},
                    "connections": [[0, 0]],
                    "tangent": {"x": 1, "y": 0},
                    "direction": {"tangent": [], "reverseTangent": [0]},
                    "elevation": 0
                }
            ],
            "segments": [{
                "segmentNumber": 0,
                "controlPoints": [{"x": 0, "y": 0}, {"x": 50, "y": 0}, {"x": 100, "y": 0}],
                "t0Joint": 0,
                "t1Joint": 1,
                "elevation": {"from": 0, "to": 0},
                "gauge": 1.067,
                "splits": []
            }]
        })
    }

    fn with(pointer: &str, value: Value) -> Value {
        let mut data = valid();
        let (parent, key) = pointer.rsplit_once('/').unwrap();
        match data.pointer_mut(parent).unwrap() {
            Value::Object(object) => {
                object.insert(key.to_string(), value);
            }
            array => array[key.parse::<usize>().unwrap()] = value,
        }
        data
    }

    #[test]
    fn round_trips() {
        let mut graph = TrackGraph::new();
        line(&mut graph, 0.0);
        graph.new_segment_style.bed = true;
        graph.new_segment_style.electrified = true;
        graph.new_segment_style.catenary_side = Some(-1);
        line(&mut graph, 50.0);
        graph.split_segment(0, 0.3, FREE).unwrap();
        let end = graph.create_joint([200., 30.], [1., 0.], 4.0).unwrap();
        graph
            .connect_joints(1, end, &[[140., 0.], [160., 30.]], 1.435)
            .unwrap();

        let first = saved(&graph);
        let again = loaded(&first);
        assert_same(&saved(&again), &first, "$");
        assert_eq!(again.joint_numbers(), graph.joint_numbers());
        assert_eq!(again.segment_numbers(), graph.segment_numbers());
        for n in graph.joint_numbers() {
            assert_eq!(again.joint(n), graph.joint(n));
        }
    }

    #[test]
    fn writes_the_web_format() {
        assert_same(
            &saved(&loaded(&valid())),
            &{
                let mut data = valid();
                let segment = data["segments"][0].as_object_mut().unwrap();
                segment.insert("trackStyle".into(), json!("ballasted"));
                segment.insert("electrified".into(), json!(false));
                segment.insert("bed".into(), json!(false));
                data
            },
            "$",
        );
        let empty = saved(&TrackGraph::new());
        assert_eq!(empty, json!({"joints": [], "segments": []}));
    }

    #[test]
    fn loads_the_banana_scene() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../test/fixtures/banana-scene-b26692b.json"
        ))
        .unwrap();
        let mut tracks = fixture["tracks"].clone();
        let metres = |v: &mut Value| *v = json!(v.as_f64().unwrap() * 10.0);
        for joint in tracks["joints"].as_array_mut().unwrap() {
            metres(&mut joint["elevation"]);
        }
        for segment in tracks["segments"].as_array_mut().unwrap() {
            metres(&mut segment["elevation"]["from"]);
            metres(&mut segment["elevation"]["to"]);
        }
        let graph = loaded(&tracks);

        for segment in tracks["segments"].as_array_mut().unwrap() {
            let segment = segment.as_object_mut().unwrap();
            segment.entry("trackStyle").or_insert(json!("ballasted"));
            segment.entry("electrified").or_insert(json!(false));
            if segment.entry("bed").or_insert(json!(false)) == &json!(true) {
                segment.entry("bedWidth").or_insert(json!(3));
            }
        }
        assert_same(&saved(&graph), &tracks, "$");
    }

    #[test]
    fn keeps_styles() {
        let style = |fields: Value| {
            let mut data = valid();
            let segment = data["segments"][0].as_object_mut().unwrap();
            segment.extend(fields.as_object().unwrap().clone());
            loaded(&data)
        };
        let all = json!({
            "trackStyle": "slab",
            "electrified": true,
            "catenarySide": -1,
            "bed": true,
            "bedWidth": 4.5,
            "lineStyle": {"preset": "tunnel", "pattern": "dash-dot", "color": 16777215, "width": 8}
        });
        let graph = style(all.clone());
        let written = saved(&graph);
        for (key, value) in all.as_object().unwrap() {
            assert_same(&written["segments"][0][key], value, key);
        }

        // As the web's loader does: a saved width stays, bed or no bed.
        let graph_style = |fields| style(fields).segment(0).unwrap().style.clone();
        assert_eq!(graph_style(json!({"bedWidth": 0.5})).bed_width, Some(0.5));
        assert_eq!(graph_style(json!({"bed": true})).bed_width, Some(3.0));
        assert_eq!(graph_style(json!({})).bed_width, None);
        // Unknown keys go, and an empty line style is no line style.
        assert_eq!(
            graph_style(json!({"lineStyle": {"dots": 3}})).line_style,
            None
        );
        let written = saved(&style(json!({"lineStyle": {"color": 5.0, "dots": 3}})));
        assert_eq!(written["segments"][0]["lineStyle"], json!({"color": 5}));
        // Values of the wrong kind, which the web's validator lets through.
        let odd =
            json!({"trackStyle": 1, "electrified": "no", "catenarySide": "left", "bed": null});
        assert_eq!(
            graph_style(odd),
            SegmentStyle {
                bed_width: None,
                ..SegmentStyle::default()
            }
        );
    }

    #[test]
    fn normalizes_styles_for_new_segments() {
        let style = |bed, bed_width, width, preset: &str| SegmentStyle {
            bed,
            bed_width,
            line_style: Some(LineStyle {
                preset: Some(preset.to_string()),
                pattern: Some("wavy".to_string()),
                color: Some(0x1000000),
                width: Some(width),
            }),
            ..SegmentStyle::default()
        };
        for (bed, given, expected) in [
            (true, None, Some(3.0)),
            (true, Some(f64::NAN), Some(3.0)),
            (true, Some(f64::INFINITY), Some(3.0)),
            (true, Some(0.2), Some(1.0)),
            (true, Some(7.0), Some(7.0)),
            (false, Some(7.0), None),
        ] {
            let normal = normalize_style(style(bed, given, f64::NAN, "nope"));
            assert_eq!((normal.bed_width, normal.line_style), (expected, None));
        }
        let line_style = normalize_style(style(false, None, 20.0, "bridge")).line_style;
        let expected = LineStyle {
            preset: Some("bridge".to_string()),
            width: Some(8.0),
            ..LineStyle::default()
        };
        assert_eq!(line_style, Some(expected.clone()));

        let mut graph = TrackGraph::new();
        graph.new_segment_style = style(true, Some(f64::NAN), 20.0, "bridge");
        line(&mut graph, 0.0);
        let laid = &graph.segment(0).unwrap().style;
        assert_eq!(laid.bed_width, Some(3.0));
        assert_eq!(laid.line_style, Some(expected));
    }

    #[test]
    fn continues_numbering_after_a_load() {
        let mut graph = TrackGraph::new();
        for i in 0..11 {
            line(&mut graph, f64::from(i) * 50.0);
        }
        for segment in 0..5 {
            graph.remove_segment(segment, FREE).unwrap();
        }
        let mut again = loaded(&saved(&graph));
        assert_eq!(again.segment_numbers(), graph.segment_numbers());
        assert_eq!(again.joint_numbers(), graph.joint_numbers());
        // A fresh graph in TypeScript hands out the lowest unused numbers.
        assert_eq!(line(&mut again, -50.0), 0);
        assert_eq!(&again.joint_numbers()[12..], [0, 1]);
        for i in 1..5 {
            assert_eq!(line(&mut again, -50.0 * f64::from(i + 1)), i);
        }
        assert_eq!(line(&mut again, -500.0), 11);
    }

    #[test]
    fn rounds_heights() {
        let mut data = with("/joints/0/elevation", json!(1.234));
        data["segments"][0]["elevation"] = json!({"from": -0.001, "to": 1.236});
        let graph = loaded(&data);
        assert_eq!(graph.joint(0).unwrap().elevation, 1.23);
        let segment = graph.segment(0).unwrap();
        assert!(segment.from == 0.0 && segment.from.is_sign_positive());
        assert_eq!(segment.to, 1.24);
    }

    #[test]
    fn refuses_bad_saves_and_keeps_the_graph() {
        let mut graph = TrackGraph::new();
        line(&mut graph, 0.0);
        graph.take_changes();
        let before = graph.to_json();

        let height = "elevation must be a finite height within -200 to 200 m";
        let mut cases: Vec<(String, String)> = Vec::new();
        let mut refuse = |data: Value, message: String| cases.push((data.to_string(), message));
        for data in [json!(null), json!(3), json!("track")] {
            refuse(data, "Data must be a non-null object".into());
        }
        for data in [json!([]), json!({"segments": []}), json!({"joints": {}})] {
            refuse(data, "Missing or invalid \"joints\" array".into());
        }
        refuse(
            json!({"joints": []}),
            "Missing or invalid \"segments\" array".into(),
        );
        for bad in [json!(200.01), json!(-201), json!(null), json!("1")] {
            refuse(
                with("/joints/0/elevation", bad.clone()),
                format!("joints[0].{height}"),
            );
            refuse(
                with("/segments/0/elevation/from", bad),
                format!("segments[0].{height}"),
            );
        }

        let joint = |key: &str, value, message: &str| {
            let pointer = format!("/joints/1/{key}");
            (with(&pointer, value), format!("joints[1].{message}"))
        };
        let segment = |key: &str, value, message: &str| {
            let pointer = format!("/segments/0/{key}");
            (with(&pointer, value), format!("segments[0].{message}"))
        };
        let pair = "connections[0] must be a [number, number] tuple";
        for (data, message) in [
            joint(
                "jointNumber",
                json!(-1),
                "jointNumber must be a non-negative number",
            ),
            joint(
                "jointNumber",
                json!("1"),
                "jointNumber must be a non-negative number",
            ),
            joint("jointNumber", json!(0), "jointNumber 0 is duplicated"),
            joint("position", json!({"x": "bad"}), "position must be {x, y}"),
            joint(
                "position",
                json!({"x": 1.1e12, "y": 0}),
                "position must be within +/-1e12 metres",
            ),
            joint("tangent", json!(null), "tangent must be {x, y}"),
            joint(
                "tangent",
                json!({"x": 0, "y": -2e12}),
                "tangent must be within +/-1e12 metres",
            ),
            joint(
                "connections",
                json!({}),
                "connections must be an array of [number, number] pairs",
            ),
            joint("connections", json!([[0]]), pair),
            joint("connections", json!([[0, "0"]]), pair),
            joint("direction", json!(null), "direction must be an object"),
            joint(
                "direction",
                json!({"reverseTangent": []}),
                "direction.tangent must be a number[]",
            ),
            joint(
                "direction",
                json!({"tangent": []}),
                "direction.reverseTangent must be a number[]",
            ),
            segment(
                "segmentNumber",
                json!(-1),
                "segmentNumber must be a non-negative number",
            ),
            segment(
                "controlPoints",
                json!([{"x": 0, "y": 0}]),
                "controlPoints must be an array of at least 2 points",
            ),
            segment(
                "controlPoints",
                json!(vec![json!({"x": 0, "y": 0}); 5]),
                "controlPoints must be an array of at most 4 points",
            ),
            segment(
                "controlPoints/1",
                json!({"x": 0}),
                "controlPoints[1] must be {x, y}",
            ),
            segment(
                "controlPoints/1",
                json!({"x": 2e12, "y": 0}),
                "controlPoints[1] must be within +/-1e12 metres",
            ),
            segment("t0Joint", json!("0"), "t0Joint must be a number"),
            segment("t1Joint", json!(null), "t1Joint must be a number"),
            segment(
                "t0Joint",
                json!(99),
                "t0Joint (99) references a non-existent joint",
            ),
            segment(
                "t1Joint",
                json!(0.5),
                "t1Joint (0.5) references a non-existent joint",
            ),
            segment("elevation", json!(null), "elevation must be {from, to}"),
            segment("gauge", json!(-1), "gauge must be a positive number"),
            segment("gauge", json!(0), "gauge must be a positive number"),
            segment("splits", json!([0.5, "1"]), "splits must be a number[]"),
            segment("bedWidth", json!(0), "bedWidth must be a positive number"),
            segment(
                "bedWidth",
                json!(null),
                "bedWidth must be a positive number",
            ),
            segment("lineStyle", json!(null), "lineStyle must be an object"),
            segment("lineStyle", json!([]), "lineStyle must be an object"),
            segment(
                "lineStyle",
                json!({"preset": "x"}),
                "lineStyle.preset must be one of tunnel, bridge, planned, disused",
            ),
            segment(
                "lineStyle",
                json!({"pattern": null}),
                "lineStyle.pattern must be one of solid, dashed, dotted, dash-dot",
            ),
            segment(
                "lineStyle",
                json!({"color": 1.5}),
                "lineStyle.color must be an integer from 0 to 0xFFFFFF",
            ),
            segment(
                "lineStyle",
                json!({"color": 16777216}),
                "lineStyle.color must be an integer from 0 to 0xFFFFFF",
            ),
            segment(
                "lineStyle",
                json!({"width": 9}),
                "lineStyle.width must be a number from 1 to 8",
            ),
        ] {
            refuse(data, message);
        }
        let mut twice = valid();
        let copy = twice["segments"][0].clone();
        twice["segments"].as_array_mut().unwrap().push(copy);
        refuse(twice, "segments[1].segmentNumber 0 is duplicated".into());

        for text in ["", "{", "{\"joints\": 1e999}", &"[".repeat(100_000)] {
            cases.push((text.to_string(), "Data must be valid JSON".into()));
        }

        for (data, message) in cases {
            assert_eq!(graph.load_json(&data), Err(message), "{data:.200}");
            assert_eq!(graph.to_json(), before);
            assert_eq!(graph.take_changes(), []);
        }
    }

    #[test]
    fn loading_reports_replaced_only() {
        let mut graph = TrackGraph::new();
        graph.snap_distance = Some(20.0);
        graph.projection_buffer = 2.0;
        graph.new_segment_style.electrified = true;
        line(&mut graph, 0.0);
        graph.take_changes();
        let old = graph.revision(Entity::Segment(0));

        graph.load_json(&valid().to_string()).unwrap();
        assert_eq!(graph.take_changes(), [Change::Replaced]);
        assert_ne!(graph.revision(Entity::Segment(0)), old);
        assert_eq!(graph.snap_distance, Some(20.0));
        assert_eq!(graph.projection_buffer, 2.0);
        assert!(graph.new_segment_style.electrified);
    }

    #[test]
    fn refuses_absurd_numbers() {
        let graph = &mut TrackGraph::new();
        for (pointer, name) in [
            ("/joints/1/jointNumber", "joints[1].jointNumber"),
            ("/segments/0/segmentNumber", "segments[0].segmentNumber"),
            ("/joints/1/connections/0/0", "joints[1].connections[0]"),
            ("/joints/1/connections/0/1", "joints[1].connections[0]"),
            (
                "/joints/1/direction/reverseTangent/0",
                "joints[1].direction.reverseTangent",
            ),
        ] {
            for bad in [
                json!(0.5),
                json!(1000001),
                json!(4294967296_u64),
                json!(1e300),
            ] {
                let message = format!("{name} must be a whole number up to 1000000");
                let data = with(pointer, bad).to_string();
                assert_eq!(graph.load_json(&data), Err(message));
            }
        }
        let message = "joints[1].connections[0] must be a whole number up to 1000000";
        let data = with("/joints/1/connections/0/0", json!(-1)).to_string();
        assert_eq!(graph.load_json(&data), Err(message.to_string()));
        assert_eq!(graph.joint_numbers(), [0; 0]);

        let top = with("/segments/0/segmentNumber", json!(MAX_NUMBER));
        assert_eq!(loaded(&top).segment_numbers(), [MAX_NUMBER]);
    }

    #[test]
    fn survives_dangling_connections() {
        let mut data = with("/joints/0/connections", json!([[7, 9], [1, 0], [7, 8]]));
        data["joints"][0]["direction"] = json!({"tangent": [7, 1, 7], "reverseTangent": [5]});
        let mut graph = loaded(&data);
        // Like the Map and Sets the web builds.
        let joint = graph.joint(0).unwrap();
        assert_eq!(joint.connections, [(7, 8), (1, 0)]);
        assert_eq!(
            (&joint.along[..], &joint.against[..]),
            (&[7, 1][..], &[5][..])
        );

        for p in [[0., 0.], [50., 0.], [50., 1.]] {
            graph.project(p).unwrap();
        }
        assert_eq!(graph.crossings(0), []);
        graph.set_joint_elevation(0, 1.0, FREE).unwrap();
        graph.set_joint_elevation(0, 0.0, FREE).unwrap();
        graph.split_segment(0, 0.5, FREE).unwrap();
        for segment in graph.segment_numbers() {
            graph.crossings(segment);
            let _ = graph.remove_segment(segment, FREE);
        }
        graph.project([0., 0.]).unwrap();
        loaded(&saved(&graph));

        // A segment from a joint to itself passes the web's validator too.
        let mut data = with("/segments/0/t1Joint", json!(0));
        data["joints"][0]["connections"] = json!([[0, 0]]);
        let mut graph = loaded(&data);
        graph.project([0., 0.]).unwrap();
        graph.crossings(0);
        graph.split_segment(0, 0.5, FREE).unwrap();
        for segment in graph.segment_numbers() {
            let _ = graph.remove_segment(segment, FREE);
        }
    }

    #[test]
    #[cfg_attr(debug_assertions, ignore = "timed in release builds")]
    fn vast_overlapping_segments_do_not_stall() {
        let length = 1e9;
        let mut data = valid();
        data["joints"][1]["position"]["x"] = json!(length);
        data["segments"][0]["controlPoints"][1]["x"] = json!(length / 2.0);
        data["segments"][0]["controlPoints"][2]["x"] = json!(length);
        for n in 0..2 {
            let mut joint = data["joints"][n].clone();
            joint["jointNumber"] = json!(n + 2);
            joint["connections"] = json!([[3 - n, 1]]);
            data["joints"].as_array_mut().unwrap().push(joint);
        }
        let mut second = data["segments"][0].clone();
        second["segmentNumber"] = json!(1);
        second["t0Joint"] = json!(2);
        second["t1Joint"] = json!(3);
        data["segments"].as_array_mut().unwrap().push(second);
        let mut graph = loaded(&data);

        let began = std::time::Instant::now();
        graph.crossings(0);
        assert!(began.elapsed().as_secs_f64() < 2.0, "{:?}", began.elapsed());

        // Sloped, so that laying compares it with both.
        let a = graph.create_joint([0., 0.], [1., 0.], 0.0).unwrap();
        let b = graph.create_joint([length, 0.], [1., 0.], 10.0).unwrap();
        let began = std::time::Instant::now();
        graph
            .connect_joints(a, b, &[[length / 2.0, 0.]], GAUGE)
            .unwrap();
        assert!(began.elapsed().as_secs_f64() < 4.0, "{:?}", began.elapsed());
    }

    #[test]
    #[cfg_attr(debug_assertions, ignore = "timed in release builds")]
    fn loading_over_a_large_graph_is_quick() {
        let grid: Vec<Point> = (0..20_000)
            .map(|i| [f64::from(i % 100) * 20.0, f64::from(i / 100) * 5.0])
            .collect();
        let coincident = vec![[0.0, 0.0]; 1600];
        for starts in [grid, coincident] {
            let (mut joints, mut segments) = (Vec::new(), Vec::new());
            for (i, [x, y]) in starts.into_iter().enumerate() {
                for (end, x) in [x, x + 10.0].into_iter().enumerate() {
                    let mut joint = valid()["joints"][0].clone();
                    joint["jointNumber"] = json!(2 * i + end);
                    joint["position"] = json!({"x": x, "y": y});
                    joints.push(joint);
                }
                let mut segment = valid()["segments"][0].clone();
                segment["segmentNumber"] = json!(i);
                segment["t0Joint"] = json!(2 * i);
                segment["t1Joint"] = json!(2 * i + 1);
                segment["controlPoints"] =
                    json!([{"x": x, "y": y}, {"x": x + 5.0, "y": y}, {"x": x + 10.0, "y": y}]);
                segments.push(segment);
            }
            let mut graph = loaded(&json!({"joints": joints, "segments": segments}));

            let began = std::time::Instant::now();
            graph
                .load_json(r#"{"joints": [], "segments": []}"#)
                .unwrap();
            assert!(began.elapsed().as_secs_f64() < 1.0, "{:?}", began.elapsed());
            assert_eq!(graph.segment_numbers(), [0; 0]);
        }
    }

    #[test]
    #[cfg_attr(debug_assertions, ignore = "timed in release builds")]
    fn loading_high_numbers_is_quick() {
        let joints: Vec<Value> = (0..5000)
            .map(|i| {
                let mut joint = valid()["joints"][0].clone();
                joint["jointNumber"] = json!(MAX_NUMBER - i);
                joint
            })
            .collect();
        let mut data = json!({"joints": joints, "segments": []});
        // Long lists must not be searched entry by entry either.
        let many: Vec<u32> = (0..200_000).collect();
        data["joints"][0]["connections"] = json!(many.iter().map(|&n| [n, n]).collect::<Vec<_>>());
        data["joints"][0]["direction"]["tangent"] = json!(many);
        let text = data.to_string();

        let mut graph = TrackGraph::new();
        let began = std::time::Instant::now();
        graph.load_json(&text).unwrap();
        assert!(began.elapsed().as_secs_f64() < 1.0, "{:?}", began.elapsed());
        assert_eq!(graph.joint_numbers()[..2], [MAX_NUMBER, MAX_NUMBER - 1]);
        // TypeScript hands out the lowest unused number next.
        assert_eq!(graph.create_joint([0., 0.], [1., 0.], 0.0), Ok(0));
    }
}
