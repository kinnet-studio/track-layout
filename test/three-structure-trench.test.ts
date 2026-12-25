import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';

import type { TerrainSampler } from '../src/shared/terrain.js';
import { trenchSide } from '../src/three/structure/sides.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';
import {
    LAYOUTS,
    arc,
    buildStructures,
    straight,
} from './structure-layouts.js';

let graph: TrackGraph;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
});
afterEach(() => infoSpy.mockRestore());

type Vec = readonly [number, number, number];
const DOWN = new Vector3(0, 0, -1);

function build(ground: TerrainSampler | null = null) {
    const all = buildStructures(graph, ground);
    const both = new MeshBasicMaterial({ side: DoubleSide });
    const solid = {
        fine: all.built.map(({ fine }) => new Mesh(fine.geometry, both)),
        plain: all.built.map(({ plain }) => new Mesh(plain.geometry, both)),
    };
    const caster = new Raycaster();
    /**
     * How far one can see from beside segment `n`: at `s`, `out` to its left
     * and `up` over its ballast, along (on, left, up) by its heading there.
     */
    const seen = (
        n: number,
        [s, out, up]: Vec,
        [on, left, rise]: Vec,
        which: 'fine' | 'plain' = 'fine',
        meshes: readonly Mesh[] = all.built.map(b => b[which])
    ): number | null => {
        const p = all.site.path(n).at(s);
        caster.set(
            new Vector3(p.x - p.hy * out, p.y + p.hx * out, p.z + up),
            new Vector3(
                p.hx * on - p.hy * left,
                p.hy * on + p.hx * left,
                rise
            ).normalize()
        );
        return caster.intersectObjects([...meshes], false)[0]?.distance ?? null;
    };
    /** The same, and whether what is there first shows its back. */
    const back = (
        n: number,
        from: Vec,
        way: Vec,
        which: 'fine' | 'plain' = 'fine'
    ) => {
        const front = seen(n, from, way, which) ?? Infinity;
        const any = seen(n, from, way, which, solid[which]) ?? Infinity;
        return any < front - 0.002;
    };
    const openings = all.built.flatMap(({ opening }) => opening ?? []);
    return { ...all, solid, seen, back, openings };
}
type All = ReturnType<typeof build>;

/** Whether there is a headwall over a point beside segment `n`, of any track. */
function headwall(site: All['site'], n: number, s: number, out = 0): boolean {
    const p = site.path(n).at(s);
    const [x, y] = [p.x - p.hy * out, p.y + p.hx * out];
    return graph.trackCurveManager.livingEntities.some(m => {
        const q = site.nearest(m, x, y);
        const is = (by: number) => site.footing(m, q.s + by) === 'tunnel';
        return q.away < 3 && is(-0.45) !== is(0.45);
    });
}

const WAYS: readonly Vec[] = [
    [0, 1, 0],
    [0, 1, 0.4],
    [1, 1, 0.2],
    [-1, 1, -0.1],
    [2, 1, 0.1],
    [-2, 1, 0.3],
    [6, 1, 0.1],
    [-6, 1, -0.1],
];

/**
 * Checks that all sunken track has a floor to be seen from above, room for its
 * trains, and walls all round: and a roof, in a tunnel. Among track at `other`
 * heights that is only as far as a side is its own.
 */
function checkTrenches(
    { site, look, seen, back, solid }: All,
    step = 0.93,
    other = false
) {
    const wrong: string[] = [];
    for (const which of ['fine', 'plain'] as const) {
        // The plain one has the same sides, by fewer stations.
        const every = which === 'fine' ? step : 3.1 * step;
        for (const n of graph.trackCurveManager.livingEntities) {
            const path = site.path(n);
            // Not on a joint, where a ray may slip between two meshes.
            for (let s = 0.137; s < path.length; s += every) {
                const p = path.at(s);
                const kind = site.footing(n, s);
                if (kind !== 'cutting' && kind !== 'tunnel') continue;
                const at = `${which} ${kind} ${n} s ${s.toFixed(2)}`;
                const mouth = [-45, -9, -3, 3, 9, 45].some(
                    by => site.footing(n, s + by) !== 'tunnel'
                );
                // Where one sees over the step, or under the ballast on it.
                const starts = [-45, -9, 9, 45].some(
                    by => site.footing(n, s + by) === 'ground'
                );
                const floor = p.z - site.trackDepth(n);
                const own = (out: number) => {
                    if (!other) return true;
                    const hand = out < 0 ? -1 : 1;
                    const { reach } = trenchSide(site, n, p, hand, kind);
                    if (Math.abs(out) > reach - 0.1) return false;
                    // Where there is no room for both, each has the least.
                    const [x, y] = [p.x - p.hy * out, p.y + p.hx * out];
                    return site.around(n).every(m => {
                        const q = site.nearest(m, x, y);
                        return q.z - p.z > 4.6 || q.away > 1.8;
                    });
                };
                for (const out of [-2.2, -1.57, -0.53, 0.01, 0.47, 1.6, 2.2]) {
                    if (!own(out) || headwall(site, n, s, out)) continue;
                    const x = p.x - p.hy * out;
                    const y = p.y + p.hx * out;
                    // A viaduct may be over it, high enough.
                    const from = other ? p.z + 4.4 : 30;
                    const down = look([x, y, from], DOWN, which);
                    if (down === null) wrong.push(`${at} out ${out}: a hole`);
                    else if (Math.abs(down - floor) > 0.1)
                        wrong.push(`${at} out ${out}: ${down - floor} up`);
                }
                // Room for a train, up to the next place that is looked at.
                const ahead = Math.min(every, path.length - s - 0.05);
                for (const out of [-1.4, 0, 1.4].filter(own)) {
                    for (const up of [0.6, 2, 4.2]) {
                        const free = seen(
                            n,
                            [s, out, up],
                            [1, 0, p.slope],
                            which,
                            solid[which]
                        );
                        if ((free ?? Infinity) < ahead)
                            wrong.push(`${at} out ${out} up ${up}: blocked`);
                    }
                }
                for (const [on, left, rise] of WAYS) {
                    for (const side of [1, -1]) {
                        // Over a cutting's walls there is only the sky.
                        if (kind === 'cutting' && (rise > 0 || starts))
                            continue;
                        if (kind === 'tunnel' && mouth && on !== 0) continue;
                        const way: Vec = [on, left * side, rise];
                        const up = kind === 'tunnel' ? 2 : Math.min(0.8, -p.z);
                        const from: Vec = [s, 0.05, up];
                        const to = `${at} to ${way.join(' ')}`;
                        if (seen(n, from, way, which) === null)
                            wrong.push(`${to}: open`);
                        else if (back(n, from, way, which))
                            wrong.push(`${to}: a face's back`);
                    }
                }
            }
        }
    }
    expect(wrong.slice(0, 12)).toEqual([]);
}

describe('cuttings and tunnels', () => {
    for (const [name, lay] of Object.entries(LAYOUTS)) {
        for (const height of [-3, -10]) {
            for (const backwards of [false, true]) {
                const laid = backwards ? ', laid the other way' : '';
                it(`go round ${name} at ${height} m${laid}`, () => {
                    const layer = new Layer(graph, {
                        backwards,
                        turn: 0.4,
                        height,
                    });
                    lay(layer, [height, height]);
                    checkTrenches(build());
                });
            }
        }
    }
});

describe('a portal among other tracks', () => {
    for (const backwards of [false, true]) {
        const laid = backwards ? ', laid the other way' : '';
        it(`is within a turnout${laid}`, () => {
            for (const mouth of [-4.99, -4.9, -4.5, -4]) {
                graph = new TrackGraph();
                const layer = new Layer(graph, { backwards, turn: 0.4 });
                const down = mouth - 80 * 0.03;
                straight(layer, -40, 0, 0, [mouth + 1.2, mouth]);
                straight(layer, 0, 80, 0, [mouth, down]);
                arc(layer, [0, 0], 0, 200, 0.4, [mouth, down]);
                checkTrenches(build(), 0.57);
            }
        });

        it(`is beside a cutting that has a wire${laid}`, () => {
            const layer = new Layer(graph, { backwards, turn: 0.4 });
            straight(layer, 0, 120, 0, [-4, -8]);
            const wired = straight(layer, 0, 120, 4, [-4, -8]);
            straight(layer, 0, 120, 8, [-4, -8]);
            graph.setSegmentStyle(wired, { electrified: true });
            checkTrenches(build(), 0.57);
        });

        it(`is in the side of a hill${laid}`, () => {
            const layer = new Layer(graph, { backwards, turn: 0.4 });
            straight(layer, 0, 120, 0, [0, 0]);
            straight(layer, 0, 120, 4, [0, 0]);
            const hill = { getHeight: (x: number) => 1 + Math.max(0, x) / 9 };
            checkTrenches(build(hill), 0.57);
        });
    }
});

describe('a cutting among track at other heights', () => {
    for (const backwards of [false, true]) {
        const laid = backwards ? ', laid the other way' : '';
        for (const ground of [null, { getHeight: () => 0 }]) {
            const where = ground ? 'terrain' : 'level ground';
            it(`goes down beside track that climbs, on ${where}${laid}`, () => {
                const layer = new Layer(graph, { backwards, turn: 0.4 });
                straight(layer, 0, 140, 0, [0, -4.2]);
                straight(layer, 0, 140, 4, [0, 4.2]);
                checkTrenches(build(ground), 0.57, true);
            });

            it(`is a turnout's branch, the other going up, on ${where}${laid}`, () => {
                const layer = new Layer(graph, { backwards, turn: 0.4 });
                straight(layer, -40, 0, 0, [0, 0]);
                straight(layer, 0, 140, 0, [0, -4.2]);
                arc(layer, [0, 0], 0, 200, 0.5, [0, 3]);
                checkTrenches(build(ground), 0.57, true);
            });

            it(`goes under track at a slight angle, on ${where}${laid}`, () => {
                for (const angle of [0.17, 0.35, 0.49]) {
                    graph = new TrackGraph();
                    const layer = new Layer(graph, { backwards, turn: 0.4 });
                    straight(layer, 0, 160, 0, [-4.95, -4.95]);
                    const [x, y] = [70 * Math.cos(angle), 70 * Math.sin(angle)];
                    layer.segment(
                        [80 - x, -y],
                        angle,
                        [80 + x, y],
                        angle,
                        [0, 0]
                    );
                    checkTrenches(build(ground), 0.57, true);
                }
            });
        }

        it(`dips where two segments meet${laid}`, () => {
            const layer = new Layer(graph, { backwards, turn: 0.4 });
            straight(layer, 0, 100, 0, [0, -5]);
            straight(layer, 100, 200, 0, [-5, 0]);
            const all = build();
            for (const n of graph.trackCurveManager.livingEntities)
                for (const { kind } of all.site.runs(n))
                    expect(kind).not.toBe('tunnel');
            checkTrenches(all, 0.57);
        });
    }
});

describe('a tunnel', () => {
    it('has a flat roof and walls to look at from inside', () => {
        const n = straight(new Layer(graph), 0, 60, 0, [-10, -10]);
        const { seen } = build();
        for (const which of ['fine', 'plain'] as const) {
            for (const out of [-2.4, 0, 2.4])
                expect(seen(n, [30, out, 1], [0, 0, 1], which)).toBeCloseTo(
                    3.6,
                    5
                );
            for (const up of [-0.2, 2, 4.5])
                for (const side of [1, -1])
                    expect(
                        seen(n, [30, 0, up], [0, side, 0], which)
                    ).toBeCloseTo(2.5, 5);
        }
    });

    it('shows its inside to one who looks from outside, and its wall as a line', () => {
        const n = straight(new Layer(graph), 0, 60, 0, [-10, -10]);
        const { seen, look } = build();
        // Down at the far wall, over the near one.
        const far = seen(n, [30, 12.5, 12], [0, -1, -0.7])!;
        expect(far * Math.cos(Math.atan(0.7))).toBeCloseTo(15, 1);
        expect(look([30, 2.7, 30], DOWN)).toBeCloseTo(-5.4, 5);
        expect(look([30, -2.7, 30], DOWN)).toBeCloseTo(-5.4, 5);
        expect(look([30, 3, 30], DOWN)).toBeNull();
    });

    it('is closed a metre past the end of its track', () => {
        const n = straight(new Layer(graph), 0, 60, 0, [-10, -10]);
        const { seen } = build();
        for (const out of [-2.3, 0, 2.3]) {
            expect(seen(n, [2, out, 2], [-1, 0, 0])).toBeCloseTo(3, 3);
            expect(seen(n, [58, out, 2], [1, 0, 0])).toBeCloseTo(3, 3);
        }
    });

    it('steps down to a lower roof where its wire ends', () => {
        const layer = new Layer(graph);
        const wired = straight(layer, 0, 60, 0, [-10, -10]);
        const plain = straight(layer, 60, 120, 0, [-10, -10]);
        graph.setSegmentStyle(wired, { electrified: true });
        const { seen } = build();
        expect(seen(wired, [50, 0, 5], [1, 0, 0])).toBeCloseTo(10, 3);
        expect(seen(wired, [50, 0, 4.5], [1, 0, 0])).toBeCloseTo(71, 3);
        expect(seen(plain, [10, 0, 4.5], [-1, 0, 0])).toBeCloseTo(71, 3);
    });

    it('has a floor without a gap between ballast and slab', () => {
        const layer = new Layer(graph);
        const ballast = straight(layer, 0, 60, 0, [-10, -10]);
        const slab = straight(layer, 60, 120, 0, [-10, -10]);
        graph.setSegmentStyle(slab, { trackStyle: 'slab' });
        const { seen } = build();
        expect(seen(ballast, [50, 2, -0.28], [1, 0, 0])).toBeCloseTo(10, 3);
        expect(seen(ballast, [50, 2, -0.24], [1, 0, 0])).toBeCloseTo(71, 3);
    });
});

describe('a portal', () => {
    it('closes what is over the roof, up to a kerb on the ground', () => {
        for (const backwards of [false, true]) {
            graph = new TrackGraph();
            const layer = new Layer(graph, { backwards });
            const heights: [number, number] = [0, -10];
            const n = straight(layer, 0, 200, 0, heights);
            const { site, seen, look } = build();
            const mouth = site.runs(n).find(({ kind }) => kind === 'tunnel')!;
            const x = backwards ? 200 - mouth.to : mouth.from;
            expect(x).toBeCloseTo(99.9, 1);
            // From 10 m before it, over the track there.
            const from = backwards ? mouth.to + 10 : mouth.from - 10;
            const z = -(x - 10) / 20;
            const on = backwards ? -1 : 1;
            const ahead = (height: number, out: number) =>
                seen(n, [from, out, height - z], [on, 0, 0]);
            for (const out of [-2.3, 0, 2.3]) {
                for (const height of [-0.35, -0.1, 0.1, 0.28])
                    expect(ahead(height, out)).toBeCloseTo(10, 2);
                expect(ahead(0.35, out)).toBeNull();
                // Under it there is only the roof, which goes down 1 in 20.
                expect(ahead(-0.6, out)).toBeGreaterThan(13);
            }
            // Its top, and the ground behind it.
            expect(look([x + 0.2, 0, 30], DOWN)).toBeCloseTo(0.3, 1);
            expect(look([x + 0.6, 0, 30], DOWN)).toBeLessThan(-5);
        }
    });

    it('is no higher at a cliff than it has to be, and has jambs there', () => {
        const n = straight(new Layer(graph), 0, 100, 0, [0, 0]);
        const { seen } = build({ getHeight: x => (x < 40 ? 0 : 100) });
        const ahead = (out: number, up: number) =>
            seen(n, [20, out, up], [1, 0, 0]);
        for (const out of [-2.7, 0, 2.7]) {
            expect(ahead(out, 5)).toBeCloseTo(20, 1);
            expect(ahead(out, 7.8)).toBeCloseTo(20, 1);
            expect(ahead(out, 8.5)).toBeNull();
        }
        for (const out of [-2.7, 2.7]) {
            for (const up of [0.1, 2, 4]) {
                expect(ahead(out, up)).toBeCloseTo(20, 1);
            }
        }
        expect(ahead(0, 2)).toBeGreaterThan(70);
    });

    it('carries track that crosses over it', () => {
        const layer = new Layer(graph);
        const n = straight(layer, 0, 100, 0, [-5, -5]);
        graph.setSegmentStyle(n, { electrified: true });
        layer.segment([50, -40], Math.PI / 2, [50, 40], Math.PI / 2, [0, 0]);
        const { seen } = build();
        // From the cutting, under the crossing's floor and roof at -0.7.
        expect(seen(n, [40, 0, 4.4], [1, 0, 0])).toBeCloseTo(7, 1);
        expect(seen(n, [40, 0, 4.2], [1, 0, 0])).toBeGreaterThan(50);
        expect(seen(n, [50, 0, 1], [0, 0, 1])).toBeCloseTo(3.3, 3);
    });
});

describe('a cutting', () => {
    it('has walls with kerbs, and starts with a step beside the ballast', () => {
        const n = straight(new Layer(graph), 0, 200, 0, [0, -10]);
        const { site, seen, look } = build();
        const start = site.runs(n)[1]!.from;
        expect(start).toBeCloseTo(3.9, 1);
        for (const side of [1, -1]) {
            expect(look([60, 2.7 * side, 30], DOWN)).toBeCloseTo(0.3, 3);
            expect(look([60, 3 * side, 30], DOWN)).toBeNull();
            // Out of the ground, from outside.
            expect(seen(n, [60, 8 * side, 3.1], [0, -side, 0])).toBeCloseTo(
                5.1,
                3
            );
            // Back at the ground, over the ballast of 20 m on.
            const z = -0.3;
            const back = (out: number) =>
                seen(n, [20, out * side, z + 1], [-1, 0, 0]);
            expect(back(2.2)).toBeCloseTo(20 - start, 2);
            expect(back(0)).toBeNull();
            expect(back(0.7)).toBeNull();
        }
    });

    it('is closed at the end of its track, with a kerb', () => {
        const n = straight(new Layer(graph), 0, 60, 0, [-3, -3]);
        const { seen, look } = build();
        for (const out of [-2.3, 0, 2.3]) {
            for (const up of [-0.2, 1, 3.25])
                expect(seen(n, [2, out, up], [-1, 0, 0])).toBeCloseTo(3, 3);
            expect(look([-1.2, out, 30], DOWN)).toBeCloseTo(0.3, 3);
            expect(look([61.2, out, 30], DOWN)).toBeCloseTo(0.3, 3);
        }
    });

    it('goes up to the ground on both sides of a slope', () => {
        const n = straight(new Layer(graph), 0, 60, 0, [0, 0]);
        // The board's y points down: the ground rises to the left.
        const { seen } = build({ getHeight: (_, y) => 3 - y / 2 });
        expect(seen(n, [30, 0, 4.6], [0, 1, 0])).toBeCloseTo(2.5, 3);
        expect(seen(n, [30, 0, 4.8], [0, 1, 0])).toBeNull();
        expect(seen(n, [30, 0, 2], [0, -1, 0])).toBeCloseTo(2.5, 3);
        expect(seen(n, [30, 0, 2.1], [0, -1, 0])).toBeNull();
    });
});

describe('a turnout with a branch that dives', () => {
    for (const [height, climb] of [
        [0, -0.03],
        [-3, -0.03],
        [-3, 0.03],
        [-10, -0.03],
        [-10, 0.02],
    ] as const) {
        for (const backwards of [false, true]) {
            const laid = backwards ? ', laid the other way' : '';
            it(`has nothing across either at ${height} m, ${climb * 100}%${laid}`, () => {
                const layer = new Layer(graph, { backwards });
                const to = height + 100 * climb;
                straight(layer, -40, 0, 0, [height, height]);
                straight(layer, 0, 100, 0, [height, to]);
                arc(layer, [0, 0], 0, 200, 0.35, [height, height]);
                const { site, look, seen, solid } = build();
                const wrong: string[] = [];
                for (const which of ['fine', 'plain'] as const) {
                    for (const n of graph.trackCurveManager.livingEntities) {
                        const path = site.path(n);
                        for (let s = 0.137; s < path.length; s += 0.47) {
                            const p = path.at(s);
                            const at = `${which} ${n} s ${s.toFixed(2)}`;
                            const sunken = p.z < -0.21;
                            for (const out of [-0.53, 0, 0.53]) {
                                const [x, y] = [
                                    p.x - p.hy * out,
                                    p.y + p.hx * out,
                                ];
                                const down = look([x, y, 30], DOWN, which);
                                // Or it is under the other's ballast.
                                const buried =
                                    graph.trackCurveManager.livingEntities.some(
                                        m =>
                                            m !== n &&
                                            site.lies(m) &&
                                            site.nearest(m, x, y).away < 1.25
                                    );
                                if (sunken && down === null && !buried)
                                    wrong.push(`${at} ${out}: a hole`);
                                // Not over the rails, or another track's floor.
                                if (
                                    out === 0 &&
                                    !headwall(site, n, s) &&
                                    (down ?? -99) > p.z - 0.1
                                )
                                    wrong.push(`${at}: ${down! - p.z}`);
                                const ahead = Math.min(0.47, path.length - s);
                                for (const up of [0.4, 2, 4.2]) {
                                    const free = seen(
                                        n,
                                        [s, out, up],
                                        [1, 0, p.slope],
                                        which,
                                        solid[which]
                                    );
                                    if ((free ?? Infinity) < ahead - 0.05)
                                        wrong.push(`${at} ${out} ${up}: wall`);
                                }
                            }
                        }
                    }
                }
                expect(wrong.slice(0, 8)).toEqual([]);
            });
        }
    }
});

describe('where the ground is open', () => {
    /** The area of the triangles, and whether one of them is over (x, y). */
    const area = (triangles: readonly number[]) => {
        let sum = 0;
        for (let i = 0; i < triangles.length; i += 6) {
            const [ax, ay, bx, by, cx, cy] = triangles.slice(i, i + 6) as [
                number,
                number,
                number,
                number,
                number,
                number,
            ];
            sum += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
        }
        return sum;
    };
    const over = (triangles: readonly number[], x: number, y: number) => {
        for (let i = 0; i < triangles.length; i += 6) {
            const t = triangles.slice(i, i + 6);
            const sides = [0, 2, 4].map(k => {
                const [ax, ay] = [t[k]!, t[k + 1]!];
                const [bx, by] = [t[(k + 2) % 6]!, t[(k + 3) % 6]!];
                return (bx - ax) * (y - ay) - (by - ay) * (x - ax);
            });
            if (sides.every(v => v >= 0) || sides.every(v => v <= 0))
                return true;
        }
        return false;
    };

    it('is over a cutting, to the middle of its kerbs, and no tunnel', () => {
        // At y 7 in the scene, which is -7 on the board.
        straight(new Layer(graph), 0, 200, 7, [0, -10]);
        const { openings } = build();
        for (const x of [5, 50, 99]) {
            for (const y of [-9.6, -7, -4.4])
                expect(over(openings, x, y)).toBe(true);
            for (const y of [-9.8, -4.2, 7])
                expect(over(openings, x, y)).toBe(false);
        }
        expect(over(openings, 3, -7)).toBe(false);
        expect(over(openings, 101, -7)).toBe(false);
        // Under the headwall, by half its thickness.
        expect(area(openings)).toBeCloseTo(5.4 * (99.9 + 0.2 - 3.9), 0);
    });

    it('leaves nothing over tracks side by side', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 60, 0, [-3, -3]);
        straight(layer, 0, 60, 5.8, [-3, -3]);
        const { openings } = build();
        for (let y = -8; y <= 2.4; y += 0.31)
            expect(over(openings, 30, y)).toBe(true);
    });

    it('is nowhere without a cutting', () => {
        straight(new Layer(graph), 0, 60, 0, [-10, -10]);
        straight(new Layer(graph), 0, 60, 50, [3, 3]);
        straight(new Layer(graph), 0, 60, 90, [0, 0]);
        expect(build().openings).toEqual([]);
    });
});
