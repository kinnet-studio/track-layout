import type { PathPoint } from '../detail/segment-path.js';
import {
    ALONGSIDE,
    CLEAR_ABOVE,
    DECK,
    INTO_GROUND,
    PIER,
    ROOM,
    SAME_DECK,
    TRENCH,
} from './dims.js';
import { type Line, lineAt, linesOf, placeOn } from './lines.js';
import { deckSide } from './sides.js';
import type { Hand, Site } from './site.js';
import {
    StructureMesh,
    type Vec3,
    addTaper,
    undersideOf,
} from './structure-mesh.js';

/** A point of a segment whose deck a pier carries. */
type Carried = { segment: number; s: number };

/** A column: its middle, across the bridge from the pier's, and its foot. */
type Column = { at: number; across: number; along: number; foot: number };

/** What stands under a viaduct at one place. */
export type Pier = {
    /** The middle, and the unit vector along the bridge. */
    x: number;
    y: number;
    hx: number;
    hy: number;
    /** The top, a little into the girder. */
    top: number;
    columns: Column[];
    /** A single column widens to this over so much height. */
    head: { across: number; height: number } | null;
    /** The beam on more columns. */
    beam: { from: number; to: number; bottom: number } | null;
    carries: Carried[];
};

/** How far the top goes into the girder (m). */
const INTO_GIRDER = 0.03;
/** From an open end of a viaduct to the last pier (m). */
const FROM_END = 1.5;
/** An end with a pier this near needs none of its own (m). */
const NEAR_END = 8;
/** How far a track's own deck reaches, and a gap beside it (m). */
const DECK_ROOM = DECK.half + 0.3;
/** The same where the two decks share the space beside each other (m). */
const SHARED_ROOM = 1.9;
/** From a sunken track to a column beside its cutting (m). */
const BESIDE_TRENCH = TRENCH.half + TRENCH.wall + 0.05;
/** From a train's middle to its side, with room to spare (m). */
const TRAIN = 1.7;
/** The least height a head widens over, and the most of a column's (m). */
const HEAD = { least: 0.5, share: 0.4 };

/** The bridge's cross-section at a point of a track. */
type Section = {
    p: PathPoint;
    /** The unit vectors along the line and to its left. */
    hx: number;
    hy: number;
    ux: number;
    uy: number;
    /** From the point to the girder's edges, to the left and the right. */
    left: number;
    right: number;
    /** The highest underside and the lowest top. */
    under: number;
    top: number;
    carries: Carried[];
};

/** The whole bridge across at `s` of segment `n`, with the line going `way`. */
function sectionAt(site: Site, n: number, s: number, way: Hand): Section {
    const p = site.path(n).at(s);
    const [hx, hy] = [p.hx * way, p.hy * way];
    const [ux, uy] = [-hy, hx];
    const own = site.deck(n, p);
    const section: Section = {
        p,
        hx,
        hy,
        ux,
        uy,
        left: 0,
        right: 0,
        under: own.under,
        top: own.top,
        carries: [{ segment: n, s }],
    };
    const seen = new Set([n]);
    const edge = (dir: Hand): number => {
        let q = p;
        let segment = n;
        let deck = own;
        let hand = (dir * way) as Hand;
        for (;;) {
            const out = ((q.x - p.x) * ux + (q.y - p.y) * uy) * dir;
            const side = deckSide(site, segment, q, hand, deck);
            const { next } = side;
            if (next === undefined) return out + undersideOf(side);
            if (seen.has(next.segment)) return out + side.reach;
            const r = site.path(next.segment).at(next.s);
            if (Math.abs(hx * r.hy - hy * r.hx) > ALONGSIDE)
                return out + side.reach;
            seen.add(next.segment);
            segment = next.segment;
            q = r;
            deck = site.deck(segment, q);
            hand = (dir * (q.hx * hx + q.hy * hy < 0 ? -1 : 1)) as Hand;
            section.under = Math.max(section.under, deck.under);
            section.top = Math.min(section.top, deck.top);
            section.carries.push(next);
        }
    };
    section.left = edge(1);
    section.right = edge(-1);
    return section;
}

/** Keeps columns and beams off the tracks around a place. */
class Clearance {
    private readonly _others: number[];

    constructor(
        private readonly _site: Site,
        private readonly _section: Section
    ) {
        const { p, carries } = _section;
        const around = _site.within({ min: p, max: p }, PIER.portal + 6);
        for (const { segment } of carries) around.delete(segment);
        this._others = [...around];
    }

    get free(): boolean {
        return this._others.length === 0;
    }

    /**
     * Whether a column can stand at `at` across the bridge. In a `portal` it
     * stands beside the deck, where one as high is in its way too.
     */
    column(
        { at, across, along, foot }: Column,
        tight: boolean,
        portal: boolean
    ): boolean {
        const { p, under } = this._section;
        return this._each(at, across, along, (q, n) => {
            if (q.z + ROOM.above < foot || q.z - DECK.depth > under)
                return Infinity;
            const footing = this._site.footing(n, q.s);
            if (footing === 'cutting' || footing === 'tunnel')
                return BESIDE_TRENCH;
            if (footing !== 'viaduct') return tight ? PIER.tight : PIER.clear;
            const lower = p.z - q.z;
            if (lower >= CLEAR_ABOVE) return DECK_ROOM - (tight ? 0.2 : 0);
            if (lower > SAME_DECK) return SHARED_ROOM;
            return portal ? DECK_ROOM : Infinity;
        });
    }

    /** Whether a beam across the bridge leaves `room` over the tracks below. */
    beam(
        from: number,
        to: number,
        bottom: number,
        top: number,
        room = ROOM.above
    ): boolean {
        return this._each((from + to) / 2, to - from, PIER.along, ({ z }) =>
            z + room <= bottom || z - DECK.depth >= top ? Infinity : TRAIN
        );
    }

    /** The space over the tracks under a pier's head, up to the girder (m). */
    over(at: number, across: number): number {
        const { under } = this._section;
        let space = Infinity;
        this._each(at, across, PIER.along, q => {
            if (q.away < TRAIN && q.z < under - 1)
                space = Math.min(space, under - q.z - ROOM.above);
            return Infinity;
        });
        return space;
    }

    /** Whether a block across the bridge is as far from each track as `need` says. */
    private _each(
        at: number,
        across: number,
        along: number,
        need: (q: PathPoint & { away: number }, n: number) => number
    ): boolean {
        const { p, hx, hy, ux, uy } = this._section;
        const wide = Math.max(1, Math.ceil(across));
        const x = p.x + ux * at;
        const y = p.y + uy * at;
        for (const n of this._others) {
            const middle = this._site.nearest(n, x, y);
            if (middle.away > DECK_ROOM + (across + along) / 2) continue;
            for (let i = 0; i <= wide; i++) {
                for (const j of [-0.5, 0, 0.5]) {
                    const u = at + across * (i / wide - 0.5);
                    const v = along * j;
                    const q = this._site.nearest(
                        n,
                        p.x + ux * u + hx * v,
                        p.y + uy * u + hy * v
                    );
                    const room = need(q, n);
                    if (room < Infinity && q.away < room) return false;
                }
            }
        }
        return true;
    }
}

/** A column at `at`, as thick as its height asks for. */
function columnAt(
    site: Site,
    section: Section,
    at: number,
    width: number,
    top: number
): Column {
    const { p, hx, hy, ux, uy } = section;
    const ground = (u: number, v: number) =>
        site.groundAt(p.x + ux * u + hx * v, p.y + uy * u + hy * v);
    const { stouter, along, across } = PIER;
    const more = Math.min(
        stouter.most,
        stouter.each * Math.max(0, top - ground(at, 0))
    );
    const wide = Math.min(across.most, width) + more;
    const long = along + more;
    let foot = ground(at, 0);
    if (site.ground !== null) {
        for (const i of [-0.5, 0.5]) {
            for (const j of [-0.5, 0.5])
                foot = Math.min(foot, ground(at + wide * i, long * j));
        }
        foot -= INTO_GROUND;
    }
    return { at, across: wide, along: long, foot };
}

type Way = 'clear' | 'tight' | 'portal';

/** The pier for `section`, or null where it can't stand that `way`. */
function pierFor(site: Site, section: Section, way: Way): Pier | null {
    const { p, hx, hy, left, right, under, carries } = section;
    const top = Math.min(under + INTO_GIRDER, section.top - 0.3);
    const clearance = new Clearance(site, section);
    const middle = (left - right) / 2;
    const width = left + right;
    const pier = { x: p.x, y: p.y, hx, hy, top, carries };
    if (way === 'portal') return portalFor(site, section, clearance, pier);

    const tight = way === 'tight';
    const { across, carries: most, beam } = PIER;
    const count = Math.max(1, Math.ceil(width / most - 1e-6));
    const share = width / count;
    const wide = Math.max(across.least, across.share * share);
    const columns = Array.from({ length: count }, (_, i) =>
        columnAt(
            site,
            section,
            middle + share * (i + 0.5 - count / 2),
            wide,
            top
        )
    );
    if (!clearance.free) {
        if (!columns.every(column => clearance.column(column, tight, false)))
            return null;
    }
    if (count > 1) {
        const half = width / 2 - 0.3;
        const bottom = under - beam;
        const [from, to] = [middle - half, middle + half];
        if (!clearance.free && !clearance.beam(from, to, bottom, under))
            return null;
        return { ...pier, columns, head: null, beam: { from, to, bottom } };
    }
    const [column] = columns as [Column];
    const spread = Math.max(column.across, 0.86 * width);
    const over = clearance.free ? Infinity : clearance.over(middle, spread);
    if (over < HEAD.least && !tight) return null;
    const height = Math.min(
        PIER.head,
        HEAD.share * (top - column.foot),
        Math.max(0, over)
    );
    const head =
        spread - column.across < 0.1 || height < 0.1
            ? null
            : { across: spread, height };
    return { ...pier, columns, head, beam: null };
}

/** Two columns beside what is underneath, and a beam to carry the bridge. */
function portalFor(
    site: Site,
    section: Section,
    clearance: Clearance,
    pier: Pick<Pier, 'x' | 'y' | 'hx' | 'hy' | 'top' | 'carries'>
): Pier | null {
    const { left, right, under } = section;
    const middle = (left - right) / 2;
    const { portal, across, beam } = PIER;
    const beside = (dir: Hand): Column | null => {
        // Not so far in that the girder would tip over it.
        const nearest = Math.max(across.least, 0.25 * (left + right));
        for (let out = nearest; out <= portal; out += 0.25) {
            const at = middle + dir * out;
            const column = columnAt(site, section, at, across.least, pier.top);
            const outside = out > (left + right) / 2;
            if (clearance.column(column, false, outside)) return column;
        }
        return null;
    };
    const columns = [beside(-1), beside(1)];
    const [a, b] = columns;
    if (!a || !b) return null;
    const from = a.at - a.across / 2;
    const to = b.at + b.across / 2;
    const both = { ...pier, columns: [a, b], head: null };
    if (clearance.beam(from, to, under - beam, under))
        return { ...both, beam: { from, to, bottom: under - beam } };
    // Level with the girder, it takes no more of their room than that does.
    const top = section.top - 0.05;
    const bottom = Math.min(under, top - DECK.shallowest + 0.05);
    if (!clearance.beam(from, to, bottom, top, 1)) return null;
    return { ...both, top, beam: { from, to, bottom } };
}

/** Where along a line to try, nearest first: 0, 1, -1, 2, … */
const SHIFTS = [0];
for (let d = 1; d <= PIER.shift; d++) SHIFTS.push(d, -d);

/**
 * The piers of the bridges that `segments` are on, which must be all of those
 * bridges' segments. As it takes some time, it yields null now and then, and
 * each pier once it is planned.
 */
export function* planningPiers(
    site: Site,
    segments: Iterable<number>
): Generator<Pier | null, void> {
    const carried = new Map<number, number[]>();
    yield null;
    for (const line of linesOf(site, segments)) {
        yield null;
        const stands: number[] = [];
        for (const { segment } of line.parts) {
            for (const s of carried.get(segment) ?? []) {
                const along = placeOn(line, segment, s);
                if (along !== null) stands.push(along);
            }
        }
        for (const [along, from, to] of wanted(line, stands)) {
            const pier = place(site, line, along, from, to);
            yield pier;
            if (pier === null) continue;
            for (const { segment, s } of pier.carries) {
                const at = carried.get(segment);
                if (at === undefined) carried.set(segment, [s]);
                else at.push(s);
            }
        }
    }
}

/** Where `line` still needs piers, and how far along it each may stand. */
function wanted(
    { length, start, end }: Line,
    stands: number[]
): [along: number, from: number, to: number][] {
    const found: [number, number, number][] = [];
    const known = [...stands].sort((a, b) => a - b);
    const between = (a: number, b: number) => {
        const spans = Math.round((b - a) / PIER.span);
        for (let k = 1; k < spans; k++) {
            found.push([
                a + ((b - a) * k) / spans,
                a + PIER.apart,
                b - PIER.apart,
            ]);
        }
    };
    if (start === 'loop') {
        // Around from the first that stands, or from one that is put there.
        const first = known[0] ?? 0;
        if (known.length === 0) found.push([0, -PIER.shift, PIER.shift]);
        const stops = [first, ...known.slice(1), first + length];
        for (let i = 0; i + 1 < stops.length; i++)
            between(stops[i]!, stops[i + 1]!);
        return found;
    }
    const near = (at: number) => known.some(s => Math.abs(s - at) < NEAR_END);
    if (length < NEAR_END) {
        if (start === 'open' && end === 'open' && known.length === 0)
            found.push([length / 2, 0, length]);
        return found;
    }
    const first = start === 'open' ? FROM_END : 0;
    const last = end === 'open' ? length - FROM_END : length;
    if (start === 'open' && !near(first))
        found.push([first, first, first + PIER.shift]);
    if (end === 'open' && !near(last))
        found.push([last, last - PIER.shift, last]);
    const stops = [first, ...known.filter(s => s > first && s < last), last];
    for (let i = 0; i + 1 < stops.length; i++)
        between(stops[i]!, stops[i + 1]!);
    return found;
}

/** The pier nearest to `along` on `line`, no further than `from` and `to`. */
function place(
    site: Site,
    line: Line,
    along: number,
    from: number,
    to: number
): Pier | null {
    const sections = new Map<number, Section>();
    for (const way of ['clear', 'tight', 'portal'] as const) {
        for (const shift of SHIFTS) {
            const at = along + shift;
            if (at < from - 1e-6 || at > to + 1e-6) continue;
            let section = sections.get(shift);
            if (section === undefined) {
                const { length, start } = line;
                const { part, s } = lineAt(
                    line,
                    start === 'loop' ? (at + length) % length : at
                );
                const forward = part.reversed ? -1 : 1;
                section = sectionAt(site, part.segment, s, forward);
                sections.set(shift, section);
            }
            const pier = pierFor(site, section, way);
            if (pier !== null) return pier;
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Drawing

type Corner = [number, number];

/** A block's outline from above, with its corners cut off by `chamfer`. */
function outline(
    { x, y, hx, hy }: Pier,
    at: number,
    across: number,
    along: number,
    chamfer = 0
): Corner[] {
    const [a, b] = [across / 2, along / 2];
    const corners: Corner[] =
        chamfer === 0
            ? [
                  [a, b],
                  [-a, b],
                  [-a, -b],
                  [a, -b],
              ]
            : [
                  [a, b - chamfer],
                  [a - chamfer, b],
                  [-a + chamfer, b],
                  [-a, b - chamfer],
                  [-a, -b + chamfer],
                  [-a + chamfer, -b],
                  [a - chamfer, -b],
                  [a, -b + chamfer],
              ];
    return corners.map(([u, v]) => [
        x - hy * (at + u) + hx * v,
        y + hx * (at + u) + hy * v,
    ]);
}

/** Draw `pier`; `plain` leaves out what can't be seen from afar. */
export function addPier(mesh: StructureMesh, pier: Pier, plain = false): void {
    const { top, columns, head, beam } = pier;
    const chamfer = plain ? 0 : PIER.chamfer;
    for (const { at, across, along, foot } of columns) {
        const shaft = outline(pier, at, across, along, chamfer);
        const to = beam?.bottom ?? top - (head?.height ?? 0);
        if (to > foot) addTaper(mesh, shaft, foot, shaft, to, top, foot);
        if (head === null) continue;
        const wide = outline(pier, at, head.across, along, chamfer);
        addTaper(mesh, shaft, to, wide, top, top, foot);
    }
    if (beam === null) return;
    const { from, to, bottom } = beam;
    const block = outline(pier, (from + to) / 2, to - from, PIER.along + 0.3);
    addTaper(mesh, block, bottom, block, top, top, -Infinity);
    for (const [z, up] of [
        [bottom, -1],
        [top, 1],
    ] as const) {
        mesh.face(
            block.map(([x, y]): Vec3 => [x, y, z]),
            [0, 0, up],
            top
        );
    }
}
