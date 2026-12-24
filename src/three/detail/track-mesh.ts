import { BufferGeometry, Float32BufferAttribute } from 'three';

import {
    COARSE,
    RAIL,
    SLAB_BLOCK,
    SLEEPER_TOP,
    SLEEPER_WIDTH,
    sleeperLength,
} from './dims.js';
import { thin } from './rail-shape.js';
import { type SegmentPath, samplePath } from './segment-path.js';

type Vec3 = [number, number, number];

/**
 * One cross-section of a rail. The rail is as wide as `width` lets it be: a
 * full head, or less where a neighbour's running face cuts it down.
 */
export type RailRow = {
    /** A point on the running face, at the ballast top's height. */
    x: number;
    y: number;
    z: number;
    /** The unit vector from the running face towards the field side. */
    fx: number;
    fy: number;
    /** The head's width (m), up to `RAIL.head`. */
    width: number;
    /** How far the top is planed down (m). */
    drop: number;
};

/** Which of a rail's ends to close. */
export type RailCaps = { start?: boolean; end?: boolean };

/** A cross-section's outline from the foot's edge over the top, as (across, up). */
function railOutline(width: number, drop: number): [number, number][] {
    const reach = ((RAIL.foot - RAIL.head) / 2) * (width / RAIL.head);
    const webHalf = Math.min(RAIL.web, width) / 2;
    const webLeft = width / 2 - webHalf;
    const webRight = width / 2 + webHalf;
    const under = RAIL.height - RAIL.headDepth;
    const top = RAIL.height - drop;
    return [
        [-reach, 0],
        [-reach, RAIL.footEdge],
        [webLeft, RAIL.footDepth],
        [webLeft, under],
        [0, under],
        [0, top],
        [width, top],
        [width, under],
        [webRight, under],
        [webRight, RAIL.footDepth],
        [width + reach, RAIL.footEdge],
        [width + reach, 0],
    ];
}

/** The same between the foot's edges and the head's: two sides and a top. */
function coarseOutline(width: number, drop: number): [number, number][] {
    const outline = railOutline(width, drop);
    return [0, 5, 6, 11].map(i => outline[i]!);
}

/** A way to draw a rail's cross-section. */
type Section = {
    outline: (width: number, drop: number) => [number, number][];
    edges: number;
    /** The outline's edge that is the running surface. */
    top: number;
    /** The edge that is planed to lie against a neighbour, if it shows. */
    planed: number | null;
    /** The four-sided parts it divides into. */
    caps: readonly (readonly [number, number, number, number])[];
};
const FINE_SECTION: Section = {
    outline: railOutline,
    edges: 11,
    top: 5,
    planed: 6,
    // The foot, its slope, the web and the head.
    caps: [
        [0, 1, 10, 11],
        [1, 2, 9, 10],
        [2, 3, 8, 9],
        [4, 5, 6, 7],
    ],
};
const COARSE_SECTION: Section = {
    outline: coarseOutline,
    edges: 3,
    top: 1,
    // Its side reaches down to the foot, and would be bright all the way.
    planed: null,
    caps: [[0, 1, 2, 3]],
};

/** Collects flat-shaded faces into one indexed geometry. */
export class DetailMesh {
    private readonly _positions: number[] = [];
    private readonly _normals: number[] = [];
    private readonly _running: number[] | null;
    private readonly _index: number[] = [];
    private readonly _coarse: boolean;

    /**
     * `running` adds the `aRunning` attribute the rail materials read.
     * `coarse` leaves out what is too small to see from afar (`COARSE`).
     */
    constructor(options: { running?: boolean; coarse?: boolean } = {}) {
        this._running = options.running === true ? [] : null;
        this._coarse = options.coarse === true;
    }

    get empty(): boolean {
        return this._index.length === 0;
    }

    /**
     * Loft a rail through `sections`. `running` gives its top the bright strip
     * wheels leave; `caps` closes an end that lies in the open.
     */
    rail(
        sections: readonly RailRow[],
        running: boolean,
        caps: RailCaps = {}
    ): void {
        if (sections.length < 2) return;
        const rows = this._coarse ? thin(sections, COARSE.stray) : sections;
        const section = this._coarse ? COARSE_SECTION : FINE_SECTION;
        const outlines = rows.map(r => section.outline(r.width, r.drop));
        const point = (row: number, i: number): Vec3 => {
            const r = rows[row]!;
            const [across, up] = outlines[row]![i]!;
            return [
                r.x + r.fx * across,
                r.y + r.fy * across,
                r.z + SLEEPER_TOP + up,
            ];
        };
        for (let edge = 0; edge < section.edges; edge++) {
            let before: { a: number; b: number; normal: Vec3 } | null = null;
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i]!;
                const p = outlines[i]![edge]!;
                const q = outlines[i]![edge + 1]!;
                const across = q[0] - p[0];
                const up = q[1] - p[1];
                const length = Math.hypot(across, up);
                // Over the top the outline runs towards the field side, so
                // outward is a quarter turn to its left.
                const normal: Vec3 =
                    length > 1e-9
                        ? [
                              (-up / length) * r.fx,
                              (-up / length) * r.fy,
                              across / length,
                          ]
                        : (before?.normal ?? [0, 0, -1]);
                // The wheels keep the top bright. So is the field side where
                // the rail is planed to lie against its neighbour.
                const planed = edge === section.planed && r.width < RAIL.head;
                const bright =
                    running && (edge === section.top || planed) ? 1 : 0;
                const a = this._vertex(point(i, edge), normal, bright);
                const b = this._vertex(point(i, edge + 1), normal, bright);
                if (before !== null) this._quad(before.a, before.b, b, a);
                before = { a, b, normal };
            }
        }
        for (const [open, end, next] of [
            [caps.start, 0, 1],
            [caps.end, rows.length - 1, rows.length - 2],
        ] as const) {
            if (open !== true) continue;
            const dx = rows[end]!.x - rows[next]!.x;
            const dy = rows[end]!.y - rows[next]!.y;
            const length = Math.hypot(dx, dy) || 1;
            const normal: Vec3 = [dx / length, dy / length, 0];
            for (const corners of section.caps) {
                const [a, b, c, d] = corners.map(i =>
                    this._vertex(point(end, i), normal, 0)
                ) as [number, number, number, number];
                this._quad(a, b, c, d);
            }
        }
    }

    /** A strip facing up between two lines of as many points. */
    plate(left: readonly Vec3[], right: readonly Vec3[]): void {
        let before: [number, number] | null = null;
        for (let i = 0; i < left.length; i++) {
            const a = this._vertex(left[i]!, [0, 0, 1], 0);
            const b = this._vertex(right[i]!, [0, 0, 1], 0);
            if (before !== null) this._quad(before[0], before[1], b, a);
            before = [a, b];
        }
    }

    /**
     * A sleeper from its left end to its right, square to the line between
     * them, `along` metres wide. `slope` tilts it with the track. It stands on
     * the ballast and has no bottom, and a coarse one has no ends.
     */
    sleeper(
        from: { x: number; y: number },
        to: { x: number; y: number },
        z: number,
        slope: number,
        along: number
    ): void {
        const length = Math.hypot(to.x - from.x, to.y - from.y);
        if (length < 1e-6) return;
        // Rightwards across the track; its back edge is on side 1.
        const ax = (to.x - from.x) / length;
        const ay = (to.y - from.y) / length;
        const half = along / 2;
        const corner = (
            end: { x: number; y: number },
            side: 1 | -1,
            up: number
        ): Vec3 => [
            end.x + ay * half * side,
            end.y - ax * half * side,
            z + up - slope * half * side,
        ];
        const around: [{ x: number; y: number }, 1 | -1][] = [
            [from, -1],
            [from, 1],
            [to, 1],
            [to, -1],
        ];
        const normals: Vec3[] = [
            [-ax, -ay, 0],
            [ay, -ax, 0],
            [ax, ay, 0],
            [-ay, ax, 0],
        ];
        const top = around.map(([end, side]) => corner(end, side, SLEEPER_TOP));
        const foot = around.map(([end, side]) => corner(end, side, 0));
        // Its left end, back, right end and front.
        for (let i = 0; i < 4; i++) {
            if (this._coarse && i % 2 === 0) continue;
            const j = (i + 1) % 4;
            const [a, b, c, d] = [foot[i]!, foot[j]!, top[j]!, top[i]!].map(p =>
                this._vertex(p, normals[i]!, 0)
            ) as [number, number, number, number];
            this._quad(a, b, c, d);
        }
        const [a, b, c, d] = top.map(p => this._vertex(p, [0, 0, 1], 0)) as [
            number,
            number,
            number,
            number,
        ];
        this._quad(a, b, c, d);
    }

    build(): BufferGeometry {
        const g = new BufferGeometry();
        g.setAttribute(
            'position',
            new Float32BufferAttribute(this._positions, 3)
        );
        g.setAttribute('normal', new Float32BufferAttribute(this._normals, 3));
        if (this._running !== null) {
            g.setAttribute(
                'aRunning',
                new Float32BufferAttribute(this._running, 1)
            );
        }
        g.setIndex(this._index);
        return g;
    }

    private _vertex(p: Vec3, normal: Vec3, running: number): number {
        this._positions.push(...p);
        this._normals.push(...normal);
        this._running?.push(running);
        return this._positions.length / 3 - 1;
    }

    /** The corners in order round the quad, wound to face their normals. */
    private _quad(a: number, b: number, c: number, d: number): void {
        const p = this._positions;
        const n = this._normals;
        // The diagonals' cross product: sound even where one side is a point.
        const ux = p[c * 3]! - p[a * 3]!;
        const uy = p[c * 3 + 1]! - p[a * 3 + 1]!;
        const uz = p[c * 3 + 2]! - p[a * 3 + 2]!;
        const vx = p[d * 3]! - p[b * 3]!;
        const vy = p[d * 3 + 1]! - p[b * 3 + 1]!;
        const vz = p[d * 3 + 2]! - p[b * 3 + 2]!;
        const facing =
            (uy * vz - uz * vy) * n[a * 3]! +
            (uz * vx - ux * vz) * n[a * 3 + 1]! +
            (ux * vy - uy * vx) * n[a * 3 + 2]!;
        if (facing >= 0) this._index.push(a, b, c, a, c, d);
        else this._index.push(a, c, b, a, d, c);
    }
}

/**
 * A plain rail's sections from `from` to `to` along `path`: the left rail for
 * side 1, the right one for -1.
 */
export function plainRailRows(
    path: SegmentPath,
    side: 1 | -1,
    gauge: number,
    from: number,
    to: number
): RailRow[] {
    return samplePath(path, from, to).map(p => {
        const fx = -p.hy * side;
        const fy = p.hx * side;
        return {
            x: p.x + (fx * gauge) / 2,
            y: p.y + (fy * gauge) / 2,
            z: p.z,
            fx,
            fy,
            width: RAIL.head,
            drop: 0,
        };
    });
}

/** The sleeper at `s` along `path` or, on slab, a block under each rail. */
export function addSleeper(
    mesh: DetailMesh,
    path: SegmentPath,
    s: number,
    gauge: number,
    slab: boolean
): void {
    const p = path.at(s);
    const across = (offset: number) => ({
        x: p.x - p.hy * offset,
        y: p.y + p.hx * offset,
    });
    if (!slab) {
        const half = sleeperLength(gauge) / 2;
        mesh.sleeper(across(half), across(-half), p.z, p.slope, SLEEPER_WIDTH);
        return;
    }
    const rail = (gauge + RAIL.head) / 2;
    const half = SLAB_BLOCK.across / 2;
    for (const at of [rail, -rail]) {
        mesh.sleeper(
            across(at + half),
            across(at - half),
            p.z,
            p.slope,
            SLAB_BLOCK.along
        );
    }
}
