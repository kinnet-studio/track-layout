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

const NAMES = ['girders', 'piers', 'banks'] as const;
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
        straight(new Layer(graph), 0, 140, 0, [0, 7]);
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
        expect(drawn()).toEqual({ girders: [], piers: [], banks: [] });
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

    it('is the same after edits as made afresh', () => {
        // A repeatable shuffle.
        let seed = 7;
        const random = (below: number) => {
            seed = (seed * 48271) % 2147483647;
            return seed % below;
        };
        const layer = new Layer(graph);
        const heights = [0, 1, 4, 6, 6, 9];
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

    it('carries on when everything goes before it is built', () => {
        const layer = new Layer(graph);
        for (let i = 0; i < 60; i++) straight(layer, 0, 200, 12 * i);
        expect(scene.updateDetail(CAMERA, 0)).toBe(true);
        for (const n of [...graph.trackCurveManager.livingEntities])
            graph.removeTrackSegment(n);
        settle();
        expect(drawn()).toEqual({ girders: [], piers: [], banks: [] });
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
