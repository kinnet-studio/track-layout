import type { TrackGraph } from '../../tracks/track.js';
import { type Chain, type Span, branchesFrom, sideOf } from './chain.js';
import { BLADE, FLANGEWAY, FROG, RAIL } from './dims.js';
import type { Junction, Junctions } from './junctions.js';
import { type Hand, LEFT, RIGHT, STEP, bend } from './rail-shape.js';
import type { PathPoint } from './segment-path.js';
import type { RailRow } from './track-mesh.js';
import type { TrackPaths } from './track-paths.js';
import {
    type JointSide,
    type PlannedPlate,
    type PlannedRail,
    type PlannedSleeper,
    straightest,
} from './turnout.js';

/*
 * A junction's rails, by one rule: every rail is cut wherever another track's
 * wheels have to pass.
 *
 * A rail is its running face and a width away from it, towards its field side.
 * Where another track's running face lies `d` towards that side:
 *
 * - The two leave a joint together, on the same side of their tracks: the rail
 *   is as wide as `d`, from 6 mm up. That makes the blades.
 * - They cross, and the faces are on opposite sides of their tracks: the rail
 *   stops a flangeway short of the other face, and starts again beyond it,
 *   sharing the space with the other rail. That makes the V frogs.
 * - They cross, and the faces are on the same side of their tracks: the rail
 *   stops at the other face, and starts again beyond its flangeway. That makes
 *   the K crossings.
 */

export type JunctionPlan = {
    rails: PlannedRail[];
    plates: PlannedPlate[];
    sleepers: PlannedSleeper[];
    /** What it draws in place of each segment's plain rails and sleepers. */
    claims: Map<number, { rails: Span[]; sleepers: Span[] }>;
};

/** How far tracks are followed past their windows, to see what they meet (m). */
const BEYOND = 1.5;
/** Faces further to the side than this don't matter to each other (m). */
const NEAR = 1.2;
/** Faces nearer than this are one (m). */
const SAME_FACE = 0.001;
/** How far a planed rail reaches into the one it lies against (m). */
const LAP = 0.001;
/** Tracks that leave a joint together are apart from here on (m). */
const DIVERGED = 0.25;
/** Tracks crossing more steeply than this are cut square: the cosine. */
const SQUARE = Math.SQRT1_2;
/** A shorter bit of rail, cut at both ends, is left out (m). */
const LEAST_RAIL = 0.3;
/** A longer break in a rail isn't a frog's (m). */
const MOST_BREAK = 2.5;
/** An open blade's throw, or the most of it that there is room for (m). */
const THROWS = [BLADE.throw, 0.12, 0.09, 0.065];
/** The least space between an open blade and any other rail (m). */
const BLADE_ROOM = 0.015;
/** How far an open blade may reach into a flangeway (m). */
const TIGHT = 0.002;

/** One track of a junction: a window of a segment. */
export class Track {
    readonly left: Edge;
    readonly right: Edge;
    /** Whether the blades lie for it. */
    route = true;

    constructor(
        readonly segment: number,
        readonly chain: Chain,
        readonly span: Span,
        readonly half: number
    ) {
        const reach = chain.reach(BEYOND);
        const from = Math.max(reach.from, span.from - BEYOND);
        const to = Math.min(reach.to, span.to + BEYOND);
        const count = Math.max(1, Math.ceil((to - from) / STEP));
        const points = Array.from({ length: count + 1 }, (_, i) =>
            chain.at(from + ((to - from) * i) / count)
        );
        this.left = new Edge(this, LEFT, points);
        this.right = new Edge(this, RIGHT, points);
    }

    edge(hand: Hand): Edge {
        return hand === LEFT ? this.left : this.right;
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
type Blade = {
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

    constructor(
        readonly track: Track,
        readonly hand: Hand,
        private readonly _points: readonly PathPoint[]
    ) {
        const d = track.half * hand;
        this._x = Float64Array.from(_points, p => p.x - p.hy * d);
        this._y = Float64Array.from(_points, p => p.y + p.hx * d);
        for (let i = 0; i < _points.length; i++) {
            this._box[0] = Math.min(this._box[0]!, this._x[i]! - NEAR);
            this._box[1] = Math.min(this._box[1]!, this._y[i]! - NEAR);
            this._box[2] = Math.max(this._box[2]!, this._x[i]! + NEAR);
            this._box[3] = Math.max(this._box[3]!, this._y[i]! + NEAR);
        }
    }

    at(s: number): FacePoint {
        const p = this.track.chain.at(s);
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
        const [x0, y0, x1, y1] = this._box as [number, number, number, number];
        if (p.x < x0 || p.y < y0 || p.x > x1 || p.y > y1) return null;
        const xs = this._x;
        const ys = this._y;
        let best = -1;
        let part = 0;
        let d = NEAR;
        let before = (xs[0]! - p.x) * p.hx + (ys[0]! - p.y) * p.hy;
        for (let i = 1; i < xs.length; i++) {
            const after = (xs[i]! - p.x) * p.hx + (ys[i]! - p.y) * p.hy;
            if (before <= 0 !== after <= 0 || (after === 0 && before === 0)) {
                const u = before === after ? 0 : before / (before - after);
                const x = xs[i - 1]! + (xs[i]! - xs[i - 1]!) * u - p.x;
                const y = ys[i - 1]! + (ys[i]! - ys[i - 1]!) * u - p.y;
                const across = x * p.fx + y * p.fy;
                if (Math.abs(across) < Math.abs(d)) {
                    best = i - 1;
                    part = u;
                    d = across;
                }
            }
            before = after;
        }
        if (best < 0) return null;
        const a = this._points[best]!;
        const b = this._points[best + 1]!;
        const along = a.hx * p.hx + a.hy * p.hy;
        const facing = (-a.hy * p.fx + a.hx * p.fy) * this.hand;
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
        for (const other of this.others) {
            const found = other.abreast(p);
            if (found === null) continue;
            width = Math.min(width, this._room(other, s, found));
            if (width <= 0) return 0;
        }
        return width;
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
    }

    /** The width `other`, abreast at `s`, leaves this rail. */
    private _room(other: Edge, s: number, { d, cos, same }: Abreast): number {
        if (same) {
            if (d <= SAME_FACE) return RAIL.head;
            if (this.leaves(other.track, s)) return d < BLADE.tip ? 0 : d + LAP;
        }
        if (cos < SQUARE || this.steep.has(other.track)) return RAIL.head;
        const flangeway = FLANGEWAY / cos;
        if (same) return d - flangeway < FROG.nose ? 0 : d - flangeway;
        if (d <= -flangeway) return RAIL.head;
        return d < FROG.nose ? 0 : d / 2 + LAP;
    }

    /** Where between `from` and `to` the shape of the rail changes. */
    changes(from: number, to: number): number[] {
        const count = Math.max(1, Math.ceil((to - from) / STEP));
        const grid = Array.from(
            { length: count + 1 },
            (_, i) => from + ((to - from) * i) / count
        );
        const points = grid.map(s => this.at(s));
        const found = [...grid];
        for (const { from: a, to: b } of this.cuts) found.push(a, b);
        for (const other of this.others) {
            let before = other.abreast(points[0]!);
            for (let i = 1; i < grid.length; i++) {
                const after = other.abreast(points[i]!);
                if (before !== null && after !== null) {
                    for (const level of this._levels(other, grid[i]!, after)) {
                        if (level(before) > 0 === level(after) > 0) continue;
                        const s = this.where(other, level, [
                            grid[i - 1]!,
                            grid[i]!,
                        ]);
                        if (s !== null) found.push(s);
                    }
                }
                before = after;
            }
        }
        return found
            .filter(s => s >= from && s <= to)
            .sort((a, b) => a - b)
            .filter((s, i, all) => i === 0 || s - all[i - 1]! > 1e-5);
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

const within = (s: number, a: number, b: number) =>
    s > Math.min(a, b) - 1e-6 && s < Math.max(a, b) + 1e-6;

/** Plan a junction, or null where it doesn't fit. */
export function planJunction(
    junction: Junction,
    junctions: Junctions,
    paths: TrackPaths,
    graph: TrackGraph
): JunctionPlan | null {
    if (!junction.fits) return null;
    const curves = graph.trackCurveManager;
    const tracks: Track[] = [];
    for (const [n, spans] of junction.windows) {
        const { gauge } = curves.getTrackSegmentWithJoints(n)!;
        for (const span of spans)
            tracks.push(new Track(n, junctions.chain(n), span, gauge / 2));
    }
    const edges = tracks.flatMap(t => [t.left, t.right]);
    for (const edge of edges) {
        edge.others.push(
            ...edges.filter(o => o.track !== edge.track && edge.near(o))
        );
    }
    cutSquare(junction, tracks);
    layBlades(tracks, paths, graph);
    for (const edge of edges) {
        if (!mendBreaks(edge)) return null;
    }
    const rails = edges.flatMap(edge => cutRails(edge, graph));
    const claims: JunctionPlan['claims'] = new Map(
        [...junction.windows].map(([n, spans]) => [
            n,
            { rails: spans, sleepers: [] },
        ])
    );
    return { rails, plates: [], sleepers: [], claims };
}

/** Cut the rails of tracks that cross steeply square across, both ways. */
function cutSquare(junction: Junction, tracks: readonly Track[]): void {
    for (const { a, b, sa, sb } of junction.crossings) {
        const on = (n: number, s: number) =>
            tracks.find(
                t => t.segment === n && within(s, t.span.from, t.span.to)
            )!;
        const [first, second] = [on(a, sa), on(b, sb)];
        const p = first.chain.at(sa);
        const q = second.chain.at(sb);
        if (Math.abs(p.hx * q.hx + p.hy * q.hy) >= SQUARE) continue;
        for (const [track, s, other, so] of [
            [first, sa, second, sb],
            [second, sb, first, sa],
        ] as const) {
            for (const edge of [track.left, track.right]) {
                edge.steep.add(other);
                for (const face of [other.left, other.right])
                    edge.cuts.push(squareCut(edge, s, face, so));
            }
        }
    }
}

/** The part of `edge`, near `s`, in the way of wheels on `face`, near `so`. */
function squareCut(edge: Edge, s: number, face: Edge, so: number): Span {
    let p = edge.at(s);
    let q = face.at(so);
    for (let k = 0; k < 6; k++) {
        const dx = q.x - p.x;
        const dy = q.y - p.y;
        const cross = p.hx * q.hy - p.hy * q.hx;
        p = edge.at(p.s + (dx * q.hy - dy * q.hx) / cross);
        q = face.at(q.s + (dx * p.hy - dy * p.hx) / cross);
    }
    // The flangeway runs from the face to its gauge side: along the rail and
    // across it, for both sides of the head.
    const along = -(q.fx * p.hx + q.fy * p.hy);
    const across = -(q.fx * p.fx + q.fy * p.fy);
    const ends = [0, RAIL.head].flatMap(side =>
        [0, FLANGEWAY].map(deep => (deep - side * across) / along)
    );
    return { from: p.s + Math.min(...ends), to: p.s + Math.max(...ends) };
}

/** Find where tracks leave a joint together, and the blades there. */
function layBlades(
    tracks: readonly Track[],
    paths: TrackPaths,
    graph: TrackGraph
): void {
    const at = new Map<number, { track: Track; s: number; way: 1 | -1 }[]>();
    for (const track of tracks) {
        const data = graph.trackCurveManager.getTrackSegmentWithJoints(
            track.segment
        )!;
        const { from, to } = track.span;
        const ends: [number, number, 1 | -1][] = [];
        if (from < 1e-6) ends.push([data.t0Joint, 0, 1]);
        if (to > track.chain.length - 1e-6)
            ends.push([data.t1Joint, track.chain.length, -1]);
        for (const [joint, s, way] of ends)
            at.set(joint, [...(at.get(joint) ?? []), { track, s, way }]);
    }
    const laid: { edge: Edge; blade: Blade; route: Track }[] = [];
    for (const [joint, ends] of at) {
        for (const { track, s, way } of ends) {
            for (const { track: other } of ends) {
                if (other === track) continue;
                const span = togetherFrom(track, s, way, other);
                for (const edge of [track.left, track.right]) {
                    const spans = edge.together.get(other) ?? [];
                    edge.together.set(other, [...spans, span]);
                }
            }
        }
        for (const side of ['tangent', 'reverseTangent'] as JointSide[]) {
            const here = ends.filter(
                e => sideOf(graph, joint, e.track.segment) === side
            );
            if (here.length < 2) continue;
            const branches = branchesFrom(graph, paths, joint, side);
            const { segment } = branches[straightest(branches)]!;
            const route = here.find(e => e.track.segment === segment);
            for (const { track, s, way } of here) {
                if (track.segment !== segment) track.route = false;
                for (const edge of [track.left, track.right]) {
                    const blade = bladeFrom(edge, s, way, here);
                    if (blade === null) continue;
                    edge.blades.push(blade);
                    if (route !== undefined)
                        laid.push({ edge, blade, route: route.track });
                }
            }
        }
    }
    for (const { track } of [...at.values()].flat())
        for (const edge of [track.left, track.right]) meetInMiddle(edge);
    let swinging = laid.filter(({ edge, blade, route }) => {
        if (edge.track === route) return false;
        const p = edge.at((blade.tip + blade.heel) / 2);
        return [route.left, route.right].some(face => {
            const found = face.abreast(p);
            return found !== null && found.same && found.d > 0;
        });
    });
    // Together, so that two that share a space share it evenly.
    for (const reach of THROWS) {
        for (const { blade } of swinging) blade.throw = reach;
        swinging = swinging.filter(({ edge, blade }) => !clears(edge, blade));
    }
    for (const { blade } of swinging) blade.throw = 0;
}

/** How far from a joint at `s`, going `way`, `other` stays beside `track`. */
function togetherFrom(
    track: Track,
    s: number,
    way: 1 | -1,
    other: Track
): Span {
    const { from, to } = track.span;
    const edge = track.left;
    let end = s;
    while (end >= from && end <= to) {
        const p = edge.at(end);
        const near = [other.left, other.right]
            .map(o => o.abreast(p))
            .find(o => o?.same === true);
        if (near === undefined || near === null) break;
        if (Math.abs(near.d) > DIVERGED) break;
        end += way * STEP;
    }
    return { from: Math.min(s, end), to: Math.max(s, end) };
}

/** The blade that `edge` starts with at a joint, or null if it is a stock rail. */
function bladeFrom(
    edge: Edge,
    s: number,
    way: 1 | -1,
    here: readonly { track: Track }[]
): Blade | null {
    const { from, to } = edge.track.span;
    const end = way > 0 ? to : from;
    let nearest: { outer: Edge; tip: number; heel: number } | null = null;
    for (const { track } of here) {
        if (track === edge.track) continue;
        for (const outer of [track.left, track.right]) {
            const reaches = (level: number, start: number) => {
                let last = start;
                for (let k = 0; ; k++) {
                    const next = start + way * k * STEP;
                    const past = way > 0 ? next > end : next < end;
                    const here = past ? end : next;
                    const found = outer.abreast(edge.at(here));
                    if (found === null || !found.same) return null;
                    if (found.d >= level) {
                        return (
                            edge.where(outer, a => a.d - level, [last, here]) ??
                            here
                        );
                    }
                    if (past) return null;
                    last = here;
                }
            };
            const tip = reaches(BLADE.tip, s);
            if (tip === null) continue;
            const heel = reaches(BLADE.heel, tip) ?? end;
            if (
                nearest === null ||
                Math.abs(tip - s) > Math.abs(nearest.tip - s)
            )
                nearest = { outer, tip, heel };
        }
    }
    return nearest === null ? null : { ...nearest, throw: 0 };
}

/** Blades from both ends of a short curve stop where they would meet. */
function meetInMiddle(edge: Edge): void {
    const [a, b] = [...edge.blades].sort((p, q) => p.tip - q.tip);
    if (a === undefined || b === undefined) return;
    if (a.heel <= b.heel) return;
    const middle = (a.tip + b.tip) / 2;
    a.heel = Math.min(a.heel, middle);
    b.heel = Math.max(b.heel, middle);
}

/** Whether an open blade leaves the straight routes' wheels their way. */
function clears(edge: Edge, { tip, heel }: Blade): boolean {
    const from = Math.min(tip, heel) + 1e-3;
    const to = Math.max(tip, heel) - 1e-3;
    const stations = edge.changes(from, to);
    // A blade that something else cuts has no room to swing.
    const cut = stations.some(
        (s, i) => i > 0 && edge.width((s + stations[i - 1]!) / 2) === 0
    );
    if (cut) return false;
    return stations.every(s => {
        const p = edge.at(s);
        const near = -edge.standsOff(s);
        const far = near + edge.width(s);
        return edge.others.every(other => {
            const found = other.abreast(p);
            if (found === null) return true;
            const { d, cos, same } = found;
            const side = same ? 1 : -1;
            if (other.track.route) {
                const deep = d - (side * FLANGEWAY) / Math.max(0.1, cos);
                if (overlap(near, far, d, deep) > TIGHT) return false;
            }
            const { span } = other.track;
            if (found.s < span.from || found.s > span.to) return true;
            const width = other.width(found.s);
            if (width === 0) return true;
            const face = d - side * other.standsOff(found.s);
            // Beside the heel the rail outside is a head and more away.
            return overlap(near, far, face, face + side * width) < -BLADE_ROOM;
        });
    });
}

/** How much of `a`…`b` lies between `c` and `d`, either way round. */
function overlap(a: number, b: number, c: number, d: number): number {
    return Math.min(b, Math.max(c, d)) - Math.max(a, Math.min(c, d));
}

/**
 * Look for a break too long for a frog. The inner rails of a double slip run
 * nearly into each other at some radii; those are left to overlap. False if a
 * break has any other cause.
 */
function mendBreaks(edge: Edge): boolean {
    const { from, to } = edge.track.span;
    const stations = edge.changes(from, to);
    let start: number | null = null;
    for (let i = 1; i < stations.length; i++) {
        const [a, b] = [stations[i - 1]!, stations[i]!];
        const cut = edge.width((a + b) / 2) === 0;
        if (cut) start ??= a;
        if (start === null || (cut && i + 1 < stations.length)) continue;
        const [first, last] = [start, cut ? b : a];
        start = null;
        if (last - first <= MOST_BREAK) continue;
        const cutters = edge.cutBy((first + last) / 2);
        if (edge.track.route || cutters.some(o => o.track.route)) return false;
        for (const other of cutters) {
            edge.ignore(other);
            other.ignore(edge);
        }
    }
    return true;
}

/** The rails left of `edge` in its track's window. */
function cutRails(edge: Edge, graph: TrackGraph): PlannedRail[] {
    const { track, blades } = edge;
    const { from, to } = track.span;
    const stations = edge
        .changes(from, to)
        .concat(blades.flatMap(b => [b.tip, b.heel]))
        .filter(s => s >= from && s <= to)
        .sort((a, b) => a - b)
        .filter((s, i, all) => i === 0 || s - all[i - 1]! > 1e-5);
    type Row = ReturnType<Edge['row']>;
    const runs: { rows: Row[]; blade: Blade | null }[] = [];
    let run: (typeof runs)[number] | null = null;
    for (let i = 1; i < stations.length; i++) {
        const [a, b] = [stations[i - 1]!, stations[i]!];
        const middle = (a + b) / 2;
        if (edge.width(middle) === 0) {
            run = null;
            continue;
        }
        const blade = blades.find(k => within(middle, k.tip, k.heel)) ?? null;
        // The width just inside: a cut may be right at the station.
        const inset = Math.min(1e-4, (b - a) / 4);
        if (run === null || run.blade !== blade) {
            run = { rows: [edge.row(a, edge.width(a + inset))], blade };
            runs.push(run);
        }
        run.rows.push(edge.row(b, edge.width(b - inset)));
    }
    const { t0Joint, t1Joint } =
        graph.trackCurveManager.getTrackSegmentWithJoints(track.segment)!;
    const open = (joint: number) =>
        graph.getJoint(joint)?.connections.size === 1;
    const starts = new Set(runs.map(r => r.rows[0]!.s));
    const ends = new Set(runs.map(r => r.rows[r.rows.length - 1]!.s));
    const cutAt = (s: number, others: Set<number>) => {
        if (s < 1e-6) return open(t0Joint);
        if (s > track.chain.length - 1e-6) return open(t1Joint);
        return s > from + 1e-6 && s < to - 1e-6 && !others.has(s);
    };
    return runs.flatMap(({ rows, blade }): PlannedRail[] => {
        const first = rows[0]!.s;
        const last = rows[rows.length - 1]!.s;
        const caps = { start: cutAt(first, ends), end: cutAt(last, starts) };
        if (caps.start && caps.end && last - first < LEAST_RAIL) return [];
        return [
            {
                kind: blade === null ? 'closure' : 'blade',
                segment: track.segment,
                rows: thin(rows),
                caps,
                ...(blade !== null && { open: blade.throw > 0 }),
            },
        ];
    });
}

/** The rows that matter: the rest lie on straight lines between them. */
function thin<Row extends RailRow & { s: number }>(rows: Row[]): RailRow[] {
    const keep = new Set([0, rows.length - 1]);
    const split = (a: number, b: number) => {
        let worst = 0.0005;
        let at = -1;
        const [p, q] = [rows[a]!, rows[b]!];
        for (let i = a + 1; i < b; i++) {
            const r = rows[i]!;
            const u = (r.s - p.s) / (q.s - p.s);
            const stray = Math.max(
                ...(['x', 'y', 'z', 'width', 'drop'] as const).map(key =>
                    Math.abs(r[key] - p[key] - (q[key] - p[key]) * u)
                )
            );
            if (stray > worst) {
                worst = stray;
                at = i;
            }
        }
        if (at < 0) return;
        keep.add(at);
        split(a, at);
        split(at, b);
    };
    split(0, rows.length - 1);
    return rows.filter((_, i) => keep.has(i)).map(({ s: _, ...row }) => row);
}
