import {
    type PathPoint,
    type SegmentPath,
    samplePath,
} from '../detail/segment-path.js';
import type { Footing } from './footing.js';
import {
    type BankSide,
    type DeckSide,
    type Edge,
    type TrenchSide,
    bankSide,
    deckSide,
    trenchSide,
} from './sides.js';
import type { Hand, Site } from './site.js';

/** A cross-section of what a track stands on or runs in, with its two sides. */
type Station<Side> = {
    p: PathPoint;
    /**
     * The heights in the middle: of the top, and of a girder's underside. Of a
     * tunnel, its floor's and its roof's; of a cutting, its floor's twice.
     */
    top: number;
    under: number;
    left: Side;
    right: Side;
};
export type DeckStation = Station<DeckSide>;
export type BankStation = Station<BankSide>;
export type TrenchStation = Station<TrenchSide>;

/** How far a deck's edge may stray from the curve (m), in full and plain. */
const STRAY = 0.02;
export const PLAIN_STRAY = 0.06;
/** How closely the sides are looked at: with something near, and without (m). */
const BUSY = 2;
const QUIET = 25;
/** A change of edge is found to this (m), and in a cutting or tunnel to that. */
const EDGE = 0.05;
export const SHARP = 0.005;
/** Between two stations a side may move out or in by this without a look (m). */
const JUMP = 0.25;

/** The deck's stations over `from`…`to` of segment `n`. */
export function deckStations(
    site: Site,
    n: number,
    from: number,
    to: number
): DeckStation[] {
    return stations(site, n, from, to, p => {
        const own = site.deck(n, p);
        const { top, under } = own;
        const side = (hand: Hand) => deckSide(site, n, p, hand, own);
        return { p, top, under, left: side(1), right: side(-1) };
    });
}

/** The embankment's stations over `from`…`to` of segment `n`. */
export function bankStations(
    site: Site,
    n: number,
    from: number,
    to: number
): BankStation[] {
    const depth = site.trackDepth(n);
    return stations(site, n, from, to, p => {
        const top = p.z - depth;
        const side = (hand: Hand) => bankSide(site, n, p, hand, top);
        return { p, top, under: top, left: side(1), right: side(-1) };
    });
}

/** The stations of the cutting or tunnel over `from`…`to` of segment `n`. */
export function trenchStations(
    site: Site,
    n: number,
    kind: Footing,
    from: number,
    to: number
): TrenchStation[] {
    const at = (p: PathPoint): TrenchStation => {
        const { floor, soffit } = site.cavity(n, p, kind);
        const side = (hand: Hand) => trenchSide(site, n, p, hand, kind);
        return {
            p,
            top: floor,
            under: soffit ?? floor,
            left: side(1),
            right: side(-1),
        };
    };
    const jumps = (a: TrenchSide, b: TrenchSide) =>
        a.edge !== 'open' &&
        (Math.abs(a.low - b.low) > JUMP || Math.abs(a.high - b.high) > JUMP);
    return stations(site, n, from, to, at, SHARP, (a, b) => {
        if (Math.abs(a.under - b.under) > 2 * JUMP) return true;
        return jumps(a.left, b.left) || jumps(a.right, b.right);
    });
}

function stations<S extends Station<{ edge: Edge; reach: number }>>(
    site: Site,
    n: number,
    from: number,
    to: number,
    at: (p: PathPoint) => S,
    edge = EDGE,
    jumps: (a: S, b: S) => boolean = () => false
): S[] {
    const path: SegmentPath = site.path(n);
    const busy = site.ground !== null || site.around(n).length > 0;
    const step = busy ? BUSY : QUIET;
    const found: S[] = [];
    const walk = (a: S, b: S) => {
        if (b.p.s - a.p.s > edge && (differ(a, b) || jumps(a, b))) {
            const middle = at(path.at((a.p.s + b.p.s) / 2));
            walk(a, middle);
            walk(middle, b);
        } else {
            found.push(b);
        }
    };
    let last: S | null = null;
    for (const p of samplePath(path, from, to, STRAY)) {
        const before: PathPoint | undefined = last?.p;
        if (before === undefined) {
            last = at(p);
            found.push(last);
            continue;
        }
        const steps = Math.max(1, Math.ceil((p.s - before.s) / step));
        for (let i = 1; i <= steps; i++) {
            const s = before.s + ((p.s - before.s) * i) / steps;
            const next = at(i === steps ? p : path.at(s));
            walk(last!, next);
            last = next;
        }
    }
    return found;
}

const differ = (
    a: Station<{ edge: Edge; reach: number }>,
    b: Station<{ edge: Edge; reach: number }>
) =>
    a.left.edge !== b.left.edge ||
    a.right.edge !== b.right.edge ||
    Math.abs(a.left.reach - b.left.reach) > JUMP ||
    Math.abs(a.right.reach - b.right.reach) > JUMP;

/** Leaves out the stations that the ones beside them say as much as. */
export function thinned<S extends DeckStation | BankStation | TrenchStation>(
    stations: readonly S[],
    stray = STRAY
): S[] {
    const kept: S[] = [];
    const values = stations.map(numbers);
    const walk = (from: number, to: number) => {
        let worst = stray;
        let at = -1;
        const a = values[from]!;
        const b = values[to]!;
        const span = b[0]! - a[0]! || 1;
        for (let i = from + 1; i < to; i++) {
            const c = values[i]!;
            const part = (c[0]! - a[0]!) / span;
            for (let k = 1; k < c.length; k++) {
                const off = Math.abs(c[k]! - a[k]! - (b[k]! - a[k]!) * part);
                if (off > worst) {
                    worst = off;
                    at = i;
                }
            }
        }
        if (at < 0) {
            kept.push(stations[to]!);
        } else {
            walk(from, at);
            walk(at, to);
        }
    };
    let from = 0;
    if (stations.length > 0) kept.push(stations[0]!);
    for (let i = 1; i < stations.length; i++) {
        const a = stations[i - 1]!;
        const b = stations[i]!;
        const last = i === stations.length - 1;
        if (a.left.edge !== b.left.edge || a.right.edge !== b.right.edge) {
            if (i - 1 > from) walk(from, i - 1);
            kept.push(b);
            from = i;
        } else if (last) {
            walk(from, i);
        }
    }
    return kept;
}

function numbers({
    p,
    left,
    right,
    ...middle
}: DeckStation | BankStation | TrenchStation) {
    const { s, x, y } = p;
    const all = [s, x, y, middle.top, middle.under];
    for (const side of [left, right]) {
        for (const value of Object.values(side)) {
            if (typeof value === 'number') all.push(value);
        }
    }
    return all;
}
