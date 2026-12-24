import type { TrackGraph } from '../../tracks/track.js';
import { type Span, branchesFrom, sideOf, straightOn } from './chain.js';
import { BLADE, FLANGEWAY, FROG, RAIL } from './dims.js';
import { layGuides } from './junction-guides.js';
import { tracksOf } from './junction-runs.js';
import { laySleepers } from './junction-sleepers.js';
import {
    type Abreast,
    type Blade,
    type Edge,
    LAP,
    SQUARE,
    Track,
    within,
} from './junction-track.js';
import type { Junction, Junctions } from './junctions.js';
import { type Hand, LEFT, RIGHT, STEP, bend } from './rail-shape.js';
import type { PathPoint } from './segment-path.js';
import type { RailRow } from './track-mesh.js';
import { LEVEL, type TrackPaths } from './track-paths.js';
import {
    type JointSide,
    type PlannedPlate,
    type PlannedRail,
    type PlannedSleeper,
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

/** Tracks that leave a joint together are apart from here on (m). */
const DIVERGED = 0.25;
/** A shorter bit of rail, cut at both ends, is left out (m). */
const LEAST_RAIL = 0.3;
/** How far from a steep crossing its square cuts may be (m). */
const CUT_REACH = 2;
/** Rails nearer than this to each other share their space (m). */
const MEETS = 0.15;
/** A longer break in a rail isn't a frog's (m). */
const MOST_BREAK = 2.5;
/** How far a rail may stray from its worked-out shape, to be drawn with less (m). */
const THIN = 0.001;
/** An open blade's throw, or the most of it that there is room for (m). */
const THROWS = [BLADE.throw, 0.12, 0.09, 0.065];
/** The least space between an open blade and any other rail (m). */
const BLADE_ROOM = 0.015;
/** How far an open blade may reach into a flangeway (m). */
const TIGHT = 0.002;

/** Plan a junction, or null where it doesn't fit. */
export function planJunction(
    ...given: Parameters<typeof planningJunction>
): JunctionPlan | null {
    const planning = planningJunction(...given);
    for (;;) {
        const { done, value } = planning.next();
        if (done) return value;
    }
}

/** The same in steps of a millisecond or less, to spread over frames. */
export function* planningJunction(
    junction: Junction,
    junctions: Junctions,
    paths: TrackPaths,
    graph: TrackGraph
): Generator<void, JunctionPlan | null> {
    if (!junction.fits) return null;
    const tracks = tracksOf(junction, junctions, graph);
    const edges = tracks.flatMap(t => [t.left, t.right]);
    for (const edge of edges) {
        edge.others.push(
            ...edges.filter(o => o.track !== edge.track && edge.near(o))
        );
    }
    yield;
    if (!cutSquare(junction, tracks)) return null;
    for (const edge of edges) {
        if (!isLevel(edge)) return null;
        yield;
    }
    yield* layBlades(tracks, paths, graph);
    for (const edge of edges) {
        if (!mendBreaks(edge)) return null;
        yield;
    }
    const guides = yield* layGuides(edges);
    const rails: PlannedRail[] = [];
    for (const edge of edges) {
        rails.push(...cutRails(edge, graph));
        yield;
    }
    rails.push(...guides.rails);
    const { sleepers, claims: under } = yield* laySleepers(tracks);
    const claims: JunctionPlan['claims'] = new Map(
        [...junction.windows].map(([n, spans]) => [
            n,
            { rails: spans, sleepers: under.get(n) ?? [] },
        ])
    );
    for (const rail of rails) rail.rows = thin(rail.rows);
    return { rails, plates: guides.plates, sleepers, claims };
}

/** Whether every rail that `edge` meets is at its height there. */
function isLevel(edge: Edge): boolean {
    return edge.others.every(other => {
        const { from, to } = other.track.span;
        const passes = edge.passes(other);
        return passes.every((found, k) => {
            if (found === null || found.s < from || found.s > to) return true;
            const last = passes[k - 1] ?? found;
            const crosses = last.d > 0 !== found.d > 0;
            if (Math.abs(found.d) > MEETS && !crosses) return true;
            const rise = other.at(found.s).z - edge.at(edge.grid[k]!).z;
            return Math.abs(rise) <= LEVEL;
        });
    });
}

/**
 * Cut the rails of tracks that cross steeply square across, both ways. False
 * if any of them meet at different heights.
 */
function cutSquare(junction: Junction, tracks: readonly Track[]): boolean {
    for (const { a, b, sa, sb } of junction.crossings) {
        /** The tracks there, and those that carry on from just before. */
        const near = (n: number, s: number) =>
            tracks.flatMap(track => {
                const { from, to } = track.reach(CUT_REACH);
                return track.chain
                    .find(n, s)
                    .filter(at => within(at, from, to))
                    .map(at => ({ track, at }));
            });
        const others = near(b, sb);
        for (const one of near(a, sa)) {
            for (const two of others) {
                if (one.track === two.track) continue;
                const p = one.track.at(one.at);
                const q = two.track.at(two.at);
                if (Math.abs(p.hx * q.hx + p.hy * q.hy) >= SQUARE) continue;
                if (!cutAcross(one, two) || !cutAcross(two, one)) return false;
            }
        }
    }
    return true;
}

type Place = { track: Track; at: number };

/** Cut the first track's rails for the second's wheels; false as above. */
function cutAcross({ track, at }: Place, other: Place): boolean {
    const { from, to } = track.span;
    for (const edge of [track.left, track.right]) {
        edge.steep.add(other.track);
        for (const face of [other.track.left, other.track.right]) {
            const { cut, rise } = squareCut(edge, at, face, other.at);
            if (cut.to < from || cut.from > to) continue;
            if (Math.abs(rise) > LEVEL) return false;
            edge.cuts.push(cut);
        }
    }
    return true;
}

/**
 * The part of `edge`, near `s`, in the way of wheels on `face`, near `so`, and
 * how far `face` is above it there.
 */
function squareCut(
    edge: Edge,
    s: number,
    face: Edge,
    so: number
): { cut: Span; rise: number } {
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
    return {
        cut: { from: p.s + Math.min(...ends), to: p.s + Math.max(...ends) },
        rise: q.z - p.z,
    };
}

/** Find where tracks leave a joint together, and the blades there. */
function* layBlades(
    tracks: readonly Track[],
    paths: TrackPaths,
    graph: TrackGraph
): Generator<void> {
    type End = { track: Track; segment: number; s: number; way: 1 | -1 };
    const at = new Map<number, End[]>();
    for (const track of tracks) {
        for (const way of [1, -1] as const) {
            const end = track.ends(-way as 1 | -1);
            if (end === null) continue;
            const { joint, segment } = end;
            const s = way > 0 ? track.span.from : track.span.to;
            const leaving = { track, segment, s, way };
            at.set(joint, [...(at.get(joint) ?? []), leaving]);
        }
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
                e => sideOf(graph, joint, e.segment) === side
            );
            if (here.length < 2) continue;
            const branches = branchesFrom(graph, paths, joint, side);
            const { segment } = straightOn(graph, paths, branches);
            const route = here.find(e => e.segment === segment);
            for (const { track, segment: own, s, way } of here) {
                if (own !== segment) track.route = false;
                for (const edge of [track.left, track.right]) {
                    const blade = bladeFrom(edge, s, way, here);
                    if (blade === null) continue;
                    edge.blades.push(blade);
                    if (route !== undefined)
                        laid.push({ edge, blade, route: route.track });
                }
            }
        }
        yield;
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
        const stuck: typeof laid = [];
        for (const one of swinging) {
            if (!clears(one.edge, one.blade)) stuck.push(one);
            yield;
        }
        swinging = stuck;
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
    /** Whether the track's window ends with the track itself. */
    const open = (way: 1 | -1) => {
        const end = track.ends(way);
        if (end === null) return false;
        return graph.getJoint(end.joint)?.connections.size === 1;
    };
    const starts = new Set(runs.map(r => r.rows[0]!.s));
    const ends = new Set(runs.map(r => r.rows[r.rows.length - 1]!.s));
    const cutAt = (s: number, others: Set<number>) => {
        if (s < from + 1e-6) return open(-1);
        if (s > to - 1e-6) return open(1);
        return !others.has(s);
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
                rows,
                caps,
                ...(blade !== null && { open: blade.throw > 0 }),
            },
        ];
    });
}

/** The rows that matter: the rest lie on straight lines between them. */
function thin(rows: RailRow[]): RailRow[] {
    const keep = new Set([0, rows.length - 1]);
    const split = (a: number, b: number) => {
        const [p, q] = [rows[a]!, rows[b]!];
        const [dx, dy] = [q.x - p.x, q.y - p.y];
        const square = dx * dx + dy * dy;
        let worst = THIN;
        let at = -1;
        for (let i = a + 1; i < b; i++) {
            const r = rows[i]!;
            const u = ((r.x - p.x) * dx + (r.y - p.y) * dy) / square;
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
    return rows.filter((_, i) => keep.has(i));
}
