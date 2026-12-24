import type { TerrainSampler } from '../../shared/terrain.js';
import type { PathPoint, SegmentPath } from '../detail/segment-path.js';
import { EMBANKMENT_FROM, SHORT_RUN, VIADUCT_FROM } from './dims.js';

/** What track stands on. */
export type Footing = 'ground' | 'embankment' | 'viaduct';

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

function kindOf(above: number): Footing {
    // Half a centimetre is what heights are rounded by.
    if (above >= VIADUCT_FROM - 0.005) return 'viaduct';
    return above >= EMBANKMENT_FROM ? 'embankment' : 'ground';
}

/** What a track along `path` stands on, from end to end. */
export function footingRuns(
    path: SegmentPath,
    ground: TerrainSampler | null
): FootingRun[] {
    const above = (p: PathPoint) => p.z - groundAt(ground, p.x, p.y);
    const kindAt = (s: number) => kindOf(above(path.at(s)));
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

/** Gives short stretches the kind on both sides of them, unless it is ground. */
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
            before.kind !== 'ground';
        if (short || before?.kind === run.kind) before!.to = run.to;
        else kept.push({ ...run });
    });
    return kept;
}
