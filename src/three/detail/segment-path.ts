import type { BCurve } from '@ue-too/curve';

import {
    HeightProfile,
    type SegmentHeights,
} from '../../tracks/height-profile.js';
import { lengthTable, parameterAt, unitTangent } from '../geometry.js';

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

/**
 * A segment's centreline by distance, from either end. Every point is on the
 * curve itself; only the distances come from a table of about one-metre steps.
 */
export class SegmentPath {
    readonly length: number;
    /** Arc length at `i / steps`, from t = 0. */
    private readonly _table: Float64Array;
    private readonly _profile: HeightProfile;

    constructor(
        private readonly _curve: BCurve,
        heights: SegmentHeights,
        private readonly _reversed = false
    ) {
        this._table = lengthTable(_curve);
        this.length = this._table[this._table.length - 1]!;
        this._profile = new HeightProfile(this.length, heights);
    }

    /** Where its height bends, in order: between them the slope changes evenly. */
    get bends(): number[] {
        const { bends } = this._profile;
        return this._reversed
            ? bends.map(s => this.length - s).reverse()
            : bends;
    }

    at(s: number): PathPoint {
        const along = Math.min(this.length, Math.max(0, s));
        const from0 = this._reversed ? this.length - along : along;
        const t = parameterAt(this._table, from0);
        const p = this._curve.get(t);
        const tangent = unitTangent(this._curve, t);
        const sign = this._reversed ? -1 : 1;
        return {
            s: along,
            x: p.x,
            y: -p.y,
            z: this._profile.heightAt(from0),
            hx: sign * tangent.x,
            hy: sign * -tangent.y,
            slope: sign * this._profile.slopeAt(from0),
        };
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
    // A bend can hide between the points that are checked along a long path.
    for (const s of [...path.bends.filter(s => s > from && s < to), to]) {
        const last = points[points.length - 1]!;
        if (s - last.s > 1e-6 || s === to) walk(last, path.at(s), 0);
    }
    return points;
}
