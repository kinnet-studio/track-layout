import {
    type BufferGeometry,
    Mesh,
    MeshBasicMaterial,
    Raycaster,
    Vector3,
} from 'three';

import type { TerrainSampler } from '../src/shared/terrain.js';
import { TrackPaths } from '../src/three/detail/track-paths.js';
import { Site } from '../src/three/structure/site.js';
import {
    type Stretch,
    buildStretch,
    stretchesOf,
} from '../src/three/structure/stretches.js';
import type { TrackGraph } from '../src/tracks/track.js';
import {
    type Layer,
    layCurvedDiamond,
    layDiamond,
    layScissors,
    laySlip,
} from './junction-layouts.js';

type Heights = [number, number];

export const straight = (
    layer: Layer,
    from: number,
    to: number,
    y = 0,
    heights: Heights = [6, 6]
) => layer.segment([from, y], 0, [to, y], 0, heights);

/** An arc from (x, y), heading `a`, that turns by `turn` at radius `r`. */
export function arc(
    layer: Layer,
    [x, y]: [number, number],
    a: number,
    r: number,
    turn: number,
    heights: Heights = [6, 6]
) {
    const way = Math.sign(turn);
    const to: [number, number] = [
        x + r * way * (Math.sin(a + turn) - Math.sin(a)),
        y - r * way * (Math.cos(a + turn) - Math.cos(a)),
    ];
    return { n: layer.segment([x, y], a, to, a + turn, heights), to };
}

/** Layouts with all their track at one height, or up from the ground to it. */
export const LAYOUTS: Record<string, (layer: Layer, z: Heights) => void> = {
    'a straight track': (layer, z) => straight(layer, 0, 60, 0, z),
    'two tracks side by side': (layer, z) => {
        straight(layer, 0, 60, 0, z);
        straight(layer, 0, 60, 4, z);
    },
    'two tracks nearly touching': (layer, z) => {
        straight(layer, 0, 60, 0, z);
        straight(layer, 0, 60, 1.6, z);
    },
    'two tracks a deck apart': (layer, z) => {
        straight(layer, 0, 60, 0, z);
        straight(layer, 0, 60, 6.3, z);
    },
    'a tight curve': (layer, z) => arc(layer, [0, 0], 0, 60, 1.4, z),
    'two tracks around a curve': (layer, z) => {
        arc(layer, [0, 0], 0, 100, 0.8, z);
        arc(layer, [0, 4], 0, 96, 0.8, z);
    },
    'a turnout': (layer, z) => {
        straight(layer, -40, 0, 0, z);
        straight(layer, 0, 80, 0, z);
        arc(layer, [0, 0], 0, 200, 0.35, z);
    },
    'a three-way turnout': (layer, z) => {
        straight(layer, -40, 0, 0, z);
        straight(layer, 0, 80, 0, z);
        arc(layer, [0, 0], 0, 200, 0.35, z);
        arc(layer, [0, 0], 0, 200, -0.35, z);
    },
    'a turnout with nothing before it': (layer, z) => {
        straight(layer, 0, 80, 0, z);
        arc(layer, [0, 0], 0, 200, 0.35, z);
    },
    'a diamond': (layer, z) => layDiamond(layer, 0.3, { heights: z }),
    'a square crossing': (layer, z) =>
        layDiamond(layer, Math.PI / 2, { heights: z }),
    'a track up a ramp': (layer, z) =>
        straight(layer, 0, 140, 0, [0, z[1] * (7 / 6)]),
    'two tracks up a ramp': (layer, z) => {
        straight(layer, 0, 140, 0, [0, z[1] * (7 / 6)]);
        straight(layer, 0, 140, 4, [0, z[1] * (7 / 6)]);
    },
    'a track that ends beside another': (layer, z) => {
        straight(layer, 0, 80, 0, z);
        straight(layer, 0, 40, 4, z);
    },
    'a track that ends towards another': (layer, z) => {
        straight(layer, 0, 80, 0, z);
        layer.segment([10, 24], -0.6, [38, 24 - 28 * Math.tan(0.6)], -0.6, z);
    },
    'a crossing on a curve': (layer, z) => layCurvedDiamond(layer, 0.4, 150),
    'a slip': (layer, z) => laySlip(layer, 9, 150),
    'a scissors crossover': (layer, z) => layScissors(layer, 4, 8, 150),
    'track split at odd places': (layer, z) => {
        straight(layer, 0, 17.3, 0, z);
        straight(layer, 17.3, 18.1, 0, z);
        straight(layer, 18.1, 80, 0, z);
        straight(layer, 0, 45.6, 4, z);
        straight(layer, 45.6, 80, 4, z);
    },
};

type Built = {
    stretch: Stretch;
    fine: Mesh;
    plain: Mesh;
    opening?: readonly number[];
};

/** Everything the graph's tracks stand on or run in, but for piers. */
export function buildStructures(
    graph: TrackGraph,
    ground: TerrainSampler | null = null
) {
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
            const { fine, plain, opening } = buildStretch(site, stretch);
            built.push({
                stretch,
                fine: mesh(fine.geometry()),
                plain: mesh(plain.geometry()),
                opening,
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
