import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
    type BufferGeometry,
    Mesh,
    MeshBasicMaterial,
    Raycaster,
    Vector3,
} from 'three';

import type { TerrainSampler } from '../src/shared/terrain.js';
import { TrackPaths } from '../src/three/detail/track-paths.js';
import { DECK } from '../src/three/structure/dims.js';
import { Site } from '../src/three/structure/site.js';
import {
    type Stretch,
    buildStretch,
    stretchesOf,
} from '../src/three/structure/stretches.js';
import { TrackGraph } from '../src/tracks/track.js';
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

const UP = new Vector3(0, 0, 1);
const DOWN = new Vector3(0, 0, -1);

type Built = { stretch: Stretch; fine: Mesh; plain: Mesh };

/** Everything the graph's tracks stand on, but for piers. */
function build(ground: TerrainSampler | null = null) {
    const site = new Site(graph, new TrackPaths(graph));
    site.ground = ground;
    const material = new MeshBasicMaterial();
    const mesh = (geometry: BufferGeometry) => {
        geometry.computeBoundingSphere();
        return new Mesh(geometry, material);
    };
    const built: Built[] = [];
    for (const n of graph.trackCurveManager.livingEntities) {
        for (const stretch of stretchesOf(site, n)) {
            const { fine, plain } = buildStretch(site, stretch);
            built.push({
                stretch,
                fine: mesh(fine.geometry()),
                plain: mesh(plain.geometry()),
            });
        }
    }
    const caster = new Raycaster();
    /** The height of the first face seen from (x, y, z), looking up or down. */
    const look = (
        [x, y, z]: readonly [number, number, number],
        way: Vector3,
        which: 'fine' | 'plain' = 'fine'
    ): number | null => {
        caster.set(new Vector3(x, y, z), way);
        const [hit] = caster.intersectObjects(
            built.map(b => b[which]),
            false
        );
        return hit?.point.z ?? null;
    };
    return { site, built, look };
}

/**
 * Checks that all raised track has deck around it, level with the ballast's
 * foot, with nothing in the way of its trains, and closed underneath.
 */
function checkDecks({ site, look }: ReturnType<typeof build>, step = 0.93) {
    const wrong: string[] = [];
    for (const which of ['fine', 'plain'] as const) {
        for (const n of graph.trackCurveManager.livingEntities) {
            const path = site.path(n);
            // Not on a joint, where a ray may slip between two meshes.
            for (let s = 0.137; s < path.length; s += step) {
                const p = path.at(s);
                if (site.footing(n, s) !== 'viaduct') continue;
                const top = p.z - site.trackDepth(n);
                for (const out of [-2.5, -1.57, -0.53, 0.01, 0.47, 1.6, 2.5]) {
                    const x = p.x - p.hy * out;
                    const y = p.y + p.hx * out;
                    const at = `${which} ${n} s ${s.toFixed(2)} out ${out}`;
                    const seen = look([x, y, p.z + 5], DOWN, which);
                    if (seen === null) wrong.push(`${at}: a hole`);
                    else if (Math.abs(out) < 1.7) {
                        if (Math.abs(seen - top) > 0.08)
                            wrong.push(`${at}: ${seen - top} off the deck`);
                    } else if (seen < top - 0.16) {
                        wrong.push(`${at}: ${seen - top} under the deck`);
                    }
                    if (look([x, y, 0.05], UP, which) === null)
                        wrong.push(`${at}: open underneath`);
                }
            }
        }
    }
    expect(wrong.slice(0, 12)).toEqual([]);
}

const straight = (
    layer: Layer,
    from: number,
    to: number,
    y = 0,
    heights: [number, number] = [6, 6]
) => layer.segment([from, y], 0, [to, y], 0, heights);

/** An arc from (x, y), heading `a`, that turns by `turn` at radius `r`. */
function arc(
    layer: Layer,
    [x, y]: [number, number],
    a: number,
    r: number,
    turn: number,
    heights: [number, number] = [6, 6]
) {
    const way = Math.sign(turn);
    const to: [number, number] = [
        x + r * way * (Math.sin(a + turn) - Math.sin(a)),
        y - r * way * (Math.cos(a + turn) - Math.cos(a)),
    ];
    return { n: layer.segment([x, y], a, to, a + turn, heights), to };
}

const LAYOUTS: Record<string, (layer: Layer) => void> = {
    'a straight track': layer => straight(layer, 0, 60),
    'two tracks side by side': layer => {
        straight(layer, 0, 60);
        straight(layer, 0, 60, 4);
    },
    'two tracks nearly touching': layer => {
        straight(layer, 0, 60);
        straight(layer, 0, 60, 1.6);
    },
    'two tracks a deck apart': layer => {
        straight(layer, 0, 60);
        straight(layer, 0, 60, 6.3);
    },
    'a tight curve': layer => arc(layer, [0, 0], 0, 60, 1.4),
    'two tracks around a curve': layer => {
        arc(layer, [0, 0], 0, 100, 0.8);
        arc(layer, [0, 4], 0, 96, 0.8);
    },
    'a turnout': layer => {
        straight(layer, -40, 0);
        straight(layer, 0, 80);
        arc(layer, [0, 0], 0, 200, 0.35);
    },
    'a three-way turnout': layer => {
        straight(layer, -40, 0);
        straight(layer, 0, 80);
        arc(layer, [0, 0], 0, 200, 0.35);
        arc(layer, [0, 0], 0, 200, -0.35);
    },
    'a turnout with nothing before it': layer => {
        straight(layer, 0, 80);
        arc(layer, [0, 0], 0, 200, 0.35);
    },
    'a diamond': layer => layDiamond(layer, 0.3, { heights: [6, 6] }),
    'a square crossing': layer =>
        layDiamond(layer, Math.PI / 2, { heights: [6, 6] }),
    'a track up a ramp': layer => straight(layer, 0, 140, 0, [0, 7]),
    'two tracks up a ramp': layer => {
        straight(layer, 0, 140, 0, [0, 7]);
        straight(layer, 0, 140, 4, [0, 7]);
    },
    'a track that ends beside another': layer => {
        straight(layer, 0, 80);
        straight(layer, 0, 40, 4);
    },
    'a track that ends towards another': layer => {
        straight(layer, 0, 80);
        layer.segment(
            [10, 24],
            -0.6,
            [38, 24 - 28 * Math.tan(0.6)],
            -0.6,
            [6, 6]
        );
    },
    'a crossing on a curve': layer => layCurvedDiamond(layer, 0.4, 150),
    'a slip': layer => laySlip(layer, 9, 150),
    'a scissors crossover': layer => layScissors(layer, 4, 8, 150),
    'track split at odd places': layer => {
        straight(layer, 0, 17.3);
        straight(layer, 17.3, 18.1);
        straight(layer, 18.1, 80);
        straight(layer, 0, 45.6, 4);
        straight(layer, 45.6, 80, 4);
    },
};

describe('the deck', () => {
    for (const [name, lay] of Object.entries(LAYOUTS)) {
        for (const backwards of [false, true]) {
            it(`carries ${name}${backwards ? ', laid the other way' : ''}`, () => {
                lay(new Layer(graph, { backwards, turn: 0.4, height: 6 }));
                checkDecks(build());
            });
        }
    }
});

it('closes a plain girder where a fine one goes on from it', () => {
    straight(new Layer(graph), 0, 80);
    const { built } = build();
    expect(built).toHaveLength(2);
    const [near, far] = built as [Built, Built];
    const top = 6 - 0.3;
    // Under the wing, which the plain version fills up.
    const out = DECK.half - 0.75 * DECK.wing;
    const z = top - DECK.root - 0.3;
    const caster = new Raycaster();
    for (const y of [out, -out]) {
        for (const [from, way, meshes] of [
            [20, 1, [near.fine, far.plain]],
            [60, -1, [far.fine, near.plain]],
        ] as const) {
            caster.set(new Vector3(from, y, z), new Vector3(way, 0, 0));
            const [hit] = caster.intersectObjects([...meshes], false);
            expect(hit?.point.x).toBeCloseTo(40, 3);
        }
    }
});

/** Every ray from beside `n` at `s` that hits something, by the first hit. */
function seen(
    { site, built }: ReturnType<typeof build>,
    n: number,
    s: number,
    [out, up]: [number, number],
    [along, to, rise]: [number, number, number],
    which: 'fine' | 'plain' = 'fine'
) {
    const p = site.path(n).at(s);
    const caster = new Raycaster(
        new Vector3(p.x - p.hy * out, p.y + p.hx * out, p.z + up),
        new Vector3(
            p.hx * along - p.hy * to,
            p.hy * along + p.hx * to,
            rise
        ).normalize()
    );
    return caster.intersectObjects(
        built.map(b => b[which]),
        false
    )[0];
}

describe('what a viaduct is made of', () => {
    it('has a parapet along each open side, and none between tracks', () => {
        const layer = new Layer(graph);
        const n = straight(layer, 0, 60);
        const other = straight(layer, 0, 60, 4);
        const all = build();
        for (const which of ['fine', 'plain'] as const) {
            for (let s = 1; s < 60; s += 3.1) {
                // From the middle of each track, half a metre over its deck.
                const at = (n: number, to: number) =>
                    seen(all, n, s, [0, 0.2], [0, to, 0], which)?.distance;
                const inner = which === 'fine' ? DECK.half - 0.2 : DECK.half;
                expect(at(n, -1)).toBeCloseTo(inner, 2);
                expect(at(other, 1)).toBeCloseTo(inner, 2);
                expect(at(n, 1)).toBeCloseTo(4 + inner, 2);
            }
        }
    });

    it('turns its faces out', () => {
        const layer = new Layer(graph);
        const n = straight(layer, 0, 60);
        straight(layer, 60, 90, 0, [6, 6]);
        const low = straight(layer, 0, 60, 40, [1.2, 1.2]);
        const all = build();
        const facing = (
            n: number,
            from: [number, number],
            way: [number, number, number]
        ) => {
            const hit = seen(all, n, 20, from, way)!;
            const { geometry } = hit.object as Mesh;
            const normals = geometry.getAttribute('normal');
            const normal = new Vector3().fromBufferAttribute(
                normals,
                hit.face!.a
            );
            // The side that is drawn, and the one that is lit.
            const [x, y, z] = way;
            const towards = new Vector3(x, y, z).normalize();
            return [hit.face!.normal.dot(towards), normal.dot(towards)];
        };
        for (const [track, from, way] of [
            [n, [0, 5], [0, 0, -1]],
            [n, [0, -5], [0, 0, 1]],
            [n, [8, 0.2], [0, -1, 0]],
            [n, [-8, 0.2], [0, 1, 0]],
            [n, [8, -1.5], [0, -1, 0]],
            [low, [0, 5], [0, 0, -1]],
            [low, [2.2, 5], [0, 0, -1]],
            [low, [-2.2, 5], [0, 0, -1]],
        ] as const) {
            for (const cosine of facing(track, [...from], [...way]))
                expect(cosine).toBeLessThan(-0.5);
        }
    });

    it('has a wall down to the ground where it meets an embankment', () => {
        const layer = new Layer(graph);
        const n = straight(layer, 0, 140, 0, [0, 7]);
        const { site, look } = build();
        const [, , bridge] = site.runs(n);
        expect(bridge!.kind).toBe('viaduct');
        const x = bridge!.from + 0.6;
        // Nothing to see from the ground up: the wall is closed at the sides.
        const all = build();
        for (const up of [-1.4, -1, -0.8]) {
            for (const to of [1, -1]) {
                const hit = seen(all, n, x, [-6 * to, up], [0, to, 0]);
                expect(hit!.distance).toBeLessThan(6);
            }
        }
        expect(look([x, 0, 5], DOWN)).toBeCloseTo(x / 20 - 0.3, 1);
    });

    it('goes no further than its track does', () => {
        // It is only just high enough for a bridge before it ends.
        straight(new Layer(graph), 0, 100, 0, [0, 1.505]);
        const { built } = build();
        expect(built.some(({ stretch }) => stretch.kind === 'viaduct')).toBe(
            true
        );
        for (const { fine, plain } of built) {
            for (const { geometry } of [fine, plain]) {
                geometry.computeBoundingBox();
                expect(geometry.boundingBox!.max.x).toBeLessThan(100.03);
            }
        }
    });
});

describe('an embankment', () => {
    it('slopes down to the ground, and is closed at its ends', () => {
        const n = straight(new Layer(graph), 0, 60, 0, [1.2, 1.2]);
        const all = build();
        for (const which of ['fine', 'plain'] as const) {
            for (const side of [1, -1]) {
                // 0.9 m down at 1 in 1.5 from the edge.
                for (const [out, z] of [
                    [1.6, 0.9],
                    [2.3, 0.5],
                    [2.9, 0.1],
                ] as const)
                    expect(
                        all.look([30, out * side, 5], DOWN, which)
                    ).toBeCloseTo(z, 2);
                expect(all.look([30, 3.1 * side, 5], DOWN, which)).toBeNull();
            }
            for (const out of [-2, 0, 1.5]) {
                const at = (s: number, along: number) =>
                    seen(all, n, s, [out, -0.8], [along, 0, 0], which);
                expect(at(0, 1)!.distance).toBeLessThan(0.05);
                expect(at(60, -1)!.distance).toBeLessThan(0.05);
            }
        }
    });
});

describe('a turnout whose branches climb differently', () => {
    for (const [height, climb, radius] of [
        [0, 0.03, 200],
        [0, 0.03, 300],
        [6, 0.03, 200],
        [6, 0.02, 300],
        [6, 0.01, 200],
        [6, -0.03, 200],
    ] as const) {
        for (const backwards of [false, true]) {
            const laid = backwards ? ', laid the other way' : '';
            it(`has neither bury the other at ${height} m, ${climb * 100}%, R${radius}${laid}`, () => {
                const layer = new Layer(graph, { backwards });
                const to = height + 100 * climb;
                straight(layer, -40, 0, 0, [height, height]);
                straight(layer, 0, 100, 0, [height, to]);
                arc(layer, [0, 0], 0, radius, 70 / radius, [height, height]);
                const { site, look } = build();
                const wrong: string[] = [];
                const { livingEntities } = graph.trackCurveManager;
                for (const which of ['fine', 'plain'] as const) {
                    for (const n of livingEntities) {
                        const path = site.path(n);
                        for (let s = 0.137; s < path.length; s += 0.47) {
                            const p = path.at(s);
                            const at = `${which} ${n} s ${s.toFixed(2)}`;
                            const others = livingEntities.map(m =>
                                site.nearest(m, p.x, p.y)
                            );
                            const high = Math.max(
                                ...others
                                    .filter(({ away }) => away < 3.4)
                                    .map(({ z }) => z)
                            );
                            for (const out of [-0.53, 0, 0.53]) {
                                const seen = look(
                                    [p.x - p.hy * out, p.y + p.hx * out, 20],
                                    DOWN,
                                    which
                                );
                                // No higher than the ballast's own top.
                                const most = out === 0 ? p.z - 0.2 : high;
                                if ((seen ?? -9) > most)
                                    wrong.push(`${at} ${out}: ${seen! - p.z}`);
                                if (seen === null && p.z > 1.5)
                                    wrong.push(`${at} ${out}: a hole`);
                            }
                        }
                    }
                }
                expect(wrong.slice(0, 8)).toEqual([]);
            });
        }
    }
});

it('has no slit across a track beside the end of another', () => {
    const layer = new Layer(graph);
    straight(layer, -40, 0);
    straight(layer, 0, 80);
    const { to } = arc(layer, [0, 0], 0, 200, 0.14);
    const { look } = build();
    for (const which of ['fine', 'plain'] as const) {
        for (const y of [0.02, 0.4, 0.8, 1.2, 1.7, 2.2, 2.7]) {
            for (let x = to[0] - 1; x < to[0] + 0.5; x += 0.005)
                expect(look([x, y, 12], DOWN, which)).not.toBeNull();
        }
    }
});

it('has no end within a turnout', () => {
    for (const climb of [0, 0.03]) {
        const layer = new Layer(graph, { at: [0, 100 * climb * 20] });
        straight(layer, -40, 0);
        straight(layer, 0, 100, 0, [6, 6 + 100 * climb]);
        arc(layer, [0, 0], 0, 200, 0.35);
    }
    const ends: string[] = [];
    for (const { fine, plain } of build().built) {
        for (const { geometry } of [fine, plain]) {
            const at = geometry.getAttribute('position');
            const normals = geometry.getAttribute('normal');
            for (let i = 0; i < at.count; i++) {
                const x = at.getX(i);
                if (Math.abs(normals.getX(i)) > 0.9 && x > 0.1 && x < 20)
                    ends.push(`${x.toFixed(2)} ${at.getZ(i).toFixed(2)}`);
            }
        }
    }
    expect(ends).toEqual([]);
});
