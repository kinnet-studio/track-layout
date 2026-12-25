import { BufferGeometry, Float32BufferAttribute } from 'three';

import type { PathPoint } from '../detail/segment-path.js';
import { DECK, INTO_GROUND } from './dims.js';
import type { BankSide, DeckSide, Edge } from './sides.js';
import type { Hand, Site } from './site.js';
import type { BankStation, DeckStation } from './stations.js';
import { ALOFT, NO_RAILS } from './surfaces.js';

export type Vec3 = [number, number, number];
/** Where on its face a vertex is: `aSurface` in `surfaces.ts`. */
export type Surface = [along: number, down: number, up: number, rails: number];
/** A point of a cross-section: metres out from the track, and its height. */
export type Point = readonly [out: number, z: number];

/** Where a side moves out this much for each metre along, it is a face of its own. */
const TAPER = 0.2;

/** How upright the normal of a face is that counts as level. */
const LEVEL = 0.7;

/** Collects faces into one indexed geometry. */
export class StructureMesh {
    private readonly _positions: number[] = [];
    private readonly _normals: number[] = [];
    private readonly _surface: number[] = [];
    private readonly _index: number[] = [];

    get empty(): boolean {
        return this._index.length === 0;
    }

    vertex(at: Vec3, normal: Vec3, surface: Surface): number {
        this._positions.push(...at);
        this._normals.push(...normal);
        this._surface.push(...surface);
        return this._positions.length / 3 - 1;
    }

    /** The triangle a–b–c, seen from where `normal` points to. */
    triangle(a: number, b: number, c: number, normal: Vec3): void {
        const p = this._positions;
        const from = (i: number, k: number) => p[3 * i + k]! - p[3 * a + k]!;
        const [ux, uy, uz] = [from(b, 0), from(b, 1), from(b, 2)];
        const [vx, vy, vz] = [from(c, 0), from(c, 1), from(c, 2)];
        const facing =
            (uy * vz - uz * vy) * normal[0] +
            (uz * vx - ux * vz) * normal[1] +
            (ux * vy - uy * vx) * normal[2];
        if (facing > 0) this._index.push(a, b, c);
        else if (facing < 0) this._index.push(a, c, b);
    }

    /**
     * A flat face through `points`, which go round it, seen from `towards`.
     * `crest` and `foot` are the heights that rain runs from and that it
     * stands at, and `last` is the surface's fourth number.
     */
    face(
        points: readonly Vec3[],
        towards: Vec3,
        crest: number,
        foot = -Infinity,
        from = 0,
        last = NO_RAILS
    ): void {
        const [first, second] = points as [Vec3, Vec3];
        const level = Math.abs(towards[2]) > LEVEL;
        const edge: Vec3 = [second[0] - first[0], second[1] - first[1], 0];
        const flat: Vec3 = [-towards[1], towards[0], 0];
        const same = edge[0] * flat[0] + edge[1] * flat[1] >= 0;
        const [x, y] = unit(
            level ? edge : same ? flat : [-flat[0], -flat[1], 0]
        );
        const ids = points.map(at => {
            const [dx, dy] = [at[0] - first[0], at[1] - first[1]];
            return this.vertex(at, towards, [
                from + dx * x + dy * y,
                level ? dx * y - dy * x : crest - at[2],
                Math.min(ALOFT, at[2] - foot),
                last,
            ]);
        });
        for (let i = 1; i + 1 < ids.length; i++)
            this.triangle(ids[0]!, ids[i]!, ids[i + 1]!, towards);
    }

    geometry(): BufferGeometry {
        const geometry = new BufferGeometry();
        geometry.setAttribute(
            'position',
            new Float32BufferAttribute(this._positions, 3)
        );
        geometry.setAttribute(
            'normal',
            new Float32BufferAttribute(this._normals, 3)
        );
        geometry.setAttribute(
            'aSurface',
            new Float32BufferAttribute(this._surface, 4)
        );
        geometry.setIndex(this._index);
        return geometry;
    }
}

/** A point `out` to the side of a track, `z` high. */
export function beside(p: PathPoint, hand: Hand, out: number, z: number): Vec3 {
    return [p.x - p.hy * hand * out, p.y + p.hx * hand * out, z];
}

const unit = ([x, y, z]: Vec3): Vec3 => {
    const length = Math.hypot(x, y, z) || 1;
    return [x / length, y / length, z / length];
};

/** One side's outline at each station, from the middle over the top and down. */
export type Outline = {
    p: PathPoint;
    edge: Edge;
    reach: number;
    points: readonly Point[];
};

/**
 * Whether a side stops at one of two stations, rather than moving: its deck is
 * another track's from the joint on where the two part.
 */
function stops(a: Outline, b: Outline): boolean {
    const [joined, open] = a.edge === 'joined' ? [a, b] : [b, a];
    return (
        joined.edge === 'joined' &&
        open.edge !== 'joined' &&
        joined.reach < open.reach / 2
    );
}

/** An outline `by` metres on along its track. */
function moved({ p, edge, reach, points }: Outline, by: number): Outline {
    const { s, x, y, z, hx, hy, slope } = p;
    const up = slope * by;
    return {
        p: { ...p, s: s + by, x: x + hx * by, y: y + hy * by, z: z + up },
        edge,
        reach,
        points: points.map(([out, z]): Point => [out, z + up]),
    };
}

/** An outline's level parts as far as `reach`, and no side. */
function upTo({ p, points }: Outline, reach: number): Outline {
    const { 1: top } = points[0]!;
    const { 0: last, 1: under } = points[points.length - 1]!;
    const cut = points.map(([out], i): Point => {
        if (out === 0) return points[i]!;
        // A girder's comes back underneath; an embankment's has only a top.
        return [reach, last === 0 && i > FASCIA ? under : top];
    });
    return { p, edge: 'joined', reach, points: cut };
}

/** What there is to know of the strips between an outline's points. */
export type Strips = {
    /** Those that show nothing. */
    hidden?: (strip: number, a: Outline, b: Outline) => boolean;
    /** How high rain runs down a strip from. */
    crest: (strip: number, points: readonly Point[]) => number;
    /** How high it stands, for one that isn't in the air. */
    foot?: (points: readonly Point[]) => number;
    /** How high the rails are that it hides, if any. */
    rails?: (strip: number, points: readonly Point[]) => number | null;
    /** The surface's fourth number, instead of what `rails` gives. */
    last?: number;
    /** What to join instead of two outlines that don't go on as each other. */
    parted?: (a: Outline, b: Outline) => readonly [Outline, Outline] | null;
};

/**
 * What the two share goes on, and beyond is the other track's: what a deck
 * does where another begins or ends beside it.
 */
function cutOff(a: Outline, b: Outline): readonly [Outline, Outline] | null {
    if (!stops(a, b)) return null;
    return a.edge === 'joined' ? [a, upTo(b, a.reach)] : [upTo(a, b.reach), b];
}

/** Join one side's outlines along the track. */
export function loft(
    mesh: StructureMesh,
    outlines: readonly Outline[],
    hand: Hand,
    { hidden, crest, foot, rails, last: fourth, parted = cutOff }: Strips
): void {
    const strips = outlines[0]!.points.length - 1;
    const surface = (
        { p, points }: Outline,
        k: number,
        end: 0 | 1
    ): Surface => {
        const [from, to] = [points[k]!, points[k + 1]!];
        const [out, z] = end === 0 ? from : to;
        const width = Math.hypot(to[0] - from[0], to[1] - from[1]);
        const level = Math.abs(to[0] - from[0]) > LEVEL * width;
        const behind = rails?.(k, points) ?? null;
        return [
            p.s,
            level ? hand * out : crest(k, points) - z,
            level || foot === undefined
                ? ALOFT
                : Math.min(ALOFT, z - foot(points)),
            fourth ?? (behind === null ? NO_RAILS : behind - z),
        ];
    };
    for (let k = 0; k < strips; k++) {
        /** The last station's two vertices, if the next face can share them. */
        let last: [number, number] | null = null;
        for (let i = 0; i + 1 < outlines.length; i++) {
            let a = outlines[i]!;
            let b = outlines[i + 1]!;
            const instead = parted(a, b);
            const cut = instead !== null;
            if (cut) [a, b] = instead;
            const [a0, a1] = [a.points[k]!, a.points[k + 1]!];
            const [b0, b1] = [b.points[k]!, b.points[k + 1]!];
            const na = across(a.p, hand, a0, a1);
            const nb = across(b.p, hand, b0, b1);
            if ((na === null && nb === null) || hidden?.(k, a, b)) {
                last = null;
                continue;
            }
            const along = b.p.s - a.p.s;
            const moves = Math.max(
                Math.abs(b0[0] - a0[0]),
                Math.abs(b1[0] - a1[0])
            );
            const corners: [Vec3, Vec3, Vec3, Vec3] = [
                beside(a.p, hand, ...a0),
                beside(a.p, hand, ...a1),
                beside(b.p, hand, ...b0),
                beside(b.p, hand, ...b1),
            ];
            const surfaces: [Surface, Surface, Surface, Surface] = [
                surface(a, k, 0),
                surface(a, k, 1),
                surface(b, k, 0),
                surface(b, k, 1),
            ];
            const towards = (na ?? nb)!;
            if (moves > TAPER * along) {
                last = null;
                const normal = faceNormal(corners, towards);
                const [p, q, r, s] = corners.map((c, i) =>
                    mesh.vertex(c, normal, surfaces[i]!)
                );
                mesh.triangle(p!, q!, r!, normal);
                mesh.triangle(q!, s!, r!, normal);
                continue;
            }
            const [p, q]: [number, number] = (cut ? null : last) ?? [
                mesh.vertex(corners[0], towards, surfaces[0]),
                mesh.vertex(corners[1], towards, surfaces[1]),
            ];
            const after = (nb ?? na)!;
            const r = mesh.vertex(corners[2], after, surfaces[2]);
            const s = mesh.vertex(corners[3], after, surfaces[3]);
            mesh.triangle(p, q, r, towards);
            mesh.triangle(q, s, r, towards);
            last = cut || nb === null ? null : [r, s];
        }
    }
}

/** The normal of an outline's strip, or null where it has no width. */
function across(p: PathPoint, hand: Hand, a: Point, b: Point): Vec3 | null {
    const out = b[0] - a[0];
    const up = b[1] - a[1];
    const width = Math.hypot(out, up);
    if (width < 1e-4) return null;
    const side = (-up / width) * hand;
    return [-p.hy * side, p.hx * side, out / width];
}

/** The normal of a four-sided face, on the side of `towards`. */
function faceNormal(
    [a, b, c, d]: readonly [Vec3, Vec3, Vec3, Vec3],
    towards: Vec3
): Vec3 {
    // Across its diagonals, which leaves one of no width its other half.
    const u: Vec3 = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    const v: Vec3 = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
    const normal = unit([
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
    ]);
    const facing =
        normal[0] * towards[0] +
        normal[1] * towards[1] +
        normal[2] * towards[2];
    return facing < 0
        ? (normal.map(value => -value) as Vec3)
        : facing > 0
          ? normal
          : towards;
}

/** What is under a face as flat keeps this far off it, or they flicker (m). */
const EVEN = 0.02;

/** Which ends of a stretch to close. */
export type Ends = { start: boolean; end: boolean };

export const SIDES = [
    [1, 'left'],
    [-1, 'right'],
] as const;

// ---------------------------------------------------------------------------
// The girder

/** The girder's corner under the web, metres out. */
function cornerOf({ reach, top, under }: DeckSide): number {
    const lean =
        (DECK.lean * Math.max(0, top - under - DECK.root)) /
        (DECK.depth - DECK.root);
    return Math.max(reach - DECK.wing - lean, 0.4 * reach);
}

/** Where the wing meets the web, on a side of a deck that is `top` high. */
const rootOf = (side: DeckSide, top: number): Point => [
    Math.max(cornerOf(side), side.reach - DECK.wing),
    top - DECK.root,
];

/** How far out the girder's flat underside goes on a side of a deck. */
export function undersideOf(side: DeckSide): number {
    return side.edge === 'open' ? cornerOf(side) : side.reach;
}

/** A side of the deck, from the middle of its top to the middle underneath. */
function deckOutline(
    { top, under }: DeckStation,
    side: DeckSide,
    plain: boolean
): Point[] {
    const { reach } = side;
    if (side.edge !== 'open') {
        const upper: Point = [reach, side.top];
        const lower: Point = [reach, side.under];
        return [[0, top], upper, upper, upper, lower, lower, lower, [0, under]];
    }
    const { parapet, edge } = DECK;
    const corner = cornerOf(side);
    const inner = plain ? reach : reach - parapet.thickness;
    const rootAt: Point = plain ? [corner, under] : rootOf(side, top);
    return [
        [0, top],
        [inner, top],
        [inner, top + parapet.height],
        [reach, top + parapet.height],
        [reach, top - edge],
        rootAt,
        [corner, under],
        [0, under],
    ];
}
/** How far over a deck its tracks' rails go (m). */
const RAILS_UP = 0.5;
/** The strip that is the parapet's top. */
const RIM = 2;
/** The strip between the points where a deck's side goes down. */
const FASCIA = 3;
/** The strip that is the girder's web, and how much the wing shelters it (m). */
const WEB = 5;
const SHELTER = 0.9;

/** The deck with its girder and parapets, over the stretch of `stations`. */
export function addDeck(
    mesh: StructureMesh,
    stations: readonly DeckStation[],
    ends: Ends,
    plain = false
): void {
    if (stations.length < 2) return;
    for (const [hand, name] of SIDES) {
        const outlines = stations.map((station): Outline => {
            const side = station[name];
            const { edge, reach } = side;
            const points = deckOutline(station, side, plain);
            return { p: station.p, edge, reach, points };
        });
        const lofted = (outlines: readonly Outline[]) =>
            loft(mesh, outlines, hand, {
                hidden: (strip, a, b) =>
                    strip === FASCIA &&
                    a.edge === 'joined' &&
                    b.edge === 'joined',
                crest: (strip, points) =>
                    strip === WEB ? points[5]![1] + SHELTER : points[3]![1],
                rails: (strip, points) =>
                    strip === RIM || strip === FASCIA
                        ? points[0]![1] + RAILS_UP
                        : null,
            });
        lofted(outlines);
        const close = ({ p, points }: Outline, way: 1 | -1) => {
            const [middle, inner, innerTop, outerTop, edge, root, corner, low] =
                points as [
                    Point,
                    Point,
                    Point,
                    Point,
                    Point,
                    Point,
                    Point,
                    Point,
                ];
            const { 1: top } = middle;
            const level = (at: Point): Point => [at[0], top];
            const towards: Vec3 = [p.hx * way, p.hy * way, 0];
            for (const part of [
                [inner, innerTop, outerTop, level(edge)],
                [level(edge), edge, root, level(root)],
                [level(root), root, corner, level(corner)],
                [level(corner), corner, low, middle],
            ]) {
                mesh.face(
                    part.map(at => beside(p, hand, ...at)),
                    towards,
                    outerTop[1]
                );
            }
        };
        // A plain girder is filled in under its wings, where a fine one that
        // goes on from it would show that it is hollow.
        const fill = ({ p, points }: Outline, way: 1 | -1, i: number) => {
            const { top, [name]: side } = stations[i]!;
            if (!plain || side.edge !== 'open') return;
            mesh.face(
                [points[4]!, rootOf(side, top), points[6]!].map(at =>
                    beside(p, hand, ...at)
                ),
                [p.hx * way, p.hy * way, 0],
                points[3]![1]
            );
        };
        const last = stations.length - 1;
        (ends.start ? close : fill)(outlines[0]!, -1, 0);
        (ends.end ? close : fill)(outlines[last]!, 1, last);
        // Where the track beside it ends, its deck is cut off square to that
        // one, and this one's square to its own: go on over what is between.
        for (let i = 0; i < last; i++) {
            const [a, b] = [outlines[i]!, outlines[i + 1]!];
            if (!stops(a, b)) continue;
            const ahead = a.edge === 'joined';
            const [joined, open] = ahead ? [a, b] : [b, a];
            const { skew } = stations[ahead ? i : i + 1]![name];
            if (skew === undefined) continue;
            const by =
                b.p.s - a.p.s + Math.min(skew, 1) * (open.reach - joined.reach);
            const way = ahead ? -1 : 1;
            const over = moved(open, way * by);
            lofted(ahead ? [over, open] : [open, over]);
            close(over, way);
        }
    }
}

/**
 * The wall that carries a viaduct's end at `station`, and goes `along` under
 * the bridge: back, where that is less than 0.
 */
export function addAbutment(
    mesh: StructureMesh,
    site: Site,
    { p, top, left, right }: DeckStation,
    along: number
): void {
    const from = Math.sign(along) * Math.min(EVEN, Math.abs(along) / 2);
    const to = along;
    const corners = [
        [from, left.reach - EVEN],
        [to, left.reach - EVEN],
        [to, EVEN - right.reach],
        [from, EVEN - right.reach],
    ].map(([on, out]): [number, number] => [
        p.x + p.hx * on! - p.hy * out!,
        p.y + p.hy * on! + p.hx * out!,
    ]);
    // It goes on inside the girder, to under the deck.
    addBlock(mesh, corners, footOf(site, corners), top - DECK.edge / 2);
}

/** How far down what stands on `corners` goes. */
export function footOf(
    site: Site,
    corners: readonly (readonly [number, number])[]
): number {
    const lowest = Math.min(...corners.map(([x, y]) => site.groundAt(x, y)));
    return site.ground === null ? lowest : lowest - INTO_GROUND;
}

/** An upright block on `corners`, which go round it, with its top closed. */
export function addBlock(
    mesh: StructureMesh,
    corners: readonly (readonly [number, number])[],
    from: number,
    to: number
): void {
    if (to <= from) return;
    addTaper(mesh, corners, from, corners, to);
    mesh.face(
        corners.map(([x, y]) => [x, y, to]),
        [0, 0, 1],
        to
    );
}

/**
 * The sides between two outlines of as many corners, one over the other. They
 * are part of something that goes up to `crest` and stands at `foot`.
 */
export function addTaper(
    mesh: StructureMesh,
    lower: readonly (readonly [number, number])[],
    from: number,
    upper: readonly (readonly [number, number])[],
    to: number,
    crest = to,
    foot = from
): void {
    const count = lower.length;
    const middle = [0, 1].map(
        k => lower.reduce((sum, corner) => sum + corner[k]!, 0) / count
    );
    let around = 0;
    for (let i = 0; i < count; i++) {
        const j = (i + 1) % count;
        const [a, b, c, d] = [lower[i]!, lower[j]!, upper[i]!, upper[j]!];
        const corners: [Vec3, Vec3, Vec3, Vec3] = [
            [a[0], a[1], from],
            [b[0], b[1], from],
            [c[0], c[1], to],
            [d[0], d[1], to],
        ];
        const out: Vec3 = [
            (a[0] + b[0]) / 2 - middle[0]!,
            (a[1] + b[1]) / 2 - middle[1]!,
            0,
        ];
        const normal = faceNormal(corners, out);
        mesh.face(
            [corners[0], corners[1], corners[3], corners[2]],
            normal,
            crest,
            foot,
            around
        );
        around += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
}

// ---------------------------------------------------------------------------
// Embankments

function bankOutline({ top }: BankStation, side: BankSide): Point[] {
    return [
        [0, top],
        [side.reach, side.top],
        [side.foot, side.footZ],
        [side.foot, side.wallZ],
    ];
}

/** The embankment under a track over the stretch of `stations`. */
export function addBank(
    mesh: StructureMesh,
    site: Site,
    stations: readonly BankStation[],
    ends: Ends
): void {
    if (stations.length < 2) return;
    for (const [hand, name] of SIDES) {
        const outlines = stations.map((station): Outline => {
            const side = station[name];
            const { edge, reach } = side;
            const points = bankOutline(station, side);
            return { p: station.p, edge, reach, points };
        });
        loft(mesh, outlines, hand, { crest: (_, points) => points[2]![1] });
        const close = ({ p, points }: Outline, way: 1 | -1) => {
            const [middle, shoulder, foot, wall] = points as [
                Point,
                Point,
                Point,
                Point,
            ];
            const { 0: x, 1: y } = beside(p, hand, 0, 0);
            const low = Math.min(wall[1], site.groundAt(x, y));
            const towards: Vec3 = [p.hx * way, p.hy * way, 0];
            for (const part of [
                [middle, shoulder, [shoulder[0], low], [0, low]],
                [shoulder, foot, [foot[0], low], [shoulder[0], low]],
            ] as Point[][]) {
                mesh.face(
                    part.map(at => beside(p, hand, ...at)),
                    towards,
                    middle[1]
                );
            }
        };
        if (ends.start) close(outlines[0]!, -1);
        if (ends.end) close(outlines[outlines.length - 1]!, 1);
    }
}
