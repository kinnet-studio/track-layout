//! Independent planar Bézier geometry. No browser or Godot dependencies.
mod curve;
mod graph;
mod laying;
mod preview;
mod quadrature;
mod save;
mod snap;
mod spatial;
mod store;
mod turnout;
mod vector;
pub use curve::{Bounds, Curve, Projection};
pub use graph::{
    Change, Entity, Joint, LineStyle, Protected, Refusal, Segment, SegmentStyle, TrackGraph,
};
pub use laying::{Laid, LayingSession, Preview};
pub use preview::End;
pub use save::normalize_style;
pub use snap::{Crossing, Hit, OnSegment};
pub use spatial::SpatialIndex;
pub use store::{Store, MAX_NUMBER};
pub use turnout::sample_turnout;
pub use vector::{aligned, angle_between, unit, Point};

pub type Result<T> = std::result::Result<T, &'static str>;
type Point3 = [f64; 3];
const MAX_COORD: f64 = 1e12;
const MAX_SAMPLES: usize = 100_000;
const MAX_CHORD_ERROR: f64 = 0.02;
const MAX_DEPTH: u32 = 14;

fn valid_coord(v: f64) -> bool {
    v.is_finite() && v.abs() <= MAX_COORD
}
fn add(a: Point, b: Point) -> Point { [a[0] + b[0], a[1] + b[1]] }
fn scale(a: Point, s: f64) -> Point { [a[0] * s, a[1] * s] }
fn norm(a: Point) -> f64 { (a[0] * a[0] + a[1] * a[1]).sqrt() }

/// Fixed-size storage for two to four control points and their derivatives.
pub struct BezierCurve {
    p: [Point; 4],
    d: [Point; 4],
    dd: [Point; 4],
    n: usize,
}

fn derivatives(p: &[Point; 4], n: usize) -> [Point; 4] {
    let mut result = [[0.0; 2]; 4];
    for i in 0..n.saturating_sub(1) {
        result[i] = scale([p[i+1][0] - p[i][0], p[i+1][1] - p[i][1]], (n-1) as f64);
    }
    result
}

fn evaluate(p: &[Point; 4], n: usize, t: f64) -> Point {
    let u = 1.0 - t;
    match n {
        0 => [0.0; 2],
        1 => p[0],
        2 => add(scale(p[0], u), scale(p[1], t)),
        3 => add(add(scale(p[0], u*u), scale(p[1], 2.0*u*t)), scale(p[2], t*t)),
        4 => add(add(scale(p[0], u*u*u), scale(p[1], 3.0*u*u*t)),
                 add(scale(p[2], 3.0*u*t*t), scale(p[3], t*t*t))),
        _ => unreachable!(),
    }
}

impl BezierCurve {
    pub fn new(controls: &[f64]) -> Result<Self> {
        if !matches!(controls.len(), 4 | 6 | 8) || !controls.iter().copied().all(valid_coord) {
            return Err("expected 2-4 finite control points within +/-1e12 metres");
        }
        let n = controls.len() / 2;
        let mut p = [[0.0; 2]; 4];
        for (i, xy) in controls.chunks_exact(2).enumerate() {
            p[i] = [xy[0], xy[1]];
        }
        let d = derivatives(&p, n);
        let dd = derivatives(&d, n-1);
        Ok(Self { p, d, dd, n })
    }

    fn point(&self, t: f64) -> Point { evaluate(&self.p, self.n, t) }
    fn derivative(&self, t: f64) -> Point { evaluate(&self.d, self.n-1, t) }
    fn curvature(&self, t: f64, d: Point) -> f64 {
        let dd = evaluate(&self.dd, self.n-2, t);
        let denominator = (d[0]*d[0]+d[1]*d[1]).powf(1.5);
        if denominator == 0.0 { f64::NAN } else { (d[0]*dd[1]-dd[0]*d[1])/denominator }
    }

    fn length_between(&self, a: f64, b: f64) -> f64 {
        let half = (b-a)*0.5;
        let center = a+half;
        let sum: f64 = quadrature::NODES.iter().zip(quadrature::WEIGHTS.iter())
            .map(|(&t, &w)| w*norm(self.derivative(center+half*t))).sum();
        half*sum
    }

    /// Each t produces [x, y, dx/dt, dy/dt, signed curvature, length at t].
    pub fn query(&self, ts: &[f64]) -> Result<Vec<f64>> {
        if ts.len() > MAX_SAMPLES || !ts.iter().all(|t| (0.0..=1.0).contains(t)) {
            return Err("expected at most 100000 parameters in [0,1]");
        }
        let mut out = Vec::with_capacity(ts.len()*6);
        for &t in ts {
            let p = self.point(t);
            let d = self.derivative(t);
            out.extend([p[0], p[1], d[0], d[1], self.curvature(t,d), self.length_between(0.0,t)]);
        }
        Ok(out)
    }

    fn point3(&self, t: f64, from: f64, to: f64) -> Point3 {
        let [x,y] = self.point(t);
        [x,y,from+(to-from)*t]
    }

    fn append_sample(&self, t: f64, from: f64, to: f64, out: &mut Vec<f64>) {
        let [x,y,z] = self.point3(t, from, to);
        let mut tangent = self.derivative(t);
        if norm(tangent) < 1e-9 {
            tangent = self.derivative(if t < 0.5 { t+0.001 } else { t-0.001 });
        }
        let len = norm(tangent);
        let len = if len == 0.0 { 1.0 } else { len };
        out.extend([x,-y,z,t,-tangent[1]/len,-tangent[0]/len]);
    }

    fn walk(&self, t0: f64, p0: Point3, t1: f64, p1: Point3,
            from: f64, to: f64, depth: u32, out: &mut Vec<f64>) {
        let mut worst: f64 = 0.0;
        for i in 1..8 {
            let t = t0+(t1-t0)*(i as f64/8.0);
            worst = worst.max(distance_to_chord(self.point3(t,from,to),p0,p1));
        }
        if worst > MAX_CHORD_ERROR && depth < MAX_DEPTH {
            let tm = (t0+t1)*0.5;
            let pm = self.point3(tm,from,to);
            self.walk(t0,p0,tm,pm,from,to,depth+1,out);
            self.walk(tm,pm,t1,p1,from,to,depth+1,out);
        } else {
            self.append_sample(t1,from,to,out);
        }
    }

    /// Existing 3D renderer wire: [scene x, scene y=-world y, height, t, nx, ny].
    /// Same seven chord checks and depth limit as src/three/geometry.ts.
    pub fn sample_segment(&self, from: f64, to: f64) -> Result<Vec<f64>> {
        if !valid_coord(from) || !valid_coord(to) { return Err("invalid elevation"); }
        let mut out = Vec::new();
        self.append_sample(0.0,from,to,&mut out);
        self.walk(0.0,self.point3(0.0,from,to),1.0,self.point3(1.0,from,to),from,to,0,&mut out);
        Ok(out)
    }

    /// New operation for terrain/profile consumers. Horizontal arc length only.
    /// [ds, total_length, (world x, world y, t, station)...], including both ends.
    /// Integration over 64 panels, then bisection within each panel.
    pub fn sample_centerline(&self, target_spacing: f64) -> Result<Vec<f64>> {
        if !target_spacing.is_finite() || target_spacing <= 0.0 {
            return Err("spacing must be finite and positive");
        }
        const PANELS: usize = 64;
        let mut lengths = [0.0; PANELS+1];
        for i in 1..=PANELS {
            lengths[i] = lengths[i-1]+self.length_between((i-1) as f64/PANELS as f64,i as f64/PANELS as f64);
        }
        let total = lengths[PANELS];
        if !total.is_finite() || total <= 0.0 { return Err("zero-length centerline"); }
        let count = (total/target_spacing).ceil().max(1.0);
        if count >= MAX_SAMPLES as f64 { return Err("too many centerline samples"); }
        let n = count as usize;
        let ds = total/n as f64;
        let mut out = Vec::with_capacity(2+(n+1)*4);
        out.extend([ds,total]);
        let mut panel = 1;
        for i in 0..=n {
            let station = if i == n { total } else { i as f64 * ds };
            let t = if i == 0 { 0.0 } else if i == n { 1.0 } else {
                while panel < PANELS && lengths[panel] < station { panel += 1; }
                let a = (panel-1) as f64/PANELS as f64;
                let target = station-lengths[panel-1];
                let (mut lo,mut hi) = (a,panel as f64/PANELS as f64);
                for _ in 0..32 {
                    let mid = (lo+hi)*0.5;
                    if self.length_between(a,mid) < target { lo=mid; } else { hi=mid; }
                }
                (lo+hi)*0.5
            };
            let [x,y] = self.point(t);
            out.extend([x,y,t,station]);
        }
        Ok(out)
    }
}

fn distance_to_chord(p: Point3,a: Point3,b: Point3) -> f64 {
    let [x,y,z] = [b[0]-a[0],b[1]-a[1],b[2]-a[2]];
    let len2 = x*x+y*y+z*z;
    let u = if len2 == 0.0 { 0.0 } else {
        (((p[0]-a[0])*x+(p[1]-a[1])*y+(p[2]-a[2])*z)/len2).clamp(0.0,1.0)
    };
    let [dx,dy,dz] = [p[0]-(a[0]+u*x),p[1]-(a[1]+u*y),p[2]-(a[2]+u*z)];
    (dx*dx+dy*dy+dz*dz).sqrt()
}

pub fn query_curve(controls: &[f64], ts: &[f64]) -> Result<Vec<f64>> {
    BezierCurve::new(controls)?.query(ts)
}
pub fn sample_segment(controls: &[f64], from: f64, to: f64) -> Result<Vec<f64>> {
    BezierCurve::new(controls)?.sample_segment(from,to)
}
pub fn sample_centerline(controls: &[f64], target_spacing: f64) -> Result<Vec<f64>> {
    BezierCurve::new(controls)?.sample_centerline(target_spacing)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn close(a: f64,b: f64) { assert!((a-b).abs() < 1e-8, "{a} != {b}"); }
    #[test]
    fn straight() {
        let controls = [0.,0.,3.,4.];
        let q = query_curve(&controls,&[0.,0.5,1.]).unwrap();
        for (&a,b) in q[6..12].iter().zip([1.5,2.,3.,4.,0.,2.5]) { close(a,b); }
        let samples = sample_segment(&controls,2.,7.).unwrap();
        assert_eq!(samples.len(),12);
        for (&a,b) in samples[6..].iter().zip([3.,-4.,7.,1.,-0.8,-0.6]) { close(a,b); }
        let c = sample_centerline(&controls,2.).unwrap();
        assert_eq!(c.len(),18);
        close(c[0],5./3.);
        close(c[1],5.);
        close(c[6],1.0);
        close(c[7],4./3.);
        close(c[8],1./3.);
    }
    #[test]
    fn degenerate_and_limits() {
        let p = [4.,5.,4.,5.,4.,5.];
        assert!(query_curve(&p,&[0.5]).unwrap()[4].is_nan());
        assert!(sample_centerline(&p,1.).is_err());
        assert_eq!(sample_segment(&p,0.,0.).unwrap().len(),12);
        assert!(query_curve(&p,&[f64::NAN]).is_err());
        assert!(sample_segment(&p,f64::INFINITY,0.).is_err());
        assert!(sample_centerline(&[0.,0.,1.,1.],0.).is_err());
        assert!(sample_centerline(&[0.,0.,1.,1.],1e-12).is_err());
        assert!(BezierCurve::new(&[0.,f64::NAN,1.,1.]).is_err());
    }
    #[test]
    fn curved_and_stationary() {
        let p = [0.,0.,0.,0.,10.,20.,40.,0.];
        let s = sample_segment(&p,0.,5.).unwrap();
        assert!(s.len()>12);
        close(s[4]*s[4]+s[5]*s[5],1.);
        close(s[s.len()-6],40.);
        let c = sample_centerline(&p,3.).unwrap();
        assert!(c[0] <= 3.);
        for pair in c[2..].chunks_exact(4).collect::<Vec<_>>().windows(2) {
            assert!(pair[1][2]>pair[0][2]);
            close(pair[1][3]-pair[0][3],c[0]);
        }
    }
}
