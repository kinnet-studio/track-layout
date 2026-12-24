import type { Span } from './chain.js';
import { SLEEPER_PITCH, SLEEPER_WIDTH, sleeperLength } from './dims.js';
import { type Track } from './junction-track.js';
import { cover } from './junctions.js';
import { SLEEPER_GAP } from './rail-shape.js';
import type { PathPoint } from './segment-path.js';
import type { PlannedSleeper } from './turnout.js';

/*
 * Sleepers under a junction. Tracks that run roughly the same way are laid
 * together: one long sleeper where their own would touch, and one each where
 * they are further apart. Tracks that cross them more steeply have sleepers
 * of their own, which stop short of the first ones'.
 */

/** Tracks within this angle of each other share sleepers: the cosine. */
const ALONGSIDE = Math.cos((30 * Math.PI) / 180);

type Point = { x: number; y: number };

export function* laySleepers(
    tracks: readonly Track[]
): Generator<
    void,
    { sleepers: PlannedSleeper[]; claims: Map<number, Span[]> }
> {
    const sleepers: PlannedSleeper[] = [];
    const claims = new Map<number, Span[]>();
    for (const group of alongside(tracks)) {
        const before = sleepers.slice();
        for (const [i, sleeper] of (yield* layAlong(group, claims)).entries()) {
            if (i % 20 === 0) yield;
            if (before.every(other => !crowds(sleeper, other)))
                sleepers.push(sleeper);
        }
    }
    return { sleepers, claims };
}

/** The tracks by direction, the group with the most track first. */
function alongside(tracks: readonly Track[]): Track[][] {
    const long = (t: Track) => t.span.to - t.span.from;
    const groups: { hx: number; hy: number; tracks: Track[] }[] = [];
    for (const track of [...tracks].sort((a, b) => long(b) - long(a))) {
        const { hx, hy } = middle(track);
        const near = groups.find(
            g => Math.abs(g.hx * hx + g.hy * hy) >= ALONGSIDE
        );
        if (near === undefined) groups.push({ hx, hy, tracks: [track] });
        else near.tracks.push(track);
    }
    return groups.map(g => g.tracks);
}

const middle = (track: Track) =>
    track.at((track.span.from + track.span.to) / 2);

function* layAlong(
    tracks: readonly Track[],
    claims: Map<number, Span[]>
): Generator<void, PlannedSleeper[]> {
    const length = sleeperLength(tracks[0]!.half * 2);
    // Stations are counted along the tracks' mean direction.
    const start = middle(tracks[0]!);
    let [hx, hy] = [0, 0];
    for (const track of tracks) {
        const p = middle(track);
        const way = p.hx * start.hx + p.hy * start.hy < 0 ? -1 : 1;
        hx += p.hx * way;
        hy += p.hy * way;
    }
    const size = Math.hypot(hx, hy);
    hx /= size;
    hy /= size;
    const along = (p: Point) => (p.x - start.x) * hx + (p.y - start.y) * hy;
    const rows = new Map<number, { p: PathPoint; left: number }[]>();
    for (const track of tracks) {
        yield;
        const { chain, span } = track;
        const [first, last] = [track.at(span.from), track.at(span.to)];
        const way = along(last) < along(first) ? -1 : 1;
        const [a, b] = [first, last]
            .map(p => along(p) / SLEEPER_PITCH)
            .sort((p, q) => p - q) as [number, number];
        const hits: number[] = [];
        let from = way > 0 ? span.from : span.to;
        for (let k = Math.ceil(a - 1e-6); k <= b + 1e-6; k++) {
            const s = station(k * SLEEPER_PITCH, from);
            from = s;
            hits.push(s);
            const p = track.at(s);
            if (way < 0) {
                p.hx = -p.hx;
                p.hy = -p.hy;
                p.slope = -p.slope;
            }
            const left = (p.x - start.x) * -hy + (p.y - start.y) * hx;
            rows.set(k, [...(rows.get(k) ?? []), { p, left }]);
        }
        if (hits.length === 0) continue;
        // All the way to a joint, or plain track might fit one more in.
        const half = SLEEPER_PITCH / 2;
        const parts = chain.under(
            track.ends(-1) ? span.from : Math.min(...hits) - half,
            track.ends(1) ? span.to : Math.max(...hits) + half
        );
        for (const [n, part] of parts) cover(claims, n, part);

        /** Where the track is `u` along, looking on from `s`. */
        function station(u: number, s: number): number {
            for (let i = 0; i < 6; i++) {
                const p = track.at(s);
                const off = u - along(p);
                s += off / (p.hx * hx + p.hy * hy);
                s = Math.min(span.to, Math.max(span.from, s));
                if (Math.abs(off) < 1e-4) break;
            }
            return s;
        }
    }
    return [...rows.values()].flatMap(row => {
        row.sort((a, b) => b.left - a.left);
        const groups: PathPoint[][] = [];
        row.forEach(({ p }, i) => {
            const last = row[i - 1]?.p;
            if (
                last !== undefined &&
                Math.hypot(p.x - last.x, p.y - last.y) < length + SLEEPER_GAP
            )
                groups[groups.length - 1]!.push(p);
            else groups.push([p]);
        });
        return groups.map(points => under(points, length));
    });
}

/** One sleeper under tracks at `points`, left to right. */
function under(points: readonly PathPoint[], length: number): PlannedSleeper {
    const mean = (read: (p: PathPoint) => number) =>
        points.reduce((sum, p) => sum + read(p), 0) / points.length;
    let [hx, hy] = [mean(p => p.hx), mean(p => p.hy)];
    const size = Math.hypot(hx, hy);
    hx /= size;
    hy /= size;
    const [x, y] = [mean(p => p.x), mean(p => p.y)];
    let [left, right] = [-Infinity, Infinity];
    for (const p of points) {
        const at = (p.x - x) * -hy + (p.y - y) * hx;
        const half = (length / 2) * (p.hx * hx + p.hy * hy);
        left = Math.max(left, at + half);
        right = Math.min(right, at - half);
    }
    return {
        from: { x: x - hy * left, y: y + hx * left },
        to: { x: x - hy * right, y: y + hx * right },
        z: mean(p => p.z),
        slope: mean(p => p.slope),
    };
}

/** Whether `a` comes too near the row of sleepers that `b` is in. */
function crowds(a: PlannedSleeper, b: PlannedSleeper): boolean {
    const p = box(a, SLEEPER_WIDTH / 2 + SLEEPER_GAP, SLEEPER_GAP);
    const q = box(b, SLEEPER_PITCH / 2, 0);
    return [p, q].every(({ hx, hy }) =>
        [
            [hx, hy],
            [-hy, hx],
        ].every(axis => {
            const [ax, ay] = axis as [number, number];
            const reach = (o: typeof p) =>
                Math.abs(o.hx * ax + o.hy * ay) * o.long +
                Math.abs(-o.hy * ax + o.hx * ay) * o.wide;
            const apart = Math.abs((p.x - q.x) * ax + (p.y - q.y) * ay);
            return apart < reach(p) + reach(q);
        })
    );
}

/** A sleeper as a box: its middle, direction, half length and half width. */
function box({ from, to }: PlannedSleeper, wide: number, more: number) {
    const long = Math.hypot(to.x - from.x, to.y - from.y);
    return {
        x: (from.x + to.x) / 2,
        y: (from.y + to.y) / 2,
        hx: (to.x - from.x) / long,
        hy: (to.y - from.y) / long,
        long: long / 2 + more,
        wide,
    };
}
