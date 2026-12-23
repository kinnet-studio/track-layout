//! Operations on a planar Bézier curve. Apart from `project`, each follows
//! @ue-too/curve 0.19.0 operation for operation, because the graph built from
//! the results has to match the TypeScript one.
use crate::{evaluate, norm, quadrature, valid_coord, Point, Result};
use std::collections::VecDeque;

/// Intersecting stops halving a pair of pieces once both are shorter than this.
const INTERSECTION_SIZE: f64 = 0.5;
const INTERSECTION_DUPLICATE_T: f64 = 0.01;
/// The most pairs of pieces one search compares, so that a curve from a damaged
/// save can't stall it or use up memory. The need follows the longer segment's
/// length: up to 60 km, segments are searched completely however much they
/// overlap. 2^21 pairs take about a second in a release build and queue under
/// 200 MB.
const MAX_INTERSECTION_PAIRS: usize = 1 << 21;
const PROJECTION_SAMPLES: usize = 500;
const PROJECTION_PRECISION: f64 = 0.0005;

#[derive(Clone, Copy, PartialEq)]
pub struct Bounds {
    pub min: Point,
    pub max: Point,
}

impl Bounds {
    pub(crate) fn overlaps(&self, other: &Bounds) -> bool {
        self.min[0] <= other.max[0]
            && other.min[0] <= self.max[0]
            && self.min[1] <= other.max[1]
            && other.min[1] <= self.max[1]
    }
}

pub struct Projection {
    pub point: Point,
    pub t: f64,
}

/// A line, quadratic or cubic.
#[derive(Clone)]
pub struct Curve {
    p: [Point; 4],
    n: usize,
}

/// `a * s + b * r`.
fn blend(a: Point, s: f64, b: Point, r: f64) -> Point {
    [a[0] * s + b[0] * r, a[1] * s + b[1] * r]
}

fn difference_points(p: &[Point]) -> ([Point; 4], usize) {
    let mut result = [[0.0; 2]; 4];
    let n = p.len().saturating_sub(1);
    for i in 0..n {
        result[i] = [
            (p[i + 1][0] - p[i][0]) * n as f64,
            (p[i + 1][1] - p[i][1]) * n as f64,
        ];
    }
    (result, n)
}

fn de_casteljau(mut p: [Point; 4], n: usize, t: f64) -> Point {
    for level in (1..n).rev() {
        for i in 0..level {
            p[i] = blend(p[i], 1.0 - t, p[i + 1], t);
        }
    }
    p[0]
}

/// Power-basis coefficients, lowest first, of a polynomial given by up to
/// three control points.
fn power_basis(p: &[Point]) -> [Point; 3] {
    let zero = [0.0; 2];
    match *p {
        [a] => [a, zero, zero],
        [a, b] => [a, blend(a, -1.0, b, 1.0), zero],
        [a, b, c] => [
            a,
            blend(a, -2.0, b, 2.0),
            blend(blend(a, 1.0, b, -2.0), 1.0, c, 1.0),
        ],
        _ => [zero; 3],
    }
}

/// Real roots of `a t² + b t + c`.
fn roots(a: f64, b: f64, c: f64) -> [Option<f64>; 2] {
    if a.abs() < 1e-8 {
        return [(b.abs() >= 1e-8).then(|| -c / b), None];
    }
    let d = b * b - 4.0 * a * c;
    if d.abs() < 1e-8 {
        [Some(-b / (2.0 * a)), None]
    } else if d > 0.0 {
        [
            Some((-b + d.sqrt()) / (2.0 * a)),
            Some((-b - d.sqrt()) / (2.0 * a)),
        ]
    } else {
        [None, None]
    }
}

impl Curve {
    pub fn new(points: &[Point]) -> Result<Curve> {
        if !(2..=4).contains(&points.len()) || !points.iter().flatten().all(|&v| valid_coord(v)) {
            return Err("expected 2-4 finite control points within +/-1e12 metres");
        }
        Ok(Curve::from_valid(points))
    }

    fn from_valid(points: &[Point]) -> Curve {
        let mut p = [[0.0; 2]; 4];
        p[..points.len()].copy_from_slice(points);
        Curve { p, n: points.len() }
    }

    pub fn points(&self) -> &[Point] {
        &self.p[..self.n]
    }

    pub fn at(&self, t: f64) -> Point {
        evaluate(&self.p, self.n, t)
    }

    pub fn derivative(&self, t: f64) -> Point {
        let (d, n) = difference_points(self.points());
        de_casteljau(d, n, t)
    }

    /// Signed; NaN where the curve is stationary.
    pub fn curvature(&self, t: f64) -> f64 {
        let (d, n) = difference_points(self.points());
        let (dd, m) = difference_points(&d[..n]);
        let first = de_casteljau(d, n, t);
        let second = de_casteljau(dd, m, t);
        let denominator = (first[0] * first[0] + first[1] * first[1]).powf(1.5);
        if denominator == 0.0 {
            f64::NAN
        } else {
            (first[0] * second[1] - second[0] * first[1]) / denominator
        }
    }

    pub fn length(&self) -> f64 {
        let (d, n) = difference_points(self.points());
        let sum: f64 = quadrature::NODES
            .iter()
            .zip(quadrature::WEIGHTS)
            .map(|(&node, weight)| weight * norm(de_casteljau(d, n, 0.5 * node + 0.5)))
            .sum();
        0.5 * sum
    }

    /// The two halves either side of `t`.
    pub fn split(&self, t: f64) -> (Curve, Curve) {
        let halves = |a: &[Point], b: &[Point]| (Curve::from_valid(a), Curve::from_valid(b));
        match self.p {
            [p0, p1, ..] if self.n == 2 => {
                let mid = blend(p1, t, p0, -(t - 1.0));
                halves(&[p0, mid], &[mid, p1])
            }
            [p0, p1, p2, _] if self.n == 3 => {
                let left = blend(p1, t, p0, -(t - 1.0));
                let mid = blend(
                    blend(p2, t * t, p1, -(2.0 * t * (t - 1.0))),
                    1.0,
                    p0,
                    (t - 1.0) * (t - 1.0),
                );
                let right = blend(p2, t, p1, -(t - 1.0));
                halves(&[p0, left, mid], &[mid, right, p2])
            }
            [p0, p1, p2, p3] => {
                let a = blend(p1, t, p0, -(t - 1.0));
                // The order of addition is TypeScript's, to round the same way.
                let b = blend(
                    p2,
                    t * t,
                    blend(p1, -(2.0 * t * (t - 1.0)), p0, (t - 1.0) * (t - 1.0)),
                    1.0,
                );
                let mid = blend(
                    p0,
                    -((t - 1.0) * (t - 1.0) * (t - 1.0)),
                    blend(
                        p1,
                        3.0 * t * (t - 1.0) * (t - 1.0),
                        blend(p3, t * t * t, p2, -(3.0 * t * t * (t - 1.0))),
                        1.0,
                    ),
                    1.0,
                );
                let c = blend(
                    blend(p3, t * t, p2, -(2.0 * t * (t - 1.0))),
                    1.0,
                    p1,
                    (t - 1.0) * (t - 1.0),
                );
                let d = blend(p3, t, p2, -(t - 1.0));
                halves(&[p0, a, b, mid], &[mid, c, d, p3])
            }
        }
    }

    pub fn bounds(&self) -> Bounds {
        let mut bounds = Bounds {
            min: [f64::MAX; 2],
            max: [-f64::MAX; 2],
        };
        let mut include = |t: f64| {
            let point = self.at(t);
            for axis in 0..2 {
                bounds.min[axis] = bounds.min[axis].min(point[axis]);
                bounds.max[axis] = bounds.max[axis].max(point[axis]);
            }
        };
        include(0.0);
        include(1.0);

        let (d, n) = difference_points(self.points());
        let (dd, m) = difference_points(&d[..n]);
        // TypeScript also evaluates where a cubic's second derivative is zero.
        let inflections = if n == 3 { &dd[..m] } else { &[] };
        for [c, b, a] in [power_basis(&d[..n]), power_basis(inflections)] {
            for axis in 0..2 {
                for t in roots(a[axis], b[axis], c[axis]).into_iter().flatten() {
                    if (0.0..=1.0).contains(&t) {
                        include(t);
                    }
                }
            }
        }
        bounds
    }

    /// Where the curves meet, as `(self t, other t)` sorted by the first.
    /// Approximate to about half a metre, by halving both curves until they
    /// are that small or their bounds part. Past `MAX_INTERSECTION_PAIRS` it
    /// gives only the meetings found by then.
    pub fn intersections(&self, other: &Curve) -> Vec<(f64, f64)> {
        // Each entry is a piece of a curve with the range of t it covers.
        let halves = |(curve, from, to): &(Curve, f64, f64)| {
            let (first, second) = curve.split(0.5);
            let mid = from + (to - from) * 0.5;
            [(first, *from, mid), (second, mid, *to)]
        };
        let mut pairs = VecDeque::from([((self.clone(), 0.0, 1.0), (other.clone(), 0.0, 1.0))]);
        let mut hits: Vec<(f64, f64)> = Vec::new();
        // Pairs queued in all. One past the cap would never be compared, so it
        // isn't queued, which also bounds the queue.
        let mut queued = 1;
        while let Some((a, b)) = pairs.pop_front() {
            if a.0.length() < INTERSECTION_SIZE && b.0.length() < INTERSECTION_SIZE {
                hits.push(((a.1 + a.2) * 0.5, (b.1 + b.2) * 0.5));
            } else if a.0.bounds().overlaps(&b.0.bounds()) {
                let others = halves(&b);
                for first in halves(&a) {
                    for second in &others {
                        if queued < MAX_INTERSECTION_PAIRS {
                            pairs.push_back((first.clone(), second.clone()));
                            queued += 1;
                        }
                    }
                }
            }
        }
        hits.sort_by(|a, b| a.0.total_cmp(&b.0));
        self.without_duplicates(other, hits)
    }

    fn without_duplicates(&self, other: &Curve, hits: Vec<(f64, f64)>) -> Vec<(f64, f64)> {
        let tolerance = INTERSECTION_DUPLICATE_T;
        let near = |a: f64, b: f64, within: f64| (a - b).abs() <= within;
        let apart = |a: Point, b: Point| norm([a[0] - b[0], a[1] - b[1]]);
        let mut kept: Vec<(f64, f64)> = Vec::new();
        for hit in hits {
            let duplicate = kept.iter().any(|seen| {
                (near(hit.0, seen.0, tolerance) && near(hit.1, seen.1, tolerance))
                    || ((near(hit.0, seen.0, tolerance * 10.0)
                        || near(hit.1, seen.1, tolerance * 10.0))
                        && apart(self.at(hit.0), self.at(seen.0)) < tolerance * 100.0
                        && apart(other.at(hit.1), other.at(seen.1)) < tolerance * 100.0)
            });
            if !duplicate {
                kept.push(hit);
            }
        }
        kept
    }

    /// The nearest point of the curve to `p`: the best of evenly spaced
    /// samples, refined to within 1 mm along the curve. Only the neighbourhood
    /// of that sample is refined, so where two parts of a curve are about as
    /// near, this can be the slightly farther one. TypeScript's refinement often
    /// stops early, so this one differs on purpose: the error there grows with
    /// the length of the curve.
    pub fn project(&self, p: Point) -> Projection {
        let mut best = (f64::INFINITY, 0.0);
        let mut distance = |t: f64| {
            let q = self.at(t);
            let distance = norm([q[0] - p[0], q[1] - p[1]]);
            if distance < best.0 || (distance == best.0 && t < best.1) {
                best = (distance, t);
            }
            distance
        };

        let step = 1.0 / PROJECTION_SAMPLES as f64;
        let mut nearest = (f64::INFINITY, 0);
        for i in 0..=PROJECTION_SAMPLES {
            let d = distance(i as f64 / PROJECTION_SAMPLES as f64);
            if d < nearest.0 {
                nearest = (d, i);
            }
        }

        // No part of the curve is faster than this, so it bounds the arc
        // length that a range of t can cover.
        let (d, n) = difference_points(self.points());
        let speed = d[..n].iter().map(|&v| norm(v)).fold(0.0, f64::max);

        let ratio = (5.0_f64.sqrt() - 1.0) / 2.0;
        let mut low = (nearest.1 as f64 - 1.0).max(0.0) * step;
        let mut high = (nearest.1 as f64 + 1.0).min(PROJECTION_SAMPLES as f64) * step;
        let mut left = high - ratio * (high - low);
        let mut right = low + ratio * (high - low);
        let mut at_left = distance(left);
        let mut at_right = distance(right);
        // The cap stops curves too vast for f64 to resolve from looping.
        for _ in 0..80 {
            if (high - low) * speed < PROJECTION_PRECISION {
                break;
            }
            if at_left <= at_right {
                high = right;
                (right, at_right) = (left, at_left);
                left = high - ratio * (high - low);
                at_left = distance(left);
            } else {
                low = left;
                (left, at_left) = (right, at_right);
                right = low + ratio * (high - low);
                at_right = distance(right);
            }
        }
        Projection {
            point: self.at(best.1),
            t: best.1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unit;

    fn close(actual: Point, expected: Point) {
        assert!(
            (actual[0] - expected[0]).abs() < 1e-9 && (actual[1] - expected[1]).abs() < 1e-9,
            "{actual:?} != {expected:?}"
        );
    }

    #[test]
    fn new_takes_two_to_four_finite_points() {
        assert!(Curve::new(&[[0., 0.]]).is_err());
        assert!(Curve::new(&[[0., 0.]; 5]).is_err());
        assert!(Curve::new(&[[0., 0.], [f64::NAN, 1.]]).is_err());
        assert!(Curve::new(&[[0., 0.], [f64::INFINITY, 1.]]).is_err());
        assert_eq!(
            Curve::new(&[[0., 0.], [1., 2.]]).unwrap().points(),
            [[0., 0.], [1., 2.]]
        );
    }

    // TypeScript throws for these, so no recording covers them.
    #[test]
    fn two_point_curve_splits_bounds_and_crosses() {
        let c = Curve::new(&[[0., 10.], [10., 0.]]).unwrap();
        let (a, b) = c.split(0.3);
        close(a.points()[0], [0., 10.]);
        close(a.points()[1], [3., 7.]);
        close(b.points()[0], [3., 7.]);
        close(b.points()[1], [10., 0.]);
        let bounds = c.bounds();
        close(bounds.min, [0., 0.]);
        close(bounds.max, [10., 10.]);
        assert_eq!(c.curvature(0.5), 0.0);
        let other = Curve::new(&[[0., 0.], [10., 10.]]).unwrap();
        let hits = c.intersections(&other);
        // One crossing on the corner of four pieces is reported by each.
        assert_eq!(hits.len(), 4);
        assert!(hits
            .iter()
            .all(|&(a, b)| (a - 0.5).abs() < 0.05 && (b - 0.5).abs() < 0.05));
    }

    #[test]
    fn projection_is_exact_on_long_track() {
        // D1
        for length in [100.0, 1000.0, 3000.0] {
            let c = Curve::new(&[[0., 0.], [length / 2., 0.], [length, 0.]]).unwrap();
            for i in 0..500 {
                let x = length * (i as f64 + 0.37) / 500.0;
                assert!((c.project([x, 0.4]).point[0] - x).abs() < 1e-3);
            }
        }
    }

    #[test]
    fn projection_clamps_to_the_ends() {
        let c = Curve::new(&[[0., 0.], [50., 0.], [100., 0.]]).unwrap();
        assert_eq!(c.project([-20., 5.]).t, 0.0);
        assert_eq!(c.project([140., 5.]).t, 1.0);
    }

    #[test]
    fn projection_finds_the_foot_on_a_curved_line() {
        let c = Curve::new(&[[0., 0.], [0., 800.], [900., -700.], [1500., 0.]]).unwrap();
        for t in [0.111, 0.4567, 0.9] {
            let on = c.at(t);
            let d = unit(c.derivative(t));
            let found = c.project([on[0] - d[1] * 0.5, on[1] + d[0] * 0.5]);
            assert!(norm([found.point[0] - on[0], found.point[1] - on[1]]) < 1e-3);
            assert_eq!(found.point, c.at(found.t));
        }
    }

    #[test]
    #[cfg_attr(debug_assertions, ignore = "timed in release builds")]
    fn the_work_cap_leaves_30_km_of_overlapping_track_whole() {
        let line = |points: &[Point]| Curve::new(points).unwrap();
        let straight = line(&[[0., 0.], [15_000., 0.], [30_000., 0.]]);
        // The dearest shape found: out and back, so every piece meets two.
        let folded = line(&[[0., 0.], [30_000., 0.], [0., 0.]]);
        // Cut off early, the search would have nothing from the far end.
        for curve in [straight, folded] {
            let hits = curve.intersections(&curve);
            assert!(hits.first().unwrap().0 < 0.01);
            assert!(hits.last().unwrap().0 > 0.99);
        }
    }

    #[test]
    fn projection_takes_the_lower_t_on_a_tie() {
        // Out and back over the same line, so two parameters are equally near.
        let c = Curve::new(&[[0., 0.], [100., 0.], [0., 0.]]).unwrap();
        assert!(c.project([30., 1.]).t < 0.5);
        let dot = Curve::new(&[[2., 3.]; 3]).unwrap();
        assert_eq!(dot.project([9., 9.]).t, 0.0);
    }
}
