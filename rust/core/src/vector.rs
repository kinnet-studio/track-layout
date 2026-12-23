//! The `PointCal` maths from @ue-too/math that the track graph relies on,
//! kept operation for operation so that results match the TypeScript ones.
use std::f64::consts::FRAC_PI_2;

pub type Point = [f64; 2];

/// The zero vector stays zero rather than becoming NaN.
pub fn unit(a: Point) -> Point {
    let magnitude = crate::norm(a);
    if magnitude != 0.0 {
        [a[0] / magnitude, a[1] / magnitude]
    } else {
        [0.0, 0.0]
    }
}

/// Signed angle from `a` to `b`, counter-clockwise positive.
pub fn angle_between(a: Point, b: Point) -> f64 {
    (a[0] * b[1] - a[1] * b[0]).atan2(a[0] * b[0] + a[1] * b[1])
}

/// Whether `direction` points along `tangent` rather than against it.
pub fn aligned(direction: Point, tangent: Point) -> bool {
    let direction = unit(direction);
    let along = angle_between(direction, unit(tangent));
    let against = angle_between(direction, [-tangent[0], -tangent[1]]);
    along < FRAC_PI_2 && along > -FRAC_PI_2 && (against > FRAC_PI_2 || against < -FRAC_PI_2)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::FRAC_PI_2;

    #[test]
    fn unit_vectors() {
        assert_eq!(unit([3., 4.]), [0.6, 0.8]);
        assert_eq!(unit([0., 0.]), [0., 0.]);
    }

    #[test]
    fn angles_are_signed() {
        assert_eq!(angle_between([1., 0.], [0., 2.]), FRAC_PI_2);
        assert_eq!(angle_between([0., 2.], [1., 0.]), -FRAC_PI_2);
    }

    #[test]
    fn alignment_is_within_a_right_angle() {
        assert!(aligned([1., 0.], [1., 0.1]));
        assert!(!aligned([1., 0.], [-1., 0.1]));
        assert!(!aligned([0., 1.], [1., 0.]));
        // As in TypeScript, where signed zeros make the zero vector pass.
        assert!(aligned([0., 0.], [1., 0.]));
    }
}
