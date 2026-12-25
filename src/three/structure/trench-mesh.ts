import type { PathPoint } from '../detail/segment-path.js';
import { INTO_GROUND, TRENCH, TUNNEL } from './dims.js';
import type { TrenchSide } from './sides.js';
import type { Cavity, Hand, Site } from './site.js';
import { SHARP, type TrenchStation } from './stations.js';
import {
    type Outline,
    type Point,
    SIDES,
    type StructureMesh,
    type Vec3,
    beside,
    loft,
} from './structure-mesh.js';

/** How a cutting or a tunnel ends. */
export type TrenchEnd = {
    /**
     * It goes `on`, or is `closed` past the end of its track. A cutting starts
     * with a `step` down from the ground. A tunnel has its `mouth` in a
     * cutting, or in a `cliff`.
     */
    kind: 'on' | 'closed' | 'step' | 'mouth' | 'cliff';
    /** The space it goes on in, if that is another track's. */
    beyond?: Cavity;
};

/** A stretch of a cutting or tunnel, ready to be drawn. */
export type Trench = {
    kind: 'cutting' | 'tunnel';
    segment: number;
    stations: readonly TrenchStation[];
    start: TrenchEnd;
    end: TrenchEnd;
};

/** The outline's points where the wall ends under an opening, and at its top. */
const [LOW, HIGH, TOP] = [2, 3, 4];
/** Two sides that are this much apart at one place don't go on as each other. */
const APART = 0.3;

/** An outline as far as `reach`, and open to what is beyond. */
function shared(outline: Outline, reach: number): Outline {
    const { points } = outline;
    const [floor, top] = [points[1]!, points[TOP]!];
    const cut = points.map(([out], k): Point => {
        if (out === 0) return points[k]!;
        return [reach, k <= LOW ? floor[1] : top[1]];
    });
    return { ...outline, edge: 'joined', reach, points: cut };
}

/** The floors, walls and roof over the stretch, seen from inside. */
export function addTrench(
    mesh: StructureMesh,
    site: Site,
    trench: Trench
): void {
    const { kind } = trench;
    const stations = extended(trench);
    if (stations.length < 2) return;
    const tunnel = kind === 'tunnel';
    const { wall, kerb } = TRENCH;
    for (const [hand, name] of SIDES) {
        const outlines = stations.map((station): Outline => {
            const { p, top, under } = station;
            const side = station[name];
            const { edge, reach, floor, low, high } = side;
            const wide = reach + (edge === 'open' ? wall : 0);
            const into = edge === 'open' ? kerb + INTO_GROUND : 0;
            const points: Point[] = [
                [0, top],
                [reach, floor],
                [reach, low],
                [reach, high],
                [reach, side.top],
            ];
            if (tunnel) points.push([0, under]);
            else points.push([wide, side.top], [wide, side.top - into]);
            return { p, edge, reach, points };
        });
        /**
         * Where a side begins or ends: with wall all the way up, or without
         * where another track's space goes on there.
         */
        const parted = (a: Outline, b: Outline) => {
            const jumps =
                b.p.s - a.p.s <= 2 * SHARP &&
                Math.abs(a.reach - b.reach) > APART;
            const ends =
                a.edge !== b.edge && (a.edge === 'open' || b.edge === 'open');
            if (!jumps && !ends) return null;
            if (jumps) {
                const { p } = a.reach > b.reach ? a : b;
                const out = (a.reach + b.reach) / 2;
                const [x, y] = beside(p, hand, out, 0);
                if (
                    site.besideSunken(trench.segment, x, y, p.z) < TRENCH.half
                ) {
                    const reach = Math.min(a.reach, b.reach);
                    return [shared(a, reach), shared(b, reach)] as const;
                }
            }
            const whole = (o: Outline): Outline => {
                const top = tunnel
                    ? o.points[TOP]![1]
                    : Math.max(
                          a.edge === 'open' ? a.points[TOP]![1] : -Infinity,
                          b.edge === 'open' ? b.points[TOP]![1] : -Infinity,
                          heightAt(site, o.p, hand, o.reach)
                      );
                const points = o.points.map((point, k): Point => {
                    if (k === LOW || k === HIGH) return [o.reach, top];
                    if (tunnel || k < TOP || o.edge === 'open') return point;
                    return [o.reach, top];
                });
                return { ...o, points };
            };
            return [whole(a), whole(b)] as const;
        };
        loft(mesh, outlines, hand, {
            hidden: strip => strip === LOW,
            crest: (_, points) => points[TOP]![1],
            foot: points => points[1]![1],
            last: tunnel ? TUNNEL.dark : 1,
            parted,
        });
        if (!tunnel) continue;
        // The wall is cut through at the height of the roof.
        const tops = outlines.map((outline): Outline => {
            const { edge, reach, points } = outline;
            const z = points[TOP]![1];
            const wide = reach + (edge === 'open' ? wall : 0);
            return {
                ...outline,
                points: [
                    [reach, z],
                    [wide, z],
                ],
            };
        });
        loft(mesh, tops, hand, {
            crest: (_, points) => points[0]![1],
            last: TUNNEL.cut,
            parted: () => null,
        });
    }
    addEnd(mesh, site, trench, stations[0]!, trench.start, -1);
    addEnd(mesh, site, trench, stations[stations.length - 1]!, trench.end, 1);
}

/** Where there is no ground over the stretch: triangles on the board. */
export function openingOf(trench: Trench): number[] {
    if (trench.kind === 'tunnel') return [];
    const stations = extended(trench);
    const under = TRENCH.wall / 2;
    const first = stations[0]!;
    const last = stations[stations.length - 1]!;
    // To under the headwall over a portal, or a kerb.
    if (goesUnder(trench.start)) stations.unshift(moved(first, -under));
    if (goesUnder(trench.end)) stations.push(moved(last, under));
    const edges = stations.map(({ p, left, right }) =>
        ([1, -1] as const).map(hand => {
            const { edge, reach } = hand === 1 ? left : right;
            const out = reach + (edge === 'open' ? under : 0);
            const [x, y] = beside(p, hand, out, 0);
            return [x, -y] as const;
        })
    );
    const triangles: number[] = [];
    for (let i = 0; i + 1 < edges.length; i++) {
        const [a, b] = edges[i]!;
        const [c, d] = edges[i + 1]!;
        triangles.push(...a!, ...b!, ...d!, ...a!, ...d!, ...c!);
    }
    return triangles;
}

const goesUnder = ({ kind, beyond }: TrenchEnd) =>
    kind === 'closed' || (kind === 'on' && beyond?.soffit != null);

/** The stretch's stations, and one past a track's end where there is room. */
function extended({ stations, start, end }: Trench): TrenchStation[] {
    const all = [...stations];
    const free = ({ left, right }: TrenchStation) =>
        left.edge === 'open' && right.edge === 'open';
    const [first, last] = [all[0], all[all.length - 1]];
    if (first === undefined || last === undefined) return all;
    if (end.kind === 'closed' && free(last))
        all.push(moved(last, TRENCH.pastEnd));
    if (start.kind === 'closed' && free(first))
        all.unshift(moved(first, -TRENCH.pastEnd));
    return all;
}

/** A station `by` metres on along its track. */
function moved(station: TrenchStation, by: number): TrenchStation {
    const { p, top, under, left, right } = station;
    const up = p.slope * by;
    const side = (of: TrenchSide): TrenchSide => ({
        ...of,
        floor: of.floor + up,
        low: of.low + up,
        high: of.high + up,
        top: of.top + up,
    });
    return {
        p: {
            ...p,
            s: p.s + by,
            x: p.x + p.hx * by,
            y: p.y + p.hy * by,
            z: p.z + up,
        },
        top: top + up,
        under: under + up,
        left: side(left),
        right: side(right),
    };
}

/** How high a wall `out` from `p` goes, with its kerb. */
function heightAt(site: Site, p: PathPoint, hand: Hand, out: number): number {
    const [x, y] = beside(p, hand, out, 0);
    return site.groundAt(x, y) + TRENCH.kerb;
}

/** What closes one end of a stretch; `way` is on along the track, or back. */
function addEnd(
    mesh: StructureMesh,
    site: Site,
    trench: Trench,
    station: TrenchStation,
    { kind: how, beyond }: TrenchEnd,
    way: 1 | -1
): void {
    const { kind, segment } = trench;
    if (how === 'step') return addStep(mesh, site, segment, station, way);
    if (how !== 'on') return addWall(mesh, site, trench, station, how, way);
    if (beyond === undefined) return;
    // The other track's floor may be higher than this one's, and its roof lower.
    const light = kind === 'tunnel' ? TUNNEL.dark : 1;
    const { p, top, under } = station;
    const towards: Vec3 = [-p.hx * way, -p.hy * way, 0];
    for (const [hand, name] of SIDES) {
        const { reach, floor, top: roof } = station[name];
        const between = (low: Point, high: Point) => {
            if (high[1] - low[1] < 0.001) return;
            const corners: Point[] = [
                [0, low[0]],
                [reach, low[1]],
                [reach, high[1]],
                [0, high[0]],
            ];
            mesh.face(
                corners.map(at => beside(p, hand, ...at)),
                towards,
                high[1],
                floor,
                0,
                light
            );
        };
        between([top, floor], [beyond.floor, beyond.floor]);
        if (kind === 'tunnel' && beyond.soffit !== null)
            between([beyond.soffit, beyond.soffit], [under, roof]);
    }
}

/** The step down from the ground into a cutting, on both sides of the ballast. */
function addStep(
    mesh: StructureMesh,
    site: Site,
    segment: number,
    station: TrenchStation,
    way: 1 | -1
): void {
    const { p } = station;
    const { shoulder, slope } = site.ballast(segment);
    for (const [hand, name] of SIDES) {
        const { reach, floor } = station[name];
        if (reach <= shoulder) continue;
        const ground = (out: number) =>
            Math.max(p.z, heightAt(site, p, hand, out) - TRENCH.kerb);
        const foot = Math.min(reach, shoulder + slope);
        const down = slope === 0 ? 1 : (foot - shoulder) / slope;
        const corners: Point[] = [
            [foot, p.z + (floor - p.z) * down],
            [reach, reach > foot ? floor : p.z + (floor - p.z) * down],
            [reach, ground(reach)],
            [shoulder, ground(shoulder)],
            [shoulder, p.z],
        ];
        mesh.face(
            corners.map(at => beside(p, hand, ...at)),
            [-p.hx * way, -p.hy * way, 0],
            ground(reach),
            floor,
            0,
            1
        );
    }
}

/**
 * The headwall over a tunnel's mouth, or what closes a cutting or a tunnel
 * past the end of its track.
 */
function addWall(
    mesh: StructureMesh,
    site: Site,
    { kind, segment }: Trench,
    station: TrenchStation,
    how: 'closed' | 'mouth' | 'cliff',
    way: 1 | -1
): void {
    const { p, top, under } = station;
    const { wall } = TRENCH;
    const closed = how === 'closed';
    // A headwall stands on the tunnel, and what closes one beyond it.
    const into = (closed ? wall : -wall) * way;
    const facing = closed ? -way : way;
    const front: Vec3 = [p.hx * facing, p.hy * facing, 0];
    const back: Vec3 = [-front[0], -front[1], 0];
    const behind = { ...p, x: p.x + p.hx * into, y: p.y + p.hy * into };
    const buried = closed && kind === 'tunnel';
    const light = buried ? TUNNEL.dark : 1;
    for (const [hand, name] of SIDES) {
        const { edge, reach, floor, top: roof } = station[name];
        const open = edge === 'open';
        let wide = reach + (open ? wall : 0);
        if (closed && !open) {
            // The track beside it goes on, or ends here too.
            const [x, y] = beside(behind, hand, reach, 0);
            const away = site.besideSunken(segment, x, y, p.z);
            const over = TRENCH.half + wall - away;
            wide = Math.max(0, reach - Math.max(0, over));
        }
        const crest = (out: number) => {
            const soffit = out === 0 ? under : roof;
            if (buried) return soffit;
            const ground = Math.max(
                heightAt(site, p, hand, out),
                heightAt(site, behind, hand, out)
            );
            if (closed) return ground;
            const most = soffit + TUNNEL.headwall + TRENCH.kerb;
            return Math.max(soffit, Math.min(most, ground));
        };
        const [middle, end, outer] = [crest(0), crest(reach), crest(wide)];
        const low = (out: number) =>
            closed ? (out === 0 ? top : floor) : out === 0 ? under : roof;
        const face = (
            corners: readonly (readonly [PathPoint, number, number])[],
            towards: Vec3,
            shade: number
        ) =>
            mesh.face(
                corners.map(([q, out, z]) => beside(q, hand, out, z)),
                towards,
                Math.max(middle, outer),
                floor,
                0,
                shade
            );
        face(
            [
                [p, 0, low(0)],
                [p, reach, low(reach)],
                [p, reach, end],
                [p, 0, middle],
            ],
            front,
            light
        );
        face(
            [
                [p, 0, middle],
                [p, wide, outer],
                [behind, wide, outer],
                [behind, 0, middle],
            ],
            [0, 0, 1],
            buried ? TUNNEL.cut : 1
        );
        if (open && how === 'cliff') {
            face(
                [
                    [p, reach, floor],
                    [p, wide, floor],
                    [p, wide, outer],
                    [p, reach, end],
                ],
                front,
                1
            );
        }
        if (buried) continue;
        // What shows of it from behind, over the ground.
        const under0 = closed ? middle - TRENCH.kerb - INTO_GROUND : low(0);
        const under1 = closed ? outer - TRENCH.kerb - INTO_GROUND : low(reach);
        face(
            [
                [behind, 0, under0],
                [behind, wide, under1],
                [behind, wide, outer],
                [behind, 0, middle],
            ],
            back,
            1
        );
        if (!open) continue;
        face(
            [
                [p, wide, under1],
                [behind, wide, under1],
                [behind, wide, outer],
                [p, wide, outer],
            ],
            [-p.hy * hand, p.hx * hand, 0],
            1
        );
    }
}
