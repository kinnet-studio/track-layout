//! Planar, approximate circular turnout geometry shared by WASM and Godot.
//! Coordinates are metres in the same x/y plane as BezierCurve.
use super::{valid_coord, BezierCurve, Point, Result, MAX_SAMPLES};

const VERSION: f64 = 1.0;
const HEADER: usize = 22;
const STRIDE: usize = 10;

fn world(p: Point, origin: Point, forward: Point, normal: Point) -> Point {
    [origin[0] + p[0] * forward[0] + p[1] * normal[0],
     origin[1] + p[0] * forward[1] + p[1] * normal[1]]
}
fn unit_normal(t: Point) -> Point {
    let length = t[0].hypot(t[1]);
    [-t[1] / length, t[0] / length]
}

/// spec = [toe_x, toe_y, tangent_x, tangent_y, radius_m,
/// signed_angle_degrees, inner_face_gauge_m, railhead_width_m, spacing_m].
/// Signed positive angles diverge towards the left normal (-dy, dx).
/// The diverging centerline uses a single circular-arc cubic approximation;
/// its tangent matches the straight route at the toe. This is not a catalogued
/// turnout standard or a complete rail/frog/clearance design.
///
/// Output header (22 values): [schema, sample_count, straight_length,
/// branch_length, blade_heel_station, frog_x, frog_y, rail_center_half,
/// side (+/-1), visual_blade_throw, straight controls (4), branch controls (8)].
/// Rows (10 values each): [straight_station, branch_station, straight_x,
/// straight_y, branch_x, branch_y, straight_nx, straight_ny, branch_nx,
/// branch_ny]. Samples share a longitudinal projection; both end points are
/// included. The exact same controls can be passed to the existing curve APIs.
pub fn sample_turnout(spec: &[f64]) -> Result<Vec<f64>> {
    if spec.len() != 9 || !spec.iter().copied().all(valid_coord) {
        return Err("expected nine finite turnout parameters");
    }
    let [x, y, dx, dy, radius, angle_deg, gauge, head_width, spacing] =
        <[f64; 9]>::try_from(spec).map_err(|_| "expected nine turnout parameters")?;
    let heading_len = dx.hypot(dy);
    if heading_len < 1e-9
        || !(30.0..=2000.0).contains(&radius)
        || !(3.0..=30.0).contains(&angle_deg.abs())
        || !(0.5..=2.0).contains(&gauge)
        || !(0.035..=0.15).contains(&head_width)
        || !(0.05..=2.0).contains(&spacing)
    {
        return Err("turnout parameters outside supported geometry bounds");
    }
    let origin = [x, y];
    let forward = [dx / heading_len, dy / heading_len];
    let normal = [-forward[1], forward[0]];
    let angle = angle_deg.abs().to_radians();
    let side = angle_deg.signum();
    let (sin, cos) = angle.sin_cos();
    let end = [radius * sin, side * radius * (1.0 - cos)];
    let k = 4.0 / 3.0 * radius * (angle / 4.0).tan();
    let p2 = [end[0] - k * cos, end[1] - side * k * sin];
    let local = [0.0, 0.0, k, 0.0, p2[0], p2[1], end[0], end[1]];
    let half = (gauge + head_width) / 2.0;
    // The inner branch rail must pass the main outer rail before the exit,
    // with residual separation to leave a visible frog/closure region.
    if side * end[1] - half * cos < half + head_width * 2.0 {
        return Err("branch separation too small for a frog before the exit; increase radius or angle");
    }
    let curve = BezierCurve::new(&local)?;
    // Intersection of branch inner rail and the divergent-side straight rail.
    let mut lo = 0.0;
    let mut hi = 1.0;
    for _ in 0..48 {
        let t = (lo + hi) * 0.5;
        let p = curve.point(t);
        let n = unit_normal(curve.derivative(t));
        let branch_inner_y = p[1] - side * half * n[1];
        if side * branch_inner_y < half {
            lo = t;
        } else {
            hi = t;
        }
    }
    let frog_t = (lo + hi) * 0.5;
    let p = curve.point(frog_t);
    let n = unit_normal(curve.derivative(frog_t));
    let frog_local = [p[0] - side * half * n[0], side * half];
    let frog = world(frog_local, origin, forward, normal);
    // These blade dimensions are graphical starting points, not a specific
    // manufacturer's point machine or switch-rail dimensions.
    let blade_heel = (frog_local[0] * 0.42).clamp(2.0, 8.0);
    let throw = (gauge * 0.09).min(0.10);

    let sampled = curve.sample_centerline(spacing)?;
    let count = (sampled.len() - 2) / 4;
    if !(2..=MAX_SAMPLES).contains(&count) {
        return Err("invalid turnout sample count");
    }
    let straight_end = world([end[0], 0.0], origin, forward, normal);
    let mut out = Vec::with_capacity(HEADER + count * STRIDE);
    out.extend([VERSION, count as f64, end[0], sampled[1], blade_heel,
                frog[0], frog[1], half, side, throw]);
    out.extend(origin);
    out.extend(straight_end);
    for pair in local.chunks_exact(2) {
        out.extend(world([pair[0], pair[1]], origin, forward, normal));
    }
    for row in sampled[2..].chunks_exact(4) {
        let [px, py, t, ds] = [row[0], row[1], row[2], row[3]];
        let a = world([px, 0.0], origin, forward, normal);
        let b = world([px, py], origin, forward, normal);
        let branch_n = world(unit_normal(curve.derivative(t)), [0.0, 0.0], forward, normal);
        out.extend([px, ds, a[0], a[1], b[0], b[1], normal[0], normal[1], branch_n[0], branch_n[1]]);
    }
    if !out.iter().copied().all(valid_coord) {
        return Err("turnout output outside supported finite coordinate range");
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn close(a: f64, b: f64) { assert!((a-b).abs() < 1e-7, "{a} != {b}"); }
    fn spec(angle: f64, gauge: f64) -> [f64; 9] {
        [0., 0., 1., 0., 150., angle, gauge, 0.065, 0.25]
    }
    #[test]
    fn routes_share_toe_and_tangent_have_exact_endpoints() {
        let result = sample_turnout(&spec(12., 1.067)).unwrap();
        let count = result[1] as usize;
        assert_eq!(result.len(), HEADER + count * STRIDE);
        let a = 12_f64.to_radians();
        close(result[2], 150. * a.sin());
        assert!((result[3] - 150. * a).abs() < 0.0001);
        let branch = BezierCurve::new(&result[14..22]).unwrap();
        let p = branch.point(1.);
        close(p[0], result[2]);
        close(p[1], 150. * (1. - a.cos()));
        close(branch.derivative(0.)[1], 0.);
        close(branch.derivative(1.)[1] / branch.derivative(1.)[0], a.tan());
        let first = &result[HEADER..HEADER+STRIDE];
        close(first[2], first[4]);
        close(first[3], first[5]);
        let last = &result[result.len()-STRIDE..];
        close(last[0], result[2]);
        close(last[1], result[3]);
        close(last[4], p[0]);
        close(last[5], p[1]);
        for row in result[HEADER..].chunks_exact(STRIDE) {
            close(row[8].hypot(row[9]), 1.);
        }
        for pair in result[HEADER..].chunks_exact(STRIDE).collect::<Vec<_>>().windows(2) {
            assert!(pair[1][0] > pair[0][0]);
            assert!(pair[1][1] > pair[0][1] && pair[1][1] - pair[0][1] <= 0.250001);
        }
    }
    #[test]
    fn frog_and_mirrored_rotation() {
        for gauge in [1.067, 1.435] {
            let a = sample_turnout(&spec(12., gauge)).unwrap();
            let b = sample_turnout(&spec(-12., gauge)).unwrap();
            close(a[7], (gauge + 0.065) * 0.5);
            close(a[5], b[5]); close(a[6], -b[6]);
            close(a[6], a[7]);
            assert!(a[4] > 0. && a[4] < a[5] && a[5] < a[2]);
            let c = sample_turnout(&[10.,20.,0.,2.,150.,12.,gauge,0.065,0.25]).unwrap();
            close(c[5], 10. - a[6]); close(c[6], 20. + a[5]);
            for (r, q) in a[HEADER..].chunks_exact(STRIDE).zip(c[HEADER..].chunks_exact(STRIDE)) {
                close(q[2], 10.-r[3]); close(q[3], 20.+r[2]);
                close(q[4], 10.-r[5]); close(q[5], 20.+r[4]);
            }
        }
    }
    #[test]
    fn rejects_impossible_or_nonfinite() {
        assert!(sample_turnout(&[]).is_err());
        assert!(sample_turnout(&spec(3.,1.435)).is_err());
        assert!(sample_turnout(&spec(12.,0.1)).is_err());
        let mut bad = spec(12.,1.067);
        bad[2] = 0.;
        assert!(sample_turnout(&bad).is_err());
        bad[2] = f64::NAN;
        assert!(sample_turnout(&bad).is_err());
    }
}
