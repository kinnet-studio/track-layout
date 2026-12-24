import type { JunctionPlan } from '../src/three/detail/junction-plan.js';
import type { TrackPaths } from '../src/three/detail/track-paths.js';
import type { PlannedRail } from '../src/three/detail/turnout.js';

/*
 * An independent look at a junction's plan: rails as the areas they cover, and
 * wheels as points that pass along each track.
 */

type Quad = { rail: PlannedRail; corners: [number, number][] };
const CELL = 0.5;

/** Which rails cover a point, from above. */
export class Cover {
    private readonly _cells = new Map<string, Quad[]>();

    constructor(rails: readonly PlannedRail[]) {
        for (const rail of rails) {
            for (let i = 1; i < rail.rows.length; i++) {
                const [p, q] = [rail.rows[i - 1]!, rail.rows[i]!];
                const field = (r: typeof p): [number, number] => [
                    r.x + r.fx * r.width,
                    r.y + r.fy * r.width,
                ];
                const corners: [number, number][] = [
                    [p.x, p.y],
                    [q.x, q.y],
                    field(q),
                    field(p),
                ];
                const xs = corners.map(c => Math.floor(c[0] / CELL));
                const ys = corners.map(c => Math.floor(c[1] / CELL));
                for (let x = Math.min(...xs); x <= Math.max(...xs); x++) {
                    for (let y = Math.min(...ys); y <= Math.max(...ys); y++) {
                        const key = `${x} ${y}`;
                        const cell = this._cells.get(key) ?? [];
                        cell.push({ rail, corners });
                        this._cells.set(key, cell);
                    }
                }
            }
        }
    }

    at(x: number, y: number): PlannedRail[] {
        const key = `${Math.floor(x / CELL)} ${Math.floor(y / CELL)}`;
        const found = new Set<PlannedRail>();
        for (const { rail, corners } of this._cells.get(key) ?? []) {
            let left = 0;
            let right = 0;
            for (let i = 0; i < 4; i++) {
                const [ax, ay] = corners[i]!;
                const [bx, by] = corners[(i + 1) % 4]!;
                const turn = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
                if (turn > 1e-9) left++;
                if (turn < -1e-9) right++;
            }
            if (left === 0 || right === 0) found.add(rail);
        }
        return [...found];
    }
}

export type Spot = {
    segment: number;
    hand: 1 | -1;
    s: number;
    x: number;
    y: number;
    rails: PlannedRail[];
};

/** What covers the points `across` a running face (m; towards the field side). */
export function* along(
    plan: JunctionPlan,
    paths: TrackPaths,
    segment: number,
    gauge: number,
    across: readonly number[],
    step = 0.05
): Generator<Spot> {
    const cover = new Cover(plan.rails);
    const path = paths.path(segment)!;
    for (const { from, to } of plan.claims.get(segment)!.rails) {
        for (const hand of [1, -1] as const) {
            for (let s = from + 0.01; s < to; s += step) {
                const p = path.at(s);
                const rails = new Set<PlannedRail>();
                let [x, y] = [0, 0];
                for (const d of across) {
                    const off = hand * (gauge / 2 + d);
                    x = p.x - p.hy * off;
                    y = p.y + p.hx * off;
                    for (const r of cover.at(x, y)) rails.add(r);
                }
                yield { segment, hand, s, x, y, rails: [...rails] };
            }
        }
    }
}

/** The rails in the way of wheels on `segment`. */
export function blocked(
    plan: JunctionPlan,
    paths: TrackPaths,
    segment: number,
    gauge: number,
    ignore: (rail: PlannedRail) => boolean = () => false
): string[] {
    const found: string[] = [];
    const flange = [-0.003, -0.013, -0.028, -0.042];
    for (const spot of along(plan, paths, segment, gauge, flange)) {
        for (const rail of spot.rails) {
            if (ignore(rail)) continue;
            found.push(
                `${segment} ${spot.hand > 0 ? 'left' : 'right'} ${spot.s.toFixed(2)}: ${rail.kind} of ${rail.segment}`
            );
        }
    }
    return found;
}

/** The lengths of the breaks in the running faces of `segment`. */
export function breaks(
    plan: JunctionPlan,
    paths: TrackPaths,
    segment: number,
    gauge: number
): { hand: 1 | -1; s: number; length: number }[] {
    const found: { hand: 1 | -1; s: number; length: number }[] = [];
    let last: (typeof found)[number] | null = null;
    const step = 0.01;
    for (const spot of along(plan, paths, segment, gauge, [0.003], step)) {
        if (spot.rails.length > 0) {
            last = null;
        } else if (last !== null && last.hand === spot.hand) {
            last.length += step;
        } else {
            last = { hand: spot.hand, s: spot.s, length: step };
            found.push(last);
        }
    }
    return found;
}
