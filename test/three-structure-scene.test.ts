import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { type BatchedMesh, Box3, Matrix4, Vector3 } from 'three';

import type { SegmentBatch } from '../src/three/segment-batch.js';
import { TrackScene } from '../src/three/track-scene.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';

let graph: TrackGraph;
let scene: TrackScene;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
    scene = new TrackScene(graph);
});
afterEach(() => {
    scene.dispose();
    infoSpy.mockRestore();
});

const NAMES = ['girders', 'piers', 'banks', 'tunnels'] as const;
const NOTHING = { girders: [], piers: [], banks: [], tunnels: [] };
type Batches = Record<(typeof NAMES)[number], SegmentBatch>;
const batches = (ts = scene) =>
    (ts as unknown as { _structures: Batches | null })._structures;

const CAMERA = new Vector3(50, 0, 60);

/** Updates until there is nothing left to build. */
function settle(ts = scene, camera = CAMERA, pixel = 0): void {
    let updates = 1;
    while (ts.updateDetail(camera, pixel)) {
        updates++;
        expect(updates).toBeLessThan(5000);
    }
}

/** The boxes of what a batch shows, as text to compare. */
function shown({ mesh }: SegmentBatch): string[] {
    const found: string[] = [];
    // three gives no list of a batch's instances.
    const { _instanceInfo: instances } = mesh as BatchedMesh & {
        _instanceInfo: { active: boolean; visible: boolean }[];
    };
    instances.forEach(({ active, visible }, id) => {
        if (!active || !visible) return;
        const geometry = mesh.getGeometryIdAt(id)!;
        const box = mesh.getBoundingBoxAt(geometry, new Box3())!;
        const range = mesh.getGeometryRangeAt(geometry)!;
        expect(mesh.getMatrixAt(id, new Matrix4())).toEqual(new Matrix4());
        found.push(
            [...box.min.toArray(), ...box.max.toArray()]
                .map(v => (Math.round(v * 100) / 100 + 0).toFixed(2))
                .concat(String(range.indexCount))
                .join(' ')
        );
    });
    return found.sort();
}
const drawn = (ts = scene) =>
    Object.fromEntries(NAMES.map(name => [name, shown(batches(ts)![name])]));

const straight = (
    layer: Layer,
    from: number,
    to: number,
    y = 0,
    heights: [number, number] = [6, 6]
) => layer.segment([from, y], 0, [to, y], 0, heights);

/** What a scene made now would draw. */
function afresh(ground: Parameters<TrackScene['setGround']>[0] = null) {
    const other = new TrackScene(graph);
    other.setGround(ground);
    settle(other);
    const all = drawn(other);
    other.dispose();
    return all;
}

describe('what raised track stands on, in the scene', () => {
    it('is there only while orbiting', () => {
        straight(new Layer(graph), 0, 280, 0, [-7, 7]);
        const children = scene.scene.children.length;
        expect(batches()).toBeNull();
        settle();
        const names = scene.scene.children.map(({ name }) => name);
        for (const name of NAMES) {
            expect(names).toContain(`batch:${name}`);
            expect(drawn()[name]!.length).toBeGreaterThan(0);
        }
        const freed: string[] = [];
        for (const name of NAMES) {
            const { geometry } = batches()![name].mesh;
            geometry.addEventListener('dispose', () => freed.push(name));
        }
        scene.clearDetail();
        expect(freed).toEqual([...NAMES]);
        expect(batches()).toBeNull();
        expect(scene.scene.children).toHaveLength(children);
    });

    it('is nothing for track on the ground', () => {
        straight(new Layer(graph), 0, 140, 0, [0, 0]);
        settle();
        expect(drawn()).toEqual(NOTHING);
    });

    it('is plain from afar', () => {
        straight(new Layer(graph), 0, 100);
        settle(scene, CAMERA, 0.001);
        const near = drawn();
        settle(scene, new Vector3(50, 0, 400), 0.001);
        const far = drawn();
        expect(far.girders).toHaveLength(near.girders!.length);
        expect(far.piers).toHaveLength(near.piers!.length);
        expect(far).not.toEqual(near);
        settle(scene, CAMERA, 0.001);
        expect(drawn()).toEqual(near);
    });

    it('follows the ground', () => {
        straight(new Layer(graph), 0, 100);
        settle();
        const flat = drawn();
        const hill = { getHeight: (x: number) => Math.max(0, x / 12) };
        scene.setGround(hill);
        settle();
        const { girders, banks } = drawn();
        expect(banks!.length).toBeGreaterThan(0);
        expect(girders).not.toEqual(flat.girders!);
        expect(drawn()).toEqual(afresh(hill));
        scene.setGround(null);
        settle();
        expect(drawn()).toEqual(flat);
    });

    it('tells the view to draw when the ground changes', () => {
        let calls = 0;
        scene.onChange(() => calls++);
        scene.setGround({ getHeight: () => 1 });
        expect(calls).toBe(1);
    });

    it('tells the view to draw when photographs arrive', () => {
        let calls = 0;
        scene.onChange(() => calls++);
        scene.setScans(null);
        expect(calls).toBe(1);
    });

    it('shows the old until the new is ready', () => {
        const layer = new Layer(graph);
        for (let i = 0; i < 6; i++) straight(layer, 40 * i, 40 * (i + 1));
        settle();
        const before = drawn();
        straight(layer, 0, 240, 4);
        // Time stands still, so each update builds one thing.
        const now = spyOn(performance, 'now').mockImplementation(() => 0);
        let first = true;
        now.mockImplementation(() => ((first = !first) ? 1e6 : 0));
        for (let i = 0; i < 2000; i++) {
            const more = scene.updateDetail(CAMERA);
            const at = drawn();
            expect(at.girders!.length).toBeGreaterThanOrEqual(
                before.girders!.length
            );
            expect(at.piers!.length).toBeGreaterThanOrEqual(
                before.piers!.length
            );
            if (!more) break;
        }
        now.mockRestore();
        settle();
        expect(drawn()).toEqual(afresh());
    });

    const HEIGHTS = {
        raised: [0, 1, 4, 6, 6, 9],
        sunken: [0, -1, -4, -6, -6, -9],
        both: [6, 0, 0, -4, -6, -6],
        shallow: [0, -4.8, -5, -5, -5.1, 1],
    };
    for (const [name, heights] of Object.entries(HEIGHTS)) {
        it(`is the same after edits as made afresh: ${name}`, () => {
            // A repeatable shuffle.
            let seed = 7;
            const random = (below: number) => {
                seed = (seed * 48271) % 2147483647;
                return seed % below;
            };
            const layer = new Layer(graph);
            const laid: number[] = [];
            for (let i = 0; i < 60; i++) {
                const living = [...graph.trackCurveManager.livingEntities];
                const what = random(3);
                if (what === 0 && living.length > 6) {
                    graph.removeTrackSegment(living[random(living.length)]!);
                } else {
                    const from = 40 * random(6);
                    const y = 4 * random(4);
                    const height = () => heights[random(heights.length)]!;
                    laid.push(
                        layer.segment(
                            [from, y],
                            0,
                            [from + 40, what === 1 ? 4 * random(4) : y],
                            0,
                            [height(), height()]
                        )
                    );
                }
                // Now and then the next edit comes while it is still building.
                if (random(3) === 0) scene.updateDetail(CAMERA);
                else settle();
                if (i % 6 !== 5) continue;
                settle();
                expect(drawn()).toEqual(afresh());
            }
        }, 20_000);
    }

    it('carries on when everything goes before it is built', () => {
        const layer = new Layer(graph);
        for (let i = 0; i < 60; i++) straight(layer, 0, 200, 12 * i);
        expect(scene.updateDetail(CAMERA, 0)).toBe(true);
        for (const n of [...graph.trackCurveManager.livingEntities])
            graph.removeTrackSegment(n);
        settle();
        expect(drawn()).toEqual(NOTHING);
        // Nor is anything hidden left behind.
        for (const name of NAMES)
            expect(batches()![name].stats.liveInstances).toBe(0);

        const again = new Layer(graph);
        for (let i = 0; i < 10; i++) straight(again, 0, 200, 12 * i);
        expect(scene.updateDetail(CAMERA, 0)).toBe(true);
        const hills = { getHeight: (x: number) => x / 100 };
        scene.setGround(hills);
        graph.removeTrackSegment(graph.trackCurveManager.livingEntities[9]!);
        settle();
        expect(drawn()).toEqual(afresh(hills));
    });

    it('builds a layout that is still loading', async () => {
        const from = new TrackGraph();
        const layer = new Layer(from);
        for (let k = 0; k < 4; k++) {
            for (let i = 0; i < 40; i++)
                straight(layer, 30 * i, 30 * (i + 1), 12 * k);
        }
        const camera = new Vector3(300, 12, 60);
        scene.updateDetail(camera, 0);
        let frames = 0;
        await graph.loadFromSerializedData(from.serialize(), {
            yieldToFrame: async () => {
                frames++;
                // Each frame builds all it can of what is there.
                settle(scene, camera);
            },
        });
        expect(frames).toBeGreaterThan(1);
        settle(scene, camera);
        expect(drawn()).toEqual(afresh());
    }, 20_000);
});

describe('where the ground is open, in the scene', () => {
    /** Over all openings, the least and most x. */
    const span = (ts = scene) => {
        const xs = ts.openings.flatMap(opening =>
            opening.filter((_, i) => i % 2 === 0)
        );
        return [Math.min(...xs), Math.max(...xs)];
    };

    it('is over cuttings, while orbiting', () => {
        straight(new Layer(graph), 0, 200, 0, [0, -10]);
        const told: number[] = [];
        const off = scene.onOpeningsChange(() =>
            told.push(scene.openings.length)
        );
        expect(scene.openings).toEqual([]);
        settle();
        // Once it is all built, and not again while nothing changes.
        expect(told).toEqual([scene.openings.length]);
        expect(scene.openings.length).toBeGreaterThan(0);
        expect(span()[0]).toBeCloseTo(3.9, 1);
        expect(span()[1]).toBeCloseTo(100.1, 1);
        settle(scene, new Vector3(0, 0, 90));
        expect(told).toHaveLength(1);
        scene.clearDetail();
        expect(scene.openings).toEqual([]);
        expect(told.at(-1)).toBe(0);
        expect(told).toHaveLength(2);
        off();
        settle();
        expect(told).toHaveLength(2);
    });

    it('follows edits and the ground, and is quiet about others', () => {
        const layer = new Layer(graph);
        const n = straight(layer, 0, 100, 0, [-3, -3]);
        settle();
        let calls = 0;
        scene.onOpeningsChange(() => calls++);
        const before = scene.openings;
        straight(layer, 0, 100, 10, [6, 6]);
        settle();
        expect(calls).toBe(0);
        expect(scene.openings).toBe(before);
        const further = straight(layer, 100, 160, 0, [-3, -3]);
        settle();
        expect(calls).toBe(1);
        expect(span()[1]).toBeCloseTo(161.2, 3);
        graph.removeTrackSegment(further);
        settle();
        expect(calls).toBe(2);
        expect(span()[1]).toBeCloseTo(101.2, 3);
        // Not over the other track, which is at -10 on the board.
        const hill = (x: number, y: number) => (x < 50 && y > -5 ? 10 : 0);
        scene.setGround({ getHeight: hill });
        settle();
        expect(calls).toBe(3);
        expect(span()[0]).toBeCloseTo(49.8, 1);
        scene.setGround({ getHeight: () => -3 });
        settle();
        expect(scene.openings).toEqual([]);
        expect(calls).toBe(4);
        graph.removeTrackSegment(n);
        settle();
        expect(calls).toBe(4);
    });

    it('is nowhere for track that is all in tunnels', () => {
        const layer = new Layer(graph);
        straight(layer, 0, 100, 0, [-10, -10]);
        straight(layer, 100, 200, 0, [-10, -10]);
        settle();
        expect(drawn().tunnels!.length).toBeGreaterThan(0);
        expect(scene.openings).toEqual([]);
    });
});

describe('the masts of the overhead wire', () => {
    /** How many masts segment `n` has, and whether there is a wire. */
    const masts = (n: number) => {
        const handle = scene.partsOf(n)!.catenary!;
        const { mesh } = scene.batchOf('catenary');
        const ranges = mesh as BatchedMesh;
        const { start, count } = ranges.getGeometryRangeAt(
            ranges.getGeometryIdAt(handle.instanceId)!
        )!;
        const index = mesh.geometry.getIndex()!;
        const at = mesh.geometry.getAttribute('position');
        const tops = new Set<string>();
        let wire = false;
        const path = graph.getSegmentHeights(n)!;
        for (let i = start; i < start + count; i++) {
            const v = index.getX(i);
            const up = at.getZ(v) - Math.min(path.from, path.to);
            if (Math.abs(up - 5.65) < 0.03) wire = true;
            else if (Math.abs(up - 6.5) < 1e-4)
                tops.add(Math.round(at.getX(v) / 5).toString());
        }
        return { masts: tops.size, wire };
    };

    it('go in a tunnel, but not for the view straight down', () => {
        const layer = new Layer(graph);
        const deep = straight(layer, 0, 100, 0, [-10, -10]);
        const high = straight(layer, 0, 100, 50, [6, 6]);
        for (const n of [deep, high])
            graph.setSegmentStyle(n, { electrified: true });
        const all = { masts: 5, wire: true };
        expect(masts(deep)).toEqual(all);
        settle();
        expect(masts(deep)).toEqual({ masts: 0, wire: true });
        expect(masts(high)).toEqual(all);
        // Out of the ground again.
        scene.setGround({ getHeight: () => -10 });
        settle();
        expect(masts(deep)).toEqual(all);
        scene.setGround({ getHeight: x => (x < 60 ? 0 : -10) });
        settle();
        expect(masts(deep)).toEqual({ masts: 2, wire: true });
        scene.clearDetail();
        expect(masts(deep)).toEqual(all);
    });
});
