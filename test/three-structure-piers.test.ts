import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';

import type { TerrainSampler } from '../src/shared/terrain.js';
import { TrackPaths } from '../src/three/detail/track-paths.js';
import { linesOf } from '../src/three/structure/lines.js';
import {
    type Pier,
    addPier,
    planningPiers,
} from '../src/three/structure/piers.js';
import { Site } from '../src/three/structure/site.js';
import { StructureMesh } from '../src/three/structure/structure-mesh.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';

let graph: TrackGraph;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
});
afterEach(() => infoSpy.mockRestore());

const newSite = (ground: TerrainSampler | null = null) => {
    const site = new Site(graph, new TrackPaths(graph));
    site.ground = ground;
    return site;
};

function plan(site = newSite()): Pier[] {
    const { livingEntities } = graph.trackCurveManager;
    return [...planningPiers(site, livingEntities)].filter(p => p !== null);
}

const straight = (
    layer: Layer,
    from: number,
    to: number,
    y = 0,
    heights: [number, number] = [6, 6]
) => layer.segment([from, y], 0, [to, y], 0, heights);

const alongX = (piers: Pier[]) => piers.map(({ x }) => x).sort((a, b) => a - b);

/** Where on the board a pier's columns stand. */
const feet = (piers: Pier[]) =>
    piers.flatMap(({ x, y, hx, hy, columns }) =>
        columns.map(({ at, across, foot }) => ({
            x: x - hy * at,
            y: y + hx * at,
            across,
            foot,
        }))
    );

describe('lines', () => {
    it('run on over joints, whichever way each segment was laid', () => {
        const layer = new Layer(graph);
        const back = new Layer(graph, { backwards: true });
        straight(layer, 0, 30);
        straight(layer, 30, 70);
        const far = straight(back, 100, 140);
        const site = newSite();
        const lines = linesOf(site, graph.trackCurveManager.livingEntities);
        expect(lines.map(({ length }) => Math.round(length))).toEqual([70, 40]);
        expect(lines[0]).toMatchObject({ start: 'open', end: 'open' });
        expect(lines[1]!.parts).toMatchObject([
            { segment: far, reversed: true, start: 0 },
        ]);
    });

    it('go straight on at a turnout, and begin again at its branch', () => {
        const layer = new Layer(graph);
        straight(layer, -40, 0);
        straight(layer, 0, 80);
        layer.segment([0, 0], 0, [60, 9], 0.3, [6, 6]);
        const [main, branch] = linesOf(
            newSite(),
            graph.trackCurveManager.livingEntities
        );
        expect(main!.length).toBeCloseTo(120, 3);
        expect(main!.parts).toHaveLength(2);
        expect(branch).toMatchObject({ start: 'branch', end: 'open' });
    });
});

describe('piers', () => {
    it('stand evenly between the abutments', () => {
        // Up to 6 m over 20 m, 90 m level, and down again.
        const layer = new Layer(graph);
        straight(layer, -20, 0, 0, [0, 6]);
        straight(layer, 0, 85);
        straight(layer, 85, 105, 0, [6, 0]);
        // The viaduct is 115 m long: from -15 to 100.
        const xs = alongX(plan());
        expect(xs).toHaveLength(4);
        xs.forEach((x, i) => expect(x).toBeCloseTo(-15 + 23 * (i + 1), 0));
    });

    it('are the same however the track is split, or laid', () => {
        const all = [[0, 160], [0, 33.3, 41, 160], [0, 160].reverse()].map(
            ends => {
                graph = new TrackGraph();
                const backwards = ends[0]! > ends[1]!;
                const layer = new Layer(graph, { backwards });
                const stops = [...ends].sort((a, b) => a - b);
                stops.slice(1).forEach((to, i) => {
                    straight(layer, stops[i]!, to);
                });
                return alongX(plan());
            }
        );
        expect(all[0]!.length).toBe(7);
        for (const xs of all) {
            expect(xs).toHaveLength(7);
            xs.forEach((x, i) => expect(x).toBeCloseTo(all[0]![i]!, 1));
        }
        expect(all[0]![0]).toBeCloseTo(1.5, 1);
        expect(all[0]![6]).toBeCloseTo(158.5, 1);
    });

    it('carry two tracks together, in the middle between them', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 160);
        straight(layer, 0, 160, 4);
        const piers = plan();
        expect(piers).toHaveLength(7);
        for (const pier of piers) {
            expect(pier.carries).toHaveLength(2);
            expect(pier.columns).toHaveLength(1);
            expect(feet([pier])[0]!.y).toBeCloseTo(2, 1);
        }
    });

    it('have more columns under a wide bridge', () => {
        const layer = new Layer(graph);
        for (let i = 0; i < 5; i++) straight(layer, 0, 100, 4 * i);
        const piers = plan();
        expect(piers).toHaveLength(5);
        for (const { columns, beam, carries } of piers) {
            expect(carries).toHaveLength(5);
            expect(columns).toHaveLength(3);
            expect(beam).not.toBeNull();
        }
    });

    it('fill in under a branch once it is on its own', () => {
        const layer = new Layer(graph);
        straight(layer, -60, 0);
        straight(layer, 0, 200);
        layer.segment([0, 0], 0, [57.4, 8.6], 0.2965, [6, 6]);
        layer.segment(
            [57.4, 8.6],
            0.2965,
            [57.4 + 100 * Math.cos(0.2965), 8.6 + 100 * Math.sin(0.2965)],
            0.2965,
            [6, 6]
        );
        const piers = plan();
        const own = piers.filter(({ y }) => y > 6);
        expect(own.length).toBeGreaterThanOrEqual(4);
        // Nowhere on the branch is far from what carries it.
        const site = newSite();
        for (const n of graph.trackCurveManager.livingEntities) {
            const path = site.path(n);
            for (let s = 0; s <= path.length; s += 5) {
                const { x, y } = path.at(s);
                const nearest = Math.min(
                    ...piers.map(p => Math.hypot(p.x - x, p.y - y))
                );
                expect(nearest).toBeLessThan(22);
            }
        }
    });

    /** How near the columns come to the tracks at height 0. */
    const nearest = (piers: Pier[], site = newSite()) => {
        let least = Infinity;
        for (const { x, y, hx, hy, columns } of piers) {
            for (const { at, across, along } of columns) {
                for (const i of [-0.5, 0, 0.5]) {
                    for (const j of [-0.5, 0, 0.5]) {
                        const u = at + across * i;
                        const v = along * j;
                        for (const n of graph.trackCurveManager
                            .livingEntities) {
                            const q = site.nearest(
                                n,
                                x - hy * u + hx * v,
                                y + hx * u + hy * v
                            );
                            if (q.z < 1) least = Math.min(least, q.away);
                        }
                    }
                }
            }
        }
        return least;
    };

    for (const angle of [90, 60, 45, 30, 15, 8]) {
        it(`keep off a track that passes under at ${angle}°`, () => {
            const layer = new Layer(graph);
            const a = (angle * Math.PI) / 180;
            straight(layer, 0, 160, 0, [7, 7]);
            straight(layer, 0, 160, 4, [7, 7]);
            const [x, y] = [100 * Math.cos(a), 100 * Math.sin(a)];
            layer.segment([80 - x, -y], a, [80 + x, y], a, [0, 0]);
            const piers = plan();
            expect(piers.length).toBeGreaterThanOrEqual(6);
            // Between two so close to it a column gets a little less room.
            expect(nearest(piers)).toBeGreaterThan(angle < 20 ? 1.69 : 2.15);
        });
    }

    it('straddle a track that runs along underneath', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 160, 0, [8, 8]);
        straight(layer, 0, 160, 0.5, [0, 0]);
        const piers = plan();
        expect(piers).toHaveLength(7);
        for (const { columns, beam } of piers) {
            expect(columns).toHaveLength(2);
            expect(beam).not.toBeNull();
            // A train fits under the beam.
            expect(beam!.bottom).toBeGreaterThanOrEqual(4.59);
        }
        expect(nearest(piers)).toBeGreaterThan(2.15);
    });

    it('level their beam with the girder where the room is short', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 160, 0, [6, 6]);
        straight(layer, 0, 160, 0.5, [0, 0]);
        const piers = plan();
        expect(piers).toHaveLength(7);
        for (const { beam, top } of piers) {
            expect(beam!.bottom).toBeGreaterThan(4.55);
            expect(top).toBeGreaterThan(5.5);
        }
    });

    it('leave a longer span over tracks too wide to straddle', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 160, 0, [7, 7]);
        for (let i = -10; i <= 10; i++)
            layer.segment([40, 4 * i], 0, [120, 4 * i], 0, [0, 0]);
        const piers = plan();
        expect(piers.length).toBeGreaterThanOrEqual(3);
        expect(nearest(piers)).toBeGreaterThan(1.6);
        for (const { x } of piers) expect(x < 45 || x > 115).toBe(true);
    });

    it('stay off the deck of a lower viaduct', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 160, 0, [14, 14]);
        layer.segment([80, -80], Math.PI / 2, [80, 80], Math.PI / 2, [6, 6]);
        const piers = plan();
        const site = newSite();
        const lower = [...graph.trackCurveManager.livingEntities][1]!;
        const high = feet(piers.filter(p => p.top > 9));
        expect(high.length).toBeGreaterThanOrEqual(5);
        for (const { x, y, across } of high) {
            const { away } = site.nearest(lower, x, y);
            expect(away - across / 2).toBeGreaterThan(2.75);
        }
    });

    it('stand on the terrain', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 160, 0, [20, 20]);
        // The board's y points down, and the scene's up.
        const ground = (x: number, y: number) => 10 - x / 20 + y;
        straight(layer, 0, 160, 5, [20, 20]);
        const site = newSite({ getHeight: (x, y) => ground(x, -y) });
        const all = feet(plan(site));
        expect(all.length).toBeGreaterThanOrEqual(7);
        for (const { x, y, across, foot } of all) {
            expect(foot).toBeLessThan(ground(x, y) - across / 2);
            expect(foot).toBeGreaterThan(ground(x, y) - across / 2 - 1);
        }
    });

    it('go all the way around a loop', () => {
        const layer = new Layer(graph);
        const at = (a: number): [number, number] => [
            100 * Math.sin(a),
            100 - 100 * Math.cos(a),
        ];
        const quarter = Math.PI / 2;
        for (let i = 0; i < 4; i++) {
            const [from, to] = [i * quarter, (i + 1) * quarter];
            layer.segment(at(from), from, at(to), to, [6, 6]);
        }
        const [line, ...others] = linesOf(
            newSite(),
            graph.trackCurveManager.livingEntities
        );
        expect(others).toEqual([]);
        expect([line!.start, line!.end]).toEqual(['loop', 'loop']);
        const piers = plan();
        expect(piers).toHaveLength(25);
        const angles = piers
            .map(({ x, y }) => Math.atan2(y - 100, x))
            .sort((a, b) => a - b);
        const gaps = angles.map((a, i) =>
            i === 0
                ? a - angles[angles.length - 1]! + 2 * Math.PI
                : a - angles[i - 1]!
        );
        expect(Math.max(...gaps) * 100).toBeLessThan(26);
        expect(Math.min(...gaps) * 100).toBeGreaterThan(24);
    });

    it('are drawn from the ground to the girder', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 100);
        for (const plain of [false, true]) {
            const mesh = new StructureMesh();
            const [pier] = plan();
            addPier(mesh, pier!, plain);
            const geometry = mesh.geometry();
            geometry.computeBoundingBox();
            const { min, max } = geometry.boundingBox!;
            expect(min.z).toBeCloseTo(0, 6);
            // The underside is at 6 - 0.3 - 1.8.
            expect(max.z).toBeCloseTo(3.93, 2);
            expect(max.y).toBeCloseTo(-min.y, 6);
        }
    });

    it('are drawn where they were planned, beams and all', () => {
        const layer = new Layer(graph);
        // Off to one side of the middle, with a track to straddle.
        straight(layer, 0, 100, 0, [9, 9]);
        straight(layer, 0, 100, 0.9, [0, 0]);
        for (const y of [4, 8, 12]) straight(layer, 200, 300, y, [9, 9]);
        straight(layer, 200, 300, 0, [9, 9]);
        const piers = plan();
        const [portal, wide] = [
            piers.find(({ x }) => x < 100)!,
            piers.find(({ x }) => x > 200)!,
        ];
        expect(portal.columns).toHaveLength(2);
        expect(wide.columns.length).toBeGreaterThan(1);
        for (const pier of [portal, wide]) {
            for (const plain of [false, true]) {
                const mesh = new StructureMesh();
                addPier(mesh, pier, plain);
                const drawn = new Mesh(
                    mesh.geometry(),
                    new MeshBasicMaterial()
                );
                const ray = (from: Vector3, way: Vector3) =>
                    new Raycaster(from, way).intersectObject(drawn)[0]?.point;
                const { x, y, hx, hy, beam, columns } = pier;
                const across = (u: number, z: number) =>
                    new Vector3(x - hy * u, y + hx * u, z);
                for (const { at, foot } of columns) {
                    // From in front, at the height of a man.
                    const from = across(at, foot + 1.7);
                    from.x -= hx * 9;
                    from.y -= hy * 9;
                    const hit = ray(from, new Vector3(hx, hy, 0));
                    expect(hit).toBeDefined();
                    expect(hit!.distanceTo(from)).toBeLessThan(9);
                }
                const { from, to, bottom } = beam!;
                for (const part of [0.02, 0.5, 0.98]) {
                    const u = from + (to - from) * part;
                    const under = ray(
                        across(u, bottom - 0.5),
                        new Vector3(0, 0, 1)
                    );
                    expect(under?.z).toBeCloseTo(bottom, 6);
                    const over = ray(across(u, 20), new Vector3(0, 0, -1));
                    expect(over?.z).toBeCloseTo(pier.top, 6);
                }
            }
        }
    });
});
