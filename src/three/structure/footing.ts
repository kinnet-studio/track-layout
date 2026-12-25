import type { TerrainSampler } from '../../shared/terrain.js';
import type { PathPoint, SegmentPath } from '../detail/segment-path.js';
import {
    CUTTING_FROM,
    EMBANKMENT_FROM,
    SHORT_RUN,
    TRENCH,
    TUNNEL,
    VIADUCT_FROM,
} from './dims.js';

/** What track stands on or, below the ground, runs in. */
export type Footing =
    'tunnel' | 'cutting' | 'ground' | 'embankment' | 'viaduct';

/** A stretch of a segment on one kind of footing, by distance from its t = 0. */
export type FootingRun = { kind: Footing; from: number; to: number };

/** How far apart the ground is looked at along a track (m). */
const LOOK = 2;

/** The ground's height at a point in scene coordinates; 0 without terrain. */
export function groundAt(
    ground: TerrainSampler | null,
    x: number,
    y: number
): number {
    return ground === null ? 0 : ground.getHeight(x, -y);
}

/** Half a centimetre is what heights are rounded by. */
const ROUNDED = 0.005;

/** Whether track `above` the ground is far enough below it for a cutting. */
export const isSunken = (above: number) => above <= ROUNDED - CUTTING_FROM;

/**
 * What a track along `path` stands on or runs in, from end to end. A tunnel
 * fits from the depth `roofFrom` on.
 */
export function footingRuns(
    path: SegmentPath,
    ground: TerrainSampler | null,
    roofFrom = TUNNEL.clear + TUNNEL.roof
): FootingRun[] {
    /** How far `p` is above the ground `out` to its left. */
    const above = (p: PathPoint, out = 0) =>
        p.z - groundAt(ground, p.x - p.hy * out, p.y + p.hx * out);
    const kindAt = (s: number): Footing => {
        const p = path.at(s);
        const height = above(p);
        if (height >= VIADUCT_FROM - ROUNDED) return 'viaduct';
        if (height >= EMBANKMENT_FROM) return 'embankment';
        if (!isSunken(height)) return 'ground';
        // On a slope the ground has to cover it from wall to wall.
        const wall = ground === null ? 0 : TRENCH.half + TRENCH.wall;
        const covered =
            [0, wall, -wall].every(
                out => above(p, out) <= ROUNDED - roofFrom
            ) ||
            // Not at a cliff: there it would be open up to the top of that.
            height <= -roofFrom - TRENCH.cliff * wall;
        return covered ? 'tunnel' : 'cutting';
    };
    // Over flat ground the height only rises or only falls.
    const steps =
        ground === null ? 1 : Math.max(1, Math.ceil(path.length / LOOK));
    const runs: FootingRun[] = [{ kind: kindAt(0), from: 0, to: 0 }];
    const goOn = (kind: Footing, from: number) => {
        const last = runs[runs.length - 1]!;
        if (last.kind === kind) return;
        last.to = from;
        runs.push({ kind, from, to: from });
    };
    const walk = (a: number, ka: Footing, b: number, kb: Footing) => {
        if (ka === kb) return;
        if (b - a < 0.005) {
            goOn(kb, b);
            return;
        }
        const middle = (a + b) / 2;
        const km = kindAt(middle);
        walk(a, ka, middle, km);
        walk(middle, km, b, kb);
    };
    let last = runs[0]!.kind;
    for (let i = 1; i <= steps; i++) {
        const to = (path.length * i) / steps;
        const kind = kindAt(to);
        walk((path.length * (i - 1)) / steps, last, to, kind);
        last = kind;
    }
    runs[runs.length - 1]!.to = path.length;
    return smooth(runs);
}

/**
 * Gives short stretches the kind on both sides of them, unless that is ground,
 * or a tunnel: where there is too little over it, it has to come up for air.
 */
function smooth(runs: FootingRun[]): FootingRun[] {
    const kept: FootingRun[] = [];
    runs.forEach((run, i) => {
        const before = kept[kept.length - 1];
        const next = runs[i + 1];
        const short =
            before !== undefined &&
            next !== undefined &&
            run.to - run.from < SHORT_RUN &&
            before.kind === next.kind &&
            before.kind !== 'ground' &&
            before.kind !== 'tunnel';
        if (short || before?.kind === run.kind) before!.to = run.to;
        else kept.push({ ...run });
    });
    return kept;
}

/** `runs`, those that come after another of the same kind as one with it. */
export function joined(runs: readonly FootingRun[]): FootingRun[] {
    const found: FootingRun[] = [];
    for (const run of runs) {
        const last = found[found.length - 1];
        if (last?.kind === run.kind) last.to = run.to;
        else found.push({ ...run });
    }
    return found;
}
