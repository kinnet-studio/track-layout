import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Box3, Vector3 } from 'three';

import { readTurnout } from '../src/three/detail/turnout.js';
import type { SegmentBatch } from '../src/three/segment-batch.js';
import { TrackScene } from '../src/three/track-scene.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer, layDiamond, layScissors, laySlip } from './junction-layouts.js';

const EAST = { x: 1, y: 0 };
const GAUGE = 1.067;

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

const joint = (x: number, y = 0, height = 0) =>
    graph.createNewEmptyJoint({ x, y }, EAST, height);
function connect(a: number, b: number, gauge = GAUGE): number {
    const p = graph.getJoint(a)!.position;
    const q = graph.getJoint(b)!.position;
    const middle = (p.x + q.x) / 2;
    const controls =
        p.y === q.y
            ? [{ x: middle, y: p.y }]
            : [
                  { x: middle, y: p.y },
                  { x: middle, y: q.y },
              ];
    expect(graph.connectJoints(a, b, controls, gauge)).toBe(true);
    return graph.getJoint(a)!.connections.get(b)!;
}

const camera = (x: number, y = 0, z = 20) => new Vector3(x, y, z);
const radius = () => scene.materials.uniforms.uDetailRadius.value;

/** Updates until there is nothing left to build. */
function settle(at: Vector3, ts = scene, pixel?: number): number {
    let updates = 1;
    while (ts.updateDetail(at, pixel)) {
        updates++;
        expect(updates).toBeLessThan(2000);
    }
    return updates;
}

type Batches = { rails: SegmentBatch; sleepers: SegmentBatch };
const batches = (ts = scene) =>
    (ts as unknown as { _detail: Batches | null })._detail;

/** The box of every piece of detail, sorted, as text to compare. */
function pieces(batch: SegmentBatch): string[] {
    const live = (batch as unknown as { live: Map<number, unknown> }).live;
    const found = [...live.keys()]
        .map(id => {
            const box = batch.mesh.getBoundingBoxAt(id, new Box3())!;
            const range = batch.mesh.getGeometryRangeAt(id)!;
            return [...box.min.toArray(), ...box.max.toArray()]
                .map(v => (v + 0).toFixed(3))
                .concat(String(range.indexCount))
                .join(' ');
        })
        .sort();
    // Nothing is drawn twice.
    expect(new Set(found).size).toBe(found.length);
    return found;
}
const drawn = (ts = scene) => ({
    rails: pieces(batches(ts)!.rails),
    sleepers: pieces(batches(ts)!.sleepers),
});
/** The detail's extent along x. */
function reach(batch: SegmentBatch): [number, number] {
    const xs = pieces(batch).map(p => p.split(' ').map(Number));
    return [Math.min(...xs.map(b => b[0]!)), Math.max(...xs.map(b => b[3]!))];
}

/** What a new scene of the same graph draws from the same place. */
function fresh(at: Vector3): ReturnType<typeof drawn> {
    const ts = new TrackScene(graph);
    settle(at, ts);
    const all = drawn(ts);
    ts.dispose();
    return all;
}

/** A straight line with a right-hand turnout at (0, 0), and its joints. */
function junction() {
    const before = joint(-60);
    const toe = joint(0);
    const through = joint(60);
    const branch = joint(60, 8);
    return {
        toe,
        through,
        branch,
        approach: connect(before, toe),
        main: connect(toe, through),
        diverging: connect(toe, branch),
    };
}

describe('TrackScene.updateDetail', () => {
    it('adds nothing to the scene until it is called', () => {
        connect(joint(0), joint(60));
        expect(scene.scene.children).toHaveLength(7);
        expect(radius()).toBe(0);
        settle(camera(30));
        expect(scene.scene.children.map(c => c.name).slice(7)).toEqual([
            'batch:detailSleepers',
            'batch:detailRails',
            'batch:girders',
            'batch:piers',
            'batch:banks',
            'batch:tunnels',
        ]);
        expect(radius()).toBe(150);
    });

    it('draws both rails and every sleeper of a plain segment', () => {
        connect(joint(0), joint(60));
        settle(camera(30));
        const { rails, sleepers } = batches()!;
        expect(reach(rails)).toEqual([0, 60]);
        // 100 sleepers, evenly spread: 0.3 m in from each end.
        const [from, to] = reach(sleepers);
        expect(from).toBeCloseTo(0.3 - 0.12, 3);
        expect(to).toBeCloseTo(59.7 + 0.12, 3);
        expect(sleepers.stats.liveVertices).toBe(100 * 20);
    });

    it('builds only what is near the camera of a very long segment', () => {
        connect(joint(0), joint(5000));
        settle(camera(2500));
        const [from, to] = reach(batches()!.rails);
        expect(from).toBeGreaterThan(2500 - 230);
        expect(from).toBeLessThan(2500 - 150);
        expect(to).toBeGreaterThan(2500 + 150);
        expect(to).toBeLessThan(2500 + 230);
    });

    it('never shows detail where it is not built yet', () => {
        for (let i = 0; i < 12; i++) {
            connect(joint(0, i * 5), joint(400, i * 5));
        }
        const at = camera(200, -30);
        // Make every update stop after one piece of work.
        let clock = 0;
        const now = spyOn(performance, 'now').mockImplementation(
            () => (clock += 1000)
        );
        const shown = new Set<number>();
        let updates = 0;
        while (scene.updateDetail(at)) {
            expect(++updates).toBeLessThan(2000);
            expect(radius()).toBeLessThanOrEqual(150);
            shown.add(Math.round(radius()));
            const boxes = drawn().rails.map(p => p.split(' ').map(Number));
            for (let i = 0; i < 12; i++) {
                for (let x = 1; x < 400; x += 7) {
                    const p = new Vector3(x, -i * 5, 0);
                    if (p.distanceTo(at) >= radius()) continue;
                    expect(
                        boxes.some(
                            b =>
                                b[0]! <= x &&
                                b[3]! >= x &&
                                b[1]! <= p.y &&
                                b[4]! >= p.y
                        )
                    ).toBe(true);
                }
            }
        }
        now.mockRestore();
        // It widens as it goes.
        expect(shown.size).toBeGreaterThan(5);
        expect(updates).toBeGreaterThan(50);
        expect(radius()).toBe(150);
        expect(drawn()).toEqual(fresh(at));
    });

    it('builds more a frame where frames take long, but not after a rest', () => {
        for (let i = 0; i < 12; i++) {
            connect(joint(0, i * 5), joint(400, i * 5));
        }
        const at = camera(200, -30);
        let clock = 0;
        // Every look at the clock takes a millisecond.
        const now = spyOn(performance, 'now').mockImplementation(
            () => (clock += 1)
        );
        const built = () => batches()!.rails.stats.liveInstances;
        /** How much each update builds, when they are `gap` ms apart. */
        const run = (gap: number): number[] => {
            scene.clearDetail();
            const steps: number[] = [];
            let before = 0;
            let more = true;
            while (more) {
                clock += gap;
                more = scene.updateDetail(at);
                steps.push(built() - before);
                before = built();
            }
            return steps;
        };
        const quick = run(10);
        const slow = run(50);
        const slower = run(5000);
        now.mockRestore();
        expect(slow.length).toBeLessThan(quick.length / 2);
        // There is a limit, so that the view still answers.
        expect(slower.length).toBeGreaterThan(5);
        // Nothing was being built before the first.
        expect(slower[0]).toBe(quick[0]!);
    });

    it('drops detail the camera has left behind', () => {
        connect(joint(0), joint(5000));
        settle(camera(200));
        settle(camera(4800));
        expect(reach(batches()!.rails)[0]).toBeGreaterThan(4500);
        settle(camera(20000));
        expect(batches()!.rails.stats.liveInstances).toBe(0);
        expect(batches()!.sleepers.stats.liveInstances).toBe(0);
    });

    it('keeps detail while the camera moves about a little', () => {
        connect(joint(0), joint(5000));
        settle(camera(2500));
        const add = spyOn(batches()!.rails, 'add');
        settle(camera(2505));
        settle(camera(2500));
        settle(camera(2495));
        expect(add).not.toHaveBeenCalled();
    });

    it('draws a turnout in place of the plain ends of its branches', () => {
        const { main, diverging } = junction();
        settle(camera(20));
        const turnout = drawn();
        // The approach's two stretches, the turnout, and the rest of each
        // branch: 60 m in two stretches, and a little over 60 m in three.
        expect(turnout.rails).toHaveLength(2 + 1 + 2 + 3);
        expect(turnout.sleepers).toHaveLength(2 + 1 + 2 + 3);
        // No rail is drawn twice: one main and one diverging pair remain.
        const starts = turnout.rails
            .map(p => Number(p.split(' ')[0]))
            .filter(x => x > 1)
            .sort((a, b) => a - b);
        expect(starts[0]!).toBeGreaterThan(12);
        expect([main, diverging].every(n => n >= 0)).toBe(true);
    });

    it('draws a turnout once where both branches come into range before it', () => {
        junction();
        // Past the turnout, so each branch is nearer than it is, and with
        // the clock stopped, so one update does everything.
        const now = spyOn(performance, 'now').mockImplementation(() => 0);
        expect(settle(camera(50))).toBe(1);
        now.mockRestore();
        expect(drawn().rails).toHaveLength(2 + 1 + 2 + 3);
    });

    it('counts a turnout’s long sleepers as not built yet', () => {
        // A flat branch: the sleepers run on well past the rails.
        const toe = joint(0);
        connect(toe, joint(400));
        connect(toe, joint(400, 60));
        const plan = readTurnout(graph, toe, 'tangent')!;
        const ends = plan.sleepers.map(s => new Vector3(s.to.x, s.to.y, s.z));
        const last = Math.max(...ends.map(p => p.x));
        const rails = Math.max(
            ...plan.rails.flatMap(r => r.rows.map(row => row.x))
        );
        expect(last).toBeGreaterThan(rails + 3.5);
        // Make every update stop after one piece of work.
        let clock = 0;
        const now = spyOn(performance, 'now').mockImplementation(
            () => (clock += 1000)
        );
        const at = camera(last + 60, 0, 1);
        const nearest = Math.min(...ends.map(p => p.distanceTo(at)));
        let unbuilt = 0;
        let more = true;
        while (more) {
            more = scene.updateDetail(at);
            const built = drawn().sleepers.some(
                p => Number(p.split(' ')[0]) < 1
            );
            if (built) continue;
            expect(radius()).toBeLessThanOrEqual(nearest);
            unbuilt++;
        }
        now.mockRestore();
        expect(unbuilt).toBeGreaterThan(2);
        expect(radius()).toBe(150);
    });

    it('draws plain rails to the joint where the turnout cannot be built', () => {
        const toe = joint(0);
        connect(toe, joint(60));
        connect(toe, joint(60, 8), 1.435);
        settle(camera(20));
        const starts = drawn().rails.map(p => Number(p.split(' ')[0]));
        expect(starts.filter(x => Math.abs(x) < 0.01)).toHaveLength(2);
        expect(radius()).toBe(150);
    });

    it('stands slab blocks under the rails instead of sleepers', () => {
        const n = connect(joint(0), joint(60));
        graph.setSegmentStyle(n, { trackStyle: 'slab' });
        settle(camera(30));
        expect(batches()!.sleepers.stats.liveVertices).toBe(200 * 20);
    });

    it('goes with clearDetail, and comes back', () => {
        junction();
        settle(camera(20));
        const before = drawn();
        scene.clearDetail();
        expect(scene.scene.children).toHaveLength(7);
        expect(radius()).toBe(0);
        settle(camera(20));
        expect(drawn()).toEqual(before);
        expect(radius()).toBe(150);
    });
});

describe('coarse detail', () => {
    /** A pixel covers 3 cm at 30 m. */
    const PIXEL = 0.001;
    const FINE = 22 * 2;
    const COARSE = 6 * 2;

    /** Every stretch of rail: how far it is from `at`, and its triangles. */
    function stretches(at: Vector3): { away: number; triangles: number }[] {
        return pieces(batches()!.rails).map(p => {
            const [x0, y0, z0, x1, y1, z1, indices] = p.split(' ').map(Number);
            const box = new Box3(
                new Vector3(x0, y0, z0),
                new Vector3(x1, y1, z1)
            );
            return {
                // Measured to the ballast's sides, a little beyond the rails.
                away: box.expandByScalar(1.8).distanceToPoint(at),
                triangles: indices! / 3,
            };
        });
    }

    it('starts where a pixel covers more than 3 cm', () => {
        connect(joint(0), joint(600));
        const at = camera(300, 0, 5);
        settle(at, scene, PIXEL);
        const found = stretches(at);
        expect(found.length).toBeGreaterThan(8);
        for (const { away, triangles } of found) {
            if (away < 28) expect(triangles).toBe(FINE);
            if (away > 32) expect(triangles).toBe(COARSE);
        }
        expect(found.some(f => f.triangles === FINE)).toBe(true);
        expect(found.some(f => f.triangles === COARSE)).toBe(true);
        expect(radius()).toBe(150);
    });

    it('starts twice as far away on a screen twice as sharp', () => {
        connect(joint(0), joint(600));
        const at = camera(300, 0, 5);
        const fine = (pixel: number) => {
            settle(at, scene, pixel);
            const found = stretches(at).filter(f => f.triangles === FINE);
            return Math.max(...found.map(f => f.away));
        };
        expect(fine(PIXEL)).toBeLessThan(32);
        const twice = fine(PIXEL / 2);
        expect(twice).toBeGreaterThan(32);
        expect(twice).toBeLessThan(62);
    });

    it('turns fine as the camera nears, and coarse once it is well away', () => {
        connect(joint(0), joint(600));
        settle(camera(100, 0, 5), scene, PIXEL);
        const near = camera(300, 0, 5);
        settle(near, scene, PIXEL);
        // Track left behind stays a while, so look only at what shows.
        const showing = () => stretches(near).filter(f => f.away < 150);
        const arrived = showing();
        scene.clearDetail();
        settle(near, scene, PIXEL);
        expect(arrived).toEqual(showing());
        // A little further, nothing changes; further still, it does.
        const add = spyOn(batches()!.rails, 'add');
        settle(camera(302, 0, 5), scene, PIXEL);
        settle(camera(298, 0, 5), scene, PIXEL);
        settle(near, scene, PIXEL);
        expect(add).not.toHaveBeenCalled();
        settle(camera(300, 0, 60), scene, PIXEL);
        expect(add).toHaveBeenCalled();
        expect(
            stretches(near).every(({ triangles }) => triangles === COARSE)
        ).toBe(true);
    });

    it('never leaves a gap while it changes', () => {
        connect(joint(0), joint(600));
        settle(camera(300, 0, 100), scene, PIXEL);
        const whole = drawn().rails.length;
        // Every update stops after one piece of work.
        let clock = 0;
        const now = spyOn(performance, 'now').mockImplementation(
            () => (clock += 1000)
        );
        for (const z of [5, 100]) {
            let updates = 0;
            while (scene.updateDetail(camera(300, 0, z), PIXEL)) {
                expect(++updates).toBeLessThan(100);
                expect(drawn().rails.length).toBeGreaterThanOrEqual(whole);
                expect(radius()).toBeGreaterThan(100);
            }
            expect(updates).toBeGreaterThan(1);
        }
        now.mockRestore();
        expect(radius()).toBe(150);
    });

    it('draws a double slip with under a third of the triangles', () => {
        laySlip(new Layer(graph), 8, 112);
        const at = camera(0, 0, 60);
        const total = () => batches()!.rails.stats.liveIndices / 3;
        settle(at);
        const fine = total();
        scene.clearDetail();
        settle(at, scene, PIXEL);
        expect(total()).toBeLessThan(fine / 3);
        expect(total()).toBeGreaterThan(fine / 20);
    });
});

describe('the simple track under the detail', () => {
    /** Which simple parts of segment `n` are drawn. */
    function shown(n: number): string[] {
        const parts = scene.partsOf(n)!;
        return (Object.keys(parts) as (keyof typeof parts)[])
            .filter(part =>
                scene.batchOf(part).mesh.getVisibleAt(parts[part]!.instanceId)
            )
            .sort();
    }
    const ALL = ['ballast', 'ballastSleepers', 'rails'];

    it('is not drawn where every bit of it would be hidden', () => {
        const near = connect(joint(0), joint(60));
        const across = connect(joint(60), joint(200));
        const far = connect(joint(400), joint(460));
        expect([near, across, far].map(shown)).toEqual([ALL, ALL, ALL]);
        settle(camera(0));
        expect([near, across, far].map(shown)).toEqual([['ballast'], ALL, ALL]);
        // The hand-over starts at four fifths of the radius.
        settle(camera(-90));
        expect(shown(near)).toEqual(ALL);
        settle(camera(400));
        expect([near, across, far].map(shown)).toEqual([ALL, ALL, ['ballast']]);
        scene.clearDetail();
        expect([near, across, far].map(shown)).toEqual([ALL, ALL, ALL]);
    });

    it('shows until the detail over it is built', () => {
        for (let i = 0; i < 12; i++) {
            connect(joint(0, i * 5), joint(60, i * 5));
        }
        const all = [...graph.trackCurveManager.livingEntities];
        let clock = 0;
        const now = spyOn(performance, 'now').mockImplementation(
            () => (clock += 1000)
        );
        const at = camera(30, -30);
        while (scene.updateDetail(at)) {
            for (const n of all) {
                if (shown(n).length > 1) continue;
                const { ballast } = scene.partsOf(n)!;
                const box = scene
                    .batchOf('ballast')
                    .mesh.getBoundingBoxAt(ballast!.geometryId, new Box3())!;
                const corners = [box.min.x, box.max.x].flatMap(x =>
                    [box.min.y, box.max.y].map(y => new Vector3(x, y, 0))
                );
                for (const p of corners) {
                    expect(p.distanceTo(at)).toBeLessThan(0.8 * radius());
                }
            }
        }
        now.mockRestore();
        expect(all.map(shown)).toEqual(all.map(() => ['ballast']));
    });

    it('hides on slab too, and after an edit', () => {
        const n = connect(joint(0), joint(60));
        settle(camera(30));
        expect(shown(n)).toEqual(['ballast']);
        graph.setSegmentStyle(n, { trackStyle: 'slab' });
        expect(shown(n)).toEqual(['rails', 'slab', 'slabSleepers']);
        settle(camera(30));
        expect(shown(n)).toEqual(['slab']);
    });
});

describe('detail after an edit', () => {
    const at = camera(20);

    it('follows a segment added, making a turnout', () => {
        const toe = joint(0);
        connect(joint(-60), toe);
        connect(toe, joint(60));
        settle(at);
        const plain = drawn();
        connect(toe, joint(60, 8));
        settle(at);
        expect(drawn()).not.toEqual(plain);
        expect(drawn()).toEqual(fresh(at));
    });

    it('follows a segment removed, unmaking a turnout', () => {
        const { diverging } = junction();
        settle(at);
        graph.removeTrackSegment(diverging);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
        expect(drawn().rails).toHaveLength(4);
    });

    it('follows a split, a new style and a new height', () => {
        const { main, approach, through } = junction();
        settle(at);
        graph.setSegmentStyle(approach, { trackStyle: 'slab' });
        settle(at);
        expect(drawn()).toEqual(fresh(at));
        graph.setJointElevation(through, 1);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
        graph.setJointElevation(through, 0);
        graph.insertJointIntoTrackSegmentUsingTrackNumber(main, 0.8);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
    });

    it("follows an edit at a branch's far end that halves its room", () => {
        // The branch at the toe runs to another joint; a second track there
        // makes that joint a turnout, and the branch a crossover.
        const { branch } = junction();
        const back = joint(-10, 8);
        settle(at);
        connect(back, branch);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
    });

    it('leaves track that does not share a joint with the edit alone', () => {
        junction();
        const other = connect(joint(-60, 30), joint(60, 30));
        settle(at);
        const removed = spyOn(batches()!.rails, 'remove');
        graph.setSegmentStyle(other, { trackStyle: 'slab' });
        settle(at);
        expect(removed).toHaveBeenCalledTimes(4);
        expect(drawn()).toEqual(fresh(at));
    });

    it('empties with the layout', () => {
        const { approach, main, diverging } = junction();
        settle(at);
        // The graph keeps the approach while two branches need it.
        for (const n of [diverging, main, approach]) {
            graph.removeTrackSegment(n);
        }
        settle(at);
        expect(drawn()).toEqual({ rails: [], sleepers: [] });
    });
});

/** How many pieces are drawn. */
const count = (part: 'rails' | 'sleepers', ts = scene) =>
    drawn(ts)[part].length;

describe('detail of tracks that cross', () => {
    const at = camera(0);

    it('draws a junction once, in place of the plain track there', () => {
        const { a, b, slips } = laySlip(new Layer(graph), 8, 112);
        settle(at);
        const sets = [...a, ...b, ...slips].length;
        expect(sets).toBe(8);
        // The slips are all junction, so only the six others have plain track.
        const plain = drawn().sleepers.filter(p => {
            const [x0, , , x1] = p.split(' ').map(Number);
            return x1! < -8 || x0! > 8;
        });
        expect(count('sleepers')).toBe(plain.length + 1);
        expect(drawn()).toEqual(fresh(at));
    });

    it("draws a junction's turnouts with it, not again on their own", () => {
        layScissors(new Layer(graph), 4, 8, 200);
        settle(at);
        // Four turnouts and a crossing, all in one.
        const { _assemblies } = batches() as unknown as {
            _assemblies: Map<string, unknown>;
        };
        expect(_assemblies.size).toBe(1);
    });

    it('builds a large junction in parts, and drops them all', () => {
        // A ladder of tracks 3 m apart, crossed by one that runs along it.
        const layer = new Layer(graph);
        const tracks = Array.from({ length: 30 }, (_, i) =>
            layer.segment(
                [3 * i - 45, -10],
                Math.PI / 2,
                [3 * i - 45, 10],
                Math.PI / 2
            )
        );
        const along = layer.segment([-60, 0], 0, [60, 0], 0);
        settle(at);
        const { _assemblies } = batches() as unknown as {
            _assemblies: Map<string, { pieces: unknown[] }>;
        };
        const [junction, ...others] = [..._assemblies.values()];
        expect(others).toEqual([]);
        expect(junction!.pieces).toHaveLength(3);
        expect(drawn()).toEqual(fresh(at));
        for (const n of [along, ...tracks]) graph.removeTrackSegment(n);
        settle(at);
        expect(drawn()).toEqual({ rails: [], sleepers: [] });
    });

    it('draws the same from whichever side it comes into range', () => {
        layScissors(new Layer(graph), 4, 8, 200);
        settle(at);
        const all = drawn();
        for (const x of [-250, 250]) {
            scene.clearDetail();
            settle(camera(x));
            settle(at);
            expect(drawn()).toEqual(all);
        }
    });

    it('leaves a bridge and a slab crossing plain', () => {
        const rails = (heights: [number, number], slab = false) => {
            graph = new TrackGraph();
            scene.dispose();
            scene = new TrackScene(graph);
            const laid = layDiamond(new Layer(graph), 0.3, { heights });
            for (const n of slab ? laid : [])
                graph.setSegmentStyle(n, { trackStyle: 'slab' });
            settle(at);
            return count('rails');
        };
        // Three stretches each, and the crossing where there is one.
        expect(rails([0, 0])).toBe(7);
        expect(rails([0, 6])).toBe(6);
        expect(rails([0, 0], true)).toBe(6);
    });

    it('follows a crossing made, moved and unmade without a shared joint', () => {
        const layer = new Layer(graph);
        layer.segment([-60, 0], 0, [60, 0], 0);
        settle(at);
        const alone = drawn();
        const over = layer.segment([-40, 5], -0.125, [40, -5], -0.125);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
        const { t0Joint, t1Joint } =
            graph.trackCurveManager.getTrackSegmentWithJoints(over)!;
        for (const z of [5, 0]) {
            for (const joint of [t0Joint, t1Joint])
                graph.setJointElevation(joint, z);
            settle(at);
            expect(drawn()).toEqual(fresh(at));
        }
        graph.removeTrackSegment(over);
        settle(at);
        expect(drawn()).toEqual(alone);
    });

    it('takes in, and lets go of, a turnout laid close to a crossing', () => {
        const layer = new Layer(graph);
        const [, b] = layDiamond(layer, 0.125);
        layer.segment([-60, 0], 0, [-20, 0], 0);
        settle(at);
        const slip = layer.segment([-12, 1.5], -0.125, [40, -14], -0.3);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
        graph.removeTrackSegment(slip);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
        graph.removeTrackSegment(b);
        settle(at);
        expect(drawn()).toEqual(fresh(at));
    });

    it('stays right through many edits', () => {
        let seed = 7;
        const random = () => {
            seed = (seed * 48271) % 2147483647;
            return seed / 2147483647;
        };
        const pick = <T>(list: readonly T[]) =>
            list[Math.floor(random() * list.length)]!;
        const layer = new Layer(graph);
        laySlip(layer, 8, 112, [0]);
        // Segments between a few spots, so that many share joints and cross.
        // None are in line, or two segments could lie on one another.
        const spots = [-60, -45, -30, 30, 45, 60].flatMap(x =>
            [-9, -4, 1, 5, 9].map((y): [number, number] => [x, y + x / 97])
        );
        const living = () => [...graph.trackCurveManager.livingEntities];
        let planned = 0;
        for (let k = 0; k < 80; k++) {
            const what = living().length < 6 ? 0 : random();
            if (what < 0.5 && living().length < 14) {
                const from = pick(spots.filter(([x]) => x < 0));
                const to = pick(spots.filter(([x]) => x > 0));
                layer.segment(from, 0, to, 0);
            } else if (what < 0.75) {
                graph.removeTrackSegment(pick(living()));
            } else {
                const { t0Joint, t1Joint } =
                    graph.trackCurveManager.getTrackSegmentWithJoints(
                        pick(living())
                    )!;
                graph.setJointElevation(
                    pick([t0Joint, t1Joint]),
                    pick([0, 0, 6])
                );
            }
            // Sometimes several edits come between two frames.
            if (random() < 0.3) continue;
            settle(at);
            expect(drawn()).toEqual(fresh(at));
            const { _assemblies: assemblies } = batches() as unknown as {
                _assemblies: Map<string, { piece: unknown }>;
            };
            for (const [key, { piece }] of assemblies)
                if (key.includes(' x ') && piece !== null) planned++;
        }
        expect(planned).toBeGreaterThan(50);
    }, 60000);
});
