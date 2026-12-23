//! Joints, segments and the edits on them, ported from src/tracks/track.ts and
//! trackcurve-manager.ts. The order of connections, directions and spatial
//! index entries is TypeScript's, since saved files and ties depend on it.
//!
//! An edit checks everything before it changes anything, so a refusal leaves
//! the graph as it was.
use crate::{aligned, norm, normalize_style, unit, valid_coord, Curve, Point, SpatialIndex, Store};
use std::collections::HashSet;

/// Joints this close, in metres, are the same place.
pub(crate) const SAME_PLACE: f64 = 0.001;
/// How far from its joint, along each axis, a segment's end may lie.
pub(crate) const JOINT_REACH: f64 = 0.5;
/// Heights run from minus this to this, in metres.
pub(crate) const HEIGHT_LIMIT: f64 = 200.0;
const INITIAL_CAPACITY: u32 = 10;

#[derive(Clone, Debug, PartialEq)]
pub struct Joint {
    pub position: Point,
    pub tangent: Point,
    pub elevation: f64,
    /// `(joint, segment)` for each neighbour, oldest first.
    pub connections: Vec<(u32, u32)>,
    /// Neighbours whose segments leave along the tangent.
    pub along: Vec<u32>,
    /// Neighbours whose segments leave against the tangent.
    pub against: Vec<u32>,
}

#[derive(Clone)]
pub struct Segment {
    pub curve: Curve,
    pub start: u32,
    pub end: u32,
    /// Height at the start, in metres.
    pub from: f64,
    /// Height at the end, in metres.
    pub to: f64,
    pub gauge: f64,
    /// Where the segment is cut into pieces for drawing over and under others.
    pub splits: Vec<f64>,
    pub style: SegmentStyle,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SegmentStyle {
    pub track_style: String,
    pub electrified: bool,
    pub catenary_side: Option<i8>,
    pub bed: bool,
    pub bed_width: Option<f64>,
    pub line_style: Option<LineStyle>,
}

impl Default for SegmentStyle {
    fn default() -> Self {
        SegmentStyle {
            track_style: "ballasted".to_string(),
            electrified: false,
            catenary_side: None,
            bed: false,
            bed_width: Some(3.0),
            line_style: None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct LineStyle {
    pub preset: Option<String>,
    pub pattern: Option<String>,
    pub color: Option<u32>,
    pub width: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Change {
    Added(u32),
    Removed(u32),
    /// `first` or `second` can be the same number as `old`, reused.
    Split {
        old: u32,
        t: f64,
        first: u32,
        second: u32,
        joint: u32,
    },
    ElevationChanged(u32),
    /// The whole graph was loaded or cleared.
    Replaced,
}

/// Why an edit changed nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    UnknownJoint,
    UnknownSegment,
    OutOfRange,
    ProtectedSegment,
    SoleConnection,
    AlreadyJoined,
    SlopedSegment,
    BadParameter,
    SameEnds,
    BadControlPoints,
    BadValue,
    Incomplete,
    ExtendAngle,
    GaugeMismatch,
    SlopedBranch,
    StaleHover,
    /// A branch is where the graph can't split the segment.
    GraphRefused,
    BadSave,
}

impl Refusal {
    pub fn name(&self) -> &'static str {
        match self {
            Refusal::UnknownJoint => "unknownJoint",
            Refusal::UnknownSegment => "unknownSegment",
            Refusal::OutOfRange => "outOfRange",
            Refusal::ProtectedSegment => "protectedSegment",
            Refusal::SoleConnection => "soleConnection",
            Refusal::AlreadyJoined => "alreadyJoined",
            Refusal::SlopedSegment => "slopedSegment",
            Refusal::BadParameter => "badParameter",
            Refusal::SameEnds => "sameEnds",
            Refusal::BadControlPoints => "badControlPoints",
            Refusal::BadValue => "badValue",
            Refusal::Incomplete => "incomplete",
            Refusal::ExtendAngle => "extendAngle",
            Refusal::GaugeMismatch => "gaugeMismatch",
            Refusal::SlopedBranch => "slopedBranch",
            Refusal::StaleHover => "staleHover",
            Refusal::GraphRefused => "graphRefused",
            Refusal::BadSave => "badSave",
        }
    }
}

/// Whether a segment may be neither removed, split nor moved in height.
pub type Protected<'a> = &'a dyn Fn(u32) -> bool;

pub enum Entity {
    Joint(u32),
    Segment(u32),
}

struct Revised<T> {
    value: T,
    revision: u64,
}

pub struct TrackGraph {
    /// Style given to segments laid from now on.
    pub new_segment_style: SegmentStyle,
    /// Metres added to the reach of snapping beside track. A negative value or
    /// NaN counts as 0.
    pub projection_buffer: f64,
    /// Reach of snapping to joints and curves in metres, in place of the
    /// one that follows from the gauge and bed width. A value that isn't a
    /// finite number above 0 counts as unset.
    pub snap_distance: Option<f64>,
    joints: Store<Revised<Joint>>,
    segments: Store<Revised<Segment>>,
    pub(crate) index: SpatialIndex,
    changes: Vec<Change>,
    last_revision: u64,
}

/// `Math.round`, which takes halves up, also below zero.
pub(crate) fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// Rounds to two decimals. Adding zero turns -0 into 0.
pub(crate) fn round_hundredths(value: f64) -> f64 {
    js_round(value * 100.0) / 100.0 + 0.0
}

/// The height as it is stored, or a refusal if it is outside the range.
fn checked_height(metres: f64) -> Result<f64, Refusal> {
    let height = round_hundredths(metres);
    if height.abs() <= HEIGHT_LIMIT {
        Ok(height)
    } else {
        Err(Refusal::OutOfRange)
    }
}

fn put<T>(
    store: &mut Store<Revised<T>>,
    items: Vec<(u32, T)>,
    last_revision: &mut u64,
) -> crate::Result<()> {
    store.insert_with_numbers(items.into_iter().map(|(n, value)| {
        *last_revision += 1;
        let revision = *last_revision;
        (n, Revised { value, revision })
    }))
}

/// Adds to a list that stands for a JavaScript `Set`.
fn add(set: &mut Vec<u32>, n: u32) {
    if !set.contains(&n) {
        set.push(n);
    }
}

impl Joint {
    fn bare(position: Point, tangent: Point, elevation: f64) -> Joint {
        Joint {
            position,
            tangent,
            elevation,
            connections: Vec::new(),
            along: Vec::new(),
            against: Vec::new(),
        }
    }

    /// Like `Map.set`: a neighbour already listed keeps its place.
    fn connect(&mut self, neighbour: u32, segment: u32) {
        match self.connections.iter_mut().find(|c| c.0 == neighbour) {
            Some(connection) => connection.1 = segment,
            None => self.connections.push((neighbour, segment)),
        }
    }

    fn disconnect(&mut self, neighbour: u32) {
        self.connections.retain(|c| c.0 != neighbour);
    }

    fn side(&mut self, along: bool) -> &mut Vec<u32> {
        if along {
            &mut self.along
        } else {
            &mut self.against
        }
    }

    /// Puts `new`, reached by `segment`, in the place of the neighbour `old`
    /// after a split.
    fn replace(&mut self, old: u32, new: u32, segment: u32, along: bool) {
        self.connect(new, segment);
        self.disconnect(old);
        let side = self.side(along);
        side.retain(|&n| n != old);
        add(side, new);
    }

    /// Whether `neighbour` is alone on its side of a switch.
    fn needs(&self, neighbour: u32) -> bool {
        let alone = |side: &[u32], other: &[u32]| side == [neighbour] && other.len() > 1;
        alone(&self.along, &self.against) || alone(&self.against, &self.along)
    }
}

impl TrackGraph {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        TrackGraph {
            new_segment_style: SegmentStyle::default(),
            projection_buffer: 0.5,
            snap_distance: None,
            joints: Store::new(INITIAL_CAPACITY),
            segments: Store::new(INITIAL_CAPACITY),
            index: SpatialIndex::new(),
            changes: Vec::new(),
            last_revision: 0,
        }
    }

    pub fn joint(&self, n: u32) -> Option<&Joint> {
        self.joints.get(n).map(|joint| &joint.value)
    }

    pub fn segment(&self, n: u32) -> Option<&Segment> {
        self.segments.get(n).map(|segment| &segment.value)
    }

    pub fn joint_numbers(&self) -> Vec<u32> {
        self.joints.numbers()
    }

    pub fn segment_numbers(&self) -> Vec<u32> {
        self.segments.numbers()
    }

    /// Whether exactly one segment meets the joint.
    pub fn is_track_end(&self, joint: u32) -> bool {
        self.joint(joint)
            .is_some_and(|j| j.along.len() + j.against.len() == 1 && j.connections.len() == 1)
    }

    /// Makes a joint with no track. The height is rounded to 0.01 m.
    pub fn create_joint(
        &mut self,
        position: Point,
        tangent: Point,
        elevation: f64,
    ) -> Result<u32, Refusal> {
        if !position.iter().chain(&tangent).all(|&v| valid_coord(v)) {
            return Err(Refusal::BadValue);
        }
        let elevation = checked_height(elevation)?;
        Ok(self.add_joint(Joint::bare(position, tangent, elevation)))
    }

    /// Lays a segment from joint `a` to joint `b` with one or two control
    /// points between them. This is the low-level call: it does not check
    /// tangents, gauges or slopes. The laying session does, except for the
    /// direction at the end of a straight line.
    pub fn connect_joints(
        &mut self,
        a: u32,
        b: u32,
        controls: &[Point],
        gauge: f64,
    ) -> Result<u32, Refusal> {
        let start = self.joint(a).ok_or(Refusal::UnknownJoint)?;
        let end = self.joint(b).ok_or(Refusal::UnknownJoint)?;
        if start.connections.iter().any(|c| c.0 == b) {
            return Err(Refusal::AlreadyJoined);
        }
        let [p, q] = [start.position, end.position];
        if a == b || norm([q[0] - p[0], q[1] - p[1]]) <= SAME_PLACE {
            return Err(Refusal::SameEnds);
        }
        if !matches!(controls.len(), 1 | 2) {
            return Err(Refusal::BadControlPoints);
        }
        if !(gauge.is_finite() && gauge > 0.0) {
            return Err(Refusal::BadValue);
        }
        let curve = Curve::new(&[&[p], controls, &[q]].concat()).map_err(|_| Refusal::BadValue)?;

        let start_along = aligned(start.tangent, unit(curve.derivative(0.0)));
        let end_along = !aligned(end.tangent, unit(curve.derivative(1.0)));
        // These are joint numbers where segment numbers are meant. TypeScript
        // does the same, and saved `splits` depend on it.
        let excluded = [&start.along, &start.against, &end.along, &end.against];
        let (from, to) = (start.elevation, end.elevation);
        let splits = self.compute_splits(&curve, from, to, |n, _| {
            excluded.iter().any(|joints| joints.contains(&n))
        });

        // A stored bed width counts as the track's footprint when snapping.
        let style = normalize_style(self.new_segment_style.clone());
        let laid = self.add_segment(Segment {
            curve,
            start: a,
            end: b,
            from,
            to,
            gauge,
            splits,
            style,
        });
        for (joint, neighbour, along) in [(a, b, start_along), (b, a, end_along)] {
            self.edit_joint(joint, |joint| {
                joint.connect(neighbour, laid);
                add(joint.side(along), neighbour);
            });
        }
        self.changes.push(Change::Added(laid));
        Ok(laid)
    }

    /// Whether `split_segment` would split the segment there: it, and the joints
    /// at its start and end, or the refusal.
    pub(crate) fn check_split(
        &self,
        segment: u32,
        t: f64,
        protected: Protected,
    ) -> Result<(&Segment, &Joint, &Joint), Refusal> {
        let old = self.segment(segment).ok_or(Refusal::UnknownSegment)?;
        if !(t > 0.0 && t < 1.0) {
            return Err(Refusal::BadParameter);
        }
        let point = old.curve.at(t);
        let at_an_end = [0.0, 1.0].into_iter().any(|end| {
            let q = old.curve.at(end);
            norm([point[0] - q[0], point[1] - q[1]]) <= SAME_PLACE
        });
        if at_an_end {
            return Err(Refusal::BadParameter);
        }
        if protected(segment) {
            return Err(Refusal::ProtectedSegment);
        }
        let start = self.joint(old.start).ok_or(Refusal::UnknownJoint)?;
        let end = self.joint(old.end).ok_or(Refusal::UnknownJoint)?;
        if start.elevation != end.elevation {
            return Err(Refusal::SlopedSegment);
        }
        Ok((old, start, end))
    }

    /// Puts a joint into a flat segment at `t`, between 0 and 1 and more than
    /// 1 mm from either end, and returns its number. Two new segments take the
    /// place of the old one.
    pub fn split_segment(
        &mut self,
        segment: u32,
        t: f64,
        protected: Protected,
    ) -> Result<u32, Refusal> {
        let (old, start_joint, end_joint) = self.check_split(segment, t, protected)?;
        let (start, end) = (old.start, old.end);
        let point = old.curve.at(t);
        let height = start_joint.elevation;
        let start_along = aligned(start_joint.tangent, old.curve.derivative(0.0));
        let end_along = !aligned(end_joint.tangent, old.curve.derivative(1.0));
        let (first_curve, second_curve) = old.curve.split(t);
        let tangent = unit(first_curve.derivative(1.0));
        let (gauge, style) = (old.gauge, old.style.clone());

        let joint = self.add_joint(Joint::bare(point, tangent, height));
        self.drop_segment(segment);
        let mut add_half = |curve: Curve, start: u32, end: u32| {
            let splits = self.compute_splits(&curve, height, height, |_, _| false);
            self.add_segment(Segment {
                curve,
                start,
                end,
                from: height,
                to: height,
                gauge,
                splits,
                style: style.clone(),
            })
        };
        let first = add_half(first_curve, start, joint);
        let second = add_half(second_curve, joint, end);

        self.edit_joint(joint, |middle| {
            middle.connect(start, first);
            middle.connect(end, second);
            middle.against.push(start);
            middle.along.push(end);
        });
        self.edit_joint(start, |j| j.replace(end, joint, first, start_along));
        self.edit_joint(end, |j| j.replace(start, joint, second, end_along));
        self.changes.push(Change::Split {
            old: segment,
            t,
            first,
            second,
            joint,
        });
        Ok(joint)
    }

    /// Removes a segment, and its joints if no other track meets them.
    pub fn remove_segment(&mut self, segment: u32, protected: Protected) -> Result<(), Refusal> {
        let old = self.segment(segment).ok_or(Refusal::UnknownSegment)?;
        if protected(segment) {
            return Err(Refusal::ProtectedSegment);
        }
        let (start, end) = (old.start, old.end);
        let start_joint = self.joint(start).ok_or(Refusal::UnknownJoint)?;
        let end_joint = self.joint(end).ok_or(Refusal::UnknownJoint)?;
        if start_joint.needs(end) || end_joint.needs(start) {
            return Err(Refusal::SoleConnection);
        }

        self.drop_segment(segment);
        for (joint, neighbour) in [(start, end), (end, start)] {
            self.edit_joint(joint, |joint| {
                joint.disconnect(neighbour);
                joint.along.retain(|&n| n != neighbour);
                joint.against.retain(|&n| n != neighbour);
            });
        }
        for joint in [start, end] {
            if self.joint(joint).is_some_and(|j| j.connections.is_empty()) {
                self.joints.remove(joint);
            }
        }
        self.changes.push(Change::Removed(segment));
        Ok(())
    }

    /// Moves a joint to a height, rounded to 0.01 m, with the ends of the
    /// segments that meet it. The segments keep their numbers. The laying
    /// rules are not checked, so a switch can be left with a sloped branch.
    pub fn set_joint_elevation(
        &mut self,
        joint: u32,
        metres: f64,
        protected: Protected,
    ) -> Result<(), Refusal> {
        let height = checked_height(metres)?;
        let moved = self.joint(joint).ok_or(Refusal::UnknownJoint)?;
        // Not `add`, which scans: a damaged save can give a joint a million
        // connections.
        let mut seen = HashSet::new();
        let segments: Vec<u32> = moved
            .connections
            .iter()
            .map(|connection| connection.1)
            .filter(|&n| seen.insert(n))
            .collect();
        if segments.iter().any(|&n| protected(n)) {
            return Err(Refusal::ProtectedSegment);
        }
        if moved.elevation == height {
            return Ok(());
        }

        self.edit_joint(joint, |joint| joint.elevation = height);
        for n in segments {
            let Some(segment) = self.segment(n) else {
                continue;
            };
            let from = if segment.start == joint {
                height
            } else {
                segment.from
            };
            let to = if segment.end == joint {
                height
            } else {
                segment.to
            };
            self.set_segment_heights(n, from, to);
        }
        Ok(())
    }

    /// Removes all joints and segments. The settings stay.
    pub fn clear(&mut self) {
        self.joints = Store::new(INITIAL_CAPACITY);
        self.segments = Store::new(INITIAL_CAPACITY);
        self.index = SpatialIndex::new();
        self.changes.push(Change::Replaced);
    }

    /// Swaps in a loaded graph, listed in the order given. Revisions carry on,
    /// so that nothing held from before matches. The numbers must be free of
    /// repeats and within `MAX_NUMBER`, as `load_json` checks.
    pub(crate) fn replace(
        &mut self,
        joints: Vec<(u32, Joint)>,
        segments: Vec<(u32, Segment)>,
    ) -> crate::Result<()> {
        // The stores are emptied one by one, not made anew: TypeScript does
        // this, and it decides which numbers are handed out after the load.
        for n in self.segment_numbers() {
            self.segments.remove(n);
        }
        for n in self.joint_numbers() {
            self.joints.remove(n);
        }
        // An emptied index is the same as a new one, and removing from it
        // entry by entry takes seconds on a large layout.
        let mut index = SpatialIndex::new();
        put(&mut self.joints, joints, &mut self.last_revision)?;
        for (n, segment) in &segments {
            index.insert(segment.curve.bounds(), *n);
        }
        put(&mut self.segments, segments, &mut self.last_revision)?;
        self.index = index;
        self.changes.push(Change::Replaced);
        Ok(())
    }

    /// What has changed since the last call, in order.
    pub fn take_changes(&mut self) -> Vec<Change> {
        std::mem::take(&mut self.changes)
    }

    /// A number that no other joint or segment has had, and that changes with
    /// a segment's heights or a joint's height or connections. It tells a
    /// joint or segment from a later one that reuses its number.
    pub fn revision(&self, entity: Entity) -> Option<u64> {
        match entity {
            Entity::Joint(n) => self.joints.get(n).map(|joint| joint.revision),
            Entity::Segment(n) => self.segments.get(n).map(|segment| segment.revision),
        }
    }

    fn next_revision(&mut self) -> u64 {
        self.last_revision += 1;
        self.last_revision
    }

    fn add_joint(&mut self, joint: Joint) -> u32 {
        let revision = self.next_revision();
        self.joints.insert(Revised {
            value: joint,
            revision,
        })
    }

    fn edit_joint(&mut self, n: u32, edit: impl FnOnce(&mut Joint)) {
        let revision = self.next_revision();
        if let Some(joint) = self.joints.get_mut(n) {
            edit(&mut joint.value);
            joint.revision = revision;
        }
    }

    fn add_segment(&mut self, segment: Segment) -> u32 {
        let bounds = segment.curve.bounds();
        let revision = self.next_revision();
        let n = self.segments.insert(Revised {
            value: segment,
            revision,
        });
        self.index.insert(bounds, n);
        n
    }

    fn drop_segment(&mut self, n: u32) {
        if let Some(segment) = self.segments.remove(n) {
            self.index.remove(segment.value.curve.bounds(), n);
        }
    }

    fn set_segment_heights(&mut self, n: u32, from: f64, to: f64) {
        let Some(segment) = self.segment(n) else {
            return;
        };
        let curve = &segment.curve;
        let ends = [(segment.start, curve.at(0.0)), (segment.end, curve.at(1.0))];
        // Track at the same joints only touches this segment there. The
        // segment itself is among them.
        let neighbours = ends.map(|(joint, at)| self.segments_at_joint(joint, at));
        let splits = self.compute_splits(curve, from, to, |n, _| {
            neighbours.iter().any(|at_joint| at_joint.contains(&n))
        });
        let bounds = curve.bounds();

        let revision = self.next_revision();
        if let Some(segment) = self.segments.get_mut(n) {
            segment.value.from = from;
            segment.value.to = to;
            segment.value.splits = splits;
            segment.revision = revision;
        }
        // The box is the same, but TypeScript puts the entry in anew, which
        // changes the order in which searches find it.
        self.index.remove(bounds, n);
        self.index.insert(bounds, n);
        self.changes.push(Change::ElevationChanged(n));
    }

    /// Where a segment along `curve` between two heights is cut: halfway
    /// between each crossing and the one before it. Flat track is cut only
    /// where sloped track crosses it.
    fn compute_splits(
        &self,
        curve: &Curve,
        from: f64,
        to: f64,
        excluded: impl Fn(u32, &Segment) -> bool,
    ) -> Vec<f64> {
        let mut crossings = Vec::new();
        for n in self.index.search(curve.bounds()) {
            let Some(other) = self.segment(n) else {
                continue;
            };
            let both_flat = from == to && other.from == other.to;
            if both_flat || excluded(n, other) {
                continue;
            }
            // Asked of the other curve, as in TypeScript: the order of the
            // hits decides which of several near ones are kept.
            let hits = other.curve.intersections(curve);
            crossings.extend(hits.into_iter().map(|(_, t)| t));
        }
        crossings.sort_by(f64::total_cmp);

        let mut previous = 0.0;
        crossings
            .into_iter()
            .map(|t| {
                let middle = round_hundredths((t + previous) / 2.0);
                previous = t;
                middle
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GAUGE: f64 = 1.067;
    const FREE: Protected = &|_| false;

    fn joints(graph: &mut TrackGraph, a: Point, b: Point, from: f64, to: f64) -> (u32, u32) {
        let tangent = unit([b[0] - a[0], b[1] - a[1]]);
        (
            graph.create_joint(a, tangent, from).unwrap(),
            graph.create_joint(b, tangent, to).unwrap(),
        )
    }

    fn join(graph: &mut TrackGraph, a: u32, b: u32) -> Result<u32, Refusal> {
        let (p, q) = (
            graph.joint(a).unwrap().position,
            graph.joint(b).unwrap().position,
        );
        let middle = [(p[0] + q[0]) / 2.0, (p[1] + q[1]) / 2.0];
        graph.connect_joints(a, b, &[middle], GAUGE)
    }

    fn slope(graph: &mut TrackGraph, a: Point, b: Point, from: f64, to: f64) -> u32 {
        let (start, end) = joints(graph, a, b, from, to);
        join(graph, start, end).unwrap()
    }

    fn line(graph: &mut TrackGraph, a: Point, b: Point) -> u32 {
        slope(graph, a, b, 0.0, 0.0)
    }

    /// Everything an edit could change, for checking that a refusal didn't.
    fn snapshot(graph: &TrackGraph) -> String {
        let mut text = String::new();
        for n in graph.joint_numbers() {
            let revision = graph.revision(Entity::Joint(n));
            text += &format!("{n} {:?} {revision:?}\n", graph.joint(n).unwrap());
        }
        for n in graph.segment_numbers() {
            let s = graph.segment(n).unwrap();
            let revision = graph.revision(Entity::Segment(n));
            let points = s.curve.points();
            text += &format!("{n} {points:?} {} {} {} {}", s.start, s.end, s.from, s.to);
            text += &format!(" {} {:?} {:?} {revision:?}\n", s.gauge, s.splits, s.style);
        }
        text + &format!("{:?}", graph.changes)
    }

    /// A stem from the west into joint 1, and two legs leaving it eastwards.
    fn switch() -> (TrackGraph, [u32; 3]) {
        let mut graph = TrackGraph::new();
        let stem = line(&mut graph, [0., 0.], [100., 0.]);
        let mut leg = |y: f64| {
            let end = graph.create_joint([200., y], [1., 0.], 0.0).unwrap();
            graph.connect_joints(1, end, &[[150., 0.]], GAUGE).unwrap()
        };
        let legs = [leg(0.0), leg(20.0)];
        (graph, [stem, legs[0], legs[1]])
    }

    #[test]
    fn connects_and_files_directions() {
        let mut graph = TrackGraph::new();
        assert_eq!(line(&mut graph, [0., 0.], [100., 0.]), 0);
        let (start, end) = (graph.joint(0).unwrap(), graph.joint(1).unwrap());
        assert_eq!((&start.along[..], &start.against[..]), (&[1][..], &[][..]));
        assert_eq!((&end.along[..], &end.against[..]), (&[][..], &[0][..]));
        assert_eq!(start.connections, [(1, 0)]);
        assert_eq!(end.connections, [(0, 0)]);
        assert!(graph.is_track_end(0) && graph.is_track_end(1));
        assert!(!graph.is_track_end(2));
        assert_eq!(graph.take_changes(), [Change::Added(0)]);
        assert_eq!(graph.take_changes(), []);

        // Laid the other way, against both tangents.
        let (a, b) = joints(&mut graph, [0., 50.], [100., 50.], 0.0, 0.0);
        join(&mut graph, b, a).unwrap();
        assert_eq!(graph.joint(b).unwrap().against, [a]);
        assert_eq!(graph.joint(a).unwrap().along, [b]);
    }

    #[test]
    fn refuses_bad_joints() {
        let mut graph = TrackGraph::new();
        for (position, tangent, elevation, refusal) in [
            ([f64::NAN, 0.], [1., 0.], 0.0, Refusal::BadValue),
            ([0., 0.], [f64::INFINITY, 0.], 0.0, Refusal::BadValue),
            ([0., 0.], [1., 0.], 201.0, Refusal::OutOfRange),
            ([0., 0.], [1., 0.], f64::NAN, Refusal::OutOfRange),
        ] {
            let result = graph.create_joint(position, tangent, elevation);
            assert_eq!(result, Err(refusal));
        }
        assert_eq!(graph.joint_numbers(), [0; 0]);
        let joint = graph.create_joint([0., 0.], [1., 0.], -0.004).unwrap();
        let elevation = graph.joint(joint).unwrap().elevation;
        assert!(elevation == 0.0 && elevation.is_sign_positive());
    }

    #[test]
    fn refuses_bad_connections() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        let near = graph.create_joint([0., 0.0005], [1., 0.], 0.0).unwrap();
        let far = graph.create_joint([0., 50.], [1., 0.], 0.0).unwrap();
        let before = snapshot(&graph);
        let mid = [50., 0.];
        let nan = [f64::NAN, 0.];
        let cases: [(u32, u32, &[Point], f64, Refusal); 12] = [
            (0, 9, &[mid], GAUGE, Refusal::UnknownJoint),
            (9, 0, &[mid], GAUGE, Refusal::UnknownJoint),
            (0, 1, &[mid], GAUGE, Refusal::AlreadyJoined),
            (1, 0, &[mid], GAUGE, Refusal::AlreadyJoined),
            (0, 0, &[mid], GAUGE, Refusal::SameEnds),
            (0, near, &[mid], GAUGE, Refusal::SameEnds),
            (0, far, &[mid; 3], GAUGE, Refusal::BadControlPoints),
            (0, far, &[], GAUGE, Refusal::BadControlPoints),
            (0, far, &[mid], 0.0, Refusal::BadValue),
            (0, far, &[mid], f64::NAN, Refusal::BadValue),
            (0, far, &[mid], f64::INFINITY, Refusal::BadValue),
            (0, far, &[nan], GAUGE, Refusal::BadValue),
        ];
        for (a, b, controls, gauge, refusal) in cases {
            let result = graph.connect_joints(a, b, controls, gauge);
            assert_eq!(result, Err(refusal));
            assert_eq!(snapshot(&graph), before);
        }
    }

    #[test]
    fn connect_does_not_check_tangent_gauge_or_slope() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        let end = graph.create_joint([200., 100.], [1., 0.], 5.0).unwrap();
        let laid = graph.connect_joints(1, end, &[[150., 50.]], 1.435).unwrap();
        let segment = graph.segment(laid).unwrap();
        assert_eq!((segment.from, segment.to), (0.0, 5.0));
        assert_eq!(segment.gauge, 1.435);
    }

    #[test]
    fn stores_the_bed_width_only_with_a_bed() {
        let mut graph = TrackGraph::new();
        graph.new_segment_style.bed_width = Some(4.0);
        let bare = line(&mut graph, [0., 0.], [100., 0.]);
        graph.new_segment_style.bed = true;
        let bedded = line(&mut graph, [0., 50.], [100., 50.]);
        assert_eq!(graph.segment(bare).unwrap().style.bed_width, None);
        assert_eq!(graph.segment(bedded).unwrap().style.bed_width, Some(4.0));
    }

    #[test]
    fn splits_flat_track() {
        let mut graph = TrackGraph::new();
        graph.new_segment_style.electrified = true;
        let (a, b) = joints(&mut graph, [0., 0.], [100., 0.], 2.0, 2.0);
        let old = graph.connect_joints(a, b, &[[50., 0.]], 1.435).unwrap();
        // The halves take the segment's style, not the one for new segments.
        graph.new_segment_style = SegmentStyle::default();
        graph.take_changes();

        let joint = graph.split_segment(old, 0.25, FREE).unwrap();
        assert_eq!(joint, 2);
        assert_eq!(
            graph.take_changes(),
            [Change::Split {
                old,
                t: 0.25,
                first: 1,
                second: 2,
                joint
            }]
        );
        assert!(graph.segment(old).is_none());
        assert_eq!(graph.segment_numbers(), [1, 2]);
        for (n, start, end) in [(1, a, joint), (2, joint, b)] {
            let half = graph.segment(n).unwrap();
            assert_eq!((half.start, half.end), (start, end));
            assert_eq!((half.from, half.to, half.gauge), (2.0, 2.0, 1.435));
            assert!(half.style.electrified);
        }

        let middle = graph.joint(joint).unwrap();
        assert_eq!(middle.position, [25., 0.]);
        assert_eq!(middle.tangent, [1., 0.]);
        assert_eq!(middle.elevation, 2.0);
        assert_eq!(middle.connections, [(a, 1), (b, 2)]);
        assert_eq!((&middle.along, &middle.against), (&vec![b], &vec![a]));
        assert_eq!(graph.joint(a).unwrap().connections, [(joint, 1)]);
        assert_eq!(graph.joint(a).unwrap().along, [joint]);
        assert_eq!(graph.joint(b).unwrap().connections, [(joint, 2)]);
        assert_eq!(graph.joint(b).unwrap().against, [joint]);
    }

    #[test]
    fn a_split_moves_the_neighbour_to_the_end_of_the_lists() {
        let (mut graph, [_, straight, _]) = switch();
        assert_eq!(graph.joint(1).unwrap().along, [2, 3]);
        let joint = graph.split_segment(straight, 0.5, FREE).unwrap();
        let toe = graph.joint(1).unwrap();
        assert_eq!(toe.along, [3, joint]);
        let neighbours: Vec<u32> = toe.connections.iter().map(|c| c.0).collect();
        assert_eq!(neighbours, [0, 3, joint]);
    }

    #[test]
    fn refuses_split() {
        let mut graph = TrackGraph::new();
        let flat = line(&mut graph, [0., 0.], [100., 0.]);
        let sloped = slope(&mut graph, [0., 50.], [100., 50.], 0.0, 1.0);
        let before = snapshot(&graph);
        for (segment, t, protected, refusal) in [
            (flat, 0.0, FREE, Refusal::BadParameter),
            (flat, 1.0, FREE, Refusal::BadParameter),
            (flat, f64::NAN, FREE, Refusal::BadParameter),
            // Within 1 mm of an end, which would leave a half with no length.
            (flat, 1e-17, FREE, Refusal::BadParameter),
            (flat, 5e-6, FREE, Refusal::BadParameter),
            (flat, 1.0 - 5e-6, FREE, Refusal::BadParameter),
            (sloped, 0.5, FREE, Refusal::SlopedSegment),
            (flat, 0.5, &|n| n == flat, Refusal::ProtectedSegment),
            (9, 0.5, FREE, Refusal::UnknownSegment),
        ] {
            assert_eq!(graph.split_segment(segment, t, protected), Err(refusal));
            assert_eq!(snapshot(&graph), before);
        }
    }

    #[test]
    fn splits_just_over_a_millimetre_from_an_end() {
        let mut graph = TrackGraph::new();
        let flat = line(&mut graph, [0., 0.], [100., 0.]);
        assert!(graph.split_segment(flat, 2e-5, FREE).is_ok());
    }

    #[test]
    fn a_split_with_no_spare_number_reuses_the_old_one() {
        let mut graph = TrackGraph::new();
        for i in 0..10 {
            let y = 10.0 * f64::from(i);
            line(&mut graph, [0., y], [100., y]);
        }
        graph.take_changes();
        let joint = graph.split_segment(4, 0.5, FREE).unwrap();
        assert_eq!(
            graph.take_changes(),
            [Change::Split {
                old: 4,
                t: 0.5,
                first: 4,
                second: 10,
                joint
            }]
        );
    }

    #[test]
    fn removes_and_drops_bare_joints() {
        let mut graph = TrackGraph::new();
        let segment = line(&mut graph, [0., 0.], [100., 0.]);
        graph.take_changes();
        let before = snapshot(&graph);
        let refused = graph.remove_segment(segment, &|_| true);
        assert_eq!(refused, Err(Refusal::ProtectedSegment));
        assert_eq!(snapshot(&graph), before);
        assert_eq!(graph.remove_segment(9, FREE), Err(Refusal::UnknownSegment));
        assert_eq!(snapshot(&graph), before);

        graph.remove_segment(segment, FREE).unwrap();
        assert_eq!(graph.joint_numbers(), [0; 0]);
        assert_eq!(graph.segment_numbers(), [0; 0]);
        assert_eq!(graph.take_changes(), [Change::Removed(0)]);
    }

    #[test]
    fn keeps_the_single_side_of_a_switch() {
        let (mut graph, [stem, _, leg]) = switch();
        let before = snapshot(&graph);
        let refused = graph.remove_segment(stem, FREE);
        assert_eq!(refused, Err(Refusal::SoleConnection));
        assert_eq!(snapshot(&graph), before);

        assert_eq!(graph.remove_segment(leg, FREE), Ok(()));
        let toe = graph.joint(1).unwrap();
        assert_eq!((&toe.along, &toe.against), (&vec![2], &vec![0]));
        assert_eq!(toe.connections.len(), 2);
        assert!(graph.joint(3).is_none());
        assert_eq!(graph.remove_segment(stem, FREE), Ok(()));
    }

    #[test]
    fn changes_height_in_place() {
        let (mut graph, segments) = switch();
        graph.take_changes();
        assert_eq!(graph.set_joint_elevation(1, 200.004, FREE), Ok(()));
        assert_eq!(graph.joint(1).unwrap().elevation, 200.0);
        assert_eq!(graph.take_changes(), segments.map(Change::ElevationChanged));
        let heights = segments.map(|n| {
            let segment = graph.segment(n).unwrap();
            (segment.from, segment.to)
        });
        assert_eq!(heights, [(0.0, 200.0), (200.0, 0.0), (200.0, 0.0)]);

        assert_eq!(graph.set_joint_elevation(1, 200.0, FREE), Ok(()));
        assert_eq!(graph.take_changes(), []);
        let before = snapshot(&graph);
        for (joint, metres, protected, refusal) in [
            (1, 201.0, FREE, Refusal::OutOfRange),
            (1, f64::NAN, FREE, Refusal::OutOfRange),
            (9, 1.0, FREE, Refusal::UnknownJoint),
            (1, 1.0, &|n| n == segments[2], Refusal::ProtectedSegment),
        ] {
            let result = graph.set_joint_elevation(joint, metres, protected);
            assert_eq!(result, Err(refusal));
            assert_eq!(snapshot(&graph), before);
        }
    }

    #[test]
    fn splits_at_crossings_that_heights_make() {
        let mut graph = TrackGraph::new();
        let low = line(&mut graph, [0., 0.], [100., 0.]);
        let flat = line(&mut graph, [50., -50.], [50., 50.]);
        assert_eq!(graph.segment(flat).unwrap().splits, [0.0; 0]);
        // The new slope crosses `flat` at its middle, seen as several hits.
        let ramp = slope(&mut graph, [0., 20.], [100., 20.], 0.0, 5.0);
        let splits = &graph.segment(ramp).unwrap().splits;
        assert_eq!(splits[0], 0.25);
        assert!(splits[1..].iter().all(|&t| (t - 0.5).abs() < 0.02));
        // Lifting an end recomputes a segment's own splits.
        graph.set_joint_elevation(0, 3.0, FREE).unwrap();
        assert_eq!(graph.segment(low).unwrap().splits[0], 0.25);
        graph.set_joint_elevation(0, 0.0, FREE).unwrap();
        assert_eq!(graph.segment(low).unwrap().splits, [0.0; 0]);
    }

    #[test]
    fn neighbours_are_not_crossings_when_a_height_changes() {
        let mut graph = TrackGraph::new();
        let first = line(&mut graph, [0., 0.], [100., 0.]);
        let end = graph.create_joint([200., 0.], [1., 0.], 0.0).unwrap();
        let second = join(&mut graph, 1, end).unwrap();
        graph.set_joint_elevation(1, 5.0, FREE).unwrap();
        assert_eq!(graph.segment(first).unwrap().splits, [0.0; 0]);
        assert_eq!(graph.segment(second).unwrap().splits, [0.0; 0]);
    }

    #[test]
    fn connecting_excludes_joint_numbers_as_segments() {
        // The known oddity: joint 1 neighbours joint 0, so segment 0 is left
        // out of the check for track laid from joint 1.
        let crossed = |spare: u32| {
            let mut graph = TrackGraph::new();
            for i in 0..spare {
                let y = 500.0 + f64::from(i);
                line(&mut graph, [0., y], [1., y]);
            }
            let first = line(&mut graph, [0., 0.], [100., 0.]);
            let end = graph.create_joint([50., 0.], [1., 0.], 5.0).unwrap();
            let start = graph.segment(first).unwrap().end;
            let laid = graph.connect_joints(start, end, &[[90., 90.]], GAUGE);
            !graph.segment(laid.unwrap()).unwrap().splits.is_empty()
        };
        assert!(!crossed(0));
        assert!(crossed(1));
    }

    #[test]
    fn revision_survives_number_reuse() {
        let mut graph = TrackGraph::new();
        // With all ten numbers in use, a removed one is the next handed out.
        for i in 0..10 {
            let y = 10.0 * f64::from(i);
            line(&mut graph, [0., y], [100., y]);
        }
        let old = graph.revision(Entity::Segment(4));
        graph.remove_segment(4, FREE).unwrap();
        assert_eq!(graph.revision(Entity::Segment(4)), None);
        assert_eq!(line(&mut graph, [0., 40.], [100., 40.]), 4);
        assert!(graph.revision(Entity::Segment(4)).is_some());
        assert_ne!(graph.revision(Entity::Segment(4)), old);
    }

    #[test]
    fn revisions_follow_changes() {
        let mut graph = TrackGraph::new();
        let first = line(&mut graph, [0., 0.], [100., 0.]);
        let end = graph.create_joint([200., 0.], [1., 0.], 0.0).unwrap();
        let revisions = |graph: &TrackGraph| {
            [
                graph.revision(Entity::Joint(0)),
                graph.revision(Entity::Joint(1)),
                graph.revision(Entity::Segment(first)),
            ]
        };
        let before = revisions(&graph);
        let second = join(&mut graph, 1, end).unwrap();
        let joined = revisions(&graph);
        assert_eq!((joined[0], joined[2]), (before[0], before[2]));
        assert_ne!(joined[1], before[1]);

        graph.set_joint_elevation(1, 1.0, FREE).unwrap();
        let raised = revisions(&graph);
        assert_eq!(raised[0], joined[0]);
        assert_ne!(raised[1], joined[1]);
        assert_ne!(raised[2], joined[2]);

        graph.remove_segment(second, FREE).unwrap();
        assert_ne!(revisions(&graph)[1], raised[1]);
    }

    #[test]
    fn clear_empties_the_graph_and_keeps_the_settings() {
        let mut graph = TrackGraph::new();
        graph.snap_distance = Some(20.0);
        line(&mut graph, [0., 0.], [100., 0.]);
        let old = graph.revision(Entity::Joint(0));
        graph.clear();
        assert_eq!(graph.joint_numbers(), [0; 0]);
        assert_eq!(graph.segment_numbers(), [0; 0]);
        assert_eq!(graph.snap_distance, Some(20.0));
        assert_eq!(graph.take_changes(), [Change::Added(0), Change::Replaced]);
        assert_eq!(line(&mut graph, [0., 0.], [100., 0.]), 0);
        assert_ne!(graph.revision(Entity::Joint(0)), old);
    }

    #[test]
    fn refusals_are_named_in_lower_camel_case() {
        assert_eq!(Refusal::SameEnds.name(), "sameEnds");
        assert_eq!(Refusal::BadControlPoints.name(), "badControlPoints");
        assert_eq!(Refusal::Incomplete.name(), "incomplete");
    }

    #[test]
    #[cfg_attr(debug_assertions, ignore = "timed in release builds")]
    fn a_joint_of_a_damaged_save_changes_height_quickly() {
        let connections: Vec<_> = (0..200_000u32).map(|n| [n, n]).collect();
        let save = serde_json::json!({
            "joints": [{
                "jointNumber": 0,
                "position": {"x": 0, "y": 0},
                "tangent": {"x": 1, "y": 0},
                "connections": connections,
                "direction": {"tangent": [], "reverseTangent": []},
                "elevation": 0,
            }],
            "segments": [],
        });
        let mut graph = TrackGraph::new();
        graph.load_json(&save.to_string()).unwrap();
        let started = std::time::Instant::now();
        graph.set_joint_elevation(0, 1.0, FREE).unwrap();
        let taken = started.elapsed();
        assert!(taken.as_secs_f64() < 1.0, "{taken:?}");
    }

    #[test]
    #[cfg_attr(debug_assertions, ignore = "timed in release builds")]
    fn laying_over_long_track_is_quick() {
        let mut graph = TrackGraph::new();
        let (a, b) = ([0., 0.], [3000., 0.]);
        line(&mut graph, a, b);
        // Sloped, because flat track on flat track isn't compared at all.
        let (start, end) = joints(&mut graph, a, b, 0.0, 10.0);
        let began = std::time::Instant::now();
        let laid = join(&mut graph, start, end).unwrap();
        assert!(began.elapsed().as_secs_f64() < 1.0);
        assert!(!graph.segment(laid).unwrap().splits.is_empty());
        assert!(graph.split_segment(0, 0.5, FREE).is_ok());
    }
}
