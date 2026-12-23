//! The drawing tool: hover a start, hover an end, look at the preview, commit.
//! Ported from src/editing/curve-engine.ts.
use crate::{
    aligned,
    graph::{js_round, round_hundredths, HEIGHT_LIMIT, SAME_PLACE},
    norm,
    preview::ShapeSettings,
    unit, valid_coord, Curve, End, Entity, Hit, Point, Protected, Refusal, TrackGraph,
};

/// The smallest height step, and the shortest preview with a gradient, in
/// metres.
const CENTIMETRE: f64 = 0.01;
/// Gauges this close, in metres, are the same.
const SAME_GAUGE: f64 = 1e-6;

/// The curve drawn before a commit. The commit lays it, except that in
/// straight-line mode this stops on the start's tangent even when the end has
/// snapped, while the commit runs on to the snapped point, as in TypeScript.
#[derive(Clone, Debug, PartialEq)]
pub struct Preview {
    pub controls: Vec<Point>,
    /// Whether the controls run from the laid end to the laid start.
    pub reversed: bool,
    /// Height at the first control point.
    pub from: f64,
    /// Height at the last control point.
    pub to: f64,
    /// Rise from the laid start to the end, in percent. None for a curve
    /// shorter than 0.01 m.
    pub gradient: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Laid {
    pub segment: u32,
    pub start_joint: u32,
    pub end_joint: u32,
    /// Where the track ended, for starting the next piece from.
    pub end_point: Point,
}

struct Hover {
    end: End,
    /// Of the joint or segment snapped to, when it was hovered.
    revision: Option<u64>,
}

/// The settings outlive a commit or cancel; the hovers don't.
pub struct LayingSession {
    start: Option<Hover>,
    end: Option<Hover>,
    preview: Option<Preview>,
    shape: ShapeSettings,
    gauge: f64,
    elevation: f64,
    elevation_step: f64,
}

/// A checked curve, ready to lay.
struct Plan {
    controls: Vec<Point>,
    start_tangent: Point,
    end_point: Point,
    end_tangent: Point,
}

impl LayingSession {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        LayingSession {
            start: None,
            end: None,
            preview: None,
            shape: ShapeSettings::new(),
            gauge: 1.067,
            elevation: 0.0,
            elevation_step: 1.0,
        }
    }

    /// Puts the start at `p`, or on what is under it, and drops the end and
    /// preview. TypeScript keeps them, and could lay the old curve from the new
    /// start.
    pub fn hover_start(&mut self, graph: &TrackGraph, p: Point) -> Result<(), Refusal> {
        let start = self.hover(graph, p)?;
        self.cancel();
        self.start = Some(start);
        Ok(())
    }

    /// Puts the end at `p`, or on what is under it, and makes the preview.
    /// Does nothing before there is a start.
    pub fn hover_end(&mut self, graph: &TrackGraph, p: Point) -> Result<(), Refusal> {
        let end = self.hover(graph, p)?;
        if self.start.is_some() {
            self.end = Some(end);
            self.redraw();
        }
        Ok(())
    }

    pub fn start(&self) -> Option<&End> {
        self.start.as_ref().map(|hover| &hover.end)
    }

    pub fn end(&self) -> Option<&End> {
        self.end.as_ref().map(|hover| &hover.end)
    }

    /// The graph may have changed since the hover; `commit` checks that.
    pub fn preview(&self) -> Option<&Preview> {
        self.preview.as_ref()
    }

    /// Lays the previewed curve and clears the hovers. A refusal clears them
    /// too, and leaves the graph as it was.
    pub fn commit(
        &mut self,
        graph: &mut TrackGraph,
        protected: Protected,
    ) -> Result<Laid, Refusal> {
        let hovers = (self.start.take(), self.end.take(), self.preview.take());
        let (Some(start), Some(end), Some(preview)) = hovers else {
            return Err(Refusal::Incomplete);
        };
        if [&start, &end].iter().any(|hover| hover.is_stale(graph)) {
            return Err(Refusal::StaleHover);
        }
        let (start, end) = (start.end, end.end);
        let plan = self.plan(graph, &start, &end, &preview, protected)?;

        // Nothing below is refused: `plan` has made every check.
        let start_joint = place(graph, &start, start.point(), plan.start_tangent)?;
        let end_joint = place(graph, &end, plan.end_point, plan.end_tangent)?;
        let segment = graph.connect_joints(start_joint, end_joint, &plan.controls, self.gauge)?;
        Ok(Laid {
            segment,
            start_joint,
            end_joint,
            end_point: plan.end_point,
        })
    }

    /// Clears the hovers and the preview.
    pub fn cancel(&mut self) {
        self.start = None;
        self.end = None;
        self.preview = None;
    }

    pub fn tension(&self) -> f64 {
        self.shape.tension()
    }

    /// How far curves follow their tangents: rounded to 0.1 and clamped to
    /// 0.1 to 3. Changes the present preview.
    pub fn set_tension(&mut self, v: f64) -> Result<(), Refusal> {
        if !v.is_finite() {
            return Err(Refusal::BadValue);
        }
        self.shape.set_tension(v);
        self.redraw();
        Ok(())
    }

    pub fn straight_line(&self) -> bool {
        self.shape.straight_line
    }

    /// Changes the present preview.
    pub fn set_straight_line(&mut self, on: bool) {
        // Redrawing can use up a flip, so not when nothing changes.
        if on != self.shape.straight_line {
            self.shape.straight_line = on;
            self.redraw();
        }
    }

    /// Leaves the start the other way. Changes the present preview.
    pub fn flip_start_tangent(&mut self) {
        self.shape.start_flipped = !self.shape.start_flipped;
        self.redraw();
    }

    /// Reaches the end the other way. Changes the present preview.
    pub fn flip_end_tangent(&mut self) {
        self.shape.end_flipped = !self.shape.end_flipped;
        self.redraw();
    }

    pub fn gauge(&self) -> f64 {
        self.gauge
    }

    /// The gauge to lay with, in metres, also for the present hovers.
    pub fn set_gauge(&mut self, v: f64) -> Result<(), Refusal> {
        if !(v.is_finite() && v > 0.0) {
            return Err(Refusal::BadValue);
        }
        self.gauge = v;
        Ok(())
    }

    pub fn elevation(&self) -> f64 {
        self.elevation
    }

    /// The height for ends off existing track, from the next hover on:
    /// rounded to 0.01 m and clamped to the allowed range.
    pub fn set_elevation(&mut self, metres: f64) -> Result<(), Refusal> {
        if !metres.is_finite() {
            return Err(Refusal::BadValue);
        }
        self.elevation = clamp_height(metres);
        Ok(())
    }

    pub fn elevation_step(&self) -> f64 {
        self.elevation_step
    }

    /// How far `raise` and `lower` go: rounded to 0.01 m, and at least that.
    pub fn set_elevation_step(&mut self, metres: f64) -> Result<(), Refusal> {
        let step = round_hundredths(metres);
        if !(step.is_finite() && step >= CENTIMETRE) {
            return Err(Refusal::BadValue);
        }
        self.elevation_step = step;
        Ok(())
    }

    /// Moves the height up to the next multiple of the step, and with it the
    /// hovered end, or the start while there is no end. Existing track keeps
    /// its height, and nothing moves while the start is a branch.
    pub fn raise(&mut self) {
        self.step(true);
    }

    /// Like `raise`, but down.
    pub fn lower(&mut self) {
        self.step(false);
    }

    fn step(&mut self, up: bool) {
        if self.start().is_some_and(is_branch) {
            return;
        }
        let next = step_height(self.elevation, self.elevation_step, up);
        if next == self.elevation {
            return;
        }
        self.elevation = next;
        let hover = self.end.as_mut().or(self.start.as_mut());
        if let Some(End::Free { elevation, .. } | End::BesideTrack { elevation, .. }) =
            hover.map(|hover| &mut hover.end)
        {
            *elevation = next;
        }
        self.redraw();
    }

    fn hover(&self, graph: &TrackGraph, p: Point) -> Result<Hover, Refusal> {
        if !p.iter().all(|&v| valid_coord(v)) {
            return Err(Refusal::BadValue);
        }
        let elevation = self.elevation;
        let end = match graph.project(p)? {
            None => End::Free {
                point: p,
                elevation,
            },
            Some(Hit::Edge(on)) => End::BesideTrack { on, elevation },
            Some(Hit::Curve(on)) => End::BranchCurve(on),
            Some(Hit::Joint {
                joint,
                point,
                tangent,
                curvature,
                track_end,
            }) => {
                let found = graph.joint(joint).ok_or(Refusal::UnknownJoint)?;
                let elevation = found.elevation;
                let oldest = found.connections.first();
                let gauge = oldest
                    .and_then(|&(_, segment)| graph.segment(segment))
                    .ok_or(Refusal::UnknownSegment)?
                    .gauge;
                if track_end {
                    End::TrackEnd {
                        joint,
                        point,
                        elevation,
                        tangent,
                        curvature,
                        gauge,
                    }
                } else {
                    End::BranchJoint {
                        joint,
                        point,
                        elevation,
                        tangent,
                        curvature,
                        gauge,
                    }
                }
            }
        };
        let revision = revision(graph, &end);
        Ok(Hover { end, revision })
    }

    /// Makes the preview anew, if there are two ends. There is none if a
    /// control point isn't finite, as beside track that comes to a stop.
    fn redraw(&mut self) {
        let (Some(start), Some(end)) = (&self.start, &self.end) else {
            return;
        };
        let shape = self.shape.shape(&start.end, &end.end);
        let (start, end) = (start.end.elevation(), end.end.elevation());
        let (from, to) = if shape.reversed {
            (end, start)
        } else {
            (start, end)
        };
        self.preview = Curve::new(&shape.controls).ok().map(|curve| {
            let length = curve.length();
            Preview {
                controls: shape.controls,
                reversed: shape.reversed,
                from,
                to,
                gradient: (length >= CENTIMETRE).then(|| (end - start) / length * 100.0),
            }
        });
    }

    /// Makes every check there is, in TypeScript's order, and then those that
    /// the graph's own edits would make.
    fn plan(
        &self,
        graph: &TrackGraph,
        start: &End,
        end: &End,
        preview: &Preview,
        protected: Protected,
    ) -> Result<Plan, Refusal> {
        let curve = Curve::new(&preview.controls).map_err(|_| Refusal::BadValue)?;
        let (start_t, end_t) = if preview.reversed {
            (1.0, 0.0)
        } else {
            (0.0, 1.0)
        };
        let (at_start, at_end) = (curve.derivative(start_t), curve.derivative(end_t));
        let controls = curve.points();
        // A straight line can stop short of a free end.
        let end_point = match end {
            End::Free { .. } if preview.reversed => controls[0],
            End::Free { .. } => controls[controls.len() - 1],
            _ => end.point(),
        };

        let joints = (existing_joint(start), existing_joint(end));
        let (p, q) = (start.point(), end_point);
        let one_joint = joints.0.is_some() && joints.0 == joints.1;
        if one_joint || norm([q[0] - p[0], q[1] - p[1]]) <= SAME_PLACE {
            return Err(Refusal::SameEnds);
        }

        // Both directions lead away from the joint, onto the new curve.
        let onto_curve_from_end = if preview.reversed {
            at_end
        } else {
            [-at_end[0], -at_end[1]]
        };
        for (hovered, onto_curve) in [(start, at_start), (end, onto_curve_from_end)] {
            if let End::TrackEnd { joint, tangent, .. } = *hovered {
                if !carries_on(graph, joint, tangent, onto_curve) {
                    return Err(Refusal::ExtendAngle);
                }
                self.check_gauge(graph, hovered)?;
            }
        }

        let ends = [start, end];
        if ends.into_iter().any(is_branch) {
            let off_slope = |end: &End| matches!(end, End::BranchCurve(on) if on.sloped);
            if start.elevation() != end.elevation() || ends.into_iter().any(off_slope) {
                return Err(Refusal::SlopedBranch);
            }
        }
        for end in ends.into_iter().filter(|end| is_branch(end)) {
            self.check_gauge(graph, end)?;
        }
        let branched = (branched_segment(start), branched_segment(end));
        if [branched.0, branched.1]
            .into_iter()
            .flatten()
            .any(protected)
        {
            return Err(Refusal::ProtectedSegment);
        }
        if already_joined(graph, joints, branched) {
            return Err(Refusal::AlreadyJoined);
        }

        for end in ends {
            if let End::BranchCurve(on) = end {
                graph
                    .check_split(on.segment, on.t, protected)
                    .map_err(|_| Refusal::GraphRefused)?;
            }
        }
        let middle = &controls[1..controls.len() - 1];
        Curve::new(&[&[p], middle, &[q]].concat()).map_err(|_| Refusal::BadValue)?;
        Ok(Plan {
            controls: middle.to_vec(),
            start_tangent: unit(at_start),
            end_point,
            end_tangent: match end {
                End::BesideTrack { on, .. } => on.tangent,
                _ => unit(at_end),
            },
        })
    }

    /// Whether the track that `end` joins or branches off has the gauge to be
    /// laid.
    fn check_gauge(&self, graph: &TrackGraph, end: &End) -> Result<(), Refusal> {
        let joint = existing_joint(end).and_then(|n| graph.joint(n));
        let at_joint = joint.into_iter().flat_map(|joint| &joint.connections);
        let mut segments = at_joint
            .map(|&(_, segment)| segment)
            .chain(branched_segment(end))
            .filter_map(|n| graph.segment(n));
        if segments.all(|segment| (segment.gauge - self.gauge).abs() <= SAME_GAUGE) {
            Ok(())
        } else {
            Err(Refusal::GaugeMismatch)
        }
    }
}

impl Hover {
    /// Whether the joint or segment has gone, changed, or had its number
    /// given to another.
    fn is_stale(&self, graph: &TrackGraph) -> bool {
        revision(graph, &self.end) != self.revision
    }
}

fn revision(graph: &TrackGraph, end: &End) -> Option<u64> {
    graph.revision(match *end {
        End::Free { .. } => return None,
        End::BesideTrack { on, .. } | End::BranchCurve(on) => Entity::Segment(on.segment),
        End::TrackEnd { joint, .. } | End::BranchJoint { joint, .. } => Entity::Joint(joint),
    })
}

fn is_branch(end: &End) -> bool {
    matches!(end, End::BranchCurve(_) | End::BranchJoint { .. })
}

fn branched_segment(end: &End) -> Option<u32> {
    match end {
        End::BranchCurve(on) => Some(on.segment),
        _ => None,
    }
}

fn existing_joint(end: &End) -> Option<u32> {
    match *end {
        End::TrackEnd { joint, .. } | End::BranchJoint { joint, .. } => Some(joint),
        _ => None,
    }
}

/// Whether a curve that leaves a track end along `onto_curve` carries on from
/// the track there.
fn carries_on(graph: &TrackGraph, joint: u32, tangent: Point, onto_curve: Point) -> bool {
    let tangent_is_free = graph.joint(joint).is_some_and(|j| j.along.is_empty());
    let away_from_track = if tangent_is_free {
        tangent
    } else {
        [-tangent[0], -tangent[1]]
    };
    aligned(away_from_track, onto_curve)
}

/// Whether a segment already joins the two ends: both are joints it joins, one
/// branches off it and the other is one of its joints, or both branch off it.
fn already_joined(
    graph: &TrackGraph,
    joints: (Option<u32>, Option<u32>),
    branched: (Option<u32>, Option<u32>),
) -> bool {
    match (joints, branched) {
        (_, (Some(a), Some(b))) => a == b,
        ((Some(a), Some(b)), _) => graph
            .joint(a)
            .is_some_and(|joint| joint.connections.iter().any(|c| c.0 == b)),
        ((Some(joint), None), (None, Some(segment)))
        | ((None, Some(joint)), (Some(segment), None)) => graph
            .segment(segment)
            .is_some_and(|s| s.start == joint || s.end == joint),
        _ => false,
    }
}

/// The joint for an end, made or split into a segment if need be.
fn place(graph: &mut TrackGraph, end: &End, point: Point, tangent: Point) -> Result<u32, Refusal> {
    match *end {
        End::Free { elevation, .. } | End::BesideTrack { elevation, .. } => {
            graph.create_joint(point, tangent, elevation)
        }
        // Already asked about protection, and the answer mustn't change now.
        End::BranchCurve(on) => graph.split_segment(on.segment, on.t, &|_| false),
        End::TrackEnd { joint, .. } | End::BranchJoint { joint, .. } => Ok(joint),
    }
}

fn clamp_height(metres: f64) -> f64 {
    round_hundredths(metres).clamp(-HEIGHT_LIMIT, HEIGHT_LIMIT)
}

/// The next multiple of `step` above or below, worked out in whole centimetres
/// so that fractional steps are exact.
fn step_height(metres: f64, step: f64, up: bool) -> f64 {
    let height = js_round(metres * 100.0);
    let step = js_round(step * 100.0).max(1.0);
    let next = if up {
        ((height / step).floor() + 1.0) * step
    } else {
        ((height / step).ceil() - 1.0) * step
    };
    clamp_height(next / 100.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{unit, Change, TrackGraph};

    const FREE: Protected = &|_| false;
    const ALL: Protected = &|_| true;

    fn hover(session: &mut LayingSession, graph: &TrackGraph, from: Point, to: Point) {
        session.hover_start(graph, from).unwrap();
        session.hover_end(graph, to).unwrap();
    }

    fn lay(
        session: &mut LayingSession,
        graph: &mut TrackGraph,
        from: Point,
        to: Point,
    ) -> Result<Laid, Refusal> {
        hover(session, graph, from, to);
        session.commit(graph, FREE)
    }

    /// A straight joint 0 (0, 0) to joint 1 (100, 0) laid through a session.
    fn straight_track() -> (TrackGraph, LayingSession) {
        let (mut graph, mut session) = (TrackGraph::new(), LayingSession::new());
        lay(&mut session, &mut graph, [0., 0.], [100., 0.]).unwrap();
        graph.take_changes();
        (graph, session)
    }

    /// A straight segment laid without a session.
    fn line(graph: &mut TrackGraph, a: Point, b: Point, from: f64, to: f64) -> u32 {
        let tangent = unit([b[0] - a[0], b[1] - a[1]]);
        let start = graph.create_joint(a, tangent, from).unwrap();
        let end = graph.create_joint(b, tangent, to).unwrap();
        let middle = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
        graph.connect_joints(start, end, &[middle], 1.067).unwrap()
    }

    /// (segments, joints).
    fn counts(graph: &TrackGraph) -> (usize, usize) {
        (graph.segment_numbers().len(), graph.joint_numbers().len())
    }

    /// Commits, and checks that it is refused, changes nothing and clears the
    /// hovers.
    #[track_caller]
    fn refuses(
        session: &mut LayingSession,
        graph: &mut TrackGraph,
        protected: Protected,
        refusal: Refusal,
    ) {
        graph.take_changes();
        let everything = |graph: &TrackGraph| {
            let joints = graph.joint_numbers().into_iter();
            let joints = joints.map(|n| (n, graph.revision(Entity::Joint(n))));
            let segments = graph.segment_numbers().into_iter();
            let segments = segments.map(|n| (n, graph.revision(Entity::Segment(n))));
            (joints.collect::<Vec<_>>(), segments.collect::<Vec<_>>())
        };
        let before = (graph.to_json(), everything(graph));
        assert_eq!(session.commit(graph, protected), Err(refusal));
        assert_eq!((graph.to_json(), everything(graph)), before);
        assert_eq!(graph.take_changes(), []);
        assert!(session.start().is_none() && session.end().is_none());
        assert!(session.preview().is_none());
    }

    #[track_caller]
    fn refuses_to_lay(
        session: &mut LayingSession,
        graph: &mut TrackGraph,
        from: Point,
        to: Point,
        refusal: Refusal,
    ) {
        hover(session, graph, from, to);
        refuses(session, graph, FREE, refusal);
    }

    fn elevations(session: &LayingSession) -> (f64, f64) {
        (
            session.start().unwrap().elevation(),
            session.end().unwrap().elevation(),
        )
    }

    // Start-joint snapping

    #[test]
    fn starts_free_in_empty_space() {
        let mut session = LayingSession::new();
        session.hover_start(&TrackGraph::new(), [0., 0.]).unwrap();
        let free = End::Free {
            point: [0., 0.],
            elevation: 0.0,
        };
        assert_eq!(session.start(), Some(&free));
    }

    #[test]
    fn extends_from_a_track_end() {
        let (graph, mut session) = straight_track();
        session.hover_start(&graph, [100., 0.]).unwrap();
        let end = End::TrackEnd {
            joint: 1,
            point: [100., 0.],
            elevation: 0.0,
            tangent: [1., 0.],
            curvature: 0.0,
            gauge: 1.067,
        };
        assert_eq!(session.start(), Some(&end));
    }

    #[test]
    fn branches_from_the_middle_of_a_curve() {
        let (graph, mut session) = straight_track();
        session.hover_start(&graph, [50., 0.2]).unwrap();
        assert!(matches!(session.start(), Some(End::BranchCurve(_))));
    }

    #[test]
    fn snaps_beside_a_track() {
        let (graph, mut session) = straight_track();
        session.hover_start(&graph, [50., 1.2]).unwrap();
        assert!(matches!(session.start(), Some(End::BesideTrack { .. })));
    }

    #[test]
    fn branches_from_a_joint_that_joins_two_tracks() {
        let (mut graph, mut session) = straight_track();
        lay(&mut session, &mut graph, [100., 0.], [200., 0.]).unwrap();
        session.hover_start(&graph, [100., 0.]).unwrap();
        let start = session.start();
        assert!(matches!(start, Some(End::BranchJoint { joint: 1, .. })));
    }

    // Laying

    #[test]
    fn lays_between_two_free_ends() {
        let (mut graph, mut session) = (TrackGraph::new(), LayingSession::new());
        let laid = lay(&mut session, &mut graph, [0., 0.], [100., 0.]);
        let expected = Laid {
            segment: 0,
            start_joint: 0,
            end_joint: 1,
            end_point: [100., 0.],
        };
        assert_eq!(laid, Ok(expected));
        assert_eq!(counts(&graph), (1, 2));
        assert_eq!(graph.take_changes(), [Change::Added(0)]);
    }

    #[test]
    fn extends_a_track_end() {
        let (mut graph, mut session) = straight_track();
        let laid = lay(&mut session, &mut graph, [100., 0.], [200., 0.]).unwrap();
        assert_eq!((laid.start_joint, laid.end_joint), (1, 2));
        assert_eq!(counts(&graph), (2, 3));
    }

    #[test]
    fn lays_towards_a_track_end() {
        let (mut graph, mut session) = straight_track();
        let laid = lay(&mut session, &mut graph, [200., 20.], [100., 0.]).unwrap();
        assert_eq!((laid.start_joint, laid.end_joint), (2, 1));
        assert_eq!(laid.end_point, [100., 0.]);
        let segment = graph.segment(laid.segment).unwrap();
        assert_eq!(segment.curve.points()[0], [200., 20.]);
        // The new joint's tangent follows the preview, which runs from the
        // track end to it.
        let tangent = graph.joint(2).unwrap().tangent;
        assert!(tangent[0] > 0.0, "{tangent:?}");
        assert_eq!(graph.joint(2).unwrap().against, [1]);
        assert_eq!(graph.joint(1).unwrap().along, [2]);
    }

    #[test]
    fn branches_by_splitting_the_curve() {
        let (mut graph, mut session) = straight_track();
        lay(&mut session, &mut graph, [50., 0.2], [80., 40.]).unwrap();
        assert_eq!(counts(&graph), (3, 4));
    }

    #[test]
    fn a_track_laid_beside_another_ends_along_it() {
        let (mut graph, mut session) = straight_track();
        let laid = lay(&mut session, &mut graph, [0., 30.], [50., 1.2]).unwrap();
        assert_eq!(counts(&graph), (2, 4));
        let end = graph.joint(laid.end_joint).unwrap();
        assert_eq!((end.position, end.tangent), (laid.end_point, [1., 0.]));
        assert!((laid.end_point[1] - 1.067).abs() < 1e-9);
    }

    #[test]
    fn a_straight_line_ends_where_the_preview_does() {
        let (mut graph, mut session) = straight_track();
        session.set_straight_line(true);
        let laid = lay(&mut session, &mut graph, [100., 0.], [200., 50.]).unwrap();
        assert_eq!(laid.end_point, [200., 0.]);
        assert_eq!(graph.joint(laid.end_joint).unwrap().position, [200., 0.]);
    }

    #[test]
    fn clears_the_preview_after_a_commit() {
        let (_, session) = straight_track();
        assert!(session.preview().is_none() && session.start().is_none());
        assert!(session.end().is_none());
    }

    #[test]
    fn joins_two_crossing_tracks_with_a_curve() {
        let (mut graph, mut session) = (TrackGraph::new(), LayingSession::new());
        lay(&mut session, &mut graph, [0., 0.], [200., 0.]).unwrap();
        lay(&mut session, &mut graph, [60., -150.], [60., 50.]).unwrap();
        graph.take_changes();
        let laid = lay(&mut session, &mut graph, [100., 0.], [60., -50.]).unwrap();
        assert_eq!(counts(&graph), (5, 6));
        let changes = graph.take_changes();
        let [Change::Split {
            old: 0,
            joint: start,
            ..
        }, Change::Split {
            old: 1, joint: end, ..
        }, Change::Added(added)] = changes[..]
        else {
            panic!("{changes:?}");
        };
        let expected = (laid.start_joint, laid.end_joint, laid.segment);
        assert_eq!((start, end, added), expected);
    }

    // Refusals

    #[test]
    fn refuses_with_nothing_to_lay() {
        let (mut graph, mut session) = (TrackGraph::new(), LayingSession::new());
        refuses(&mut session, &mut graph, FREE, Refusal::Incomplete);
        session.hover_start(&graph, [0., 0.]).unwrap();
        refuses(&mut session, &mut graph, FREE, Refusal::Incomplete);
        // There is no end before there is a start.
        session.hover_end(&graph, [0., 0.]).unwrap();
        assert!(session.end().is_none());
        refuses(&mut session, &mut graph, FREE, Refusal::Incomplete);
    }

    #[test]
    fn a_new_start_drops_the_old_end() {
        let (mut graph, mut session) = straight_track();
        hover(&mut session, &graph, [0., 50.], [80., 90.]);
        session.hover_start(&graph, [100., 0.]).unwrap();
        assert!(matches!(session.start(), Some(End::TrackEnd { .. })));
        assert!(session.end().is_none() && session.preview().is_none());
        refuses(&mut session, &mut graph, FREE, Refusal::Incomplete);
    }

    #[test]
    fn refuses_to_extend_back_over_the_track() {
        let (mut graph, mut session) = straight_track();
        let (end, away) = ([100., 0.], [0., 30.]);
        refuses_to_lay(&mut session, &mut graph, end, away, Refusal::ExtendAngle);
        let away = [50., 30.];
        refuses_to_lay(&mut session, &mut graph, away, end, Refusal::ExtendAngle);
    }

    #[test]
    fn refuses_another_gauge() {
        let (mut graph, mut session) = straight_track();
        lay(&mut session, &mut graph, [100., 0.], [200., 0.]).unwrap();
        session.set_gauge(1.435).unwrap();
        for (on_track, off) in [
            ([200., 0.], [300., 0.]),
            ([50., 0.2], [80., 40.]),
            ([100., 0.], [150., 40.]),
        ] {
            for (from, to) in [(on_track, off), (off, on_track)] {
                refuses_to_lay(&mut session, &mut graph, from, to, Refusal::GaugeMismatch);
            }
        }
    }

    #[test]
    fn refuses_a_sloped_branch() {
        let (mut graph, mut session) = straight_track();
        session.set_elevation(10.0).unwrap();
        for (from, to) in [([50., 0.2], [80., 40.]), ([80., 40.], [50., 0.2])] {
            refuses_to_lay(&mut session, &mut graph, from, to, Refusal::SlopedBranch);
        }
    }

    #[test]
    fn refuses_a_branch_off_sloped_track() {
        let (mut graph, mut session) = (TrackGraph::new(), LayingSession::new());
        line(&mut graph, [0., 0.], [100., 0.], 0.0, 10.0);
        let (on, off) = ([50., 0.2], [80., 40.]);
        refuses_to_lay(&mut session, &mut graph, on, off, Refusal::SlopedBranch);
        // Also at the very height the track has there.
        session.set_elevation(5.0).unwrap();
        for (from, to) in [(on, off), (off, on)] {
            hover(&mut session, &graph, from, to);
            let (start, end) = elevations(&session);
            assert!((start - end).abs() < 1e-4);
            refuses(&mut session, &mut graph, FREE, Refusal::SlopedBranch);
        }
    }

    #[test]
    fn refuses_a_branch_off_a_protected_segment() {
        let (mut graph, mut session) = straight_track();
        for (from, to) in [([50., 0.2], [80., 40.]), ([80., 40.], [50., 0.2])] {
            hover(&mut session, &graph, from, to);
            refuses(&mut session, &mut graph, ALL, Refusal::ProtectedSegment);
        }
        // Extending splits nothing, so protection doesn't matter.
        hover(&mut session, &graph, [100., 0.], [200., 0.]);
        assert!(session.commit(&mut graph, ALL).is_ok());
    }

    #[test]
    fn a_protected_end_leaves_the_start_whole() {
        let (mut graph, mut session) = straight_track();
        let other = line(&mut graph, [60., -150.], [60., -20.], 0.0, 0.0);
        hover(&mut session, &graph, [50., 0.2], [60., -90.]);
        refuses(
            &mut session,
            &mut graph,
            &|n| n == other,
            Refusal::ProtectedSegment,
        );
    }

    #[test]
    fn refuses_ends_that_are_already_joined() {
        let (mut graph, mut session) = straight_track();
        let joined = Refusal::AlreadyJoined;
        // A branch to its own track end, and two branches off one segment.
        refuses_to_lay(&mut session, &mut graph, [60., 0.5], [100., 0.], joined);
        refuses_to_lay(&mut session, &mut graph, [30., 0.2], [70., 0.2], joined);

        // A joint to a branch off its own track.
        lay(&mut session, &mut graph, [100., 0.], [200., 0.]).unwrap();
        refuses_to_lay(&mut session, &mut graph, [100., 0.], [40., 0.5], joined);

        // Two joints that a segment joins.
        lay(&mut session, &mut graph, [200., 0.], [300., 0.]).unwrap();
        refuses_to_lay(&mut session, &mut graph, [100., 0.], [200., 0.], joined);
    }

    #[test]
    fn lays_again_after_a_refusal() {
        let (mut graph, mut session) = straight_track();
        let start = [100., 0.];
        let refused = lay(&mut session, &mut graph, start, [0., 30.]);
        assert_eq!(refused, Err(Refusal::ExtendAngle));
        assert!(lay(&mut session, &mut graph, start, [200., 0.]).is_ok());
        session.set_gauge(1.435).unwrap();
        let refused = lay(&mut session, &mut graph, [200., 0.], [300., 0.]);
        assert_eq!(refused, Err(Refusal::GaugeMismatch));
    }

    #[test]
    fn refuses_a_branch_too_near_an_end_to_split() {
        let (mut graph, mut session) = straight_track();
        let far = line(&mut graph, [60., -150.], [60., -20.], 0.0, 0.0);
        // So short a snap distance leaves room between the joint and the
        // nearest place a segment can be split.
        graph.snap_distance = Some(0.0002);
        let near_end = [0.0006, 0.];
        hover(&mut session, &graph, near_end, [80., 40.]);
        assert!(matches!(session.start(), Some(End::BranchCurve(_))));
        refuses(&mut session, &mut graph, FREE, Refusal::GraphRefused);
        // The start could be split here, and isn't.
        hover(&mut session, &graph, [60., -90.], near_end);
        assert!(matches!(session.start(), Some(End::BranchCurve(on)) if on.segment == far));
        refuses(&mut session, &mut graph, FREE, Refusal::GraphRefused);
    }

    #[test]
    fn refuses_the_same_ends() {
        let (mut graph, mut session) = straight_track();
        let same = Refusal::SameEnds;
        refuses_to_lay(&mut session, &mut graph, [100., 0.], [100., 0.], same);
        refuses_to_lay(&mut session, &mut graph, [0., 50.], [0., 50.0005], same);
        // A straight line at a right angle to the track has no length.
        session.set_straight_line(true);
        refuses_to_lay(&mut session, &mut graph, [100., 0.], [100., 50.], same);
        session.set_straight_line(false);

        // Two tracks where they cross.
        line(&mut graph, [50., -50.], [50., 20.], 0.0, 0.0);
        graph.snap_distance = Some(0.0005);
        hover(&mut session, &graph, [50., 0.], [50., 0.]);
        refuses(&mut session, &mut graph, FREE, same);
    }

    #[test]
    fn refuses_a_stale_hover() {
        let mut session = LayingSession::new();
        let mut graph = TrackGraph::new();
        // Ten segments, so that a removed number is the next handed out.
        for i in 0..10 {
            let y = 50.0 * f64::from(i);
            line(&mut graph, [0., y], [100., y], 0.0, 0.0);
        }
        let ends = ([30., 0.], [70., 50.]);

        hover(&mut session, &graph, ends.0, ends.1);
        graph.remove_segment(1, FREE).unwrap();
        refuses(&mut session, &mut graph, FREE, Refusal::StaleHover);

        assert_eq!(line(&mut graph, [0., 50.], [100., 50.], 0.0, 0.0), 1);
        hover(&mut session, &graph, ends.0, ends.1);
        graph.remove_segment(1, FREE).unwrap();
        assert_eq!(line(&mut graph, [0., 50.], [100., 50.], 0.0, 0.0), 1);
        refuses(&mut session, &mut graph, FREE, Refusal::StaleHover);
    }

    #[test]
    fn a_joint_that_changed_is_stale() {
        let (mut graph, mut session) = straight_track();
        let ends = ([100., 0.], [200., 0.]);
        hover(&mut session, &graph, ends.0, ends.1);
        graph.set_joint_elevation(1, 5.0, FREE).unwrap();
        refuses(&mut session, &mut graph, FREE, Refusal::StaleHover);

        hover(&mut session, &graph, ends.0, ends.1);
        lay(&mut LayingSession::new(), &mut graph, ends.0, [200., 30.]).unwrap();
        refuses(&mut session, &mut graph, FREE, Refusal::StaleHover);

        hover(&mut session, &graph, ends.0, ends.1);
        graph.clear();
        refuses(&mut session, &mut graph, FREE, Refusal::StaleHover);
    }

    #[test]
    fn an_edit_elsewhere_is_not_stale() {
        let (mut graph, mut session) = straight_track();
        hover(&mut session, &graph, [100., 0.], [200., 0.]);
        line(&mut graph, [0., 50.], [100., 50.], 0.0, 0.0);
        assert!(session.commit(&mut graph, FREE).is_ok());
    }

    #[test]
    fn a_second_commit_lays_nothing() {
        let (mut graph, mut session) = straight_track();
        refuses(&mut session, &mut graph, FREE, Refusal::Incomplete);
        assert_eq!(counts(&graph), (1, 2));
    }

    #[test]
    fn ignores_a_non_finite_pointer() {
        let (graph, mut session) = straight_track();
        hover(&mut session, &graph, [100., 0.], [200., 20.]);
        let state = |session: &LayingSession| {
            (
                session.start().copied(),
                session.end().copied(),
                session.preview().cloned(),
            )
        };
        let before = state(&session);
        // The last is finite, but no joint could be there.
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 1e13] {
            for p in [[bad, 0.], [0., bad]] {
                assert_eq!(session.hover_start(&graph, p), Err(Refusal::BadValue));
                assert_eq!(session.hover_end(&graph, p), Err(Refusal::BadValue));
                assert_eq!(state(&session), before);
            }
        }
    }

    // Heights

    #[test]
    fn existing_joint_keeps_its_height() {
        let mut session = LayingSession::new();
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.], 5.0, 5.0);
        hover(&mut session, &graph, [100., 0.], [200., 0.]);
        let preview = session.preview().unwrap();
        assert_eq!((preview.from, preview.to), (5.0, 0.0));
        assert!((preview.gradient.unwrap() + 5.0).abs() < 1e-6);
        let laid = session.commit(&mut graph, FREE).unwrap();
        let segment = graph.segment(laid.segment).unwrap();
        assert_eq!((segment.from, segment.to), (5.0, 0.0));

        // From the middle of a level segment to a track end, both at 5 m.
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.], 5.0, 5.0);
        line(&mut graph, [150., 40.], [250., 40.], 5.0, 5.0);
        hover(&mut session, &graph, [50., 0.2], [150., 40.]);
        // The track end lies ahead, so its tangent has to be turned.
        session.flip_end_tangent();
        let laid = session.commit(&mut graph, FREE).unwrap();
        let segment = graph.segment(laid.segment).unwrap();
        assert_eq!((segment.from, segment.to), (5.0, 5.0));

        // Joint 1 now joins two tracks.
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.], 5.0, 5.0);
        let end = graph.create_joint([200., 0.], [1., 0.], 5.0).unwrap();
        graph.connect_joints(1, end, &[[150., 0.]], 1.067).unwrap();
        let (from, to) = ([100., 0.], [150., 40.]);
        refuses_to_lay(&mut session, &mut graph, from, to, Refusal::SlopedBranch);
    }

    #[test]
    fn a_reversed_preview_gives_heights_along_its_controls() {
        let mut session = LayingSession::new();
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.], 5.0, 5.0);
        hover(&mut session, &graph, [200., 0.], [100., 0.]);
        let preview = session.preview().unwrap();
        assert!(preview.reversed);
        assert_eq!(preview.controls[0], [100., 0.]);
        assert_eq!((preview.from, preview.to), (5.0, 0.0));
        // Laid from the free start at 0 m, up to the track end.
        assert!((preview.gradient.unwrap() - 5.0).abs() < 1e-6);
        let laid = session.commit(&mut graph, FREE).unwrap();
        let segment = graph.segment(laid.segment).unwrap();
        assert_eq!((segment.from, segment.to), (0.0, 5.0));
    }

    #[test]
    fn steps_the_height_to_multiples_of_the_step() {
        let mut session = LayingSession::new();
        session.set_elevation(12.35).unwrap();
        session.raise();
        assert_eq!(session.elevation(), 13.0);
        session.set_elevation_step(0.5).unwrap();
        session.lower();
        assert_eq!(session.elevation(), 12.5);
        session.set_elevation(-0.3).unwrap();
        session.raise();
        assert!(session.elevation() == 0.0 && session.elevation().is_sign_positive());
    }

    #[test]
    fn rounds_and_clamps_the_height() {
        let mut session = LayingSession::new();
        for (set, got) in [(12.345, 12.35), (250.0, 200.0), (-250.0, -200.0)] {
            session.set_elevation(set).unwrap();
            assert_eq!(session.elevation(), got);
        }
        session.lower();
        assert_eq!(session.elevation(), -200.0);
        session.set_elevation(200.0).unwrap();
        session.raise();
        assert_eq!(session.elevation(), 200.0);
    }

    #[test]
    fn refuses_bad_settings() {
        let mut session = LayingSession::new();
        session.set_elevation(3.0).unwrap();
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(session.set_elevation(bad), Err(Refusal::BadValue));
            assert_eq!(session.set_elevation_step(bad), Err(Refusal::BadValue));
            assert_eq!(session.set_tension(bad), Err(Refusal::BadValue));
            assert_eq!(session.set_gauge(bad), Err(Refusal::BadValue));
        }
        for bad in [0.001, 0.0, -1.0, 1e307] {
            assert_eq!(session.set_elevation_step(bad), Err(Refusal::BadValue));
        }
        for bad in [0.0, -1.0] {
            assert_eq!(session.set_gauge(bad), Err(Refusal::BadValue));
        }
        assert_eq!((session.elevation(), session.elevation_step()), (3.0, 1.0));
        assert_eq!((session.tension(), session.gauge()), (1.0, 1.067));
        assert!(!session.straight_line());
        session.set_elevation_step(0.254).unwrap();
        assert_eq!(session.elevation_step(), 0.25);
    }

    #[test]
    fn steps_the_start_until_there_is_an_end() {
        let (mut session, graph) = (LayingSession::new(), TrackGraph::new());
        session.set_elevation_step(2.0).unwrap();
        session.hover_start(&graph, [0., 0.]).unwrap();
        session.raise();
        assert_eq!(session.start().unwrap().elevation(), 2.0);
        session.hover_end(&graph, [100., 0.]).unwrap();
        session.raise();
        session.raise();
        assert_eq!(elevations(&session), (2.0, 6.0));
        let preview = session.preview().unwrap();
        assert_eq!((preview.from, preview.to), (2.0, 6.0));
        session.lower();
        assert_eq!(elevations(&session), (2.0, 4.0));
    }

    #[test]
    fn stepping_leaves_existing_track_at_its_height() {
        let (mut graph, mut session) = straight_track();
        session.hover_start(&graph, [100., 0.]).unwrap();
        session.raise();
        assert_eq!(session.elevation(), 1.0);
        assert_eq!(session.start().unwrap().elevation(), 0.0);
        for to in [[50., 0.2], [100., 0.]] {
            session.set_elevation(0.0).unwrap();
            hover(&mut session, &graph, [150., 40.], to);
            session.raise();
            assert_eq!(session.elevation(), 1.0);
            assert_eq!(elevations(&session), (0.0, 0.0));
        }
        // Beside track counts as free.
        hover(&mut session, &graph, [150., 40.], [50., 1.2]);
        session.raise();
        assert_eq!(elevations(&session), (1.0, 2.0));

        // A branch can't change height, so there is nothing to step.
        lay(&mut session, &mut graph, [100., 0.], [200., 0.]).unwrap();
        for from in [[50., 0.2], [100., 0.]] {
            session.set_elevation(0.0).unwrap();
            hover(&mut session, &graph, from, [150., 40.]);
            session.raise();
            session.lower();
            assert_eq!(session.elevation(), 0.0);
            assert_eq!(elevations(&session), (0.0, 0.0));
        }
    }

    #[test]
    fn gives_the_gradient_from_start_to_end() {
        let (mut session, graph) = (LayingSession::new(), TrackGraph::new());
        session.hover_start(&graph, [0., 0.]).unwrap();
        for height in [3.0, -3.0] {
            session.set_elevation(height).unwrap();
            session.hover_end(&graph, [100., 0.]).unwrap();
            let gradient = session.preview().unwrap().gradient.unwrap();
            assert!((gradient - height).abs() < 1e-6);
        }
        session.hover_end(&graph, [0.005, 0.]).unwrap();
        assert_eq!(session.preview().unwrap().gradient, None);
    }

    // Settings and the present preview

    #[test]
    fn shape_settings_change_the_preview_at_once() {
        let (graph, mut session) = straight_track();
        hover(&mut session, &graph, [50., 0.], [80., 40.]);
        let first = |session: &LayingSession| session.preview().unwrap().controls[1];
        assert_eq!(first(&session), [75., 0.]);
        session.set_tension(2.0).unwrap();
        assert_eq!(first(&session), [100., 0.]);
        session.set_tension(1.0).unwrap();
        session.flip_start_tangent();
        assert_eq!(first(&session), [25., 0.]);
        session.flip_start_tangent();
        session.set_straight_line(true);
        assert_eq!(first(&session), [65., 0.]);

        session.set_straight_line(false);
        hover(&mut session, &graph, [80., 40.], [50., 0.]);
        assert_eq!(first(&session), [75., 0.]);
        session.flip_end_tangent();
        assert_eq!(first(&session), [25., 0.]);
    }

    #[test]
    fn a_new_height_waits_for_the_next_hover() {
        let (mut session, graph) = (LayingSession::new(), TrackGraph::new());
        hover(&mut session, &graph, [0., 0.], [100., 0.]);
        session.set_elevation(3.0).unwrap();
        assert_eq!(elevations(&session), (0.0, 0.0));
        assert_eq!(session.preview().unwrap().to, 0.0);
    }

    #[test]
    fn a_new_gauge_applies_to_the_present_hover() {
        let (mut session, mut graph) = (LayingSession::new(), TrackGraph::new());
        hover(&mut session, &graph, [0., 0.], [100., 0.]);
        session.set_gauge(1.435).unwrap();
        let laid = session.commit(&mut graph, FREE).unwrap();
        assert_eq!(graph.segment(laid.segment).unwrap().gauge, 1.435);
    }

    #[test]
    fn cancelling_keeps_the_settings() {
        let (graph, mut session) = straight_track();
        hover(&mut session, &graph, [50., 0.], [80., 40.]);
        session.set_tension(2.0).unwrap();
        session.flip_start_tangent();
        session.cancel();
        assert!(session.start().is_none() && session.end().is_none());
        assert!(session.preview().is_none());
        assert_eq!(session.tension(), 2.0);
        // The start stays flipped too, as in TypeScript.
        hover(&mut session, &graph, [50., 0.], [80., 40.]);
        assert_eq!(session.preview().unwrap().controls[1], [0., 0.]);
    }
}
