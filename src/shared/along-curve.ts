import type { BCurve } from '@ue-too/curve';
import type { Point } from '@ue-too/math';

/**
 * Where `BCurve` measures a curve to find a place by its distance along it:
 * the same thousand values of t, with the same rounding.
 */
const STOPS = (() => {
    const stops: number[] = [];
    for (let t = 0; t <= 1; t += 1 / 1000) stops.push(t);
    return stops;
})();

/** The t of the place a fraction of the curve's length along it. */
function tAlong(curve: BCurve, fraction: number): number {
    const target = fraction * curve.fullLength;
    let low = 0;
    let high = STOPS.length - 1;
    while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const length = curve.lengthAtT(STOPS[mid]);
        if (length === target) return (mid + 1) / STOPS.length;
        if (length < target) low = mid + 1;
        else high = mid - 1;
    }
    return low >= STOPS.length ? 1 : (low + 1) / STOPS.length;
}

/**
 * The point a fraction of the curve's length along it, the very one that
 * `curve.getPointbyPercentage` gives. That measures the curve at all thousand
 * stops first, and copies the lot for every point. This measures it at the
 * ten or so that the search looks at, which the curve remembers.
 */
export function pointAlong(curve: BCurve, fraction: number): Point {
    return curve.get(tAlong(curve, fraction));
}

/** As {@link pointAlong}, for `curve.derivativeByPercentage`. */
export function derivativeAlong(curve: BCurve, fraction: number): Point {
    return curve.derivative(tAlong(curve, fraction));
}
