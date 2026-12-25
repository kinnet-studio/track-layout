import type { TerrainSampler } from '../../shared/terrain.js';
import { ballastHalfWidthForGauge } from '../../shared/track-dimensions.js';
import type { TrackGraph } from '../../tracks/track.js';
import type { PathPoint, SegmentPath } from '../detail/segment-path.js';
import { samplePath } from '../detail/segment-path.js';
import type { FlatBox, TrackPaths } from '../detail/track-paths.js';
import { branchesAt } from '../detail/turnout.js';
import { BALLAST_DEPTH, BALLAST_SLOPE_RUN, SLAB_DEPTH } from '../geometry.js';
import {
    ALONGSIDE,
    CLEAR_ABOVE,
    DECK,
    EMBANKMENT,
    EMBANKMENT_FROM,
    INTO_GROUND,
    PARTING,
    ROOM,
    SAME_DECK,
    SHORT_RUN,
    TRENCH,
    TUNNEL,
    VIADUCT_FROM,
    WIDEN_FROM,
} from './dims.js';
import {
    type Footing,
    type FootingRun,
    footingRuns,
    groundAt,
    isSunken,
    joined,
} from './footing.js';

/** Which side of a track, looking along it from its t = 0. */
export type Hand = 1 | -1;

/** A track's nearest point to somewhere, `away` metres from it. */
export type Near = PathPoint & { away: number };

/** Where another track gets nearer than one's own, going out to a side. */
export type Limit = {
    /** Metres out from the centreline. */
    at: number;
    segment: number;
    s: number;
    /** Whether the two share a deck, and aren't just alongside. */
    level: boolean;
};

/** The deck, or the embankment's level top, at a point of a track. */
export type Deck = { kind: Footing; top: number; under: number };

/** The space below the ground at a point of a track; no soffit, no roof. */
export type Cavity = { floor: number; soffit: number | null };

/**
 * The roof that a track over another needs: if the middles are nearer than
 * `within`, and how high.
 */
type Roof = { within: number; soffit: number };

/** How far apart tracks still make a difference to each other (m). */
const AROUND = 16;
/** How far an edit to a track reaches: to what is around what is around it (m). */
const TOUCHED = 24;
/** The grid that finds the tracks around a place (m). */
const CELL = 64;
/** How far the sampled paths may stray (m). */
const SAMPLE_ERROR = 0.01;
/** Track that is nearer by no more than this isn't: it only carries on (m). */
const TOUCH = 0.01;
/** The most that a cutting's wall goes up: what any ground but a cliff needs. */
const HIGHEST =
    TUNNEL.wired + TUNNEL.roof + 2 * TRENCH.cliff * (TRENCH.half + TRENCH.wall);

/**
 * The tracks and the ground as the structures see them: what each segment
 * stands on, which others are near, and how far a side reaches before the next
 * track's begins. Everything is kept until told of a change.
 */
export class Site {
    private _ground: TerrainSampler | null = null;
    private readonly _boxes = new Map<number, FlatBox>();
    private readonly _cells = new Map<string, Set<number>>();
    private readonly _runs = new Map<number, readonly FootingRun[]>();
    /** The same, but for the roofs under other tracks. */
    private readonly _bare = new Map<number, readonly FootingRun[]>();
    /** And with no regard to what is past the segment's ends. */
    private readonly _alone = new Map<number, readonly FootingRun[]>();
    private readonly _lines = new Map<number, readonly PathPoint[]>();
    private readonly _around = new Map<number, readonly number[]>();

    constructor(
        readonly graph: TrackGraph,
        readonly paths: TrackPaths
    ) {
        for (const n of graph.trackCurveManager.livingEntities) this._put(n);
    }

    get ground(): TerrainSampler | null {
        return this._ground;
    }

    /** Every footing may be another after this. */
    set ground(ground: TerrainSampler | null) {
        this._ground = ground;
        this._runs.clear();
        this._bare.clear();
        this._alone.clear();
    }

    /** The ground's height at a point in scene coordinates. */
    groundAt(x: number, y: number): number {
        return groundAt(this._ground, x, y);
    }

    /** The ground's height `out` to the left of `p`, as far as a wall goes up. */
    groundBeside(p: PathPoint, out: number): number {
        const ground = this.groundAt(p.x - p.hy * out, p.y + p.hx * out);
        return Math.min(ground, p.z + HIGHEST);
    }

    /** How far an embankment's slopes go on into the ground, if it's uneven. */
    get intoGround(): number {
        return this._ground === null ? 0 : INTO_GROUND;
    }

    /** Segment `n`'s extent from above, in scene coordinates. */
    box(n: number): FlatBox | undefined {
        return this._boxes.get(n);
    }

    /** Whether it is plain that segment `n` stands on the ground all along. */
    lies(n: number): boolean {
        if (this._ground !== null) return false;
        const { elevation } =
            this.graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
        const { from, to } = elevation;
        return (
            Math.max(from, to) < EMBANKMENT_FROM &&
            !isSunken(Math.min(from, to))
        );
    }

    path(n: number): SegmentPath {
        return this.paths.path(n)!;
    }

    /** What segment `n` stands on or runs in, from end to end. */
    runs(n: number): readonly FootingRun[] {
        let runs = this._runs.get(n);
        if (runs === undefined) {
            runs = this._roofed(n, this._bareRuns(n));
            this._runs.set(n, runs);
        }
        return runs;
    }

    footing(n: number, s: number): Footing {
        return kindAt(this.runs(n), s);
    }

    /** How far the ballast or the slab goes down from the track's height. */
    trackDepth(n: number): number {
        const { trackStyle } =
            this.graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
        return trackStyle === 'slab' ? SLAB_DEPTH : BALLAST_DEPTH;
    }

    /** The deck at `p`, a point of segment `n`. */
    deck(n: number, p: PathPoint): Deck {
        const kind = this.footing(n, p.s);
        const top = p.z - this.trackDepth(n);
        return { kind, top, under: top - this._girder(n, p, top) };
    }

    /**
     * The space that segment `n` runs in at `p`, if that is as `kind` says:
     * by default, as its footing does.
     */
    cavity(n: number, p: PathPoint, kind = this.footing(n, p.s)): Cavity {
        const floor = p.z - this.trackDepth(n);
        if (kind !== 'tunnel') return { floor, soffit: null };
        let soffit = p.z + this._clearance(n);
        const { half, wall } = TRENCH;
        for (const { q, m } of this._over(n, p)) {
            const roof = this._roofUnder(p, q, m);
            if (roof === null) continue;
            // Its floor may be over any of this track's roof, from here on.
            const beside = Math.max(0, q.away - 2 * half - wall);
            soffit = Math.min(soffit, roof.soffit + beside * TUNNEL.rises);
        }
        // A close crossing leaves too little room, but the roof stays below.
        soffit = Math.min(soffit, this.groundAt(p.x, p.y));
        return { floor, soffit };
    }

    /** Whether segment `n` is at its end at `s`, with no track beyond. */
    isEnd(n: number, s: number): boolean {
        const { t0Joint, t1Joint } =
            this.graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
        if (s > TOUCH && s < this.path(n).length - TOUCH) return false;
        const joint = s <= TOUCH ? t0Joint : t1Joint;
        return farSide(this.graph, joint, n).length === 0;
    }

    /** How far out segment `n`'s ballast goes at its top, and then down. */
    ballast(n: number): { shoulder: number; slope: number } {
        const { gauge, trackStyle } =
            this.graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
        return {
            shoulder: ballastHalfWidthForGauge(gauge),
            slope: trackStyle === 'slab' ? 0 : BALLAST_SLOPE_RUN,
        };
    }

    /** How far a point is from the middle of a sunken track beside segment `n`. */
    besideSunken(n: number, x: number, y: number, z: number): number {
        let least = Infinity;
        for (const m of this.around(n)) {
            const q = this.nearest(m, x, y);
            if (q.away >= least || Math.abs(q.z - z) > PARTING) continue;
            const past = Math.abs((x - q.x) * q.hx + (y - q.y) * q.hy);
            const ends = q.s <= 0 || q.s >= this.path(m).length;
            if (ends && past > TOUCH) continue;
            const kind = this.footing(m, q.s);
            if (kind === 'cutting' || kind === 'tunnel') least = q.away;
        }
        return least;
    }

    /** The segments that are near segment `n`, by their boxes. */
    around(n: number): readonly number[] {
        let around = this._around.get(n);
        if (around === undefined) {
            // In order, so that a tie has the same end every time.
            around = [...this.within(this._boxes.get(n)!, AROUND)]
                .filter(other => other !== n)
                .sort((a, b) => a - b);
            this._around.set(n, around);
        }
        return around;
    }

    /** The segments whose boxes come within `by` metres of `box`. */
    within(box: FlatBox, by: number): Set<number> {
        const grown = {
            min: { x: box.min.x - by, y: box.min.y - by },
            max: { x: box.max.x + by, y: box.max.y + by },
        };
        const found = new Set<number>();
        for (const cell of cellsOf(grown)) {
            for (const n of this._cells.get(cell) ?? []) {
                if (found.has(n)) continue;
                const { min, max } = this._boxes.get(n)!;
                if (min.x > grown.max.x || max.x < grown.min.x) continue;
                if (min.y > grown.max.y || max.y < grown.min.y) continue;
                found.add(n);
            }
        }
        return found;
    }

    /** Segment `n`'s nearest point to one in scene coordinates. */
    nearest(n: number, x: number, y: number): Near {
        const line = this._line(n);
        let best = Infinity;
        let at = 0;
        let part = 0;
        for (let i = 0; i + 1 < line.length; i++) {
            const a = line[i]!;
            const b = line[i + 1]!;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const along = dx * dx + dy * dy;
            let u = along > 0 ? ((x - a.x) * dx + (y - a.y) * dy) / along : 0;
            u = u < 0 ? 0 : u > 1 ? 1 : u;
            const ex = a.x + dx * u - x;
            const ey = a.y + dy * u - y;
            const d = ex * ex + ey * ey;
            if (d < best) {
                best = d;
                at = i;
                part = u;
            }
        }
        const a = line[at]!;
        const b = line[at + 1]!;
        const mix = (p: number, q: number) => p + (q - p) * part;
        const hx = mix(a.hx, b.hx);
        const hy = mix(a.hy, b.hy);
        const unit = Math.hypot(hx, hy) || 1;
        return {
            s: mix(a.s, b.s),
            x: mix(a.x, b.x),
            y: mix(a.y, b.y),
            z: mix(a.z, b.z),
            hx: hx / unit,
            hy: hy / unit,
            slope: mix(a.slope, b.slope),
            away: Math.sqrt(best),
        };
    }

    /**
     * Going out from `p` on segment `n` to a side, where another track gets
     * nearer than `n`, if that is no further than `furthest`. Tracks that are
     * well above or below, or cross at another height, don't count.
     */
    limit(n: number, p: PathPoint, hand: Hand, furthest: number): Limit | null {
        const nx = -p.hy * hand;
        const ny = p.hx * hand;
        let found: Limit | null = null;
        for (const segment of this.around(n)) {
            const upTo = found?.at ?? furthest;
            if (this.nearest(segment, p.x, p.y).away > 2 * upTo) continue;
            const half = this._halfway(segment, p, nx, ny, upTo);
            if (half === null) continue;
            const d = this._abreast(segment, p, nx, ny, half, upTo);
            if (d === null) continue;
            const q = this.nearest(segment, p.x + nx * d, p.y + ny * d);
            const apart = Math.abs(q.z - p.z);
            const same = apart <= SAME_DECK;
            if (!same) {
                if (apart >= CLEAR_ABOVE) continue;
                if (Math.abs(p.hx * q.hy - p.hy * q.hx) > ALONGSIDE) continue;
            }
            const level = same || (d < DECK.least && apart <= PARTING);
            const at = level ? d : reachBeside(d, apart);
            if (found === null || at < found.at)
                found = { at, segment, s: q.s, level };
        }
        return found;
    }

    /**
     * Take in that segments were added, moved or removed. Returns every
     * segment whose structures may be others now, those included.
     */
    forget(changed: Iterable<number>): Set<number> {
        const moved = new Set(changed);
        const touched = new Set(moved);
        this.paths.drop(moved);
        const look = (n: number) => {
            const box = this._boxes.get(n);
            if (box === undefined) return;
            for (const other of this.within(box, TOUCHED)) touched.add(other);
        };
        for (const n of moved) {
            look(n);
            this._take(n);
            this._alone.delete(n);
            this._lines.delete(n);
        }
        for (const n of moved) this._put(n);
        for (const n of moved) look(n);
        for (const n of touched) {
            this._around.delete(n);
            this._runs.delete(n);
            this._bare.delete(n);
        }
        return touched;
    }

    private _bareRuns(n: number): readonly FootingRun[] {
        let runs = this._bare.get(n);
        if (runs === undefined) {
            const alone = this._runsAlone(n);
            runs = joined(
                alone.map((run, i) =>
                    run.kind === 'tunnel' && this._isShort(n, i)
                        ? { ...run, kind: 'cutting' }
                        : run
                )
            );
            this._bare.set(n, runs);
        }
        return runs;
    }

    private _runsAlone(n: number): readonly FootingRun[] {
        let runs = this._alone.get(n);
        if (runs === undefined) {
            const roofFrom = this._clearance(n) + TUNNEL.roof;
            runs = footingRuns(this.path(n), this._ground, roofFrom);
            this._alone.set(n, runs);
        }
        return runs;
    }

    /**
     * Whether the tunnel that run `i` of segment `n` is part of is a short one
     * between cuttings, with all of it that is past the segment's ends.
     */
    private _isShort(n: number, i: number): boolean {
        const parts = [{ n, i }];
        let length = 0;
        // This goes on to the parts that it finds on the way.
        for (const part of parts) {
            const runs = this._runsAlone(part.n);
            const { from, to } = runs[part.i]!;
            length += to - from;
            if (length >= SHORT_RUN) return false;
            const { t0Joint, t1Joint } =
                this.graph.trackCurveManager.getTrackSegmentWithJoints(part.n)!;
            for (const [next, joint] of [
                [part.i - 1, t0Joint],
                [part.i + 1, t1Joint],
            ] as const) {
                if (runs[next] !== undefined) {
                    if (runs[next].kind !== 'cutting') return false;
                    continue;
                }
                const beyond = farSide(this.graph, joint, part.n);
                if (beyond.length === 0) return false;
                for (const m of beyond) {
                    const others = this._runsAlone(m);
                    const starts =
                        this.graph.trackCurveManager.getTrackSegmentWithJoints(
                            m
                        )!.t0Joint === joint;
                    const k = starts ? 0 : others.length - 1;
                    const { kind } = others[k]!;
                    if (kind === 'cutting') continue;
                    if (kind !== 'tunnel') return false;
                    if (!parts.some(p => p.n === m && p.i === k))
                        parts.push({ n: m, i: k });
                }
            }
        }
        return true;
    }

    private _bareFooting(n: number, s: number): Footing {
        return kindAt(this._bareRuns(n), s);
    }

    /** How high a tunnel's roof is over the ballast. */
    private _clearance(n: number): number {
        const { electrified } =
            this.graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
        return electrified ? TUNNEL.wired : TUNNEL.clear;
    }

    /** Where the tracks well above segment `n` are nearest to `p` on it. */
    private *_over(n: number, p: PathPoint): Generator<{ q: Near; m: number }> {
        for (const m of this.around(n)) {
            const line = this._line(m);
            const highest = Math.max(line[0]!.z, line[line.length - 1]!.z);
            if (highest <= p.z + PARTING) continue;
            const q = this.nearest(m, p.x, p.y);
            if (q.z > p.z + PARTING) yield { q, m };
        }
    }

    /** `runs` of segment `n`, with its cuttings roofed under other tracks. */
    private _roofed(
        n: number,
        runs: readonly FootingRun[]
    ): readonly FootingRun[] {
        if (!runs.some(({ kind }) => kind === 'cutting')) return runs;
        const path = this.path(n);
        const roofed = (s: number) => {
            const p = path.at(s);
            for (const { q, m } of this._over(n, p)) {
                const roof = this._roofUnder(p, q, m);
                if (roof !== null && q.away < roof.within) return true;
            }
            return false;
        };
        const found: FootingRun[] = [];
        const add = (kind: Footing, from: number, to: number) => {
            const last = found[found.length - 1];
            if (last?.kind === kind) last.to = to;
            else if (to > from) found.push({ kind, from, to });
        };
        for (const { kind, from, to } of runs) {
            if (kind !== 'cutting') {
                add(kind, from, to);
                continue;
            }
            const steps = Math.max(1, Math.ceil(to - from));
            let start = from;
            let was = roofed(from);
            for (let i = 1; i <= steps; i++) {
                const s = from + ((to - from) * i) / steps;
                const is = roofed(s);
                if (is === was) continue;
                let [a, b] = [from + ((to - from) * (i - 1)) / steps, s];
                while (b - a > 0.005) {
                    const middle = (a + b) / 2;
                    if (roofed(middle) === was) a = middle;
                    else b = middle;
                }
                add(was ? 'tunnel' : 'cutting', start, b);
                [start, was] = [b, is];
            }
            add(was ? 'tunnel' : 'cutting', start, to);
        }
        return found;
    }

    /** The roof that a track at `p` needs for segment `m`, well above at `q`. */
    private _roofUnder(p: PathPoint, q: Near, m: number): Roof | null {
        const kind = this._bareFooting(m, q.s);
        if (kind === 'viaduct') return null;
        const bank = kind === 'embankment';
        const apart = q.z - p.z;
        const ground = this.groundAt(p.x, p.y);
        const floor = q.z - this.trackDepth(m);
        const crosses = Math.abs(p.hx * q.hy - p.hy * q.hx) > ALONGSIDE;
        let { under: within } = TUNNEL;
        if (crosses) {
            // Askew, it is nearer at one of the walls.
            const askew = Math.abs(p.hx * q.hx + p.hy * q.hy);
            within += askew * (TRENCH.half + TRENCH.wall);
        } else {
            // As far as what it lies on would be out over the wall.
            const { shoulder, slope } = this.ballast(m);
            const wall = reachBeside(0, apart);
            const near = apart < CLEAR_ABOVE;
            within =
                Math.min(TRENCH.half, wall) +
                (bank && near ? wall : shoulder + slope);
            // Else there is a wall between the two, and no need for a roof.
            const deep = ground - p.z > TUNNEL.lowest - TOUCH;
            if (near && !(deep && q.away < within)) return null;
        }
        let under = floor - TUNNEL.roof;
        // An embankment goes down to the ground, or into it.
        if (bank) {
            under = Math.min(
                under,
                ground - Math.max(TUNNEL.roof, this.intoGround)
            );
            if (crosses || apart >= CLEAR_ABOVE) {
                const high = floor - ground + this.intoGround;
                const slopes = EMBANKMENT.half + high * EMBANKMENT.slope;
                within += Math.max(0, slopes + TRENCH.wall - TUNNEL.under);
            }
        }
        return { within, soffit: Math.max(p.z + TUNNEL.lowest, under) };
    }

    /** How far out along (nx, ny) from `p` segment `n` is as near as `p` is. */
    private _halfway(
        n: number,
        p: PathPoint,
        nx: number,
        ny: number,
        upTo: number
    ): number | null {
        // Going out, how much nearer `n` is than `p` only grows.
        const gap = (d: number) =>
            this.nearest(n, p.x + nx * d, p.y + ny * d).away - d;
        if (gap(upTo) >= -TOUCH) return null;
        let low = 0;
        let high = upTo;
        let d = Math.min(upTo, this.nearest(n, p.x, p.y).away / 2);
        for (let k = 0; k < 40; k++) {
            const x = p.x + nx * d;
            const y = p.y + ny * d;
            const q = this.nearest(n, x, y);
            const left = q.away - d;
            if (Math.abs(left) < 1e-4) return d;
            if (left > 0) low = d;
            else high = d;
            if (high - low < 1e-4) break;
            // As if `n` ran straight on from there.
            const towards =
                q.away > 1e-6 ? ((q.x - x) * nx + (q.y - y) * ny) / q.away : 1;
            const step = 1 + towards > 1e-3 ? left / (1 + towards) : NaN;
            d += step;
            if (!(d > low && d < high)) d = (low + high) / 2;
        }
        return (low + high) / 2;
    }

    /**
     * From where on, going out from `d`, segment `n` has track abreast. Past
     * its ends its deck is another's, or there is none.
     */
    private _abreast(
        n: number,
        p: PathPoint,
        nx: number,
        ny: number,
        d: number,
        upTo: number
    ): number | null {
        const q = this.nearest(n, p.x + nx * d, p.y + ny * d);
        const past = (p.x + nx * d - q.x) * q.hx + (p.y + ny * d - q.y) * q.hy;
        const { length } = this.path(n);
        const atEnd = q.s <= 0 ? -past : q.s >= length ? past : 0;
        if (atEnd <= TOUCH) return d;
        const speed = nx * q.hx + ny * q.hy;
        const until = d - past / speed;
        return until > d && until < upTo ? until : null;
    }

    /** How deep the girder under `p` is, with the deck's top at `top`. */
    private _girder(n: number, p: PathPoint, top: number): number {
        let depth = Math.min(
            DECK.depth,
            top - this.groundAt(p.x, p.y) - DECK.offGround
        );
        for (const other of this.around(n)) {
            const line = this._line(other);
            if (
                Math.min(line[0]!.z, line[line.length - 1]!.z) >
                p.z - VIADUCT_FROM
            )
                continue;
            const q = this.nearest(other, p.x, p.y);
            const lower = p.z - q.z;
            if (q.away > AROUND || lower < VIADUCT_FROM) continue;
            const beside = Math.max(0, q.away - DECK.half - ROOM.beside);
            // Nothing fits under it so far, and it may only be falling away.
            const soon = Math.max(0, 1 - (lower - VIADUCT_FROM) / ROOM.falling);
            depth = Math.min(
                depth,
                Math.max(DECK.shallowest, top - q.z - ROOM.above) +
                    beside * ROOM.taper +
                    soon * DECK.depth
            );
        }
        return Math.max(DECK.shallowest, depth);
    }

    private _line(n: number): readonly PathPoint[] {
        let line = this._lines.get(n);
        if (line === undefined) {
            const path = this.path(n);
            line = samplePath(path, 0, path.length, SAMPLE_ERROR);
            this._lines.set(n, line);
        }
        return line;
    }

    private _put(n: number): void {
        const segment = this.graph.trackCurveManager.getTrackSegment(n);
        if (segment === null) return;
        const { min, max } = segment.AABB;
        const box = {
            min: { x: min.x, y: -max.y },
            max: { x: max.x, y: -min.y },
        };
        this._boxes.set(n, box);
        for (const cell of cellsOf(box)) {
            const inside = this._cells.get(cell);
            if (inside === undefined) this._cells.set(cell, new Set([n]));
            else inside.add(n);
        }
    }

    private _take(n: number): void {
        const box = this._boxes.get(n);
        if (box === undefined) return;
        this._boxes.delete(n);
        for (const cell of cellsOf(box)) {
            const inside = this._cells.get(cell)!;
            inside.delete(n);
            if (inside.size === 0) this._cells.delete(cell);
        }
    }
}

/**
 * How far a track's side reaches, with another `apart` in height alongside: up
 * to halfway, at `d`, but wide enough for its trains.
 */
function reachBeside(d: number, apart: number): number {
    const least = Math.max(d, DECK.least);
    const clear = (apart - WIDEN_FROM) / (CLEAR_ABOVE - WIDEN_FROM);
    const wider = Math.max(0, DECK.half - least);
    return least + wider * Math.min(1, Math.max(0, clear));
}

/** The kind of the run that `s` is in. */
function kindAt(runs: readonly FootingRun[], s: number): Footing {
    return (runs.find(({ to }) => s <= to) ?? runs[runs.length - 1]!).kind;
}

/** The segments that leave `joint` on the other side from segment `n`. */
export function farSide(graph: TrackGraph, joint: number, n: number): number[] {
    const near = branchesAt(graph, joint, 'tangent');
    const far = branchesAt(graph, joint, 'reverseTangent');
    const other = near.some(({ segment }) => segment === n) ? far : near;
    return other.map(({ segment }) => segment);
}

function* cellsOf({ min, max }: FlatBox): Generator<string> {
    for (let i = Math.floor(min.x / CELL); i <= Math.floor(max.x / CELL); i++) {
        for (
            let j = Math.floor(min.y / CELL);
            j <= Math.floor(max.y / CELL);
            j++
        )
            yield `${i} ${j}`;
    }
}
