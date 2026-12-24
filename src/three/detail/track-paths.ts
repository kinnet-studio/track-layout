import type { TrackGraph } from '../../tracks/track.js';
import { type PathPoint, SegmentPath, samplePath } from './segment-path.js';

/** Where segments `a` < `b` cross on the level, by distance from their t = 0. */
export type LevelCrossing = { a: number; b: number; sa: number; sb: number };

type Flat = { x: number; y: number };
export type FlatBox = { min: Flat; max: Flat };

/** The most the heights of tracks that cross on the level may differ (m). */
export const LEVEL = 0.05;
/** How far the sampled paths may stray (m). Crossings are refined after. */
const SAMPLE_ERROR = 0.01;
/** Tracks that meet at a sine of the angle below this only touch. */
const MIN_SIN = 0.02;
/** Crossings of two segments closer than this are one (m). */
const SAME = 0.5;

/** The segments' paths, and where they cross on the level, kept until told of a change. */
export class TrackPaths {
    private readonly _paths = new Map<number, SegmentPath>();
    private readonly _reversed = new Map<number, SegmentPath>();
    private readonly _samples = new Map<number, PathPoint[]>();
    private readonly _crossings = new Map<number, readonly LevelCrossing[]>();

    /** `boxes` gives every segment's box in scene coordinates, or a larger one. */
    constructor(
        private readonly _graph: TrackGraph,
        private readonly _boxes: () => Iterable<
            readonly [number, FlatBox]
        > = () => curveBoxes(_graph)
    ) {}

    /**
     * Segment `n`'s path from its t = 0, or from its t = 1 when `reversed`.
     * Null if there is no such segment.
     */
    path(n: number, reversed = false): SegmentPath | null {
        const paths = reversed ? this._reversed : this._paths;
        const known = paths.get(n);
        if (known !== undefined) return known;
        const segment =
            this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
        if (segment === null) return null;
        const path = new SegmentPath(
            segment.curve,
            this._graph.getSegmentHeights(n)!,
            reversed
        );
        paths.set(n, path);
        return path;
    }

    /**
     * Where other segments cross segment `n` on the level. Like the track
     * model's `getCrossings`, without tracks that only touch, but quick
     * enough to call while drawing.
     */
    crossings(n: number): readonly LevelCrossing[] {
        const known = this._crossings.get(n);
        if (known !== undefined) return known;
        const found: LevelCrossing[] = [];
        const box = this.path(n) === null ? null : boxOf(this._sample(n));
        if (box !== null) {
            for (const [other, its] of this._boxes()) {
                if (other === n || !overlap(box, its)) continue;
                if (this.path(other) === null) continue;
                found.push(
                    ...this._between(Math.min(n, other), Math.max(n, other))
                );
            }
        }
        this._crossings.set(n, found);
        return found;
    }

    /**
     * Forget what the `changed` segments, added, moved or removed, had a part
     * in. Returns every segment whose crossings may be new, those included.
     */
    forget(changed: Iterable<number>): Set<number> {
        const moved = new Set(changed);
        const touched = new Set(moved);
        this.drop(moved);
        for (const [n, crossings] of this._crossings) {
            if (crossings.some(c => moved.has(c.a) || moved.has(c.b)))
                touched.add(n);
        }
        for (const n of moved) {
            for (const { a, b } of this.crossings(n)) touched.add(a).add(b);
        }
        for (const n of touched) {
            if (!moved.has(n)) this._crossings.delete(n);
        }
        return touched;
    }

    /** Forget the `changed` segments, but not what others know of them. */
    drop(changed: Iterable<number>): void {
        for (const n of changed) {
            this._paths.delete(n);
            this._reversed.delete(n);
            this._samples.delete(n);
            this._crossings.delete(n);
        }
    }

    /** Forget everything. */
    clear(): void {
        this._paths.clear();
        this._reversed.clear();
        this._samples.clear();
        this._crossings.clear();
    }

    private _sample(n: number): PathPoint[] {
        let points = this._samples.get(n);
        if (points === undefined) {
            const path = this.path(n)!;
            points = samplePath(path, 0, path.length, SAMPLE_ERROR);
            this._samples.set(n, points);
        }
        return points;
    }

    private _between(a: number, b: number): LevelCrossing[] {
        const curves = this._graph.trackCurveManager;
        const first = curves.getTrackSegmentWithJoints(a)!;
        const second = curves.getTrackSegmentWithJoints(b)!;
        const pathA = this.path(a)!;
        const pathB = this.path(b)!;
        const shared = [
            [first.t0Joint, 0],
            [first.t1Joint, pathA.length],
        ].filter(
            ([joint]) => joint === second.t0Joint || joint === second.t1Joint
        );
        const found: LevelCrossing[] = [];
        for (const [sa, sb] of meets(this._sample(a), this._sample(b))) {
            const met = refine(pathA, pathB, sa, sb);
            if (met === null) continue;
            const { p, q } = met;
            if (Math.abs(p.hx * q.hy - p.hy * q.hx) < MIN_SIN) continue;
            if (Math.abs(p.z - q.z) > LEVEL) continue;
            if (shared.some(([, s]) => Math.abs(s! - p.s) < SAME)) continue;
            if (found.some(c => Math.abs(c.sa - p.s) < SAME)) continue;
            found.push({ a, b, sa: p.s, sb: q.s });
        }
        return found.sort((c, d) => c.sa - d.sa);
    }
}

function* curveBoxes(graph: TrackGraph): Generator<readonly [number, FlatBox]> {
    const curves = graph.trackCurveManager;
    for (const n of curves.livingEntities) {
        const { min, max } = curves.getTrackSegment(n)!.AABB;
        yield [
            n,
            { min: { x: min.x, y: -max.y }, max: { x: max.x, y: -min.y } },
        ];
    }
}

function boxOf(points: readonly Flat[]): FlatBox {
    const min = { x: Infinity, y: Infinity };
    const max = { x: -Infinity, y: -Infinity };
    for (const { x, y } of points) {
        min.x = Math.min(min.x, x);
        min.y = Math.min(min.y, y);
        max.x = Math.max(max.x, x);
        max.y = Math.max(max.y, y);
    }
    return { min, max };
}

function overlap(a: FlatBox, b: FlatBox): boolean {
    return (
        a.min.x <= b.max.x + SAMPLE_ERROR &&
        b.min.x <= a.max.x + SAMPLE_ERROR &&
        a.min.y <= b.max.y + SAMPLE_ERROR &&
        b.min.y <= a.max.y + SAMPLE_ERROR
    );
}

/** Where the lines through two paths' samples meet, as distances along each. */
function meets(
    a: readonly PathPoint[],
    b: readonly PathPoint[]
): [number, number][] {
    const found: [number, number][] = [];
    // A little past each end, for the samples' own error.
    const slack = 0.02;
    for (let i = 0; i + 1 < a.length; i++) {
        const p = a[i]!;
        const px = a[i + 1]!.x - p.x;
        const py = a[i + 1]!.y - p.y;
        for (let j = 0; j + 1 < b.length; j++) {
            const q = b[j]!;
            const qx = b[j + 1]!.x - q.x;
            const qy = b[j + 1]!.y - q.y;
            const cross = px * qy - py * qx;
            if (Math.abs(cross) < 1e-12) continue;
            const dx = q.x - p.x;
            const dy = q.y - p.y;
            const u = (dx * qy - dy * qx) / cross;
            if (u < -slack || u > 1 + slack) continue;
            const v = (dx * py - dy * px) / cross;
            if (v < -slack || v > 1 + slack) continue;
            found.push([
                p.s + (a[i + 1]!.s - p.s) * u,
                q.s + (b[j + 1]!.s - q.s) * v,
            ]);
        }
    }
    return found;
}

/** Newton's method on the two paths; null where they don't meet after all. */
function refine(
    a: SegmentPath,
    b: SegmentPath,
    sa: number,
    sb: number
): { p: PathPoint; q: PathPoint } | null {
    let p = a.at(sa);
    let q = b.at(sb);
    for (let k = 0; k < 8; k++) {
        const dx = q.x - p.x;
        const dy = q.y - p.y;
        if (Math.hypot(dx, dy) < 1e-4) return { p, q };
        const cross = p.hx * q.hy - p.hy * q.hx;
        if (Math.abs(cross) < 1e-6) return null;
        p = a.at(p.s + (dx * q.hy - dy * q.hx) / cross);
        q = b.at(q.s + (dx * p.hy - dy * p.hx) / cross);
    }
    return Math.hypot(q.x - p.x, q.y - p.y) < 1e-3 ? { p, q } : null;
}
