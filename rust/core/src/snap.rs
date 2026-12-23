//! What is under a point on the graph and where segments cross, ported from
//! `TrackGraph.project` in src/tracks/track.ts and the queries it shares with
//! trackcurve-manager.ts.

use crate::{
    angle_between, graph::JOINT_REACH, norm, save::laid_bed_width, unit, Bounds, Curve, Point,
    Refusal, Segment, TrackGraph,
};

/// The search for snaps reaches at least this far, as TypeScript's does.
const SEARCH_REACH: f64 = 10.0;
/// Raw intersections this close in both `t` are one crossing seen twice.
const CROSSING_MERGE_T: f64 = 0.05;
/// A crossing this close, in metres, to a shared joint is the joint itself.
const JOINT_TOUCH_DISTANCE: f64 = 0.5;
/// Below this sine of the angle between them, tracks touch without crossing.
const CROSSING_MIN_SIN: f64 = 0.02;
/// Crossings of the same segment this close, in metres, are one.
const CROSSING_DEDUPE_DISTANCE: f64 = 0.5;

/// What is under a point. A joint wins over a curve, and a curve over an edge.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Hit {
    Joint {
        joint: u32,
        point: Point,
        tangent: Point,
        /// Of the joint's oldest segment, at the joint.
        curvature: f64,
        track_end: bool,
    },
    /// `point` is on the segment, and `tangent` is its derivative there, of
    /// any length.
    Curve(OnSegment),
    /// Beside the segment: `point` is where a parallel track would go, and
    /// `tangent` is a unit vector.
    Edge(OnSegment),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OnSegment {
    pub segment: u32,
    pub t: f64,
    pub point: Point,
    pub tangent: Point,
    pub curvature: f64,
    pub elevation: f64,
    pub sloped: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Crossing {
    pub other: u32,
    /// Where on the segment asked about.
    pub t: f64,
    pub other_t: f64,
}

/// The nearest candidate for a curve or edge hit.
struct Nearest<'a> {
    distance: f64,
    segment: u32,
    found: &'a Segment,
    t: f64,
    on: Point,
}

fn distance(a: Point, b: Point) -> f64 {
    norm([b[0] - a[0], b[1] - a[1]])
}

fn around(p: Point, reach: f64) -> Bounds {
    Bounds {
        min: [p[0] - reach, p[1] - reach],
        max: [p[0] + reach, p[1] + reach],
    }
}

impl Nearest<'_> {
    fn hit(&self, point: Point, tangent: Point) -> OnSegment {
        let Segment { from, to, .. } = *self.found;
        OnSegment {
            segment: self.segment,
            t: self.t,
            point,
            tangent,
            curvature: self.found.curve.curvature(self.t),
            elevation: from + (to - from) * self.t,
            sloped: from != to,
        }
    }
}

impl TrackGraph {
    /// What is under `p`, if anything is within reach.
    pub fn project(&self, p: Point) -> Result<Option<Hit>, Refusal> {
        if !p.iter().all(|v| v.is_finite()) {
            return Err(Refusal::BadValue);
        }
        Ok(self.joint_at(p).or_else(|| self.beside_segment(p)))
    }

    /// The snap distance, if one is set that means anything.
    fn snap(&self) -> Option<f64> {
        self.snap_distance.filter(|d| d.is_finite() && *d > 0.0)
    }

    /// `max` also turns NaN into 0.
    fn buffer(&self) -> f64 {
        self.projection_buffer.max(0.0)
    }

    fn joint_reach(&self, segment: &Segment) -> f64 {
        let width = segment.style.bed_width.unwrap_or(segment.gauge);
        self.snap().unwrap_or(width / 2.0 + self.buffer())
    }

    fn curve_reach(&self, segment: &Segment) -> f64 {
        self.snap().unwrap_or(segment.gauge / 2.0)
    }

    /// From the centre of `segment` to the centre of a new track beside it.
    fn edge_offset(&self, segment: &Segment) -> f64 {
        let new_width = laid_bed_width(&self.new_segment_style);
        let width = segment.style.bed_width.unwrap_or(segment.gauge);
        width / 2.0 + new_width.unwrap_or(segment.gauge) / 2.0
    }

    fn joint_at(&self, p: Point) -> Option<Hit> {
        let mut nearest = f64::INFINITY;
        let mut hit = None;
        for n in self.joint_numbers() {
            let Some(joint) = self.joint(n) else {
                continue;
            };
            let Some(segment) = joint.connections.first().and_then(|c| self.segment(c.1)) else {
                continue;
            };
            let away = distance(p, joint.position);
            if away < nearest && away < self.joint_reach(segment) {
                nearest = away;
                let t = if segment.start == n { 0.0 } else { 1.0 };
                hit = Some(Hit::Joint {
                    joint: n,
                    point: joint.position,
                    tangent: joint.tangent,
                    curvature: segment.curve.curvature(t),
                    track_end: self.is_track_end(n),
                });
            }
        }
        hit
    }

    /// The curve hit, or failing that the edge hit.
    fn beside_segment(&self, p: Point) -> Option<Hit> {
        // TypeScript looks 10 m around, which cuts off wide beds and long
        // snap distances.
        let reach = self
            .segment_numbers()
            .into_iter()
            .filter_map(|n| self.segment(n))
            .map(|s| {
                let edge = self.edge_offset(s) + self.buffer();
                self.curve_reach(s).max(edge)
            })
            .fold(SEARCH_REACH, f64::max);

        let mut curve: Option<Nearest> = None;
        let mut edge: Option<Nearest> = None;
        for n in self.index.search(around(p, reach)) {
            let Some(found) = self.segment(n) else {
                continue;
            };
            let projection = found.curve.project(p);
            let nearest = Nearest {
                distance: distance(p, projection.point),
                segment: n,
                found,
                t: projection.t,
                on: projection.point,
            };
            let closer = |best: &Option<Nearest>| {
                nearest.distance < best.as_ref().map_or(f64::INFINITY, |b| b.distance)
            };
            if nearest.distance < self.curve_reach(found) {
                if closer(&curve) {
                    curve = Some(nearest);
                }
            } else if nearest.distance > self.curve_reach(found)
                && nearest.distance < self.edge_offset(found) + self.buffer()
                && closer(&edge)
            {
                edge = Some(nearest);
            }
        }

        if let Some(nearest) = curve {
            let tangent = nearest.found.curve.derivative(nearest.t);
            return Some(Hit::Curve(nearest.hit(nearest.on, tangent)));
        }
        edge.map(|nearest| {
            let tangent = unit(nearest.found.curve.derivative(nearest.t));
            let toward = unit([p[0] - nearest.on[0], p[1] - nearest.on[1]]);
            let side = if angle_between(tangent, toward) < 0.0 {
                -1.0
            } else {
                1.0
            };
            let offset = side * self.edge_offset(nearest.found);
            let normal = unit([-tangent[1], tangent[0]]);
            let point = [
                nearest.on[0] + normal[0] * offset,
                nearest.on[1] + normal[1] * offset,
            ];
            Hit::Edge(nearest.hit(point, tangent))
        })
    }

    /// Where other segments cross `segment`, sorted by `t`. Segments that
    /// only touch it, at a shared joint or along a tangent, are not crossings.
    /// Empty for a segment that doesn't exist.
    pub fn crossings(&self, segment: u32) -> Vec<Crossing> {
        let Some(own) = self.segment(segment) else {
            return Vec::new();
        };
        let mut crossings = Vec::new();
        for n in self.index.search(own.curve.bounds()) {
            if n == segment {
                continue;
            }
            let Some(other) = self.segment(n) else {
                continue;
            };
            let mut refined: Vec<(f64, f64)> = clusters(own.curve.intersections(&other.curve))
                .into_iter()
                .map(|(t, u)| refine_crossing(&own.curve, &other.curve, t, u))
                .filter(|&(t, u)| {
                    let a = unit(own.curve.derivative(t));
                    let b = unit(other.curve.derivative(u));
                    if (a[0] * b[1] - a[1] * b[0]).abs() < CROSSING_MIN_SIN {
                        return false;
                    }
                    let point = own.curve.at(t);
                    ![(own.start, 0.0), (own.end, 1.0)]
                        .into_iter()
                        .any(|(joint, end)| {
                            (other.start == joint || other.end == joint)
                                && distance(point, own.curve.at(end)) < JOINT_TOUCH_DISTANCE
                        })
                })
                .collect();

            // On a short segment the raw hits of one crossing can fall into
            // several clusters that refine to the same root.
            refined.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut kept: Vec<Point> = Vec::new();
            for (t, other_t) in refined {
                let point = own.curve.at(t);
                let seen = |&earlier| distance(earlier, point) < CROSSING_DEDUPE_DISTANCE;
                if !kept.iter().any(seen) {
                    kept.push(point);
                    crossings.push(Crossing {
                        other: n,
                        t,
                        other_t,
                    });
                }
            }
        }
        crossings.sort_by(|a, b| a.t.total_cmp(&b.t));
        crossings
    }

    /// The segments with an end at `joint`, which sits at `position`, in
    /// ascending order. Taking the position keeps it a search of the index,
    /// which still works once a segment has been removed.
    pub fn segments_at_joint(&self, joint: u32, position: Point) -> Vec<u32> {
        // A segment near `position` that ends at the joint somewhere else
        // doesn't count, so the end itself has to be near.
        let near = |end: Point| (0..2).all(|i| (end[i] - position[i]).abs() <= JOINT_REACH);
        let mut found = self.index.search(around(position, JOINT_REACH));
        found.retain(|&n| {
            self.segment(n).is_some_and(|s| {
                (s.start == joint && near(s.curve.at(0.0)))
                    || (s.end == joint && near(s.curve.at(1.0)))
            })
        });
        found.sort_unstable();
        found
    }
}

/// `getCurveIntersections` is approximate, so one crossing comes back as
/// several nearby hits. Each cluster is measured against its first hit and
/// gives its mean.
fn clusters(mut hits: Vec<(f64, f64)>) -> Vec<(f64, f64)> {
    hits.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut clusters: Vec<Vec<(f64, f64)>> = Vec::new();
    for hit in hits {
        let cluster = clusters.iter_mut().find(|members| {
            (hit.0 - members[0].0).abs() <= CROSSING_MERGE_T
                && (hit.1 - members[0].1).abs() <= CROSSING_MERGE_T
        });
        match cluster {
            Some(members) => members.push(hit),
            None => clusters.push(vec![hit]),
        }
    }
    clusters
        .into_iter()
        .map(|members| {
            let count = members.len() as f64;
            let (t, u) = members
                .iter()
                .fold((0.0, 0.0), |sum, hit| (sum.0 + hit.0, sum.1 + hit.1));
            (t / count, u / count)
        })
        .collect()
}

/// Newton's method on both parameters. Gives back what it was given if the
/// curves are parallel there or the search leaves either of them.
fn refine_crossing(a: &Curve, b: &Curve, t: f64, u: f64) -> (f64, f64) {
    let (mut next_t, mut next_u) = (t, u);
    for _ in 0..8 {
        let p = a.at(next_t);
        let q = b.at(next_u);
        let da = a.derivative(next_t);
        let db = b.derivative(next_u);
        // da * dt - db * du = q - p, by Cramer's rule
        let det = da[1] * db[0] - da[0] * db[1];
        if det.abs() < 1e-12 {
            return (t, u);
        }
        let [rx, ry] = [q[0] - p[0], q[1] - p[1]];
        let dt = (db[0] * ry - db[1] * rx) / det;
        let du = (da[0] * ry - da[1] * rx) / det;
        next_t += dt;
        next_u += du;
        if !(0.0..=1.0).contains(&next_t) || !(0.0..=1.0).contains(&next_u) {
            return (t, u);
        }
        if dt.abs() < 1e-9 && du.abs() < 1e-9 {
            break;
        }
    }
    (next_t, next_u)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Point, Protected};

    const GAUGE: f64 = 1.067;
    const FREE: Protected = &|_| false;

    /// `layLine` of test/track-helpers.ts.
    fn lay(graph: &mut TrackGraph, from: Point, to: Point, elevation: f64, control: Point) -> u32 {
        let toward = |a: Point, b: Point| unit([b[0] - a[0], b[1] - a[1]]);
        let a = graph.create_joint(from, toward(from, control), elevation);
        let b = graph.create_joint(to, toward(control, to), elevation);
        graph
            .connect_joints(a.unwrap(), b.unwrap(), &[control], GAUGE)
            .unwrap()
    }

    fn line_at(graph: &mut TrackGraph, from: Point, to: Point, elevation: f64) -> u32 {
        let middle = [(from[0] + to[0]) / 2.0, (from[1] + to[1]) / 2.0];
        lay(graph, from, to, elevation, middle)
    }

    fn line(graph: &mut TrackGraph, from: Point, to: Point) -> u32 {
        line_at(graph, from, to, 0.0)
    }

    fn hit(graph: &TrackGraph, p: Point) -> Option<Hit> {
        graph.project(p).unwrap()
    }

    fn joint_hit(graph: &TrackGraph, p: Point) -> u32 {
        match hit(graph, p) {
            Some(Hit::Joint { joint, .. }) => joint,
            other => panic!("{p:?}: expected a joint, got {other:?}"),
        }
    }

    fn curve_hit(graph: &TrackGraph, p: Point) -> OnSegment {
        match hit(graph, p) {
            Some(Hit::Curve(on)) => on,
            other => panic!("{p:?}: expected a curve, got {other:?}"),
        }
    }

    fn edge_hit(graph: &TrackGraph, p: Point) -> OnSegment {
        match hit(graph, p) {
            Some(Hit::Edge(on)) => on,
            other => panic!("{p:?}: expected an edge, got {other:?}"),
        }
    }

    fn close(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-6, "{actual} != {expected}");
    }

    fn close_point(actual: Point, expected: Point) {
        close(actual[0], expected[0]);
        close(actual[1], expected[1]);
    }

    #[test]
    fn priority_is_joint_then_curve_then_edge() {
        let mut graph = TrackGraph::new();
        let segment = line(&mut graph, [0., 0.], [100., 0.]);
        assert_eq!(
            hit(&graph, [0.2, 0.3]),
            Some(Hit::Joint {
                joint: 0,
                point: [0., 0.],
                tangent: [1., 0.],
                curvature: 0.0,
                track_end: true,
            })
        );
        assert_eq!(joint_hit(&graph, [99.8, 0.]), 1);

        let on = curve_hit(&graph, [50., 0.3]);
        assert_eq!(on.segment, segment);
        close(on.t, 0.5);
        close_point(on.point, [50., 0.]);
        // As in TypeScript, the derivative here and a unit vector on an edge.
        close_point(on.tangent, [100., 0.]);
        assert_eq!((on.curvature, on.elevation, on.sloped), (0.0, 0.0, false));

        let beside = edge_hit(&graph, [50., -1.]);
        assert_eq!(beside.segment, segment);
        close_point(beside.point, [50., -GAUGE]);
        close_point(beside.tangent, [1., 0.]);
    }

    #[test]
    fn a_joint_between_two_segments_is_no_track_end() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        let end = graph.create_joint([200., 0.], [1., 0.], 0.0).unwrap();
        graph.connect_joints(1, end, &[[150., 0.]], GAUGE).unwrap();
        let found = hit(&graph, [100., 0.]);
        assert!(matches!(
            found,
            Some(Hit::Joint {
                joint: 1,
                track_end: false,
                ..
            })
        ));
    }

    #[test]
    fn gauge_sets_the_reach() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        curve_hit(&graph, [50., 0.5]);
        close_point(edge_hit(&graph, [50., 0.6]).point, [50., GAUGE]);
        assert_eq!(hit(&graph, [50., 5.]), None);
    }

    #[test]
    fn bed_width_widens_joint_and_edge_reach() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        // Past an end, a pointer can still be beside the segment: an edge hit.
        edge_hit(&graph, [-1.2, 0.]);
        assert_eq!(hit(&graph, [-1.9, 0.]), None);
        assert_eq!(hit(&graph, [50., 3.4]), None);

        let mut graph = TrackGraph::new();
        graph.new_segment_style.bed = true;
        line(&mut graph, [0., 0.], [100., 0.]);
        assert_eq!(joint_hit(&graph, [-1.9, 0.]), 0);
        edge_hit(&graph, [-2.1, 0.]);
        close_point(edge_hit(&graph, [50., 3.4]).point, [50., 3.]);
        assert_eq!(hit(&graph, [50., 3.6]), None);
    }

    #[test]
    fn a_bad_projection_buffer_counts_as_none() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        assert_eq!(joint_hit(&graph, [-0.9, 0.]), 0);
        for buffer in [-10.0, f64::NAN] {
            graph.projection_buffer = buffer;
            edge_hit(&graph, [-0.9, 0.]);
            assert_eq!(joint_hit(&graph, [-0.5, 0.]), 0);
        }
    }

    #[test]
    fn edge_offset_uses_the_width_that_would_be_laid() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        graph.new_segment_style.bed = true;
        for (width, expected) in [(Some(f64::NAN), 3.0), (None, 3.0), (Some(0.2), 1.0)] {
            graph.new_segment_style.bed_width = width;
            let found = edge_hit(&graph, [50., 1.0]);
            close(found.point[1], (GAUGE + expected) / 2.0);
        }
    }

    // D2
    #[test]
    fn finds_wide_beds_beyond_ten_metres() {
        let mut graph = TrackGraph::new();
        graph.new_segment_style.bed = true;
        graph.new_segment_style.bed_width = Some(30.0);
        line(&mut graph, [0., 0.], [100., 0.]);
        line(&mut graph, [0., 200.], [100., 200.]);
        close_point(edge_hit(&graph, [50., 25.]).point, [50., 30.]);
    }

    // D3
    #[test]
    fn snap_distance_replaces_the_reach() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [3000., 0.]);
        for unset in [
            None,
            Some(0.0),
            Some(-20.0),
            Some(f64::NAN),
            Some(f64::INFINITY),
        ] {
            graph.snap_distance = unset;
            assert_eq!(hit(&graph, [1500., 15.]), None, "{unset:?}");
            curve_hit(&graph, [1500., 0.5]);
        }
        graph.snap_distance = Some(20.0);
        close_point(curve_hit(&graph, [1500., 15.]).point, [1500., 0.]);
        assert_eq!(joint_hit(&graph, [3015., 0.]), 1);
        assert_eq!(joint_hit(&graph, [0., 15.]), 0);
        assert_eq!(hit(&graph, [1500., 25.]), None);
    }

    // D3
    #[test]
    fn edges_are_beyond_the_snap_distance() {
        let mut graph = TrackGraph::new();
        graph.new_segment_style.bed = true;
        graph.new_segment_style.bed_width = Some(30.0);
        line(&mut graph, [0., 0.], [100., 0.]);
        graph.snap_distance = Some(20.0);
        curve_hit(&graph, [50., 19.]);
        close_point(edge_hit(&graph, [50., 25.]).point, [50., 30.]);
    }

    // D10
    #[test]
    fn reports_the_nearest_segments_height() {
        let mut graph = TrackGraph::new();
        let low = line_at(&mut graph, [0., 0.], [100., 0.], 0.0);
        let high = line_at(&mut graph, [0., 0.2], [100., 0.2], 10.0);
        for (p, segment, elevation) in [([50., 0.05], low, 0.0), ([50., 0.15], high, 10.0)] {
            let on = curve_hit(&graph, p);
            assert_eq!((on.segment, on.elevation), (segment, elevation));
        }
        let beside = edge_hit(&graph, [50., 0.9]);
        assert_eq!((beside.segment, beside.elevation), (high, 10.0));
    }

    #[test]
    fn reports_the_height_along_a_slope() {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        graph.set_joint_elevation(1, 10.0, FREE).unwrap();
        for on in [curve_hit(&graph, [25., 0.1]), edge_hit(&graph, [25., 0.8])] {
            close(on.elevation, 2.5);
            assert!(on.sloped);
        }
    }

    #[test]
    fn ties_go_to_the_first_in_index_order() {
        let mut graph = TrackGraph::new();
        let first = line(&mut graph, [0., 0.], [100., 0.]);
        line(&mut graph, [0., 0.5], [100., 0.5]);
        assert_eq!(curve_hit(&graph, [50., 0.25]).segment, first);
        assert_eq!(joint_hit(&graph, [0., 0.25]), 0);
    }

    #[test]
    fn refuses_a_non_finite_pointer() {
        let mut graph = TrackGraph::new();
        assert_eq!(graph.project([0., 0.]), Ok(None));
        line(&mut graph, [0., 0.], [100., 0.]);
        for p in [[f64::NAN, 0.], [0., f64::NAN], [f64::INFINITY, 0.]] {
            assert_eq!(graph.project(p), Err(Refusal::BadValue));
        }
    }

    // From here to the end, test/track-crossings.test.ts.

    #[test]
    fn finds_a_crossing_once_from_each_side_at_the_exact_point() {
        let mut graph = TrackGraph::new();
        let h = line(&mut graph, [0., 0.], [100., 0.]);
        let v = line_at(&mut graph, [50., -50.], [50., 50.], 10.0);
        for (own, other) in [(h, v), (v, h)] {
            let found = graph.crossings(own);
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].other, other);
            close(found[0].t, 0.5);
            close(found[0].other_t, 0.5);
        }
    }

    #[test]
    fn refines_an_oblique_crossing() {
        let mut graph = TrackGraph::new();
        let h = line(&mut graph, [0., 0.], [100., 0.]);
        line_at(&mut graph, [0., -30.], [100., 30.], 10.0);
        let found = graph.crossings(h);
        close(found[0].t, 0.5);
        close(found[0].other_t, 0.5);
    }

    #[test]
    fn reports_two_crossings_with_the_same_track_sorted_by_t() {
        let mut graph = TrackGraph::new();
        let h = line(&mut graph, [0., 0.], [100., 0.]);
        lay(&mut graph, [20., -40.], [80., -40.], 10.0, [50., 120.]);
        // y(u) = -40 + 320u - 320u², x(u) = 20 + 60u, and h's t = x / 100
        let root = 51200f64.sqrt();
        let us = [(320.0 - root) / 640.0, (320.0 + root) / 640.0];
        let found = graph.crossings(h);
        assert_eq!(found.len(), 2);
        for (crossing, u) in found.iter().zip(us) {
            close(crossing.other_t, u);
            close(crossing.t, (20.0 + 60.0 * u) / 100.0);
        }
    }

    fn once_on_a_short_segment(length: f64, from: Point, to: Point) {
        let mut graph = TrackGraph::new();
        let h = line(&mut graph, [0., 0.], [length, 0.]);
        let other = line_at(&mut graph, from, to, 10.0);
        let found = graph.crossings(h);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].other, other);
        close(found[0].t, 0.5);
        close(found[0].other_t, 0.5);
    }

    #[test]
    fn reports_a_crossing_once_on_a_short_segment_at_90_degrees() {
        once_on_a_short_segment(6.0, [3., -3.], [3., 3.]);
    }

    #[test]
    fn reports_a_crossing_once_on_a_short_segment_at_45_degrees() {
        once_on_a_short_segment(10.0, [0., -5.], [10., 5.]);
    }

    #[test]
    fn ignores_a_continuation_and_the_branches_of_a_junction() {
        let mut graph = TrackGraph::new();
        let [a, b, c, d] = [[0., 0.], [100., 0.], [200., 0.], [200., 60.]]
            .map(|p| graph.create_joint(p, [1., 0.], 0.0).unwrap());
        for (from, to, control) in [(a, b, 50.), (b, c, 150.), (b, d, 150.)] {
            graph
                .connect_joints(from, to, &[[control, 0.]], GAUGE)
                .unwrap();
        }
        assert_eq!(graph.segment_numbers().len(), 3);
        for n in graph.segment_numbers() {
            assert_eq!(graph.crossings(n), []);
        }
    }

    #[test]
    fn keeps_a_real_crossing_between_segments_that_share_a_joint() {
        let mut graph = TrackGraph::new();
        let a = graph.create_joint([0., 0.], [1., 0.], 0.0).unwrap();
        let b = graph.create_joint([100., 0.], [1., 0.], 0.0).unwrap();
        let e = graph.create_joint([60., -40.], [-0.6, -1.], 0.0).unwrap();
        let straight = graph.connect_joints(a, b, &[[50., 0.]], GAUGE).unwrap();
        graph.connect_joints(a, e, &[[120., 60.]], GAUGE).unwrap();
        // the loop is back on y = 0 at u = 0.75, x = 78.75
        let found = graph.crossings(straight);
        assert_eq!(found.len(), 1);
        close(found[0].t, 0.7875);
        close(found[0].other_t, 0.75);
    }

    #[test]
    fn forgets_a_removed_segment_and_knows_nothing_of_an_unknown_one() {
        let mut graph = TrackGraph::new();
        let h = line(&mut graph, [0., 0.], [100., 0.]);
        let v = line_at(&mut graph, [50., -50.], [50., 50.], 10.0);
        graph.remove_segment(v, FREE).unwrap();
        assert_eq!(graph.crossings(h), []);
        assert_eq!(graph.crossings(99), []);
    }

    /// Joints at 0, 100 and 200 m with a segment between each pair.
    fn two_in_a_row() -> TrackGraph {
        let mut graph = TrackGraph::new();
        line(&mut graph, [0., 0.], [100., 0.]);
        let end = graph.create_joint([200., 0.], [1., 0.], 0.0).unwrap();
        graph.connect_joints(1, end, &[[150., 0.]], GAUGE).unwrap();
        graph
    }

    #[test]
    fn finds_the_segments_at_a_joint_and_nothing_for_a_joint_not_there() {
        let graph = two_in_a_row();
        assert_eq!(graph.segments_at_joint(1, [100., 0.]), [0, 1]);
        assert_eq!(graph.segments_at_joint(0, [0., 0.]), [0]);
        assert_eq!(graph.segments_at_joint(2, [100., 0.]), [0; 0]);
    }

    #[test]
    fn still_finds_the_neighbours_of_a_segment_that_has_been_removed() {
        let mut graph = two_in_a_row();
        graph.remove_segment(1, FREE).unwrap();
        assert_eq!(graph.segments_at_joint(1, [100., 0.]), [0]);
        assert_eq!(graph.segments_at_joint(2, [200., 0.]), [0; 0]);
    }
}
