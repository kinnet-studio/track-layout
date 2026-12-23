//! The shape of a curve about to be laid, ported operation for operation from
//! `PreviewCurveCalculator` in src/editing/new-joint.ts, except for the choice
//! of direction at the end of a curve between two tracks.
use crate::{angle_between, graph::js_round, norm, unit, Curve, OnSegment, Point};
use std::f64::consts::PI;

const TENSION_MIN: f64 = 0.1;
const TENSION_MAX: f64 = 3.0;
/// A curve is turned round at its end only if that makes its sharpest bend at
/// least this much gentler, so that rounding can't decide between equal curves.
const GENTLER: f64 = 0.999;

/// Where a curve about to be laid starts or ends.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum End {
    /// Away from any track.
    Free { point: Point, elevation: f64 },
    /// Clear of a segment and parallel to it. Joins nothing.
    BesideTrack { on: OnSegment, elevation: f64 },
    /// Carries on from a joint that one segment meets.
    TrackEnd {
        joint: u32,
        point: Point,
        /// The joint's own, not the laying tool's.
        elevation: f64,
        tangent: Point,
        /// Of the joint's oldest segment, at the joint.
        curvature: f64,
        /// Of the joint's oldest segment.
        gauge: f64,
    },
    /// Makes or adds to a switch at a joint. The fields are `TrackEnd`'s.
    BranchJoint {
        joint: u32,
        point: Point,
        elevation: f64,
        tangent: Point,
        curvature: f64,
        gauge: f64,
    },
    /// Splits a segment to branch off it.
    BranchCurve(OnSegment),
}

impl End {
    pub fn point(&self) -> Point {
        match *self {
            End::Free { point, .. }
            | End::TrackEnd { point, .. }
            | End::BranchJoint { point, .. } => point,
            End::BesideTrack { on, .. } | End::BranchCurve(on) => on.point,
        }
    }

    pub fn elevation(&self) -> f64 {
        match *self {
            End::Free { elevation, .. }
            | End::BesideTrack { elevation, .. }
            | End::TrackEnd { elevation, .. }
            | End::BranchJoint { elevation, .. } => elevation,
            End::BranchCurve(on) => on.elevation,
        }
    }

    /// The tangent, of any length, and curvature of the track it snapped to.
    fn constraint(&self) -> Option<(Point, f64)> {
        match *self {
            End::Free { .. } => None,
            End::TrackEnd {
                tangent, curvature, ..
            }
            | End::BranchJoint {
                tangent, curvature, ..
            } => Some((tangent, curvature)),
            End::BesideTrack { on, .. } | End::BranchCurve(on) => Some((on.tangent, on.curvature)),
        }
    }
}

pub(crate) struct Shape {
    pub controls: Vec<Point>,
    /// Whether the controls run from the end to the start.
    pub reversed: bool,
}

pub(crate) struct ShapeSettings {
    tension: f64,
    pub straight_line: bool,
    pub start_flipped: bool,
    pub end_flipped: bool,
}

fn add(a: Point, b: Point) -> Point {
    [a[0] + b[0], a[1] + b[1]]
}

fn sub(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1]]
}

fn scale(a: Point, s: f64) -> Point {
    [a[0] * s, a[1] * s]
}

fn left_of(a: Point) -> Point {
    [-a[1], a[0]]
}

impl ShapeSettings {
    pub fn new() -> Self {
        ShapeSettings {
            tension: 1.0,
            straight_line: false,
            start_flipped: false,
            end_flipped: false,
        }
    }

    pub fn tension(&self) -> f64 {
        self.tension
    }

    /// Rounded to 0.1 and clamped to the allowed range.
    pub fn set_tension(&mut self, tension: f64) {
        self.tension = (js_round(tension * 10.0) / 10.0).clamp(TENSION_MIN, TENSION_MAX);
    }

    /// The control points between two ends. Between two pieces of track, the end
    /// is reached in the direction that makes the gentler curve, or in the other
    /// if flipped, except at a track end, which faces the start. As in TypeScript, a flip that
    /// turned a tangent away from the other end is used once and then dropped.
    pub fn shape(&mut self, start: &End, end: &End) -> Shape {
        let (from, to) = (start.point(), end.point());
        let (controls, reversed) = match (start.constraint(), end.constraint()) {
            (constraint, _) if self.straight_line => (self.straight(constraint, from, to), false),
            (None, None) => (self.straight(None, from, to), false),
            (None, Some((tangent, curvature))) => {
                let tangent = facing(tangent, to, from, &mut self.end_flipped);
                (quadratic(to, from, tangent, curvature, self.tension), true)
            }
            (Some((tangent, curvature)), None) => {
                let tangent = facing(tangent, from, to, &mut self.start_flipped);
                (quadratic(from, to, tangent, curvature, self.tension), false)
            }
            (Some(start_constraint), Some((end_tangent, end_curvature))) => {
                let (tangent, curvature) = start_constraint;
                let tangent = facing(tangent, from, to, &mut self.start_flipped);
                let reach_along = |end_tangent: Point| {
                    cubic(
                        (from, tangent, curvature),
                        (to, end_tangent, end_curvature),
                        self.tension,
                    )
                };
                let controls = if matches!(end, End::TrackEnd { .. }) {
                    reach_along(facing(end_tangent, to, from, &mut self.end_flipped))
                } else {
                    // TypeScript keeps the direction in which the track was
                    // drawn, which makes about half of these curves hairpins.
                    let drawn = reach_along(end_tangent);
                    let turned = reach_along(scale(end_tangent, -1.0));
                    let turn = sharpest_bend(&turned) < sharpest_bend(&drawn) * GENTLER;
                    if turn != self.end_flipped {
                        turned
                    } else {
                        drawn
                    }
                };
                (controls, false)
            }
        };
        Shape { controls, reversed }
    }

    /// Along the start's tangent if it has one, as far as the end reaches.
    fn straight(&mut self, start: Option<(Point, f64)>, from: Point, to: Point) -> Vec<Point> {
        let tangent = start.map_or_else(|| unit(sub(to, from)), |(tangent, _)| tangent);
        let along = unit(facing(tangent, from, to, &mut self.start_flipped));
        let reach = sub(to, from);
        let last = add(
            from,
            scale(along, along[0] * reach[0] + along[1] * reach[1]),
        );
        let middle = [
            from[0] + (last[0] - from[0]) / 2.0,
            from[1] + (last[1] - from[1]) / 2.0,
        ];
        vec![from, middle, last]
    }
}

/// `tangent` turned to face `to`, or turned back if `flipped`. A flip that
/// undid the turn is cleared.
fn facing(tangent: Point, from: Point, to: Point, flipped: &mut bool) -> Point {
    let turn = PI * 2.0;
    let angle = angle_between(tangent, unit(sub(to, from)));
    let angle = (angle % turn + turn) % turn;
    let faces_away = (PI / 2.0..=3.0 * PI / 2.0).contains(&angle);
    let mut tangent = tangent;
    if faces_away {
        tangent = scale(tangent, -1.0);
    }
    if *flipped {
        tangent = scale(tangent, -1.0);
        *flipped = !faces_away;
    }
    tangent
}

/// The largest curvature at 101 places. Infinite if the curve turns back between
/// two of them, which along a straight line shows no curvature, or if it can't
/// be drawn.
fn sharpest_bend(controls: &[Point]) -> f64 {
    let Ok(curve) = Curve::new(controls) else {
        return f64::INFINITY;
    };
    let mut before = curve.derivative(0.0);
    let mut sharpest: f64 = 0.0;
    for i in 0..=100 {
        let t = f64::from(i) / 100.0;
        let (heading, bend) = (curve.derivative(t), curve.curvature(t).abs());
        if bend.is_nan() || before[0] * heading[0] + before[1] * heading[1] < 0.0 {
            return f64::INFINITY;
        }
        sharpest = sharpest.max(bend);
        before = heading;
    }
    sharpest
}

fn quadratic(from: Point, to: Point, tangent: Point, curvature: f64, tension: f64) -> Vec<Point> {
    let tangent = unit(tangent);
    let chord = norm(sub(to, from));
    let bend = curvature.abs();
    let mut reach = chord * tension * 0.5;
    if bend > 0.001 {
        reach *= (1.0 / (bend * chord + 1.0)).min(1.0);
        if bend > 0.01 {
            reach *= 0.8;
        }
    }
    let mut control = add(from, scale(tangent, reach));
    if bend > 0.001 {
        control = add(control, scale(left_of(tangent), curvature * chord * 0.1));
    }
    vec![from, control, to]
}

/// Each end is its point, tangent and curvature.
fn cubic(start: (Point, Point, f64), end: (Point, Point, f64), tension: f64) -> Vec<Point> {
    let chord = norm(sub(end.0, start.0));
    let control = |(point, tangent, curvature): (Point, Point, f64), sign: f64| {
        let tangent = unit(tangent);
        let bend = curvature.abs();
        let mut reach = (chord * tension) / 3.0;
        if bend > 0.001 {
            reach *= (1.0 / (bend * chord + 1.0)).clamp(0.3, 1.5);
            if bend > 0.02 {
                reach *= 0.7;
            }
        }
        let along = add(point, scale(tangent, sign * reach));
        add(along, scale(left_of(tangent), curvature * chord * 0.05))
    };
    vec![start.0, control(start, 1.0), control(end, -1.0), end.0]
}

#[cfg(test)]
mod tests {
    use super::*;

    const EAST: Point = [1., 0.];

    fn free(x: f64, y: f64) -> End {
        End::Free {
            point: [x, y],
            elevation: 0.0,
        }
    }

    /// A track end at (x, y) whose track continues along `tangent`.
    fn extending(x: f64, y: f64, tangent: Point) -> End {
        End::TrackEnd {
            joint: 0,
            point: [x, y],
            elevation: 0.0,
            tangent,
            curvature: 0.0,
            gauge: 1.067,
        }
    }

    fn shape(start: End, end: End) -> Shape {
        ShapeSettings::new().shape(&start, &end)
    }

    /// How far the control point is off the chord, times the chord's length.
    fn bend(controls: &[Point]) -> f64 {
        let [first, middle, last] = controls else {
            panic!("expected three points, got {controls:?}");
        };
        (last[0] - first[0]) * (middle[1] - first[1])
            - (last[1] - first[1]) * (middle[0] - first[0])
    }

    fn close(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-9, "{actual} != {expected}");
    }

    #[test]
    fn two_free_ends_make_a_straight_line() {
        let shape = shape(free(0., 0.), free(100., 0.));
        assert!(!shape.reversed);
        assert_eq!(shape.controls, [[0., 0.], [50., 0.], [100., 0.]]);
    }

    #[test]
    fn a_snapped_start_and_free_end_make_a_quadratic() {
        let shape = shape(extending(0., 0., EAST), free(100., 50.));
        assert_eq!(shape.controls.len(), 3);
        assert!(!shape.reversed);
        close(shape.controls[1][1], 0.0);
    }

    #[test]
    fn a_free_start_and_snapped_end_make_a_reversed_quadratic() {
        let shape = shape(free(0., 50.), extending(100., 0., EAST));
        assert_eq!(shape.controls.len(), 3);
        assert!(shape.reversed);
        assert_eq!(shape.controls[0], [100., 0.]);
        close(shape.controls[1][1], 0.0);
        assert_eq!(shape.controls[2], [0., 50.]);
    }

    #[test]
    fn two_snapped_ends_make_a_cubic() {
        let shape = shape(extending(0., 0., EAST), extending(100., 50., EAST));
        assert_eq!(shape.controls.len(), 4);
        assert!(!shape.reversed);
    }

    /// A joint at (x, y) with more track, along `tangent`.
    fn branching(x: f64, y: f64, tangent: Point) -> End {
        End::BranchJoint {
            joint: 0,
            point: [x, y],
            elevation: 0.0,
            tangent,
            curvature: 0.0,
            gauge: 1.067,
        }
    }

    #[test]
    fn a_curve_between_two_tracks_takes_the_gentler_direction() {
        // From a track along x to one along y, 100 m from where they cross.
        for (x, y) in [(1., 1.), (1., -1.), (-1., 1.), (-1., -1.)] {
            for drawn in [[0., 1.], [0., -1.]] {
                let start = branching(100. * x, 0., EAST);
                let end = branching(0., 100. * y, drawn);
                let mut settings = ShapeSettings::new();
                let chosen = settings.shape(&start, &end).controls;
                // The last control point is on the crossing's side of the end.
                assert!(chosen[2][1] * y < 100., "{x} {y} {drawn:?}: {chosen:?}");
                assert!(sharpest_bend(&chosen) < 1. / 50.);

                // A flip takes the other way, and stays.
                settings.end_flipped = true;
                for _ in 0..2 {
                    let other = settings.shape(&start, &end).controls;
                    assert!(other[2][1] * y > 100.);
                    assert!(sharpest_bend(&other) > 1. / 5.);
                }
            }
        }
    }

    #[test]
    fn track_along_a_straight_line_does_not_double_back() {
        // There is no bend to compare: one way overshoots and comes back.
        for (along, tension) in [(EAST, 1.0), ([0., 1.], 1.0), ([0.6, 0.8], 0.5), (EAST, 2.0)] {
            for drawn in [1., -1.] {
                let on = OnSegment {
                    segment: 0,
                    t: 0.5,
                    point: scale(along, 1000.),
                    tangent: scale(along, drawn),
                    curvature: 0.0,
                    elevation: 0.0,
                    sloped: false,
                };
                let beside = End::BesideTrack { on, elevation: 0.0 };
                for end in [beside, End::BranchCurve(on)] {
                    let mut settings = ShapeSettings::new();
                    settings.set_tension(tension);
                    let controls = settings.shape(&branching(0., 0., along), &end).controls;
                    let length = Curve::new(&controls).unwrap().length();
                    assert!((length - 1000.).abs() < 1e-6, "{end:?}: {length}");
                }
            }
        }
    }

    #[test]
    fn equal_curves_keep_the_direction_the_track_was_drawn_in() {
        // Straight at the middle of a track across: either way bends as much.
        for turn in [0.3_f64, 1.0, 2.0] {
            let (along, across) = ([turn.cos(), turn.sin()], [-turn.sin(), turn.cos()]);
            let end = branching(100. * along[0], 100. * along[1], across);
            let controls = shape(branching(0., 0., along), end).controls;
            let last = sub(controls[3], controls[2]);
            assert!(last[0] * across[0] + last[1] * across[1] > 0.);
        }
    }

    #[test]
    fn straight_line_mode_ignores_the_bend() {
        let mut settings = ShapeSettings::new();
        settings.straight_line = true;
        let straight = settings.shape(&extending(0., 0., EAST), &free(100., 50.));
        close(bend(&straight.controls), 0.0);
        // The end moves onto the tangent.
        assert_eq!(straight.controls[2], [100., 0.]);

        let bent = shape(extending(0., 0., EAST), free(100., 50.));
        assert!(bend(&bent.controls).abs() > 1.0);
    }

    #[test]
    fn tension_is_clamped_and_rounded() {
        let mut settings = ShapeSettings::new();
        assert_eq!(settings.tension(), 1.0);
        for (set, got) in [(99.0, 3.0), (-1.0, 0.1), (1.26, 1.3)] {
            settings.set_tension(set);
            assert_eq!(settings.tension(), got);
        }
    }

    #[test]
    fn tension_pushes_control_points_along_the_tangents() {
        let reach = |tension: f64| {
            let mut settings = ShapeSettings::new();
            settings.set_tension(tension);
            let ends = (extending(0., 0., EAST), extending(100., 50., EAST));
            let controls = settings.shape(&ends.0, &ends.1).controls;
            norm(sub(controls[1], controls[0]))
        };
        assert!(reach(2.0) > reach(0.5));
    }

    #[test]
    fn a_start_tangent_turns_to_face_the_end() {
        let shape = shape(extending(100., 0., EAST), free(0., 0.));
        assert!(shape.controls[1][0] < 100.0);
    }

    #[test]
    fn a_flip_that_turns_a_tangent_away_lasts_one_shape() {
        // As in TypeScript, for a tangent that had to be turned to face the
        // other end. One that faced it already stays flipped.
        let (facing, away) = (extending(100., 0., [-1., 0.]), extending(100., 0., EAST));
        let first_control = |start: &End, times: usize| {
            let mut settings = ShapeSettings::new();
            settings.start_flipped = true;
            for _ in 1..times {
                settings.shape(start, &free(0., 0.));
            }
            settings.shape(start, &free(0., 0.)).controls[1][0]
        };
        assert_eq!(first_control(&away, 1), 150.0);
        assert_eq!(first_control(&away, 2), 50.0);
        assert_eq!(first_control(&facing, 1), 150.0);
        assert_eq!(first_control(&facing, 2), 150.0);
    }
}
