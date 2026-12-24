import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { SLEEPER_WIDTH, sleeperLength } from '../src/three/detail/dims.js';
import {
    type JunctionPlan,
    planJunction,
} from '../src/three/detail/junction-plan.js';
import { type Junction, Junctions } from '../src/three/detail/junctions.js';
import { TrackPaths } from '../src/three/detail/track-paths.js';
import type {
    PlannedRail,
    PlannedSleeper,
} from '../src/three/detail/turnout.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Cover, blocked, breaks } from './junction-check.js';
import {
    Layer,
    layCurvedDiamond,
    layDiamond,
    layScissors,
    laySlip,
} from './junction-layouts.js';

let graph: TrackGraph;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
});
afterEach(() => infoSpy.mockRestore());

const segments = () => [...graph.trackCurveManager.livingEntities];

describe('TrackPaths.crossings', () => {
    /** Every crossing, as the points where its two paths meet. */
    function found() {
        const paths = new TrackPaths(graph);
        const seen = new Map<string, { x: number; y: number }>();
        for (const n of segments()) {
            for (const { a, b, sa, sb } of paths.crossings(n)) {
                expect(a).toBeLessThan(b);
                const p = paths.path(a)!.at(sa);
                const q = paths.path(b)!.at(sb);
                expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(0.002);
                seen.set(`${a} ${b} ${sa.toFixed(2)}`, p);
            }
        }
        return [...seen.values()];
    }

    /** What the track model's own, slower search finds. */
    function known() {
        const curves = graph.trackCurveManager;
        return segments().flatMap(n =>
            curves
                .getCrossings(n)
                .filter(c => c.otherSegment > n)
                .map(c => {
                    const p = curves
                        .getTrackSegmentWithJoints(n)!
                        .curve.get(c.t);
                    return { x: p.x, y: -p.y };
                })
        );
    }

    for (const [name, count, lay] of [
        ['a diamond', 1, () => layDiamond(new Layer(graph), 0.125)],
        [
            'a square crossing',
            1,
            () => layDiamond(new Layer(graph), Math.PI / 2),
        ],
        ['a slip', 1, () => laySlip(new Layer(graph), 8, 112)],
        [
            'a curved crossing',
            1,
            () => layCurvedDiamond(new Layer(graph), 0.2, 150),
        ],
        [
            'a scissors crossover',
            1,
            () => layScissors(new Layer(graph), 4, 8, 200),
        ],
        [
            'a turned one, laid backwards',
            1,
            () =>
                laySlip(new Layer(graph, { turn: 2, backwards: true }), 9, 150),
        ],
    ] as const) {
        it(`finds ${name} where the track model does`, () => {
            lay();
            const mine = found();
            const theirs = known();
            expect(theirs).toHaveLength(count);
            expect(mine).toHaveLength(count);
            for (const p of theirs) {
                const nearest = Math.min(
                    ...mine.map(q => Math.hypot(p.x - q.x, p.y - q.y))
                );
                expect(nearest).toBeLessThan(0.005);
            }
        });
    }

    it('finds both crossings of an arc and its chord', () => {
        const layer = new Layer(graph);
        layer.segment([-50, 0], 0, [50, 0], 0);
        layer.segment([-30, -3], 0.4, [30, -3], -0.4);
        expect(found()).toHaveLength(2);
    });

    it('leaves out bridges, shared joints and tracks that only touch', () => {
        layDiamond(new Layer(graph), 0.3, { heights: [0, 5] });
        const layer = new Layer(graph, { at: [200, 0] });
        layer.segment([0, 0], 0, [40, 0], 0);
        layer.segment([0, 0], 0, [40, 4], 0.2);
        layer.segment([-40, 0], 0, [0, 0], 0);
        // An arc that touches the first track's line half way along.
        layer.segment([10, -0.25], 0.1, [20, -0.25], -0.1);
        expect(found()).toEqual([]);
    });

    it('follows heights at the crossing, not at the ends', () => {
        const layer = new Layer(graph);
        layer.segment([-20, 0], 0, [20, 0], 0, [0, 2]);
        layer.segment([0, -20], Math.PI / 2, [0, 20], Math.PI / 2, [2, 0]);
        // Laying a sloped track splits it, so look at the pieces together.
        expect(found()).toHaveLength(1);
    });

    it('is much quicker than the track model, and remembers', () => {
        laySlip(new Layer(graph), 8, 112);
        const all = segments();
        const quickest = (search: () => (n: number) => unknown) =>
            Math.min(
                ...[0, 1, 2, 3].map(() => {
                    const find = search();
                    const start = performance.now();
                    for (const n of all) find(n);
                    return performance.now() - start;
                })
            );
        const mine = quickest(() => {
            const paths = new TrackPaths(graph);
            return n => paths.crossings(n);
        });
        const model = quickest(
            () => n => graph.trackCurveManager.getCrossings(n)
        );
        expect(mine).toBeLessThan(model / 4);
        const paths = new TrackPaths(graph);
        expect(paths.crossings(all[0]!)).toBe(paths.crossings(all[0]!));
        expect(paths.path(all[0]!)).toBe(paths.path(all[0]!));
    });

    it('looks again after a change', () => {
        const [a, b] = layDiamond(new Layer(graph), 0.125);
        const paths = new TrackPaths(graph);
        expect(paths.crossings(a)).toHaveLength(1);
        graph.removeTrackSegment(b);
        expect([...paths.forget([b])].sort()).toEqual([a, b].sort());
        expect(paths.crossings(a)).toEqual([]);
        expect(paths.path(b)).toBeNull();
    });
});

describe('Junctions', () => {
    const finder = () => new Junctions(graph, new TrackPaths(graph));

    /** The one junction on segment `n`. */
    function only(n: number): Junction {
        const found = [...finder().at(n)];
        expect(found).toHaveLength(1);
        return found[0]!;
    }

    /** The same junction from every segment it has a part of, and no other. */
    function sameFromAnywhere(start: number): Junction {
        const junction = only(start);
        for (const n of segments()) {
            const found = [...finder().at(n)];
            if (junction.windows.has(n)) expect(found).toEqual([junction]);
            else expect(found).toEqual([]);
        }
        return junction;
    }

    it('is just the two tracks of a diamond, as far as they share sleepers', () => {
        const [a, b] = layDiamond(new Layer(graph), 0.125);
        const { crossings, turnouts, windows, fits } = sameFromAnywhere(a);
        expect(fits).toBe(true);
        expect(crossings).toHaveLength(1);
        expect(turnouts.size).toBe(0);
        expect([...windows.keys()].sort()).toEqual([a, b].sort());
        for (const spans of windows.values()) {
            expect(spans).toHaveLength(1);
            // Sleepers 1.44 m long and 0.12 m apart part 12.5 m out.
            expect(spans[0]!.from).toBeCloseTo(40 - 12.5, 0);
            expect(spans[0]!.to).toBeCloseTo(40 + 12.5, 0);
        }
    });

    for (const backwards of [false, true]) {
        it(`takes in a whole double slip${backwards ? ', laid backwards' : ''}`, () => {
            const slip = laySlip(new Layer(graph, { backwards }), 8, 112);
            const junction = sameFromAnywhere(slip.slips[0]!);
            expect(junction.fits).toBe(true);
            expect(junction.turnouts.size).toBe(4);
            expect(junction.windows.size).toBe(8);
            const all = (n: number) => {
                const [span] = junction.windows.get(n)!;
                expect(span!.from).toBeCloseTo(0, 6);
                return span!.to;
            };
            for (const n of [slip.a[1]!, slip.b[1]!])
                expect(all(n)).toBeCloseTo(2 * slip.reach, 3);
            for (const n of slip.slips) expect(all(n)).toBeGreaterThan(13);
            // The outer tracks are plain again before their far ends.
            const [outer] = junction.windows.get(slip.a[0]!)!;
            const length = 40 - slip.reach;
            const [near, far] = backwards
                ? [outer!.from, outer!.to]
                : [length - outer!.to, length - outer!.from];
            expect(near).toBeCloseTo(0, 6);
            expect(far).toBeGreaterThan(4);
            expect(far).toBeLessThan(8);
        });
    }

    it('takes in the turnouts of a scissors crossover, from anywhere', () => {
        const { mains } = layScissors(new Layer(graph), 4, 8, 200);
        const junction = sameFromAnywhere(mains[1]!);
        expect(junction.fits).toBe(true);
        expect(junction.crossings).toHaveLength(1);
        expect(junction.turnouts.size).toBe(4);
    });

    it('leaves alone the turnouts that a crossing does not touch', () => {
        const layer = new Layer(graph);
        const [a] = layDiamond(layer, 0.5);
        layer.segment([-80, 0], 0, [-40, 0], 0);
        layer.segment([-80, 0], 0, [-40, 4], 0.2);
        const { turnouts, windows } = only(a);
        expect(turnouts.size).toBe(0);
        expect(windows.size).toBe(2);
    });

    it('joins the diamonds of a track across a close pair', () => {
        const layer = new Layer(graph);
        const steep = layer.segment(
            [-30, -30],
            Math.PI / 4,
            [30, 30],
            Math.PI / 4
        );
        layer.segment([-40, 0], 0, [40, 0], 0);
        layer.segment([-40, 1.6], 0, [40, 1.6], 0);
        layer.segment([-40, 12], 0, [40, 12], 0);
        const found = [...finder().at(steep)];
        expect(found.map(j => j.crossings.length).sort()).toEqual([1, 2]);
    });

    it('is too large with more than 60 crossings in one', () => {
        for (const [across, fits] of [
            [7, true],
            [8, false],
        ] as const) {
            graph = new TrackGraph();
            const layer = new Layer(graph);
            const at = (i: number) => 3 * i - 12;
            for (let i = 0; i < 8; i++)
                layer.segment([-30, at(i)], 0, [30, at(i)], 0);
            for (let i = 0; i < across; i++) {
                layer.segment(
                    [at(i), -30],
                    Math.PI / 2,
                    [at(i), 30],
                    Math.PI / 2
                );
            }
            const [junction, ...others] = [...finder().at(segments()[0]!)];
            expect(others).toEqual([]);
            expect(junction!.fits).toBe(fits);
        }
    });

    it('is nothing at a turnout or a bridge on its own', () => {
        const layer = new Layer(graph);
        layer.segment([0, 0], 0, [40, 0], 0);
        layer.segment([0, 0], 0, [40, 4], 0.2);
        layDiamond(new Layer(graph, { at: [0, 100] }), 0.3, {
            heights: [0, 6],
        });
        for (const n of segments()) expect(finder().at(n).size).toBe(0);
    });

    it('does not fit where gauges differ, on slab, or at too slight an angle', () => {
        const at = (y: number) => new Layer(graph, { at: [0, y] });
        const [mixed] = layDiamond(at(0), 0.2, { gauges: [1.067, 1.435] });
        expect(only(mixed).fits).toBe(false);
        const [slab] = layDiamond(at(100), 0.2);
        graph.setSegmentStyle(slab, { trackStyle: 'slab' });
        expect(only(slab).fits).toBe(false);
        const [slight] = layDiamond(at(200), 1 / 45, { length: 100 });
        expect(only(slight).fits).toBe(false);
    });

    it('takes track that ends in the open as it is', () => {
        const [a] = layDiamond(new Layer(graph), 0.125, { length: 9 });
        const { fits, windows } = only(a);
        expect(fits).toBe(true);
        expect(windows.get(a)).toEqual([
            { from: 0, to: expect.closeTo(18, 4) },
        ]);
    });
});

/** A layout with one junction, and what its plan has to manage. */
type Case = {
    name: string;
    gauge?: number;
    /** Lays it, and says which segments the blades lie for. */
    lay: (layer: Layer) => { routes: number[]; slips?: number[] };
    blades?: number;
    open?: number;
    /** The inner rails of its two slips nearly coincide, and overlap. */
    overlaps?: boolean;
    /** The longest break in a running face (m). */
    gap: number;
    /** Wing, guard and check rails. */
    guides?: [number, number, number];
};

/** The break in a rail at a frog of this angle. */
const gapAt = (angle: number) => (0.045 + 0.012) / Math.sin(angle) + 0.1;

const diamond = (angle: number, extra: Partial<Case> = {}): Case => ({
    name: `a diamond at ${((angle * 180) / Math.PI).toFixed(1)}°`,
    lay: layer => ({ routes: layDiamond(layer, angle) }),
    blades: 0,
    gap: gapAt(angle),
    ...extra,
});
const slip = (
    n: number,
    radius: number,
    slips: readonly (0 | 1)[] = [0, 1],
    extra: Partial<Case> = {}
): Case => ({
    name: `a ${slips.length === 2 ? 'double' : 'single'} slip, 1 in ${n}, R${radius}${extra.gauge ? ' at 1435 mm' : ''}`,
    lay: layer => {
        const laid = laySlip(layer, n, radius, slips);
        return { routes: [...laid.a, ...laid.b], slips: laid.slips };
    },
    blades: 4 * slips.length,
    open: 2 * slips.length,
    gap: gapAt(1 / n),
    ...extra,
});

const CASES: Case[] = [
    diamond(1 / 6, { guides: [4, 4, 2] }),
    diamond(1 / 8, { guides: [4, 4, 2] }),
    diamond(1 / 12, { guides: [4, 4, 2] }),
    diamond(0.4),
    diamond(0.61),
    diamond(1.05),
    diamond(Math.PI / 2),
    {
        name: 'a curved diamond',
        lay: layer => ({ routes: layCurvedDiamond(layer, 0.2, 150) }),
        gap: gapAt(0.15),
    },
    ...[43, 44.8, 45.2].map((degrees): Case => ({
        name: `an R30 curve crossed at ${degrees}°`,
        lay: layer => ({
            routes: layCurvedDiamond(layer, (degrees * Math.PI) / 180, 30, 15),
        }),
        gap: 0.35,
    })),
    ...[18.5, 19.5, 20.5, 21.5, 22.5].map((x): Case => ({
        name: `a turnout crossed squarely ${x} m on`,
        lay: layer => ({
            routes: [
                layer.segment([0, 0], 0, [60, 0], 0),
                layer.segment([x, -40], Math.PI / 2, [x, 40], Math.PI / 2),
                layer.segment([-60, 0], 0, [0, 0], 0),
            ],
            slips: [layer.segment([0, 0], 0, [40, -4], -0.2)],
        }),
        blades: 2,
        open: 1,
        // The square cut may run into the frog's.
        gap: gapAt(0.1) + 0.2,
    })),
    ...[0.4, 0.5].map((angle): Case => ({
        name: `a double line crossed at ${((angle * 180) / Math.PI).toFixed(0)}°`,
        lay: layer => {
            const [x, y] = [30 * Math.cos(angle), 30 * Math.sin(angle)];
            return {
                routes: [
                    layer.segment([-30, -2], 0, [30, -2], 0),
                    layer.segment([-x, -y], angle, [x, y], angle),
                    layer.segment([-30, 2], 0, [30, 2], 0),
                ],
            };
        },
        blades: 0,
        gap: gapAt(angle),
    })),
    slip(6, 70),
    slip(8, 112, [0, 1], { guides: [4, 4, 0] }),
    slip(8, 112, [0], { guides: [4, 4, 1] }),
    slip(8, 112, [1]),
    slip(10, 200),
    // Its blades would meet before their heels.
    slip(20, 112, [0, 1], { blades: undefined }),
    slip(9, 190, [0, 1], { gauge: 1.435, guides: [4, 4, 2] }),
    slip(9, 190, [0], { gauge: 1.435 }),
    // No room for the slip's blades to open: its joints are outside the frogs.
    slip(8, 200, [0, 1], { open: 0, blades: undefined, gap: 1.2 }),
    slip(6, 150, [0, 1], {
        open: 0,
        blades: undefined,
        gap: 1.2,
        overlaps: true,
    }),
    slip(8, 200, [0], { open: 0, blades: undefined, gap: 1.2 }),
    {
        name: 'a scissors crossover',
        lay: layer => {
            const { mains, crossovers } = layScissors(layer, 4, 8, 200);
            return { routes: [...mains, ...crossovers] };
        },
        blades: 8,
        open: 4,
        gap: gapAt(0.1),
        guides: [12, 12, 2],
    },
];

type Planned = {
    plan: JunctionPlan;
    paths: TrackPaths;
    routes: number[];
    slips: number[];
};

function planned(
    { lay, gauge = 1.067 }: Case,
    options: ConstructorParameters<typeof Layer>[1] = {}
): Planned {
    const { routes, slips = [] } = lay(new Layer(graph, { gauge, ...options }));
    const paths = new TrackPaths(graph);
    const finder = new Junctions(graph, paths);
    const found = [...finder.at(routes[1]!)];
    expect(found).toHaveLength(1);
    const plan = planJunction(found[0]!, finder, paths, graph);
    expect(plan).not.toBeNull();
    const has = (n: number) => plan!.claims.has(n);
    return { plan: plan!, paths, routes: routes.filter(has), slips };
}

const ofKind = (plan: JunctionPlan, kind: PlannedRail['kind']) =>
    plan.rails.filter(r => r.kind === kind);

describe('planJunction cuts the rails of', () => {
    for (const example of CASES) {
        const { name, gauge = 1.067, blades, open = 0, gap } = example;

        it(`${name}, clear of every wheel`, () => {
            const { plan, paths, routes, slips } = planned(example);
            // Blades with no room to open lie closed, on the straight routes.
            const closed = (r: PlannedRail) =>
                open === 0 && r.kind === 'blade' && slips.includes(r.segment);
            for (const n of routes) {
                expect(blocked(plan, paths, n, gauge, closed)).toEqual([]);
            }
            for (const n of slips) {
                const lie = (r: PlannedRail) =>
                    r.kind === 'blade' ||
                    (example.overlaps === true && slips.includes(r.segment));
                expect(blocked(plan, paths, n, gauge, lie)).toEqual([]);
            }
        });

        it(`${name}, with no more missing than its frogs need`, () => {
            const { plan, paths, routes } = planned(example);
            for (const n of routes) {
                const longest = breaks(plan, paths, n, gauge).filter(
                    b => b.length > gap
                );
                expect(longest).toEqual([]);
            }
        });

        it(`${name}, with ${blades ?? 'its'} blades, ${open} of them open`, () => {
            const { plan, slips } = planned(example);
            const found = ofKind(plan, 'blade');
            // A frog in the middle of a blade leaves two bits of it.
            if (blades !== undefined) expect(found).toHaveLength(blades);
            const stand = found.filter(r => r.open);
            expect(stand).toHaveLength(open);
            if (slips.length > 0) {
                for (const { segment } of stand)
                    expect(slips).toContain(segment);
            }
            if (blades === undefined) return;
            for (const { rows, caps } of found) {
                const tip = caps.start ? rows[0]! : rows[rows.length - 1]!;
                expect(tip.width).toBeCloseTo(0.006, 2);
            }
        });
    }

    it('the same slip, whichever way it is laid and turned', () => {
        const example = slip(8, 112);
        const straight = planned(example).plan;
        graph = new TrackGraph();
        const other = planned(example, { backwards: true, turn: 2.2 }).plan;
        const key = ({ kind, open, rows }: PlannedRail) => {
            const [p, q] = [rows[0]!, rows[rows.length - 1]!];
            const length = Math.hypot(p.x - q.x, p.y - q.y);
            return `${kind} ${open ?? ''} ${length.toFixed(2)}`;
        };
        const keys = (plan: JunctionPlan) => plan.rails.map(key).sort();
        expect(keys(other)).toEqual(keys(straight));
    });

    it('a crossing with a joint near its middle or at a frog', () => {
        for (const at of [0.2, 8.4, 8.55]) {
            graph = new TrackGraph();
            const example = diamond(1 / 8);
            const laid = planned({
                ...example,
                lay: layer => {
                    const angle = 1 / 8;
                    const [x, y] = [Math.cos(angle), -Math.sin(angle)];
                    const main = layer.segment([-40, 0], 0, [40, 0], 0);
                    const first = layer.segment(
                        [-40 * x, -40 * y],
                        -angle,
                        [at * x, at * y],
                        -angle
                    );
                    const second = layer.segment(
                        [at * x, at * y],
                        -angle,
                        [40 * x, 40 * y],
                        -angle
                    );
                    return { routes: [main, first, second] };
                },
            });
            for (const n of laid.routes) {
                expect(blocked(laid.plan, laid.paths, n, 1.067)).toEqual([]);
                const worst = Math.max(
                    0,
                    ...breaks(laid.plan, laid.paths, n, 1.067).map(
                        b => b.length
                    )
                );
                expect(worst).toBeLessThan(gapAt(1 / 8));
            }
        }
    });
});

describe('planJunction with a joint that only splits a track', () => {
    /** Splits segment `n` at `u` of its curve, and returns the two parts. */
    const split = (n: number, u: number) => {
        const before = new Set(graph.trackCurveManager.livingEntities);
        graph.insertJointIntoTrackSegmentUsingTrackNumber(n, u);
        return graph.trackCurveManager.livingEntities.filter(
            m => !before.has(m)
        );
    };
    const summary = (plan: JunctionPlan) => ({
        blades: ofKind(plan, 'blade').length,
        open: ofKind(plan, 'blade').filter(r => r.open).length,
        closures: ofKind(plan, 'closure').length,
        guides: (['wing', 'guard', 'check'] as const).map(
            kind => ofKind(plan, kind).length
        ),
        sleepers: plan.sleepers.length,
    });

    for (const [n, radius] of [
        [8, 112],
        [10, 200],
    ] as const) {
        it(`draws a double slip, 1 in ${n}, as if it weren't there`, () => {
            const whole = summary(planned(slip(n, radius)).plan);
            const far = 2 * radius * Math.tan(Math.atan(1 / (2 * n)));
            for (const part of ['a', 'b', 'slip'] as const) {
                for (const at of [0.3, 1, 2, 3, 4, 5, 0.6 * far]) {
                    graph = new TrackGraph();
                    const { plan, paths, routes } = planned({
                        ...slip(n, radius),
                        lay: layer => {
                            const { a, b, slips } = laySlip(layer, n, radius);
                            const tracks = [...a, ...b];
                            const [cut, rest] =
                                part === 'slip'
                                    ? [slips[0]!, tracks]
                                    : [
                                          (part === 'a' ? a : b)[1]!,
                                          tracks.filter(
                                              m =>
                                                  m !==
                                                  (part === 'a' ? a : b)[1]
                                          ),
                                      ];
                            const parts = split(cut, at / far);
                            expect(parts).toHaveLength(2);
                            return {
                                routes:
                                    part === 'slip'
                                        ? rest
                                        : [parts[0]!, ...parts, ...rest],
                            };
                        },
                    });
                    expect({ part, at, ...summary(plan) }).toEqual({
                        part,
                        at,
                        ...whole,
                    });
                    for (const m of routes) {
                        expect(blocked(plan, paths, m, 1.067)).toEqual([]);
                    }
                }
            }
        });
    }

    it('cuts a steep crossing on both sides of it', () => {
        for (const angle of [Math.PI / 2, 1.05, 0.9]) {
            for (const past of [0, 0.005, 0.1, 0.3, 0.5, 0.7, 1]) {
                graph = new TrackGraph();
                const { plan, paths, routes } = planned({
                    ...diamond(angle),
                    lay: layer => {
                        const [a, b] = layDiamond(layer, angle);
                        return {
                            routes: [b, b, ...split(a, (40 + past) / 80)],
                        };
                    },
                });
                for (const m of routes) {
                    expect({
                        angle,
                        past,
                        blocked: blocked(plan, paths, m, 1.067),
                    }).toEqual({ angle, past, blocked: [] });
                }
            }
        }
    });

    it('cuts a steep crossing on both branches of a turnout beside it', () => {
        for (const past of [0.05, 0.3, 0.7]) {
            graph = new TrackGraph();
            const { plan, paths, routes } = planned({
                ...diamond(1),
                lay: layer => ({
                    routes: [
                        layer.segment([0, -30], Math.PI / 2, [0, 30], 1.5708),
                        layer.segment([-30, 0], 0, [past, 0], 0),
                        layer.segment([past, 0], 0, [30, 0], 0),
                        layer.segment([past, 0], 0, [30, -3], -0.2),
                    ],
                }),
            });
            const lie = (r: PlannedRail) => r.kind === 'blade';
            expect(routes).toHaveLength(4);
            for (const m of routes) {
                expect({
                    past,
                    blocked: blocked(plan, paths, m, 1.067, lie),
                }).toEqual({ past, blocked: [] });
            }
        }
    });
});

describe('planJunction where tracks end just past a crossing', () => {
    it('closes the rails and lays sleepers to the very end', () => {
        const angle = 0.2;
        const [x, y] = [Math.cos(angle), Math.sin(angle)];
        const { plan, routes } = planned({
            ...diamond(angle),
            lay: layer => ({
                routes: [
                    layer.segment([-4, 0], 0, [40, 0], 0),
                    layer.segment([-4 * x, -4 * y], angle, [40, 8.1], angle),
                ],
            }),
        });
        for (const n of routes) {
            const { rails, sleepers } = plan.claims.get(n)!;
            expect(rails[0]!.from).toBe(0);
            expect(sleepers[0]!.from).toBe(0);
        }
        // Two rails of each track start there.
        const starts = plan.rails.filter(({ rows: [r] }) =>
            routes.some((_, i) => {
                const [hx, hy] = i === 0 ? [1, 0] : [x, y];
                return (
                    Math.abs(r!.x * hx + r!.y * hy + 4) < 1e-3 &&
                    Math.abs(r!.y * hx - r!.x * hy) < 0.6
                );
            })
        );
        expect(starts).toHaveLength(4);
        for (const { caps } of starts) expect(caps.start).toBe(true);
    });
});

describe('planJunction leaves plain', () => {
    const plan = (n: number) => {
        const paths = new TrackPaths(graph);
        const finder = new Junctions(graph, paths);
        const [junction] = finder.at(n);
        expect(junction!.fits).toBe(true);
        return planJunction(junction!, finder, paths, graph);
    };

    it('tracks that are level where they cross, but not at the frogs', () => {
        for (const [angle, rise] of [
            [1 / 8, 0.5],
            [Math.PI / 2, 5],
        ] as const) {
            for (const gradient of [0, rise]) {
                graph = new TrackGraph();
                const layer = new Layer(graph);
                const [x, y] = [40 * Math.cos(angle), 40 * Math.sin(angle)];
                const flat = layer.segment([-40, 0], 0, [40, 0], 0);
                layer.segment([-x, -y], angle, [x, y], angle, [
                    -gradient,
                    gradient,
                ]);
                expect(plan(flat) === null).toBe(gradient > 0);
            }
        }
    });

    it('a diamond with a branch that climbs away before its frog', () => {
        for (const top of [0, 3]) {
            graph = new TrackGraph();
            const layer = new Layer(graph);
            const [x, y] = [30 * Math.cos(1 / 8), 30 * Math.sin(1 / 8)];
            const flat = layer.segment([-30, 0], 0, [30, 0], 0);
            layer.segment([-x, -y], 1 / 8, [x, y], 1 / 8);
            layer.segment([-x, -y], 1 / 8, [0, -4], -0.2, [0, top]);
            expect(plan(flat) === null).toBe(top > 0);
        }
    });
});

describe('planJunction guides the wheels through', () => {
    for (const example of CASES) {
        const { name, gauge = 1.067, guides } = example;

        if (guides !== undefined) {
            const [wings, guards, checks] = guides;
            it(`${name}, with ${wings} wing, ${guards} guard and ${checks} check rails`, () => {
                const { plan } = planned(example);
                expect(ofKind(plan, 'wing')).toHaveLength(wings);
                expect(ofKind(plan, 'guard')).toHaveLength(guards);
                expect(ofKind(plan, 'check')).toHaveLength(checks);
                expect(plan.plates).toHaveLength(wings / 2);
            });
        }

        it(`${name}, by rails that stand clear of each other`, () => {
            const { plan } = planned(example);
            const guiding = plan.rails.filter(r =>
                ['wing', 'guard', 'check'].includes(r.kind)
            );
            const all = new Cover(plan.rails);
            for (const rail of guiding) {
                // A wing rail starts at the end of the rail it carries on.
                const rows =
                    rail.kind === 'wing' ? rail.rows.slice(2) : rail.rows;
                for (const { x, y, fx, fy } of rows) {
                    for (const d of [0.005, 0.0325, 0.06]) {
                        const there = all.at(x + fx * d, y + fy * d);
                        expect(there.filter(r => r !== rail)).toEqual([]);
                    }
                }
            }
        });

        it(`${name}, on sleepers that reach under every rail`, () => {
            const { plan, paths, routes, slips } = planned(example);
            // One that lies askew under two tracks is a little short of this.
            const half = sleeperLength(gauge) / 2 - 0.05;
            let longest = 0;
            for (const n of [...routes, ...slips]) {
                const path = paths.path(n)!;
                for (const { from, to } of plan.claims.get(n)!.sleepers) {
                    for (const d of [half, -half]) {
                        let last = from;
                        for (let s = from; s <= to; s += 0.02) {
                            const { x, y, hx, hy } = path.at(s);
                            const end = { x: x - hy * d, y: y + hx * d };
                            if (plan.sleepers.some(k => on(k, end))) last = s;
                            longest = Math.max(longest, s - last);
                        }
                    }
                }
            }
            // One missing would leave 0.96 m. Steep crossings have the other
            // track's sleepers in between.
            expect(longest).toBeLessThan(steep(example) ? 3.5 : 0.7);
        });

        it(`${name}, on sleepers that don't touch`, () => {
            const { sleepers } = planned(example).plan;
            const corners = sleepers.map(outline);
            sleepers.forEach((a, i) => {
                for (let j = i + 1; j < sleepers.length; j++) {
                    const b = sleepers[j]!;
                    expect(corners[j]!.some(p => on(a, p))).toBe(false);
                    expect(corners[i]!.some(p => on(b, p))).toBe(false);
                }
            });
        });
    }

    it('a slip on a gradient, with sleepers that rise with it', () => {
        const up = { heights: [0.5, 0.5] as [number, number] };
        const layer = new Layer(graph);
        const [a] = layDiamond(layer, 1 / 8, up);
        const paths = new TrackPaths(graph);
        const finder = new Junctions(graph, paths);
        const [junction] = finder.at(a);
        const plan = planJunction(junction!, finder, paths, graph)!;
        const z = plan.sleepers.map(s => s.z);
        expect(Math.min(...z)).toBeCloseTo(0.5, 5);
        expect(Math.max(...z)).toBeCloseTo(0.5, 5);
    });
});

const steep = ({ name }: Case) => /at (3[5-9]|[4-9]\d)|squarely/.test(name);

/** Whether a point is on a sleeper, seen from above. */
function on({ from, to }: PlannedSleeper, { x, y }: { x: number; y: number }) {
    const long = Math.hypot(to.x - from.x, to.y - from.y);
    const [ux, uy] = [(to.x - from.x) / long, (to.y - from.y) / long];
    const [dx, dy] = [x - from.x, y - from.y];
    const along = dx * ux + dy * uy;
    return (
        along > 0 &&
        along < long &&
        Math.abs(-dx * uy + dy * ux) < SLEEPER_WIDTH / 2
    );
}

/** Points round a sleeper's edge, and along its middle. */
function outline({ from, to }: PlannedSleeper): { x: number; y: number }[] {
    const long = Math.hypot(to.x - from.x, to.y - from.y);
    const [ux, uy] = [(to.x - from.x) / long, (to.y - from.y) / long];
    return Array.from({ length: 21 }, (_, i) => i / 20).flatMap(u =>
        [-0.119, 0, 0.119].map(d => ({
            x: from.x + (to.x - from.x) * u - uy * d,
            y: from.y + (to.y - from.y) * u + ux * d,
        }))
    );
}
