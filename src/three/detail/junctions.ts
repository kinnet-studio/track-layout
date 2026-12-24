import type { TrackGraph } from '../../tracks/track.js';
import { Chain, type Span, branchesFrom, sideOf } from './chain.js';
import { sleeperLength } from './dims.js';
import { SLEEPER_GAP } from './rail-shape.js';
import type { LevelCrossing, TrackPaths } from './track-paths.js';
import { type JointSide, branchesAt } from './turnout.js';

/*
 * What has to be planned together: level crossings, and the turnouts and
 * other crossings close enough to share sleepers or rails with them.
 *
 * Each crossing and turnout has its windows, the parts of the segments where
 * its tracks are too close for sleepers of their own. Those whose windows
 * overlap, directly or through others, are one junction. That doesn't depend
 * on where the search starts.
 */

/** The furthest tracks are followed for them to part (m). */
export const PART_WITHIN = 60;
/** Steeper than this, a crossing has no wing, guard or check rails (rad). */
export const GUIDED = (35 * Math.PI) / 180;
/** How far past a frog its guiding rails reach, and past a square cut (m). */
const PAST_FROG = 2;
const PAST_CUT = 0.4;
/** The step tracks are followed in (m). */
const STRIDE = 0.5;
/** Windows closer than this overlap (m). */
const TOUCHING = 0.3;
/** The most crossings and turnouts planned at once. */
const MOST = 60;

/** One level crossing or one turnout. */
type Item = {
    key: string;
    crossing: LevelCrossing | null;
    turnout: { joint: number; side: JointSide } | null;
    windows: Map<number, Span[]>;
    fits: boolean;
};

export type Junction = {
    key: string;
    crossings: LevelCrossing[];
    /** The turnouts it takes over, by `turnoutKey`. */
    turnouts: Set<string>;
    /** What it draws of each segment, in order. */
    windows: Map<number, Span[]>;
    /** False where it can't be planned, and its tracks stay plain. */
    fits: boolean;
};

export const turnoutKey = (joint: number, side: JointSide) =>
    `${joint} ${side}`;

/** Finds junctions, and remembers them until told of a change. */
export class Junctions {
    private readonly _chains = new Map<number, Chain>();
    private readonly _items = new Map<string, Item>();
    private readonly _on = new Map<number, Item[]>();
    private readonly _junctions = new Map<string, Junction>();

    constructor(
        private readonly _graph: TrackGraph,
        private readonly _paths: TrackPaths
    ) {}

    /** The junctions with a part of segment `n`. */
    at(n: number): Set<Junction> {
        const found = new Set<Junction>();
        for (const item of this._itemsOn(n)) {
            const junction = this._junctionOf(item);
            if (junction.crossings.length > 0) found.add(junction);
        }
        return found;
    }

    chain(n: number): Chain {
        let chain = this._chains.get(n);
        if (chain === undefined) {
            chain = new Chain(this._graph, this._paths, n);
            this._chains.set(n, chain);
        }
        return chain;
    }

    /** Forget everything: some track has changed. */
    forget(): void {
        this._chains.clear();
        this._items.clear();
        this._on.clear();
        this._junctions.clear();
    }

    private _junctionOf(seed: Item): Junction {
        const known = this._junctions.get(seed.key);
        if (known !== undefined) return known;
        const items = new Map([[seed.key, seed]]);
        // A map's iteration takes in what is added on the way.
        for (const item of items.values()) {
            if (items.size > MOST) break;
            for (const [n, spans] of item.windows) {
                for (const other of this._itemsOn(n)) {
                    if (items.has(other.key)) continue;
                    if (touch(spans, other.windows.get(n)!))
                        items.set(other.key, other);
                }
            }
        }
        // In an order that doesn't depend on the seed, so its plan doesn't.
        const all = [...items.values()].sort((a, b) =>
            a.key < b.key ? -1 : 1
        );
        const windows = new Map<number, Span[]>();
        const segments = new Set(all.flatMap(i => [...i.windows.keys()]));
        for (const n of [...segments].sort((a, b) => a - b)) {
            for (const item of all) {
                for (const span of item.windows.get(n) ?? [])
                    cover(windows, n, span);
            }
        }
        const junction: Junction = {
            key: all.map(i => i.key).join(),
            crossings: all.flatMap(i => i.crossing ?? []),
            turnouts: new Set(
                all.flatMap(({ turnout: t }) =>
                    t === null ? [] : turnoutKey(t.joint, t.side)
                )
            ),
            windows,
            fits: all.length <= MOST && all.every(i => i.fits),
        };
        for (const key of items.keys()) this._junctions.set(key, junction);
        return junction;
    }

    /** The crossings and turnouts with a window on segment `n`. */
    private _itemsOn(n: number): Item[] {
        const known = this._on.get(n);
        if (known !== undefined) return known;
        const keys = new Set<string>();
        const found: Item[] = [];
        const consider = (item: Item) => {
            if (keys.has(item.key)) return;
            keys.add(item.key);
            if (item.windows.has(n)) found.push(item);
        };
        const segment =
            this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
        if (segment !== null) {
            this._crossingsOn(n).forEach(consider);
            // Every way out from both ends, as far as a window can reach.
            const nearest = new Map<string, number>();
            const queue = [segment.t0Joint, segment.t1Joint].map(joint => ({
                joint,
                from: n,
                walked: 0,
            }));
            for (const { joint, from, walked } of queue) {
                const side = sideOf(this._graph, joint, from);
                if (side === null) continue;
                const key = turnoutKey(joint, side);
                if ((nearest.get(key) ?? Infinity) <= walked) continue;
                nearest.set(key, walked);
                const near = branchesAt(this._graph, joint, side);
                if (near.length > 1) consider(this._turnout(joint, side));
                const far = side === 'tangent' ? 'reverseTangent' : 'tangent';
                for (const next of branchesAt(this._graph, joint, far)) {
                    this._crossingsOn(next.segment).forEach(consider);
                    const length = this._paths.path(next.segment)!.length;
                    if (walked + length < PART_WITHIN) {
                        queue.push({
                            joint: next.far,
                            from: next.segment,
                            walked: walked + length,
                        });
                    }
                }
            }
        }
        this._on.set(n, found);
        return found;
    }

    private _crossingsOn(n: number): Item[] {
        return this._paths.crossings(n).map(crossing => {
            const { a, b, sa } = crossing;
            const key = `${a} x ${b} ${sa.toFixed(2)}`;
            let item = this._items.get(key);
            if (item === undefined) {
                item = this._crossingItem(key, crossing);
                this._items.set(key, item);
            }
            return item;
        });
    }

    private _crossingItem(key: string, crossing: LevelCrossing): Item {
        const { a, b, sa, sb } = crossing;
        const [first, second] = [this.chain(a), this.chain(b)];
        const [p, q] = [first.at(sa), second.at(sb)];
        const cos = p.hx * q.hx + p.hy * q.hy;
        const along = cos < 0 ? -1 : 1;
        const steep = Math.acos(Math.min(1, Math.abs(cos))) > GUIDED;
        const windows = new Map<number, Span[]>();
        const past = steep ? PAST_CUT : PAST_FROG;
        const fits = ([1, -1] as const)
            .map(way =>
                this._part(
                    windows,
                    { chain: first, s: sa, way },
                    { chain: second, s: sb, way: (way * along) as 1 | -1 },
                    past
                )
            )
            .every(Boolean);
        return { key, crossing, turnout: null, windows, fits };
    }

    private _turnout(joint: number, side: JointSide): Item {
        const key = turnoutKey(joint, side);
        const known = this._items.get(key);
        if (known !== undefined) return known;
        const windows = new Map<number, Span[]>();
        const leaving = branchesFrom(this._graph, this._paths, joint, side).map(
            ({ segment, path, reversed }): Walk => {
                const chain = this.chain(segment);
                return reversed
                    ? { chain, s: path.length, way: -1 }
                    : { chain, s: 0, way: 1 };
            }
        );
        let fits = true;
        for (let i = 0; i < leaving.length; i++) {
            for (let j = i + 1; j < leaving.length; j++) {
                const [p, q] = [leaving[i]!, leaving[j]!];
                fits = this._part(windows, p, q, PAST_FROG) && fits;
            }
        }
        const item: Item = {
            key,
            crossing: null,
            turnout: { joint, side },
            windows,
            fits,
        };
        this._items.set(key, item);
        return item;
    }

    /**
     * Follow two tracks from where they meet until each has room for sleepers
     * of its own, and is `past` its frog, and add what was walked to
     * `windows`. False if they don't part in time, or can't share a frog.
     */
    private _part(
        windows: Map<number, Span[]>,
        p: Walk,
        q: Walk,
        past: number
    ): boolean {
        const curves = this._graph.trackCurveManager;
        const one = curves.getTrackSegmentWithJoints(p.chain.segment)!;
        const two = curves.getTrackSegmentWithJoints(q.chain.segment)!;
        const apart = sleeperLength(one.gauge) + SLEEPER_GAP;
        const [endP, endQ] = [p, q].map(({ chain, s, way }) => {
            const { from, to } = chain.reach(PART_WITHIN);
            return Math.min(PART_WITHIN, way > 0 ? to - s : s - from);
        }) as [number, number];
        let frog = Infinity;
        let k = 0;
        let parted = false;
        while (!parted && k < Math.max(endP, endQ)) {
            k += STRIDE;
            const a = p.chain.at(p.s + p.way * Math.min(k, endP));
            const b = q.chain.at(q.s + q.way * Math.min(k, endQ));
            const between = Math.hypot(a.x - b.x, a.y - b.y);
            if (between >= one.gauge) frog = Math.min(frog, k);
            parted = between >= apart && k >= frog + past;
        }
        for (const [walk, end] of [
            [p, endP],
            [q, endQ],
        ] as const) {
            const to = walk.s + walk.way * Math.min(k, end);
            const parts = walk.chain.under(
                Math.min(walk.s, to),
                Math.max(walk.s, to)
            );
            for (const [n, span] of parts) cover(windows, n, span);
        }
        // Track that simply ends needs no parting from.
        const ends = Math.min(endP, endQ) < PART_WITHIN;
        return (
            (parted || ends) &&
            Math.abs(one.gauge - two.gauge) < 1e-6 &&
            [...windows.keys()].every(n => {
                const segment = curves.getTrackSegmentWithJoints(n)!;
                return (
                    segment.trackStyle !== 'slab' &&
                    Math.abs(segment.gauge - one.gauge) < 1e-6
                );
            })
        );
    }
}

/** A place on a chain, and the way to follow it. */
type Walk = { chain: Chain; s: number; way: 1 | -1 };

/** Add `span` to segment `n`'s, which stay in order and apart. */
export function cover(
    windows: Map<number, Span[]>,
    n: number,
    span: Span
): void {
    const joined = { ...span };
    const apart = (windows.get(n) ?? []).filter(other => {
        if (!touch([other], [joined])) return true;
        joined.from = Math.min(joined.from, other.from);
        joined.to = Math.max(joined.to, other.to);
        return false;
    });
    windows.set(
        n,
        [...apart, joined].sort((a, b) => a.from - b.from)
    );
}

function touch(a: readonly Span[], b: readonly Span[]): boolean {
    return a.some(p =>
        b.some(q => p.from < q.to + TOUCHING && q.from < p.to + TOUCHING)
    );
}
