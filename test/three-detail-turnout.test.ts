import { BCurve } from '@ue-too/curve';
import type { Point } from '@ue-too/math';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { sleeperLength } from '../src/three/detail/dims.js';
import { SegmentPath } from '../src/three/detail/segment-path.js';
import {
    type PlannedRail,
    type TurnoutPlan,
    planTurnout,
    readTurnout,
} from '../src/three/detail/turnout.js';
import { TrackGraph } from '../src/tracks/track.js';

const EAST = { x: 1, y: 0 };
const GAUGE = 1.067;

let graph: TrackGraph;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
});
afterEach(() => infoSpy.mockRestore());

/** The end of an arc of `length` leaving east; a positive radius bears left on screen. */
function arc(radius: number, length: number, from: Point = { x: 0, y: 0 }) {
    const angle = length / Math.abs(radius);
    const side = radius > 0 ? -1 : 1; // World y is down.
    const r = Math.abs(radius);
    const k = (4 / 3) * r * Math.tan(angle / 4);
    const end = {
        x: from.x + r * Math.sin(angle),
        y: from.y + side * r * (1 - Math.cos(angle)),
    };
    const heading = { x: Math.cos(angle), y: side * Math.sin(angle) };
    return {
        end,
        heading,
        controls: [
            { x: from.x + k, y: from.y },
            { x: end.x - k * heading.x, y: end.y - k * heading.y },
        ],
    };
}

const joint = (p: Point, heading: Point = EAST, height = 0) =>
    graph.createNewEmptyJoint(p, heading, height);
const segmentBetween = (a: number, b: number) =>
    graph.getJoint(a)!.connections.get(b)!;

/** Lays a branch from joint `a`: straight for a null radius. */
function lay(
    a: number,
    radius: number | null,
    length: number,
    options: { height?: number; gauge?: number; backwards?: boolean } = {}
): number {
    const { height = 0, gauge = GAUGE, backwards = false } = options;
    const from = graph.getJoint(a)!.position;
    const to =
        radius === null
            ? {
                  end: { x: from.x + length, y: from.y },
                  heading: EAST,
                  controls: [{ x: from.x + length / 2, y: from.y }],
              }
            : arc(radius, length, from);
    const b = joint(to.end, to.heading, height);
    const laid = backwards
        ? graph.connectJoints(b, a, [...to.controls].reverse(), gauge)
        : graph.connectJoints(a, b, to.controls, gauge);
    expect(laid).toBe(true);
    return segmentBetween(a, b);
}

/** A toe with 30 m of track before it, and the given branches after it. */
function toe(...radii: (number | null)[]): {
    at: number;
    segments: number[];
} {
    const before = joint({ x: -30, y: 0 });
    const at = joint({ x: 0, y: 0 });
    graph.connectJoints(before, at, [{ x: -15, y: 0 }], GAUGE);
    return { at, segments: radii.map(r => lay(at, r, r === null ? 60 : 45)) };
}
const plan = (at: number) => readTurnout(graph, at, 'tangent');

const of = (p: TurnoutPlan, kind: PlannedRail['kind']) =>
    p.rails.filter(rail => rail.kind === kind);
const first = (rail: PlannedRail) => rail.rows[0]!;
const last = (rail: PlannedRail) => rail.rows[rail.rows.length - 1]!;

/**
 * The space from `(x, y)` along `(fx, fy)` to the nearest rail's head, for
 * the rails that cross that line; 0 inside one.
 */
function clearAlong(
    rails: readonly PlannedRail[],
    x: number,
    y: number,
    fx: number,
    fy: number
): number {
    let nearest = Infinity;
    for (const { rows } of rails) {
        for (let i = 1; i < rows.length; i++) {
            const a = rows[i - 1]!;
            const b = rows[i]!;
            // Along the line's normal: which side each end is on.
            const da = (a.x - x) * -fy + (a.y - y) * fx;
            const db = (b.x - x) * -fy + (b.y - y) * fx;
            if (da * db > 0 || da === db) continue;
            const u = da / (da - db);
            const mix = (p: number, q: number) => p + (q - p) * u;
            const face = (mix(a.x, b.x) - x) * fx + (mix(a.y, b.y) - y) * fy;
            const way = Math.sign(a.fx * fx + a.fy * fy);
            const back = face + way * mix(a.width, b.width);
            const near = Math.min(face, back);
            const far = Math.max(face, back);
            if (far < 1e-3) continue;
            nearest = Math.min(nearest, Math.max(0, near));
        }
    }
    return nearest;
}

/** Whether a point is in the head of one of `rails`. */
function insideAny(
    rails: readonly PlannedRail[],
    x: number,
    y: number
): boolean {
    return rails.some(({ rows }) =>
        rows.slice(1).some((b, i) => {
            const a = rows[i]!;
            const corners = [
                [a.x, a.y],
                [b.x, b.y],
                [b.x + b.fx * b.width, b.y + b.fy * b.width],
                [a.x + a.fx * a.width, a.y + a.fy * a.width],
            ];
            const sides = corners.map(([cx, cy], k) => {
                const [dx, dy] = corners[(k + 1) % 4]!;
                return (dx! - cx!) * (y - cy!) - (dy! - cy!) * (x - cx!);
            });
            return sides.every(s => s > 0) || sides.every(s => s < 0);
        })
    );
}

/** Points 20 mm inside both running faces of a planned segment. */
function toBranch(p: TurnoutPlan, segment: number): [number, number][] {
    const data = graph.trackCurveManager.getTrackSegmentWithJoints(segment)!;
    const path = new SegmentPath(data.curve, data.elevation);
    const out: [number, number][] = [];
    for (let s = 0.3; s < p.claims.get(segment)!.rails; s += 0.1) {
        const c = path.at(s);
        for (const d of [GAUGE / 2 - 0.02, 0.02 - GAUGE / 2]) {
            out.push([c.x - c.hy * d, c.y + c.hx * d]);
        }
    }
    return out;
}

describe('a simple turnout', () => {
    it('is not one with fewer than two branches', () => {
        const { at } = toe(null);
        expect(plan(at)).toBeNull();
        expect(readTurnout(graph, at, 'reverseTangent')).toBeNull();
    });

    it('has the parts of a real one', () => {
        const { at, segments } = toe(null, -100);
        const p = plan(at)!;
        expect(p).not.toBeNull();
        expect(p.route).toBe(segments[0]!);
        // Left to right: the branch bears right on screen.
        expect(p.order).toEqual(segments);
        expect(of(p, 'stock').length).toBe(2);
        expect(of(p, 'blade').length).toBe(2);
        expect(of(p, 'closure').length).toBe(2);
        expect(of(p, 'vee').length).toBe(2);
        expect(of(p, 'wing').length).toBe(2);
        expect(of(p, 'guard').length).toBe(2);
        expect(p.plates.length).toBe(1);
    });

    it('runs the stock rails unbroken from the toe', () => {
        const { at, segments } = toe(null, -100);
        const p = plan(at)!;
        for (const rail of of(p, 'stock')) {
            expect(Math.hypot(first(rail).x, first(rail).y)).toBeCloseTo(
                GAUGE / 2,
                6
            );
            const claim = p.claims.get(rail.segment)!.rails;
            expect(last(rail).x).toBeGreaterThan(claim * 0.95);
            expect(rail.rows.every(row => row.width === 0.065)).toBe(true);
        }
        expect(segments.map(n => p.claims.has(n))).toEqual([true, true]);
    });

    it('tapers the blades, closed for the straight route and off for the branch', () => {
        const { at, segments } = toe(null, -100);
        const blades = of(plan(at)!, 'blade');
        for (const blade of blades) {
            expect(first(blade).width).toBeLessThan(0.008);
            expect(last(blade).width).toBeCloseTo(0.065, 6);
            expect(first(blade).drop).toBeGreaterThan(0.01);
            expect(last(blade).drop).toBe(0);
            for (let i = 1; i < blade.rows.length; i++) {
                expect(blade.rows[i]!.width).toBeGreaterThanOrEqual(
                    blade.rows[i - 1]!.width - 1e-9
                );
            }
        }
        const closed = blades.find(b => b.segment === segments[0])!;
        const open = blades.find(b => b.segment === segments[1])!;
        expect(closed.open).toBe(false);
        expect(open.open).toBe(true);
        // The straight track's right rail closes on the branch's; the
        // branch's left rail stands off the straight's.
        expect(first(closed).y).toBeCloseTo(-GAUGE / 2, 6);
        expect(GAUGE / 2 - first(open).y).toBeCloseTo(0.15 + 0.006, 2);
        const closure = of(plan(at)!, 'closure').find(
            c => c.segment === segments[1]
        )!;
        expect(last(open).x).toBeCloseTo(first(closure).x, 6);
        expect(last(open).y).toBeCloseTo(first(closure).y, 6);
    });

    it('leaves the wheels a way through the open route', () => {
        const { at, segments } = toe(null, -100);
        const p = plan(at)!;
        const reach = p.claims.get(segments[0]!)!.rails;
        for (let x = 0.3; x < reach; x += 0.11) {
            // Just inside each running face, looking inwards.
            for (const side of [1, -1]) {
                const y = (side * GAUGE) / 2;
                expect(
                    clearAlong(p.rails, x, y - side * 0.002, 0, -side)
                ).toBeGreaterThan(0.038);
            }
        }
    });

    it('runs the wing rails a flangeway from the nose, and flares their ends', () => {
        const { at } = toe(null, -100);
        const p = plan(at)!;
        const vees = of(p, 'vee');
        for (const wing of of(p, 'wing')) {
            const mid = wing.rows[Math.floor(wing.rows.length / 2)]!;
            const inside = clearAlong(vees, mid.x, mid.y, -mid.fx, -mid.fy);
            expect(inside).toBeGreaterThan(0.04);
            expect(inside).toBeLessThan(0.05);
            const end = last(wing);
            expect(
                clearAlong(vees, end.x, end.y, -end.fx, -end.fy)
            ).toBeGreaterThan(0.085);
        }
        // The V starts almost at a point and grows to two whole rails.
        for (const vee of vees) {
            expect(first(vee).width).toBeLessThan(0.01);
            expect(last(vee).width).toBeCloseTo(0.065, 6);
        }
    });

    it('sets each guard rail opposite the nose, a flangeway from its rail', () => {
        const { at } = toe(null, -100);
        const p = plan(at)!;
        const nose = first(of(p, 'vee')[0]!).x;
        for (const guard of of(p, 'guard')) {
            expect(first(guard).x).toBeLessThan(nose - 1);
            expect(last(guard).x).toBeGreaterThan(nose + 0.8);
            const mid = guard.rows[Math.floor(guard.rows.length / 2)]!;
            const gap = clearAlong(
                of(p, 'stock'),
                mid.x,
                mid.y,
                -mid.fx,
                -mid.fy
            );
            expect(gap).toBeCloseTo(0.045, 3);
        }
    });

    it('lengthens the sleepers until the tracks have their own', () => {
        const { at, segments } = toe(null, -100);
        const p = plan(at)!;
        const lengths = p.sleepers.map(s =>
            Math.hypot(s.from.x - s.to.x, s.from.y - s.to.y)
        );
        expect(lengths[0]!).toBeCloseTo(sleeperLength(GAUGE), 2);
        for (let i = 1; i < lengths.length; i++) {
            expect(lengths[i]!).toBeGreaterThanOrEqual(lengths[i - 1]! - 1e-9);
        }
        // Two of the tracks' own, and the least gap between those.
        const most = 2 * sleeperLength(GAUGE) + 0.12;
        expect(Math.max(...lengths)).toBeGreaterThan(most - 0.3);
        expect(Math.max(...lengths)).toBeLessThan(most + 0.01);
        const claims = segments.map(n => p.claims.get(n)!.sleepers);
        expect(claims[0]).toBe(claims[1]!);
        expect(claims[0]!).toBeGreaterThan(p.claims.get(segments[0]!)!.rails);
    });
});

describe('other kinds of turnout', () => {
    it('mirrors a right-hand turnout to a left-hand one', () => {
        const right = plan(toe(null, -100).at)!;
        graph = new TrackGraph();
        const left = plan(toe(null, 100).at)!;
        expect(left.rails.length).toBe(right.rails.length);
        const key = (p: TurnoutPlan, flip: 1 | -1) =>
            p.rails
                .flatMap(r => r.rows)
                .map(r => `${r.x.toFixed(4)},${(r.y * flip + 0).toFixed(4)}`)
                .sort();
        expect(new Set(key(left, -1))).toEqual(new Set(key(right, 1)));
    });

    it('plans a wye, open for the lower segment number', () => {
        const { at, segments } = toe(200, -200);
        const p = plan(at)!;
        expect(p.route).toBe(segments[0]!);
        expect(p.plates.length).toBe(1);
        expect(of(p, 'blade').filter(b => b.open).length).toBe(1);
    });

    it('plans a curved turnout, open for the gentler curve', () => {
        const { at, segments } = toe(80, 300);
        const p = plan(at)!;
        expect(p.route).toBe(segments[1]!);
        expect(p.plates.length).toBe(1);
        expect(of(p, 'guard').length).toBe(2);
    });

    it('plans a three-way turnout with three frogs', () => {
        const { at, segments } = toe(100, null, -100);
        const p = plan(at)!;
        expect(p).not.toBeNull();
        expect(p.route).toBe(segments[1]!);
        expect(p.plates.length).toBe(3);
        expect(of(p, 'stock').length).toBe(2);
        expect(of(p, 'blade').length).toBe(4);
        expect(of(p, 'blade').filter(b => b.open).length).toBe(2);
        const reach = p.claims.get(segments[1]!)!.rails;
        for (let x = 0.3; x < reach; x += 0.11) {
            for (const side of [1, -1]) {
                const y = (side * GAUGE) / 2;
                expect(
                    clearAlong(p.rails, x, y - side * 0.002, 0, -side)
                ).toBeGreaterThan(0.038);
            }
        }
    });

    it('reads a branch laid towards the joint like one laid away', () => {
        const points = (p: TurnoutPlan) =>
            p.rails.map(r => r.rows.map(row => [row.x, row.y]).flat());
        const at = joint({ x: 0, y: 0 });
        lay(at, null, 60);
        lay(at, -100, 45);
        const away = points(plan(at)!);
        graph = new TrackGraph();
        const at2 = joint({ x: 0, y: 0 });
        lay(at2, null, 60);
        lay(at2, -100, 45, { backwards: true });
        const towards = points(plan(at2)!);
        expect(towards.length).toBe(away.length);
        towards.forEach((rail, i) => {
            expect(Math.abs(rail[0]! - away[i]![0]!)).toBeLessThan(0.01);
            expect(Math.abs(rail.at(-1)! - away[i]!.at(-1)!)).toBeLessThan(
                0.01
            );
        });
    });

    it.each([0.001, -0.001, 0.05, -0.05, 2])(
        'plans a branch that leaves %d° off the joint’s heading',
        degrees => {
            const turn = (degrees * Math.PI) / 180;
            const { end, controls } = arc(-150, 50);
            const rotate = (p: Point) => ({
                x: p.x * Math.cos(turn) - p.y * Math.sin(turn),
                y: p.x * Math.sin(turn) + p.y * Math.cos(turn),
            });
            const path = new SegmentPath(
                new BCurve([
                    { x: 0, y: 0 },
                    ...controls.map(rotate),
                    rotate(end),
                ]),
                { from: 0, to: 0 }
            );
            const straight = new SegmentPath(
                new BCurve([
                    { x: 0, y: 0 },
                    { x: 30, y: 0 },
                    { x: 60, y: 0 },
                ]),
                { from: 0, to: 0 }
            );
            const p = planTurnout(
                [straight, path].map((path, segment) => ({
                    segment,
                    path,
                    gauge: GAUGE,
                    slab: false,
                    limit: path.length,
                }))
            );
            expect(p).not.toBeNull();
            expect(p!.rails.length).toBe(12);
        }
    );

    it('gives up on branches that cross each other past the joint', () => {
        // Off to the right by 3°, then curving left across the straight.
        const turn = Math.PI / 60;
        const heading = { x: Math.cos(turn), y: Math.sin(turn) };
        const at = joint({ x: 0, y: 0 });
        lay(at, null, 60);
        const far = joint({ x: 59, y: -8 }, { x: 0.95, y: -0.3 });
        expect(
            graph.connectJoints(
                at,
                far,
                [{ x: 30 * heading.x, y: 30 * heading.y }],
                GAUGE
            )
        ).toBe(true);
        expect(plan(at)).toBeNull();
    });

    it.each([
        [200, null, -600],
        [null, -200, -600],
        [150, 300, -150],
        [600, null, -150],
        [100, 200, 400],
        [150, null, -150],
    ] as (number | null)[][])(
        'keeps the rails of a three-way (%p, %p, %p) clear of each other',
        (...radii: (number | null)[]) => {
            const p = plan(toe(...radii).at)!;
            for (const rail of p.rails) {
                for (const r of rail.rows.slice(1, -1)) {
                    for (const part of [0.2, 0.5, 0.8]) {
                        const across = r.width * part;
                        const others = p.rails.filter(other => other !== rail);
                        expect(
                            insideAny(
                                others,
                                r.x + r.fx * across,
                                r.y + r.fy * across
                            )
                        ).toBe(false);
                    }
                }
            }
            const main = toBranch(p, p.route);
            for (const [x, y] of main)
                expect(insideAny(p.rails, x, y)).toBe(false);
        }
    );

    it('fits both ends of a crossover, without sharing a rail', () => {
        const a = joint({ x: 0, y: 0 });
        const b = joint({ x: 42, y: 4 });
        const far = joint({ x: 60, y: 0 });
        const back = joint({ x: -18, y: 4 });
        graph.connectJoints(a, far, [{ x: 30, y: 0 }], GAUGE);
        graph.connectJoints(back, b, [{ x: 12, y: 4 }], GAUGE);
        graph.connectJoints(
            a,
            b,
            [
                { x: 21, y: 0 },
                { x: 21, y: 4 },
            ],
            GAUGE
        );
        const cross = segmentBetween(a, b);
        const near = readTurnout(graph, a, 'tangent')!;
        const other = readTurnout(graph, b, 'reverseTangent')!;
        expect(near).not.toBeNull();
        expect(other).not.toBeNull();
        const length = 42;
        for (const kind of ['rails', 'sleepers'] as const) {
            expect(
                near.claims.get(cross)![kind] + other.claims.get(cross)![kind]
            ).toBeLessThanOrEqual(length + 1);
        }
    });

    it("keeps each branch's own supports where one is slab", () => {
        const { at, segments } = toe(null, -100);
        graph.setSegmentStyle(segments[1]!, { trackStyle: 'slab' });
        const p = plan(at)!;
        expect(p.sleepers).toEqual([]);
        expect(p.claims.get(segments[0]!)!.sleepers).toBe(0);
        expect(p.plates.length).toBe(1);
    });
});

describe('a turnout that does not fit', () => {
    it.each([
        ['a branch too short for its frog', () => lay0(-100, 10)],
        ['a branch climbing at 5 %', () => lay0(-100, 45, { height: 2.25 })],
        ['mixed gauges', () => lay0(-100, 45, { gauge: 1.435 })],
        ['branches that never part', () => lay0(-100000, 45)],
    ])('has no plan for %s', (_, build) => {
        expect(plan(build())).toBeNull();
    });

    function lay0(
        radius: number,
        length: number,
        options: { height?: number; gauge?: number } = {}
    ): number {
        const { at } = toe(null);
        lay(at, radius, length, options);
        return at;
    }
});
