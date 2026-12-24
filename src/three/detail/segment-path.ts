import type { BCurve } from '@ue-too/curve';

import { getElevationAtT } from '../../tracks/utils.js';
import { unitTangent } from '../geometry.js';

/** A point on a track's centreline, in scene coordinates. */
export type PathPoint = {
    /** Metres along the path. */
    s: number;
    x: number;
    y: number;
    /** The layout's height: the ballast top. */
    z: number;
    /** Unit heading. The left normal is `(-hy, hx)`. */
    hx: number;
    hy: number;
    /** Rise per metre along the path. */
    slope: number;
};

const MIN_STEPS = 16;
const MAX_STEPS = 4096;

/**
 * A segment's centreline by distance, from either end. Every point is on the
 * curve itself; only the distances come from a table of about one-metre steps.
 */
export class SegmentPath {
    readonly length: number;
    /** Arc length at `i / steps`, from t = 0. */
    private readonly _table: Float64Array;

    constructor(
        private readonly _curve: BCurve,
        private readonly _elevation: { from: number; to: number },
        private readonly _reversed = false
    ) {
        const steps = Math.min(
            MAX_STEPS,
            Math.max(MIN_STEPS, Math.ceil(_curve.fullLength))
        );
        const table = new Float64Array(steps + 1);
        let last = _curve.get(0);
        for (let i = 1; i <= steps; i++) {
            const p = _curve.get(i / steps);
            table[i] = table[i - 1]! + Math.hypot(p.x - last.x, p.y - last.y);
            last = p;
        }
        this._table = table;
        this.length = table[steps]!;
    }

    at(s: number): PathPoint {
        const along = Math.min(this.length, Math.max(0, s));
        const t = this._tAt(this._reversed ? this.length - along : along);
        const p = this._curve.get(t);
        const tangent = unitTangent(this._curve, t);
        const d = this._curve.derivative(t);
        const speed = Math.hypot(d.x, d.y);
        const rise = this._elevation.to - this._elevation.from;
        const sign = this._reversed ? -1 : 1;
        return {
            s: along,
            x: p.x,
            y: -p.y,
            z: getElevationAtT(t, { elevation: this._elevation }),
            hx: sign * tangent.x,
            hy: sign * -tangent.y,
            slope: speed > 1e-9 ? (sign * rise) / speed : 0,
        };
    }

    private _tAt(s: number): number {
        const table = this._table;
        const steps = table.length - 1;
        let low = 0;
        let high = steps;
        while (high - low > 1) {
            const middle = (low + high) >> 1;
            if (table[middle]! <= s) low = middle;
            else high = middle;
        }
        const step = table[high]! - table[low]!;
        const part = step > 0 ? (s - table[low]!) / step : 0;
        return Math.min(1, Math.max(0, (low + part) / steps));
    }
}

/** The furthest a drawn rail may stray from its curve, in metres. */
const MAX_ERROR = 0.004;
const MAX_DEPTH = 10;

/** How far `p` is from the chord a–b, in 3D. */
function strayFrom(p: PathPoint, a: PathPoint, b: PathPoint): number {
    const span = b.s - a.s || 1;
    const u = (p.s - a.s) / span;
    return Math.hypot(
        p.x - a.x - (b.x - a.x) * u,
        p.y - a.y - (b.y - a.y) * u,
        p.z - a.z - (b.z - a.z) * u
    );
}

/** Points from `from` to `to` whose chords stay within `maxError` of the path. */
export function samplePath(
    path: SegmentPath,
    from: number,
    to: number,
    maxError = MAX_ERROR
): PathPoint[] {
    const points = [path.at(from)];
    const walk = (a: PathPoint, b: PathPoint, depth: number) => {
        const quarter = (b.s - a.s) / 4;
        const inside = [1, 2, 3].map(i => path.at(a.s + i * quarter));
        const stray = Math.max(...inside.map(p => strayFrom(p, a, b)));
        if (stray > maxError && depth < MAX_DEPTH) {
            walk(a, inside[1]!, depth + 1);
            walk(inside[1]!, b, depth + 1);
        } else {
            points.push(b);
        }
    };
    walk(points[0]!, path.at(to), 0);
    return points;
}
