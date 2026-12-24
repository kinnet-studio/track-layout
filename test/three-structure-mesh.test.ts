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
