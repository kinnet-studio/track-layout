//! What crosses between the core and GDScript: numbers, points and the
//! dictionaries that methods take and return.
use godot::prelude::*;
use track_layout_core::{
    Crossing, End, Hit, Joint, LineStyle, OnSegment, Point, Refusal, Segment, SegmentStyle,
};

const TRACK_STYLES: [&str; 2] = ["ballasted", "slab"];

/// A joint's or segment's number, or `unknown` if it can't be one.
pub fn number(n: i64, unknown: Refusal) -> Result<u32, Refusal> {
    u32::try_from(n).map_err(|_| unknown)
}

/// `[x0, y0, x1, y1, ...]` as points. A coordinate without its partner gives
/// no points at all, which the core refuses as `badControlPoints`.
pub fn points(flat: &[f64]) -> Vec<Point> {
    if flat.len() % 2 != 0 {
        return Vec::new();
    }
    flat.chunks_exact(2).map(|p| [p[0], p[1]]).collect()
}

/// The opposite of `points`.
pub fn flat(points: &[Point]) -> PackedFloat64Array {
    points.iter().flatten().copied().collect()
}

/// Whether the refusal means a mistake in the app, not a move that the track
/// doesn't allow.
fn is_mistake(refusal: Refusal) -> bool {
    matches!(
        refusal,
        Refusal::BadValue | Refusal::BadControlPoints | Refusal::BadParameter
    )
}

pub fn log_mistake(refusal: Refusal) {
    if is_mistake(refusal) {
        godot_error!("TrackGraphRust: {}", refusal.name());
    }
}

/// The core refuses such a height as `outOfRange`, which for any other height
/// is no mistake in the app.
pub fn log_non_finite_height(metres: f64) {
    if !metres.is_finite() {
        godot_error!("TrackGraphRust: the height is not a finite number");
    }
}

/// What an edit returns: `done` is the dictionary for success.
pub fn reply(result: Result<VarDictionary, Refusal>) -> VarDictionary {
    result.unwrap_or_else(|refusal| {
        log_mistake(refusal);
        refused(refusal.name())
    })
}

/// Call this at the end of a call that has run handlers. If they have dropped all
/// other references to its object, this one keeps it until the end of the frame:
/// Godot may still use the object right after the call.
pub fn outlive_call<T: Inherits<RefCounted>>(object: &mut Gd<T>) {
    if object.clone().upcast::<RefCounted>().get_reference_count() <= 2 {
        object.run_deferred_gd(|_| {});
    }
}

pub fn refused(reason: &str) -> VarDictionary {
    vdict! { "ok" => false, "reason" => reason }
}

fn wide(numbers: &[u32]) -> PackedInt64Array {
    numbers.iter().map(|&n| i64::from(n)).collect()
}

pub fn numbers(numbers: Vec<u32>) -> PackedInt64Array {
    wide(&numbers)
}

pub fn joint(joint: &Joint) -> VarDictionary {
    let mut connections = VarDictionary::new();
    for &(neighbour, segment) in &joint.connections {
        connections.set(neighbour, segment);
    }
    vdict! {
        "x" => joint.position[0],
        "y" => joint.position[1],
        "tangent_x" => joint.tangent[0],
        "tangent_y" => joint.tangent[1],
        "elevation" => joint.elevation,
        "connections" => &connections,
        "along" => &wide(&joint.along),
        "against" => &wide(&joint.against),
    }
}

pub fn segment(segment: &Segment) -> VarDictionary {
    vdict! {
        "controls" => &flat(segment.curve.points()),
        "start" => segment.start,
        "end" => segment.end,
        "from" => segment.from,
        "to" => segment.to,
        "gauge" => segment.gauge,
        "splits" => &PackedFloat64Array::from(segment.splits.as_slice()),
        "style" => &style(&segment.style),
    }
}

pub fn hit(hit: Option<Hit>) -> VarDictionary {
    match hit {
        None => vdict! { "hit" => "" },
        Some(Hit::Joint {
            joint,
            point,
            tangent,
            curvature,
            track_end,
        }) => vdict! {
            "hit" => "joint",
            "joint" => joint,
            "x" => point[0],
            "y" => point[1],
            "tangent_x" => tangent[0],
            "tangent_y" => tangent[1],
            "curvature" => curvature,
            "track_end" => track_end,
        },
        Some(Hit::Curve(on)) => on_segment("curve", on),
        Some(Hit::Edge(on)) => on_segment("edge", on),
    }
}

fn on_segment(kind: &str, on: OnSegment) -> VarDictionary {
    vdict! {
        "hit" => kind,
        "segment" => on.segment,
        "t" => on.t,
        "x" => on.point[0],
        "y" => on.point[1],
        "tangent_x" => on.tangent[0],
        "tangent_y" => on.tangent[1],
        "curvature" => on.curvature,
        "elevation" => on.elevation,
        "sloped" => on.sloped,
    }
}

/// A hovered end of the laying tool.
pub fn end(end: &End) -> VarDictionary {
    let kind = match end {
        End::Free { .. } => "free",
        End::BesideTrack { .. } => "besideTrack",
        End::TrackEnd { .. } => "trackEnd",
        End::BranchJoint { .. } => "branchJoint",
        End::BranchCurve(_) => "branchCurve",
    };
    let [x, y] = end.point();
    let mut dictionary = vdict! {
        "type" => kind,
        "x" => x,
        "y" => y,
        "elevation" => end.elevation(),
    };
    match *end {
        End::Free { .. } => {}
        End::TrackEnd { joint, .. } | End::BranchJoint { joint, .. } => {
            dictionary.set("joint", joint);
        }
        End::BesideTrack { on, .. } | End::BranchCurve(on) => {
            dictionary.set("segment", on.segment);
            dictionary.set("t", on.t);
        }
    }
    dictionary
}

pub fn crossing(crossing: Crossing) -> VarDictionary {
    vdict! {
        "other" => crossing.other,
        "t" => crossing.t,
        "other_t" => crossing.other_t,
    }
}

/// The style with the save format's names. As there, what isn't set is absent.
pub fn style(style: &SegmentStyle) -> VarDictionary {
    let mut dictionary = vdict! {
        "trackStyle" => style.track_style.as_str(),
        "electrified" => style.electrified,
        "bed" => style.bed,
    };
    set_some(&mut dictionary, "catenarySide", style.catenary_side);
    set_some(&mut dictionary, "bedWidth", style.bed_width);
    if let Some(line) = &style.line_style {
        let mut line_style = VarDictionary::new();
        set_some(&mut line_style, "preset", line.preset.as_deref());
        set_some(&mut line_style, "pattern", line.pattern.as_deref());
        set_some(&mut line_style, "color", line.color);
        set_some(&mut line_style, "width", line.width);
        dictionary.set("lineStyle", &line_style);
    }
    dictionary
}

fn set_some<V: ToGodot>(dictionary: &mut VarDictionary, key: &str, value: Option<V>) {
    if let Some(value) = value {
        dictionary.set(key, &value.to_variant());
    }
}

/// Reads a style, with the default for whatever is absent, unknown or of the
/// wrong type. The core stores the track style and catenary side as they are,
/// so those are checked here.
pub fn read_style(dictionary: &VarDictionary) -> SegmentStyle {
    let default = SegmentStyle::default();
    let flag = |key: &str| dictionary.get(key)?.try_to::<bool>().ok();
    SegmentStyle {
        track_style: text(dictionary, "trackStyle")
            .filter(|name| TRACK_STYLES.contains(&name.as_str()))
            .unwrap_or(default.track_style),
        electrified: flag("electrified").unwrap_or(default.electrified),
        catenary_side: whole(dictionary, "catenarySide")
            .filter(|side| matches!(side, 1 | -1))
            .map(|side| side as i8),
        bed: flag("bed").unwrap_or(default.bed),
        bed_width: real(dictionary, "bedWidth").or(default.bed_width),
        line_style: dictionary
            .get("lineStyle")
            .and_then(|line| line.try_to::<VarDictionary>().ok())
            .map(|line| LineStyle {
                preset: text(&line, "preset"),
                pattern: text(&line, "pattern"),
                color: whole(&line, "color").and_then(|color| color.try_into().ok()),
                width: real(&line, "width"),
            }),
    }
}

fn text(dictionary: &VarDictionary, key: &str) -> Option<String> {
    let value = dictionary.get(key)?;
    let name = || value.try_to::<StringName>().map(|name| name.to_string());
    let text = value.try_to::<GString>().map(|text| text.to_string());
    text.or_else(|_| name()).ok()
}

fn real(dictionary: &VarDictionary, key: &str) -> Option<f64> {
    let value = dictionary.get(key)?;
    let int = || value.try_to::<i64>().map(|int| int as f64);
    value.try_to::<f64>().or_else(|_| int()).ok()
}

/// A whole number, also from a float: that is what parsed JSON holds.
fn whole(dictionary: &VarDictionary, key: &str) -> Option<i64> {
    real(dictionary, key)
        .filter(|value| value.fract() == 0.0)
        .map(|value| value as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use track_layout_core::TrackGraph;

    #[test]
    fn numbers_that_do_not_fit_are_unknown() {
        assert_eq!(number(7, Refusal::UnknownJoint), Ok(7));
        for n in [-1, 1 << 32, i64::MIN, i64::MAX] {
            let result = number(n, Refusal::UnknownSegment);
            assert_eq!(result, Err(Refusal::UnknownSegment));
        }
    }

    #[test]
    fn wrong_arguments_are_mistakes() {
        let mut graph = TrackGraph::new();
        let a = graph.create_joint([0., 0.], [1., 0.], 0.0).unwrap();
        let b = graph.create_joint([9., 0.], [1., 0.], 0.0).unwrap();
        let mut refused = |controls: &[f64], gauge| {
            let result = graph.connect_joints(a, b, &points(controls), gauge);
            result.unwrap_err()
        };
        for controls in [&[][..], &[5.], &[5., 0., 6.], &[1., 0., 2., 0., 3., 0.]] {
            assert_eq!(refused(controls, 1.0), Refusal::BadControlPoints);
        }
        assert_eq!(refused(&[f64::NAN, 0.], 1.0), Refusal::BadValue);
        assert_eq!(refused(&[5., 0.], -1.0), Refusal::BadValue);
        let segment = graph.connect_joints(a, b, &points(&[5., 0.]), 1.0).unwrap();
        let split = graph.split_segment(segment, f64::NAN, &|_| false);
        assert_eq!(split, Err(Refusal::BadParameter));

        for refusal in [
            Refusal::BadControlPoints,
            Refusal::BadValue,
            Refusal::BadParameter,
        ] {
            assert!(is_mistake(refusal));
        }
        assert!(!is_mistake(Refusal::AlreadyJoined));
    }
}
