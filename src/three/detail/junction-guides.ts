import { FLANGEWAY, FROG, RAIL, RAIL_TOP } from './dims.js';
import { type Edge, SQUARE } from './junction-track.js';
import { GUIDED } from './junctions.js';
import { STEP, flare, stations } from './rail-shape.js';
import type { RailRow } from './track-mesh.js';
import {
    type PlannedPlate,
    type PlannedRail,
    type Vec3,
    WING_MAX,
    WING_SPREAD,
} from './turnout.js';

/*
 * The rails that guide wheels over the gaps in a junction's rails. Each lies a
 * flangeway inside a running face, and is as long as there is room for:
 *
 * - wing rails, on from the ends of the rails that meet at a V frog, along the
 *   other rail and past its nose;
 * - guard rails, by the rails across the track from a V frog;
 * - check rails, bent round the inside of a K crossing.
 */

/** Where two running faces cross. */
type Frog = {
    a: Side;
    b: Side;
    /** Whether they look the same way: a K crossing, not a V frog. */
    same: boolean;
};

/** One of the two rails of a frog. */
type Side = {
    edge: Edge;
    other: Edge;
    /** Where the other face crosses it. */
    s: number;
    /** The way from there that the other face goes to its field side. */
    way: 1 | -1;
};

/** The space a flangeway part keeps from other rails (m). */
const ROOM = 0.03;
/** How far one may reach into a flangeway: the curves' rounding (m). */
const TOUCH = 0.002;
/** How far a check rail reaches either way from a K crossing (m). */
const CHECK = 1.9;
/** A check rail shorter than this either way isn't worth it (m). */
const LEAST_CHECK = 0.5;
/** How far a flangeway part stops short of a square cut (m). */
const SHORT = 0.3;
/** Faces cross within this of a station either side of it (m). */
const BY = 0.5;

export type Guides = { rails: PlannedRail[]; plates: PlannedPlate[] };

export function* layGuides(edges: readonly Edge[]): Generator<void, Guides> {
    const frogs = yield* findFrogs(edges);
    const rails: PlannedRail[] = [];
    const laid: Line[] = [];
    const lay = (rail: PlannedRail) => {
        rails.push(rail);
        laid.push(lineOf(rail));
    };
    const plates: PlannedPlate[] = [];
    /** Whether a flangeway part beside `edge` at `s` has room. */
    const fits = (edge: Edge, s: number, shift: number, joined?: Edge) =>
        clear(edges, laid, edge, s, shift, joined);

    // The two wings of a frog may come close at its throat, so both are found
    // before either is laid.
    for (const { a, b, same } of frogs) {
        if (same) continue;
        const wings = [a, b].map(side => wing(side, fits));
        yield;
        for (const found of wings) {
            if (found !== null) lay(found.rail);
        }
        const [first, second] = wings;
        if (!first || !second) continue;
        plates.push(plate(a, first, second));
    }
    for (const frog of frogs) {
        const rail = frog.same ? check(frog, fits) : null;
        if (rail !== null) lay(rail);
        yield;
    }
    yield* guards(edges, frogs, fits, lay);
    return { rails, plates };
}

/** The V frogs and K crossings that are shallow enough to have guides. */
function* findFrogs(edges: readonly Edge[]): Generator<void, Frog[]> {
    const least = Math.cos(GUIDED);
    const found: Frog[] = [];
    for (const [i, edge] of edges.entries()) {
        const { grid } = edge;
        for (const other of edges.slice(i + 1)) {
            if (other.track === edge.track || !edge.near(other)) continue;
            const passes = edge.passes(other);
            for (let k = 1; k < grid.length; k++) {
                const last = passes[k - 1]!;
                const after = passes[k]!;
                if (last === null || after === null) continue;
                if (last.d > 0 === after.d > 0) continue;
                if (last.same !== after.same || after.cos < least) continue;
                if (Math.abs(last.d) > BY || Math.abs(after.d) > BY) continue;
                const s = edge.where(other, p => p.d, [grid[k - 1]!, grid[k]!]);
                if (s === null) continue;
                const at = other.abreast(edge.at(s))!;
                const span = other.track.span;
                if (at.s < span.from || at.s > span.to) continue;
                // Tracks that leave a joint together only touch there.
                if (at.same && edge.leaves(other.track, s)) continue;
                const back = edge.abreast(other.at(at.s + STEP));
                if (back === null) continue;
                found.push({
                    a: { edge, other, s, way: after.d > 0 ? 1 : -1 },
                    b: {
                        edge: other,
                        other: edge,
                        s: at.s,
                        way: back.d > 0 ? 1 : -1,
                    },
                    same: at.same,
                });
            }
        }
        yield;
    }
    return found;
}

type Fits = (edge: Edge, s: number, shift: number, joined?: Edge) => boolean;

/** A part a flangeway and `more` inside `edge` at `s`. */
function beside(edge: Edge, s: number, more = 0): RailRow {
    const { x, y, z, fx, fy } = edge.at(s);
    const shift = FLANGEWAY + more;
    return {
        x: x - fx * shift,
        y: y - fy * shift,
        z,
        fx: -fx,
        fy: -fy,
        width: RAIL.head,
        drop: 0,
    };
}

/** How far from `from` towards `to` a part has room; null if not even there. */
function extent(
    edge: Edge,
    from: number,
    to: number,
    fits: Fits,
    joined?: Edge
): number | null {
    const { from: first, to: last } = edge.track.reach(WING_MAX);
    const end = Math.min(last, Math.max(first, to));
    const count = Math.max(1, Math.ceil(Math.abs(end - from) / 0.1));
    let good: number | null = null;
    for (let k = 0; k <= count; k++) {
        const s = from + ((end - from) * k) / count;
        if (!fits(edge, s, FLANGEWAY, joined)) break;
        good = s;
    }
    return good;
}

/** The flare for a part's end at `end`: none where there is no room for it. */
function spreadAt(
    edge: Edge,
    end: number,
    inward: 1 | -1,
    fits: Fits,
    joined?: Edge
): number {
    const room = stations(0, FROG.flare, 0.1).every(back => {
        const s = end + inward * back;
        return fits(edge, s, FLANGEWAY + flare(s, end), joined);
    });
    return room ? FROG.flareSpread : 0;
}

type Wing = { rail: PlannedRail; at: (u: number) => Vec3 };

/** The wing rail beside `edge`, on from the end of the other rail. */
function wing({ edge, other, s, way }: Side, fits: Fits): Wing | null {
    const back = way > 0 ? -1 : 1;
    const throat = edge.until(other, p => -p.d - FLANGEWAY, s, back, WING_MAX);
    const nose = edge.until(other, p => p.d - FROG.nose, s, way, WING_MAX);
    if (throat === null || nose === null) return null;
    const wide = edge.until(other, p => p.d - WING_SPREAD, s, way, WING_MAX);
    const least = nose + way * FROG.wing;
    const far =
        wide === null
            ? nose + way * WING_MAX
            : way * Math.max(way * least, way * wide);
    const end = extent(edge, throat, far, fits, other);
    if (end === null || way * (end - nose) < 0) return null;
    const spread = spreadAt(edge, end, back, fits, other);
    const row = (at: number) => beside(edge, at, flare(at, end, spread));
    // The other rail stops abreast of the throat, at the wing rail's start.
    const start = other.abreast(edge.at(throat))!.s;
    const from = other.at(start);
    const joint: RailRow = {
        ...beside(edge, throat),
        fx: from.fx,
        fy: from.fy,
    };
    const along = stations(throat, end, STEP);
    return {
        rail: {
            kind: 'wing',
            segment: other.track.segment,
            rows: [joint, ...along.slice(1).map(row)],
            caps: { start: false, end: true },
        },
        at: u => {
            const { x, y, z } = row(throat + (end - throat) * u);
            return [x, y, z + RAIL_TOP - FROG.depth];
        },
    };
}

/** The floor of the flangeways between two wing rails. */
function plate({ edge, way }: Side, beside: Wing, across: Wing): PlannedPlate {
    const steps = stations(0, 1, 1 / 12);
    const [one, two] = [steps.map(beside.at), steps.map(across.at)];
    // Seen the way of the V, the wing beside its left rail is on the left.
    const left = edge.hand * way < 0;
    return left ? { left: one, right: two } : { left: two, right: one };
}

/** The check rail round the inside of a K crossing. */
function check({ a, b }: Frog, fits: Fits): PlannedRail | null {
    // Each leg follows the rail that is on the inside there.
    const legs = [a, b].map(({ edge, s, way }) => {
        const end = extent(edge, s, s + way * CHECK, fits);
        if (end === null || Math.abs(end - s) < LEAST_CHECK) return null;
        const spread = spreadAt(edge, end, way > 0 ? -1 : 1, fits);
        return stations(s, end, STEP)
            .slice(1)
            .map(at => beside(edge, at, flare(at, end, spread)));
    });
    const [one, two] = legs;
    if (!one || !two) return null;
    const [p, q] = [beside(a.edge, a.s), beside(b.edge, b.s)];
    const long = Math.hypot(p.fx + q.fx, p.fy + q.fy);
    const bend: RailRow = {
        ...p,
        x: (p.x + q.x) / 2,
        y: (p.y + q.y) / 2,
        fx: (p.fx + q.fx) / long,
        fy: (p.fy + q.fy) / long,
    };
    return {
        kind: 'check',
        segment: a.edge.track.segment,
        rows: [...one.reverse(), bend, ...two],
        caps: { start: true, end: true },
    };
}

/** Lay guard rails across the track from the V frogs. */
function* guards(
    edges: readonly Edge[],
    frogs: readonly Frog[],
    fits: Fits,
    lay: (rail: PlannedRail) => void
): Generator<void> {
    /** For each rail, what has to be guarded and how far a guard may go. */
    type Need = { core: [number, number]; from: number; to: number };
    const needs = new Map<Edge, Need[]>();
    for (const { a, b, same } of frogs) {
        if (same) continue;
        for (const { edge, other, s, way } of [a, b]) {
            const across = edges.find(
                e => e.track === edge.track && e !== edge
            )!;
            const nose =
                edge.until(other, p => p.d - FROG.nose, s, way, WING_MAX) ?? s;
            const ends = [
                nose - way * FROG.guardBefore,
                nose + way * FROG.guardAfter,
            ];
            const need: Need = {
                core: [Math.min(s, nose), Math.max(s, nose)],
                from: Math.min(...ends),
                to: Math.max(...ends),
            };
            const list = needs.get(across) ?? [];
            const touching = list.find(
                n => need.from <= n.to && need.to >= n.from
            );
            if (touching === undefined) list.push(need);
            else {
                touching.core = [
                    Math.min(touching.core[0], need.core[0]),
                    Math.max(touching.core[1], need.core[1]),
                ];
                touching.from = Math.min(touching.from, need.from);
                touching.to = Math.max(touching.to, need.to);
            }
            needs.set(across, list);
        }
    }
    for (const [edge, list] of needs) {
        for (const { core, from, to } of list) {
            yield;
            const middle = (core[0] + core[1]) / 2;
            const start = extent(edge, middle, from, fits);
            const end = extent(edge, middle, to, fits);
            if (start === null || end === null) continue;
            if (start > core[0] || end < core[1]) continue;
            const spreads = [
                spreadAt(edge, start, 1, fits),
                spreadAt(edge, end, -1, fits),
            ] as const;
            lay({
                kind: 'guard',
                segment: edge.track.segment,
                rows: stations(start, end, STEP).map(s =>
                    beside(
                        edge,
                        s,
                        flare(s, start, spreads[0]) + flare(s, end, spreads[1])
                    )
                ),
                caps: { start: true, end: true },
            });
        }
    }
}

/**
 * Whether a part `shift` inside `edge` at `s` is clear of every other track's
 * flangeways, and of every rail but the one it is `joined` to.
 */
function clear(
    edges: readonly Edge[],
    laid: readonly Line[],
    edge: Edge,
    s: number,
    shift: number,
    joined?: Edge
): boolean {
    if (edge.cuts.some(c => s > c.from - SHORT && s < c.to + SHORT))
        return false;
    const p = edge.at(s);
    const here = {
        ...p,
        x: p.x - p.fx * shift,
        y: p.y - p.fy * shift,
        fx: -p.fx,
        fy: -p.fy,
    };
    for (const other of edges) {
        if (other.track === edge.track) continue;
        const found = other.abreast(here);
        if (found === null) continue;
        const { span } = other.track;
        if (found.s < span.from || found.s > span.to) continue;
        const side = found.same ? 1 : -1;
        const flangeway = FLANGEWAY / Math.max(SQUARE, found.cos);
        if (reach(found.d, found.d - side * flangeway) > TOUCH) return false;
        if (other === joined) continue;
        const width = other.width(found.s);
        if (width === 0) continue;
        const face = found.d - side * other.standsOff(found.s);
        if (reach(face, face + side * width) > -ROOM) return false;
    }
    const x = here.x + (here.fx * RAIL.head) / 2;
    const y = here.y + (here.fy * RAIL.head) / 2;
    return laid.every(line => !near(line, x, y, RAIL.head + ROOM));
}

/** How far the strip from `c` to `d` reaches over a rail's head from its face. */
function reach(c: number, d: number): number {
    return Math.min(RAIL.head, Math.max(c, d)) - Math.max(0, Math.min(c, d));
}

/** The middle of a rail's head, and the box round it. */
type Line = { x: number[]; y: number[]; box: number[] };

function lineOf({ rows }: PlannedRail): Line {
    const x = rows.map(r => r.x + (r.fx * r.width) / 2);
    const y = rows.map(r => r.y + (r.fy * r.width) / 2);
    const box = [
        Math.min(...x),
        Math.min(...y),
        Math.max(...x),
        Math.max(...y),
    ];
    return { x, y, box };
}

/** Whether a point is within `by` of a line. */
function near({ x, y, box }: Line, px: number, py: number, by: number) {
    if (px < box[0]! - by || py < box[1]! - by) return false;
    if (px > box[2]! + by || py > box[3]! + by) return false;
    for (let i = 1; i < x.length; i++) {
        const [ax, ay] = [x[i - 1]!, y[i - 1]!];
        const [dx, dy] = [x[i]! - ax, y[i]! - ay];
        const long = dx * dx + dy * dy || 1;
        const u = ((px - ax) * dx + (py - ay) * dy) / long;
        const v = Math.min(1, Math.max(0, u));
        if (Math.hypot(ax + dx * v - px, ay + dy * v - py) <= by) return true;
    }
    return false;
}
