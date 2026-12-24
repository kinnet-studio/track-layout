import { type Chain, type Span } from './chain.js';
import { BLADE, FLANGEWAY, FROG, RAIL } from './dims.js';
import { type Hand, LEFT, RIGHT, STEP, bend, stations } from './rail-shape.js';
import type { PathPoint } from './segment-path.js';
import type { RailRow } from './track-mesh.js';

/** How far tracks are followed past their windows, to see what they meet (m). */
const BEYOND = 1.5;
/** Faces further to the side than this don't matter to each other (m). */
const NEAR = 1.2;
/** The spacing of the points a track is worked out from (m). */
const GRID = 0.4;
/** How many steps of a face are looked at, or passed over, together. */
const PART = 4;
/**
 * Only faces nearer than this at a station of the grid shape the rail before
 * the next one (m): up to 0.15 m, and what they close in by on the way.
 */
const SHAPES = 0.15 + GRID;
/** Faces nearer than this are one (m). */
export const SAME_FACE = 0.001;
/** How far a planed rail reaches into the one it lies against (m). */
export const LAP = 0.001;
/** Tracks crossing more steeply than this are cut square: the cosine. */
export const SQUARE = Math.SQRT1_2;
/** The same where they bend, and are shallower where they cross. */
const LEAST_COS = 0.6;

/**
 * One track of a junction: a window of a segment, and on over joints where
 * nothing else meets it. Distances are its first segment's.
 */
export class Track {
    readonly left: Edge;
    readonly right: Edge;
    /** Whether the blades lie for it. */
    route = true;
    private readonly _points: readonly PathPoint[];
    private readonly _from: number;
    private readonly _step: number;

    constructor(
        readonly segment: number,
        readonly chain: Chain,
        readonly span: Span,
        readonly half: number
    ) {
        const { from, to } = this.reach(BEYOND);
        this._from = from;
        const count = Math.max(1, Math.ceil((to - this._from) / GRID));
        this._step = (to - this._from) / count;
        this._points = Array.from({ length: count + 1 }, (_, i) =>
            chain.at(this._from + this._step * i)
        );
        this.left = new Edge(this, LEFT, this._points);
        this.right = new Edge(this, RIGHT, this._points);
    }

    /**
     * The point at `s`. Between the points already worked out it follows the
     * cubic through them, which is much quicker than the track's own curve and
     * strays from it by micrometres.
     */
    at(s: number): PathPoint {
        const points = this._points;
        const k = (s - this._from) / this._step;
        const i = Math.min(points.length - 2, Math.floor(k));
        if (k < 0 || k > points.length - 1) return this.chain.at(s);
        const p = points[i]!;
        const q = points[i + 1]!;
        const u = k - i;
        const v = 1 - u;
        const a = v * v * (1 + 2 * u);
        const b = u * u * (1 + 2 * v);
        const c = v * v * u * this._step;
        const d = u * u * v * this._step;
        const hx = p.hx * v + q.hx * u;
        const hy = p.hy * v + q.hy * u;
        const size = Math.sqrt(hx * hx + hy * hy);
        return {
            s,
            x: p.x * a + q.x * b + p.hx * c - q.hx * d,
            y: p.y * a + q.y * b + p.hy * c - q.hy * d,
            z: p.z * v + q.z * u,
            hx: hx / size,
            hy: hy / size,
            slope: p.slope * v + q.slope * u,
        };
    }

    /** How far the track goes, looking no further than `by` past its window. */
    reach(by: number): Span {
        const { chain, span } = this;
        const past = Math.max(-span.from, span.to - chain.length, 0);
        const reach = chain.reach(past + by);
        return {
            from: Math.max(reach.from, span.from - by),
            to: Math.min(reach.to, span.to + by),
        };
    }

    /**
     * The joint its window starts at, or ends at for a `way` of 1, and the
     * segment there. Null where the window stops in between.
     */
    ends(way: 1 | -1): { joint: number; segment: number } | null {
        const { from, to } = this.span;
        return this.chain.ends(way > 0 ? to : from, way);
    }
}

/** A point on a running face, and the unit vector to its field side. */
export type FacePoint = PathPoint & { fx: number; fy: number };

/** Where another face passes abreast of a point. */
export type Abreast = {
    /** How far towards the point's field side it is (m). */
    d: number;
    /** Where that is along the other track. */
    s: number;
    /** The cosine of the angle between the two tracks, 0…1. */
    cos: number;
    /** Whether the two faces look the same way. */
    same: boolean;
};

/** A blade: from its tip to its heel along its track. */
export type Blade = {
    tip: number;
    heel: number;
    /** The rail it lies against. */
    outer: Edge;
    /** How far its tip stands off that rail (m); 0 for a closed one. */
    throw: number;
};

/** One running face of a track. */
export class Edge {
    /** The faces it may have to give way to. */
    readonly others: Edge[] = [];
    /** Where it leaves a joint together with another track. */
    readonly together = new Map<Track, Span[]>();
    /** Cut square out of it, for a track that crosses steeply. */
    readonly cuts: Span[] = [];
    readonly blades: Blade[] = [];
    /** Tracks that cross it steeply, and are cut out by `cuts` alone. */
    readonly steep = new Set<Track>();
    private readonly _x: Float64Array;
    private readonly _y: Float64Array;
    private readonly _box = [Infinity, Infinity, -Infinity, -Infinity];
    private _grid: number[] | null = null;
    private _gridPoints: FacePoint[] | null = null;
    private readonly _passes = new Map<Edge, (Abreast | null)[]>();
    private _changes: number[] | null = null;
    /** The faces that may shape it, between each two stations of the grid. */
    private readonly _near: Edge[][] = [];
    /** The boxes round each `PART` steps of it. */
    private readonly _parts: number[][] = [];

    constructor(
        readonly track: Track,
        readonly hand: Hand,
        private readonly _points: readonly PathPoint[]
    ) {
        const d = track.half * hand;
        this._x = Float64Array.from(_points, p => p.x - p.hy * d);
        this._y = Float64Array.from(_points, p => p.y + p.hx * d);
        for (let i = 0; i + 1 < _points.length; i += PART) {
            const part = this._boxAround(i, i + PART);
            this._parts.push(part);
            for (const k of [0, 1]) {
                this._box[k] = Math.min(this._box[k]!, part[k]!);
                this._box[k + 2] = Math.max(this._box[k + 2]!, part[k + 2]!);
            }
        }
    }

    /** The box within `NEAR` of the face's points `from` to `to`. */
    private _boxAround(from: number, to: number): number[] {
        const xs = this._x.subarray(from, to + 1);
        const ys = this._y.subarray(from, to + 1);
        return [
            Math.min(...xs) - NEAR,
            Math.min(...ys) - NEAR,
            Math.max(...xs) + NEAR,
            Math.max(...ys) + NEAR,
        ];
    }

    at(s: number): FacePoint {
        const p = this.track.at(s);
        const d = this.track.half * this.hand;
        return {
            ...p,
            x: p.x - p.hy * d,
            y: p.y + p.hx * d,
            fx: -p.hy * this.hand,
            fy: p.hx * this.hand,
        };
    }

    near(other: Edge): boolean {
        const [a, b] = [this._box, other._box];
        return a[0]! < b[2]! && b[0]! < a[2]! && a[1]! < b[3]! && b[1]! < a[3]!;
    }

    /** Where this face passes `p`, square across the track, nearest first. */
    abreast(p: FacePoint): Abreast | null {
        const { x: px, y: py, hx, hy, fx, fy } = p;
        const [x0, y0, x1, y1] = this._box as [number, number, number, number];
        if (px < x0 || py < y0 || px > x1 || py > y1) return null;
        const xs = this._x;
        const ys = this._y;
        const last = xs.length - 1;
        let best = -1;
        let part = 0;
        let d = NEAR;
        for (let k = 0; k < this._parts.length; k++) {
            const box = this._parts[k]!;
            if (px < box[0]! || py < box[1]!) continue;
            if (px > box[2]! || py > box[3]!) continue;
            const start = k * PART;
            const end = Math.min(last, start + PART);
            let before = (xs[start]! - px) * hx + (ys[start]! - py) * hy;
            for (let i = start + 1; i <= end; i++) {
                const after = (xs[i]! - px) * hx + (ys[i]! - py) * hy;
                if (
                    before <= 0 !== after <= 0 ||
                    (after === 0 && before === 0)
                ) {
                    const u = before === after ? 0 : before / (before - after);
                    const x = xs[i - 1]! + (xs[i]! - xs[i - 1]!) * u - px;
                    const y = ys[i - 1]! + (ys[i]! - ys[i - 1]!) * u - py;
                    const across = x * fx + y * fy;
                    if (Math.abs(across) < Math.abs(d)) {
                        best = i - 1;
                        part = u;
                        d = across;
                    }
                }
                before = after;
            }
        }
        if (best < 0) return null;
        const a = this._points[best]!;
        const b = this._points[best + 1]!;
        const along = a.hx * hx + a.hy * hy;
        const facing = (-a.hy * fx + a.hx * fy) * this.hand;
        return {
            d,
            s: a.s + (b.s - a.s) * part,
            cos: Math.min(1, Math.abs(along)),
            same: facing > 0,
        };
    }

    /** Whether it and `other` leave a joint together near `s`. */
    leaves(other: Track, s: number): boolean {
        const spans = this.together.get(other);
        return (
            spans !== undefined &&
            spans.some(t => s > t.from - 1e-6 && s < t.to + 1e-6)
        );
    }

    /** How wide the rail is at `s` (m); 0 where it is cut. */
    width(s: number): number {
        if (this.cuts.some(c => s > c.from && s < c.to)) return 0;
        const p = this.at(s);
        let width: number = RAIL.head;
        for (const other of this._rivals(s)) {
            const found = other.abreast(p);
            if (found === null) continue;
            width = Math.min(width, this._room(other, s, found));
            if (width <= 0) return 0;
        }
        return width;
    }

    /** The faces near enough to the rail at `s` to shape it. */
    private _rivals(s: number): readonly Edge[] {
        const { from, to } = this.track.span;
        const last = this.grid.length - 2;
        const at = Math.floor(((s - from) / (to - from)) * (last + 1));
        const k = Math.min(last, Math.max(0, at));
        return (this._near[k] ??= this.others.filter(other => {
            const passes = this.passes(other);
            return [passes[k]!, passes[k + 1]!].some(
                found => found !== null && Math.abs(found.d) < SHAPES
            );
        }));
    }

    /** The faces that cut the rail at `s`. */
    cutBy(s: number): Edge[] {
        const p = this.at(s);
        return this.others.filter(other => {
            const found = other.abreast(p);
            return found !== null && this._room(other, s, found) <= 0;
        });
    }

    /** Let `other` overlap it. */
    ignore(other: Edge): void {
        const i = this.others.indexOf(other);
        if (i >= 0) this.others.splice(i, 1);
        this._changes = null;
        this._near.length = 0;
    }

    /** The width `other`, abreast at `s`, leaves this rail. */
    private _room(other: Edge, s: number, { d, cos, same }: Abreast): number {
        if (same) {
            if (d <= SAME_FACE) return RAIL.head;
            if (this.leaves(other.track, s)) return d < BLADE.tip ? 0 : d + LAP;
        }
        if (cos < LEAST_COS || this.steep.has(other.track)) return RAIL.head;
        const flangeway = FLANGEWAY / cos;
        if (same) return d - flangeway < FROG.nose ? 0 : d - flangeway;
        if (d <= -flangeway) return RAIL.head;
        return d < FROG.nose ? 0 : d / 2 + LAP;
    }

    /** `from`, `to` and, in between, where the shape of the rail may change. */
    changes(from: number, to: number): number[] {
        this._changes ??= this._findChanges();
        const inside = this._changes.filter(
            s => s > from + 1e-5 && s < to - 1e-5
        );
        return [from, ...inside, to];
    }

    private _findChanges(): number[] {
        const { grid } = this;
        const found = [...grid];
        for (const { from, to } of this.cuts) found.push(from, to);
        for (const other of this.others) {
            const passes = this.passes(other);
            for (let i = 1; i < grid.length; i++) {
                const before = passes[i - 1]!;
                const after = passes[i]!;
                if (before === null || after === null) continue;
                for (const level of this._levels(other, grid[i]!, after)) {
                    if (level(before) > 0 === level(after) > 0) continue;
                    const s = this.where(other, level, [
                        grid[i - 1]!,
                        grid[i]!,
                    ]);
                    if (s !== null) found.push(s);
                }
            }
        }
        return found
            .sort((a, b) => a - b)
            .filter((s, i, all) => i === 0 || s - all[i - 1]! > 1e-5);
    }

    /** Stations along the track's window, `GRID` apart. */
    get grid(): readonly number[] {
        const { from, to } = this.track.span;
        this._grid ??= stations(from, to, GRID);
        return this._grid;
    }

    /** How `other` passes each station of the grid. */
    passes(other: Edge): readonly (Abreast | null)[] {
        let passes = this._passes.get(other);
        if (passes === undefined) {
            this._gridPoints ??= this.grid.map(s => this.at(s));
            passes = this._gridPoints.map(p => other.abreast(p));
            this._passes.set(other, passes);
        }
        return passes;
    }

    /** The values that pass 0 where `_room` changes. */
    private _levels(
        other: Edge,
        s: number,
        { same }: Abreast
    ): ((a: Abreast) => number)[] {
        if (same && this.leaves(other.track, s)) {
            return [
                a => a.d - SAME_FACE,
                a => a.d - BLADE.tip,
                a => a.d - RAIL.head,
            ];
        }
        if (same) {
            return [
                a => a.d - SAME_FACE,
                a => a.d - FLANGEWAY / a.cos - FROG.nose,
                a => a.d - FLANGEWAY / a.cos - RAIL.head,
            ];
        }
        return [
            a => a.d + FLANGEWAY / a.cos,
            a => a.d - FROG.nose,
            a => a.d - 2 * RAIL.head,
        ];
    }

    /** Where between the two stations `level` passes 0. */
    where(
        other: Edge,
        level: (a: Abreast) => number,
        [from, to]: [number, number]
    ): number | null {
        const value = (s: number) => {
            const found = other.abreast(this.at(s));
            return found === null ? null : level(found);
        };
        let low = from;
        let high = to;
        const start = value(from);
        if (start === null) return null;
        for (let k = 0; k < 20 && Math.abs(high - low) > 1e-6; k++) {
            const middle = (low + high) / 2;
            const v = value(middle);
            if (v === null) return null;
            if (v > 0 === start > 0) low = middle;
            else high = middle;
        }
        return (low + high) / 2;
    }

    /**
     * Where, going `way` from `s`, `level` of how `other` passes first reaches
     * 0 from below. Null if it doesn't within `most`, or `other` ends before.
     */
    until(
        other: Edge,
        level: (a: Abreast) => number,
        s: number,
        way: 1 | -1,
        most: number
    ): number | null {
        for (let gone = 0; ; gone = Math.min(most, gone + STEP)) {
            const here = s + way * gone;
            const found = other.abreast(this.at(here));
            if (found === null) return null;
            if (level(found) >= 0) {
                if (gone === 0) return here;
                const before = here - way * Math.min(gone, STEP);
                return this.where(other, level, [before, here]) ?? here;
            }
            if (gone >= most) return null;
        }
    }

    /** How far the blade at `s`, if there is one, stands off its rail (m). */
    standsOff(s: number): number {
        const blade = this.blades.find(b => within(s, b.tip, b.heel));
        if (blade === undefined || blade.throw === 0) return 0;
        const { tip, heel, outer } = blade;
        const u = Math.min(1, Math.max(0, (s - tip) / (heel - tip)));
        const eased = blade.throw * bend(u);
        const found = outer.abreast(this.at(s));
        if (found === null) return eased;
        // The wheels pass between it and the rail outside it, which is
        // perhaps an open blade itself.
        const passes =
            outer.standsOff(found.s) + this.width(s) + FLANGEWAY - found.d;
        return Math.max(eased, Math.min(blade.throw, passes));
    }

    /** The rail's section at `s`, `inset` from a cut there. */
    row(s: number, width: number): RailRow & { s: number } {
        const { x, y, z, fx, fy } = this.at(s);
        const off = this.standsOff(s);
        const blade = this.blades.some(b => within(s, b.tip, b.heel));
        const planed = 1 - (width - BLADE.tip) / 0.04;
        return {
            s,
            x: x - fx * off,
            y: y - fy * off,
            z,
            fx,
            fy,
            width,
            drop: blade ? BLADE.drop * Math.max(0, planed) : 0,
        };
    }
}

export const within = (s: number, a: number, b: number) =>
    s > Math.min(a, b) - 1e-6 && s < Math.max(a, b) + 1e-6;
