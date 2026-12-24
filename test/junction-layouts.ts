import type { Point } from '@ue-too/math';
import { expect } from 'bun:test';

import type { TrackGraph } from '../src/tracks/track.js';

/*
 * Crossing tracks for the junction tests. Positions and headings here have y
 * up, as the scene does; the graph's y is down.
 */

type Vec = readonly [number, number];

/** Lays curves between joints, one joint for each position. */
export class Layer {
    private readonly _joints = new Map<string, number>();

    constructor(
        readonly graph: TrackGraph,
        private readonly _options: {
            gauge?: number;
            /** Lay every segment from its far end. */
            backwards?: boolean;
            /** Turns the whole layout (rad), and moves it (m). */
            turn?: number;
            at?: Vec;
            /** How high segments are laid that aren't given heights. */
            height?: number;
        } = {}
    ) {}

    joint([x, y]: Vec, angle: number, height = 0): number {
        // Without the sign that rounding leaves on a zero.
        const [u, v] = [x, y].map(value => (Math.round(value * 1e4) + 0) / 1e4);
        const key = `${u} ${v} ${height}`;
        let joint = this._joints.get(key);
        // A joint goes with its last segment.
        if (joint === undefined || this.graph.getJoint(joint) === null) {
            const { turn = 0 } = this._options;
            joint = this.graph.createNewEmptyJoint(
                this._world([x, y]),
                { x: Math.cos(angle + turn), y: -Math.sin(angle + turn) },
                height
            );
            this._joints.set(key, joint);
        }
        return joint;
    }

    /** One segment from `from` heading `a` to `to` heading `b`. */
    segment(
        from: Vec,
        a: number,
        to: Vec,
        b: number,
        heights: Vec = [this._options.height ?? 0, this._options.height ?? 0],
        gauge = this._options.gauge ?? 1.067
    ): number {
        const turn = b - a;
        const chord = Math.hypot(to[0] - from[0], to[1] - from[1]);
        // The control distance of a cubic that follows the arc.
        const k =
            Math.abs(turn) < 1e-9
                ? chord / 3
                : (4 / 3) *
                  Math.tan(turn / 4) *
                  (chord / (2 * Math.sin(turn / 2)));
        const controls = [
            this._world([from[0] + k * Math.cos(a), from[1] + k * Math.sin(a)]),
            this._world([to[0] - k * Math.cos(b), to[1] - k * Math.sin(b)]),
        ];
        const p = this.joint(from, a, heights[0]);
        const q = this.joint(to, b, heights[1]);
        const known = this.graph.getJoint(p)!.connections.get(q);
        if (known !== undefined) return known;
        const laid = this._options.backwards
            ? this.graph.connectJoints(q, p, controls.reverse(), gauge)
            : this.graph.connectJoints(p, q, controls, gauge);
        expect(laid).toBe(true);
        return this.graph.getJoint(p)!.connections.get(q)!;
    }

    private _world([x, y]: Vec): Point {
        const { turn = 0, at = [0, 0] } = this._options;
        return {
            x: x * Math.cos(turn) - y * Math.sin(turn) + at[0],
            y: -(x * Math.sin(turn) + y * Math.cos(turn) + at[1]),
        };
    }
}

export type Slip = {
    /** Each track's segments, west to east. */
    a: number[];
    b: number[];
    slips: number[];
    /** The crossing angle (rad), and the joints' distance from the middle (m). */
    angle: number;
    reach: number;
};

/**
 * Track A runs east through the origin, and track B crosses it there, falling
 * 1 in `n`. Slip 0 leads from A's west end to B's east end, below; slip 1 from
 * B's west end to A's east end, above.
 */
export function laySlip(
    layer: Layer,
    n: number,
    radius: number,
    slips: readonly (0 | 1)[] = [0, 1],
    length = 40
): Slip {
    const angle = 2 * Math.atan(1 / (2 * n));
    const reach = radius * Math.tan(angle / 2);
    const on = (heading: number, s: number): Vec => [
        s * Math.cos(heading),
        s * Math.sin(heading),
    ];
    const line = (heading: number) =>
        [-length, -reach, reach].map((s, i) =>
            layer.segment(
                on(heading, s),
                heading,
                on(heading, [-reach, reach, length][i]!),
                heading
            )
        );
    const a = line(0);
    const b = line(-angle);
    return {
        a,
        b,
        angle,
        reach,
        slips: slips.map(side =>
            side === 0
                ? layer.segment(on(0, -reach), 0, on(-angle, reach), -angle)
                : layer.segment(on(-angle, -reach), -angle, on(0, reach), 0)
        ),
    };
}

/** Two tracks crossing in their middles, at `angle`, and at two heights. */
export function layDiamond(
    layer: Layer,
    angle: number,
    {
        length = 40,
        heights = [0, 0] as Vec,
        gauges = undefined as Vec | undefined,
    } = {}
): [number, number] {
    return [0, -angle].map((heading, i) => {
        const [x, y] = [length * Math.cos(heading), length * Math.sin(heading)];
        const z = heights[i]!;
        return layer.segment(
            [-x, -y],
            heading,
            [x, y],
            heading,
            [z, z],
            gauges?.[i]
        );
    }) as [number, number];
}

/** An arc of `radius` crossing a straight track at `angle` in its middle. */
export function layCurvedDiamond(
    layer: Layer,
    angle: number,
    radius: number,
    length = 30
): [number, number] {
    const straight = layer.segment([-length, 0], 0, [length, 0], 0);
    const half = length / radius;
    const at = (u: number): Vec => [
        radius * (Math.sin(angle + u) - Math.sin(angle)),
        -radius * (Math.cos(angle + u) - Math.cos(angle)),
    ];
    return [
        straight,
        layer.segment(at(-half), angle - half, at(half), angle + half),
    ];
}

/**
 * Two level tracks `gap` apart and the two crossovers between them, crossing
 * in the middle: 1 in `n`, with arcs of `radius` at each end.
 */
export function layScissors(
    layer: Layer,
    gap: number,
    n: number,
    radius: number,
    length = 60
): { mains: number[]; crossovers: number[] } {
    const angle = Math.atan(1 / n);
    const rise = 2 * radius * (1 - Math.cos(angle));
    const straight = (gap - rise) / Math.sin(angle);
    expect(straight).toBeGreaterThan(0);
    const half = radius * Math.sin(angle) + (straight / 2) * Math.cos(angle);
    const mains = [gap / 2, -gap / 2].flatMap(y => [
        layer.segment([-length, y], 0, [-half, y], 0),
        layer.segment([-half, y], 0, [half, y], 0),
        layer.segment([half, y], 0, [length, y], 0),
    ]);
    const crossovers = [1, -1].map(up => {
        const heading = up * angle;
        const mid: Vec = [
            (straight / 2) * Math.cos(angle),
            up * (straight / 2) * Math.sin(angle),
        ];
        layer.segment([-half, (-up * gap) / 2], 0, [-mid[0], -mid[1]], heading);
        const middle = layer.segment([-mid[0], -mid[1]], heading, mid, heading);
        layer.segment(mid, heading, [half, (up * gap) / 2], 0);
        return middle;
    });
    return { mains, crossovers };
}
