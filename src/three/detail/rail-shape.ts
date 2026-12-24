import { FROG, RAIL } from './dims.js';
import type { PathPoint } from './segment-path.js';
import type { RailRow } from './track-mesh.js';

/*
 * What turnouts and junctions both shape their rails with.
 */

export const LEFT = 1;
export const RIGHT = -1;
export type Hand = typeof LEFT | typeof RIGHT;

/** The spacing of the points the running faces are worked out from (m). */
export const STEP = 0.2;
/** The least space between neighbouring sleepers' ends (m). */
export const SLEEPER_GAP = 0.12;
/** Rows are at most this far apart where a rail's shape changes (m). */
const ROW_STEP = 0.4;

/** The first station in `from`…`to` where `value` falls to `level`. */
export function falls(
    value: (s: number) => number | null,
    level: number,
    from: number,
    to: number
): number | null {
    let low = from;
    for (let s = from; ; s = Math.min(to, s + STEP)) {
        const v = value(s);
        if (v === null) return null;
        if (v <= level) {
            let high = s;
            for (let k = 0; k < 24 && high - low > 1e-6; k++) {
                const middle = (low + high) / 2;
                const m = value(middle);
                if (m !== null && m <= level) high = middle;
                else low = middle;
            }
            return high;
        }
        if (s >= to) return null;
        low = s;
    }
}

/** Stations from `from` to `to`, evenly spread and at most `ROW_STEP` apart. */
export function stations(from: number, to: number, step = ROW_STEP): number[] {
    const count = Math.max(1, Math.ceil((to - from) / step));
    return Array.from(
        { length: count + 1 },
        (_, i) => from + ((to - from) * i) / count
    );
}

/** A section with its running face `shift` metres left of `p`. */
export function row(
    p: PathPoint,
    field: Hand,
    shift = 0,
    width: number = RAIL.head,
    drop = 0
): RailRow {
    return {
        x: p.x - p.hy * shift,
        y: p.y + p.hx * shift,
        z: p.z,
        fx: -p.hy * field,
        fy: p.hx * field,
        width,
        drop,
    };
}

/** A tip-loaded blade's bend: 1 at the tip, easing to 0 at the heel. */
export const bend = (u: number) => (2 - 3 * u + u ** 3) / 2;

/** The distance a wing or guard rail's end flares out at `s`. */
export function flare(
    s: number,
    end: number,
    spread = FROG.flareSpread
): number {
    const u = 1 - Math.abs(end - s) / FROG.flare;
    return u > 0 ? u * spread : 0;
}

/** The rows that matter: the rest lie within `stray` of straight lines between them (m). */
export function thin(rows: readonly RailRow[], stray: number): RailRow[] {
    const keep = new Set([0, rows.length - 1]);
    const split = (a: number, b: number) => {
        const [p, q] = [rows[a]!, rows[b]!];
        const [dx, dy] = [q.x - p.x, q.y - p.y];
        const square = dx * dx + dy * dy;
        let worst = stray;
        let at = -1;
        for (let i = a + 1; i < b; i++) {
            const r = rows[i]!;
            const u = ((r.x - p.x) * dx + (r.y - p.y) * dy) / square;
            const off = Math.max(
                ...(['x', 'y', 'z', 'width', 'drop'] as const).map(key =>
                    Math.abs(r[key] - p[key] - (q[key] - p[key]) * u)
                )
            );
            if (off > worst) {
                worst = off;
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
