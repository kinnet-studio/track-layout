import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { type BatchedMesh, PerspectiveCamera, Vector3 } from 'three';

import { TrackPaths } from '../src/three/detail/track-paths.js';
import { readTurnout } from '../src/three/detail/turnout.js';
import type { SegmentBatch } from '../src/three/segment-batch.js';
import { Site } from '../src/three/structure/site.js';
import { deckStations } from '../src/three/structure/stations.js';
import { type PartName, TrackScene } from '../src/three/track-scene.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';

let graph: TrackGraph;
let layer: Layer;
let infoSpy: ReturnType<typeof spyOn>;
const scenes: TrackScene[] = [];
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
    layer = new Layer(graph);
});
afterEach(() => {
    for (const ts of scenes.splice(0)) ts.dispose();
    infoSpy.mockRestore();
});

function sceneOf(its = graph): TrackScene {
    const ts = new TrackScene(its);
    scenes.push(ts);
    return ts;
}

/** Straight track from `x0` to `x1`, between two heights. */
const lay = (x0: number, x1: number, from: number, to: number, y = 0) =>
    layer.segment([x0, y], 0, [x1, y], 0, [from, to]);

/** Level, up 4 % and level again. */
const ramp = () => [
    lay(0, 60, 0, 0),
    lay(60, 140, 0, 3.2),
    lay(140, 200, 3.2, 3.2),
];

type Range = { vertexStart: number; vertexCount: number };

/** A geometry's vertices in a batch. */
function vertices(mesh: BatchedMesh, geometry: number): number[][] {
    const { vertexStart, vertexCount } = mesh.getGeometryRangeAt(
        geometry
    ) as unknown as Range;
    const p = mesh.geometry.getAttribute('position');
    return Array.from({ length: vertexCount }, (_, i) => {
        const at = vertexStart + i;
        return [p.getX(at), p.getY(at), p.getZ(at)];
    });
}

const segmentsOf = (its = graph) => [...its.trackCurveManager.livingEntities];

/** Every vertex of every segment, part by part. */
function drawn(ts: TrackScene) {
    return segmentsOf().map(n =>
        Object.entries(ts.partsOf(n)!).map(([part, { geometryId }]) => [
            n,
            part,
            vertices(ts.batchOf(part as PartName).mesh, geometryId),
        ])
    );
}

/** Along the top of segment `n`'s rails, west to east: `[x, z]`. */
function railTop(ts: TrackScene, n: number): [number, number][] {
    const { geometryId } = ts.partsOf(n)!.rails!;
    const top = new Map<number, number>();
    for (const [x, , z] of vertices(ts.batchOf('rails').mesh, geometryId))
        top.set(x!, Math.max(top.get(x!) ?? -Infinity, z!));
    return [...top].sort(([a], [b]) => a - b);
}

/** The sharpest corner along `points`, as a change of slope. */
function sharpest(points: [number, number][]): number {
    const slopes = points
        .slice(1)
        .map(([x, z], i) => (z - points[i]![1]) / (x - points[i]![0]));
    return Math.max(
        ...slopes.slice(1).map((slope, i) => Math.abs(slope - slopes[i]!))
    );
}

/** What is left of `points` once those in the same place are one. */
const joined = (points: [number, number][]) =>
    points.filter(([x], i) => i === 0 || x - points[i - 1]![0] > 1e-6);

describe('track where the gradient changes', () => {
    it.each<[string, () => number[]]>([
        ['up from level and level again', ramp],
        [
            'over a crest and through a dip',
            () => [
                lay(0, 80, 0, 3),
                lay(80, 160, 3, 0),
                lay(160, 240, 0, 2.4),
                lay(240, 300, 2.4, 2.4),
            ],
        ],
    ])('has no corner: %s', (_name, make) => {
        const laid = make();
        const ts = sceneOf();
        const along = joined(laid.flatMap(n => railTop(ts, n)));
        // It was 0.04 and more.
        expect(sharpest(along)).toBeLessThan(0.025);
        // Every joint is as high as it was.
        for (const n of laid) {
            const { elevation } =
                graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
            const top = railTop(ts, n).map(([, z]) => z - 0.15);
            expect(top[0]).toBeCloseTo(elevation.from, 5);
            expect(top.at(-1)).toBeCloseTo(elevation.to, 5);
        }
    });

    it('stays straight over a ramp of several segments', () => {
        const laid = [lay(0, 50, 0, 1), lay(50, 125, 1, 2.5)];
        const ts = sceneOf();
        for (const n of laid) expect(railTop(ts, n)).toHaveLength(2);
    });
});

describe('tracks that climb side by side', () => {
    it('leave level track together, however long each is, and fit a turnout', () => {
        const [length, turn] = [40, 40 / 300];
        const far: [number, number] = [
            300 * Math.sin(turn),
            300 * (1 - Math.cos(turn)),
        ];
        lay(-60, 0, 0, 0);
        const main = lay(0, 100, 0, 2.5);
        const branch = layer.segment([0, 0], 0, far, turn, [0, 0.025 * length]);
        const paths = new TrackPaths(graph);
        const [a, b] = [paths.path(main)!, paths.path(branch)!];
        for (let s = 0; s <= length; s++)
            expect(b.at(s).z).toBeCloseTo(a.at(s).z, 3);
        const { t0Joint } =
            graph.trackCurveManager.getTrackSegmentWithJoints(main)!;
        expect(readTurnout(graph, t0Joint, 'tangent')).not.toBeNull();
    });

    it('keep to one deck, whatever segments each is laid in', () => {
        const heights = (x: number) => 6 + 0.03 * Math.min(200, Math.max(0, x));
        const line = (y: number, ...xs: number[]) =>
            xs
                .slice(1)
                .map((x, i) => lay(xs[i]!, x, heights(xs[i]!), heights(x), y));
        const one = line(0, -60, 0, 200, 260);
        line(4, -60, 0, 40, 200, 260);
        const site = new Site(graph, new TrackPaths(graph));
        for (const n of one)
            for (const { left } of deckStations(
                site,
                n,
                0,
                site.path(n).length
            ))
                expect(left.edge).toBe('joined');
    });

    it('still cross on the level where they did, clear of the bends', () => {
        lay(-160, -100, 0, 0);
        const ramp = lay(-100, 100, 0, 4);
        lay(100, 160, 4, 7);
        const across = layer.segment(
            [-40, -20],
            0.4636,
            [40, 20],
            0.4636,
            [2, 2]
        );
        const crossings = new TrackPaths(graph).crossings(ramp);
        expect(crossings).toHaveLength(1);
        expect([crossings[0]!.a, crossings[0]!.b]).toContain(across);
    });
});

describe('the scene after an edit that changes a gradient', () => {
    /** The scene looks as one made now would. */
    const expectAfresh = (ts: TrackScene) =>
        expect(drawn(ts)).toEqual(drawn(sceneOf()));

    const jointBetween = (a: number, b: number) => {
        const ends = [a, b].map(n => {
            const { t0Joint, t1Joint } =
                graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
            return [t0Joint, t1Joint];
        });
        return ends[0]!.find(joint => ends[1]!.includes(joint))!;
    };

    it.each<[string, (laid: number[]) => unknown]>([
        [
            'segments added at its ends',
            () => [lay(-50, 0, 2, 0), lay(200, 250, 3.2, 5)],
        ],
        ['a segment removed', ([first]) => graph.removeTrackSegment(first!)],
        ['the middle one removed', laid => graph.removeTrackSegment(laid[1]!)],
        [
            'a joint raised',
            laid =>
                graph.setJointElevation(jointBetween(laid[1]!, laid[2]!), 1.5),
        ],
        [
            'a joint raised, and set back',
            laid => {
                const joint = jointBetween(laid[1]!, laid[2]!);
                graph.setJointElevation(joint, 1.5);
                graph.setJointElevation(joint, 3.2);
            },
        ],
        [
            'level track split',
            laid =>
                graph.insertJointIntoTrackSegmentUsingTrackNumber(
                    laid[0]!,
                    0.5
                ),
        ],
        [
            'removed and laid again',
            laid => {
                graph.removeTrackSegment(laid[2]!);
                graph.removeTrackSegment(laid[1]!);
                lay(60, 140, 0, 3.2);
                lay(140, 200, 3.2, 4);
            },
        ],
    ])('is as one made afresh: %s', (_name, edit) => {
        const laid = ramp();
        const ts = sceneOf();
        drawn(ts);
        edit(laid);
        expectAfresh(ts);
    });

    it('is right where a listener asks for the bounds during the edit', () => {
        ramp();
        const ts = sceneOf();
        ts.onChange(() => ts.bounds());
        lay(-50, 0, 2, 0);
        lay(200, 250, 3.2, 5);
        expect(ts.bounds().max.z).toBeGreaterThan(5);
        expectAfresh(ts);
    });

    it('is right after a layout is loaded over another', async () => {
        ramp();
        const saved = graph.serialize();
        const other = new TrackGraph();
        const before = new Layer(other);
        before.segment([0, 0], 0, [90, 0], 0, [0, 1]);
        const ts = sceneOf(other);
        await other.loadFromSerializedData(saved);
        graph = other;
        expect(segmentsOf()).toHaveLength(3);
        expectAfresh(ts);
    });

    it('builds a neighbour again only where its slope changed', () => {
        const [first, middle, last] = ramp();
        const beyond = lay(200, 260, 3.2, 5);
        const ts = sceneOf();
        const parts = () =>
            [first, middle, last, beyond].map(n => ts.partsOf(n!));
        const before = parts();
        // On from level to level: nothing bends.
        graph.setSegmentStyle(last!, { electrified: true });
        const after = parts();
        expect(after.map((its, i) => its === before[i])).toEqual([
            true,
            true,
            false,
            true,
        ]);
        // Now the middle and the last go on up together.
        graph.setJointElevation(jointBetween(last!, beyond), 6);
        expect(parts().map((its, i) => its === after[i])).toEqual([
            true,
            false,
            false,
            false,
        ]);
    });

    it('follows before it is rendered, from above too', () => {
        const laid = ramp();
        const ts = sceneOf();
        const { mesh } = ts.batchOf('rails');
        const count = () => mesh.instanceCount;
        expect(count()).toBe(3);
        graph.removeTrackSegment(laid[1]!);
        // As three does at the start of a render.
        ts.scene.onBeforeRender(
            ...([
                null,
                ts.scene,
                new PerspectiveCamera(),
                null,
            ] as unknown as Parameters<typeof ts.scene.onBeforeRender>)
        );
        expect(count()).toBe(2);
    });

    it('takes the detail and what it stands on along', () => {
        const laid = ramp();
        lay(200, 260, 3.2, 5);
        const ts = sceneOf();
        const camera = new Vector3(130, 0, 30);
        const settled = (its: TrackScene) => {
            for (let i = 0; its.updateDetail(camera); i++)
                expect(i).toBeLessThan(5000);
            const { _detail: detail, _structures: structures } =
                its as unknown as {
                    _detail: Record<'rails' | 'sleepers', SegmentBatch>;
                    _structures: Record<
                        'girders' | 'piers' | 'banks',
                        SegmentBatch
                    >;
                };
            return [
                detail.rails,
                detail.sleepers,
                structures.girders,
                structures.piers,
                structures.banks,
            ].map(({ mesh }) => shown(mesh));
        };
        const before = settled(ts);
        // Only the slope at its far joint tells the middle one.
        graph.removeTrackSegment(laid[2]!);
        lay(140, 200, 3.2, 6);
        const after = settled(ts);
        expect(after).not.toEqual(before);
        expect(after).toEqual(settled(sceneOf()));
    });
});

/** Each visible thing in a batch, by its vertices, to 1 mm. */
function shown(mesh: BatchedMesh): string[] {
    const { _instanceInfo: instances } = mesh as BatchedMesh & {
        _instanceInfo: { active: boolean; visible: boolean }[];
    };
    return instances
        .flatMap(({ active, visible }, id) =>
            active && visible
                ? [
                      vertices(mesh, mesh.getGeometryIdAt(id)!)
                          .map(p => p.map(v => (v + 0).toFixed(3)).join(','))
                          .join(' '),
                  ]
                : []
        )
        .sort();
}
