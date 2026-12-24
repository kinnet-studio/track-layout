import { BCurve } from '@ue-too/curve';
import { describe, expect, it } from 'bun:test';
import type { BufferGeometry } from 'three';

import { ballastHalfWidthForGauge } from '../src/shared/track-dimensions.js';
import { sleeperLength } from '../src/three/detail/dims.js';
import { SegmentPath, samplePath } from '../src/three/detail/segment-path.js';
import {
    DetailMesh,
    addSleeper,
    plainRailRows,
} from '../src/three/detail/track-mesh.js';

const FLAT = { from: 0, to: 0 };
const straight = (length = 20) =>
    new BCurve([
        { x: 0, y: 0 },
        { x: length / 2, y: 0 },
        { x: length, y: 0 },
    ]);
/** World y is down, so this one bears right on the board and in the scene. */
const bend = () =>
    new BCurve([
        { x: 0, y: 0 },
        { x: 30, y: 0 },
        { x: 60, y: 8 },
        { x: 90, y: 30 },
    ]);

type V = [number, number, number];
const vertex = (g: BufferGeometry, i: number): V => {
    const p = g.getAttribute('position');
    return [p.getX(i), p.getY(i), p.getZ(i)];
};
const vertices = (g: BufferGeometry): V[] =>
    Array.from({ length: g.getAttribute('position').count }, (_, i) =>
        vertex(g, i)
    );
const span = (values: number[]) => Math.max(...values) - Math.min(...values);

/** Every triangle winds the way its vertices' normals point. */
function expectWoundOutward(g: BufferGeometry) {
    const index = g.getIndex()!.array;
    const n = g.getAttribute('normal');
    for (let i = 0; i < index.length; i += 3) {
        const [a, b, c] = [0, 1, 2].map(k => vertex(g, index[i + k]!)) as [
            V,
            V,
            V,
        ];
        const u = b.map((v, k) => v - a[k]!) as V;
        const v = c.map((w, k) => w - a[k]!) as V;
        const cross: V = [
            u[1] * v[2] - u[2] * v[1],
            u[2] * v[0] - u[0] * v[2],
            u[0] * v[1] - u[1] * v[0],
        ];
        const at = index[i]!;
        const dot =
            cross[0] * n.getX(at) +
            cross[1] * n.getY(at) +
            cross[2] * n.getZ(at);
        expect(dot).toBeGreaterThanOrEqual(-1e-9);
    }
}

describe('SegmentPath', () => {
    it('runs the curve in scene coordinates, with heights and unit headings', () => {
        const path = new SegmentPath(bend(), { from: 1, to: 3 });
        const a = path.at(0);
        const b = path.at(path.length);
        expect([a.x, a.y, a.z]).toEqual([0, -0, 1]);
        expect(b.x).toBeCloseTo(90, 9);
        expect(b.y).toBeCloseTo(-30, 9);
        expect(b.z).toBeCloseTo(3, 9);
        expect(a.hx).toBeCloseTo(1, 9);
        expect(Math.hypot(b.hx, b.hy)).toBeCloseTo(1, 9);
        expect(b.hy).toBeLessThan(0);
    });

    it('runs from the far end when reversed', () => {
        const on = new SegmentPath(bend(), { from: 1, to: 3 });
        const back = new SegmentPath(bend(), { from: 1, to: 3 }, true);
        const p = on.at(on.length - 20);
        const q = back.at(20);
        expect(q.x).toBeCloseTo(p.x, 6);
        expect(q.y).toBeCloseTo(p.y, 6);
        expect(q.z).toBeCloseTo(p.z, 6);
        expect(q.hx).toBeCloseTo(-p.hx, 6);
        expect(q.hy).toBeCloseTo(-p.hy, 6);
    });

    it('bends between slopes, from either end', () => {
        const heights = {
            from: 1,
            to: 3,
            start: { slope: 0, room: Infinity },
            end: { slope: 0.01, room: Infinity },
        };
        const on = new SegmentPath(bend(), heights);
        const back = new SegmentPath(bend(), heights, true);
        expect(on.at(0)).toMatchObject({ z: 1, slope: 0 });
        expect(on.at(on.length).slope).toBeCloseTo(0.01, 12);
        expect(back.at(0).slope).toBeCloseTo(-0.01, 12);
        for (let s = 0; s + 1 <= on.length; s += 3) {
            const [a, b] = [on.at(s), on.at(s + 1)];
            expect(b.z - a.z).toBeCloseTo((a.slope + b.slope) / 2, 3);
            const q = back.at(on.length - s);
            expect(q.z).toBeCloseTo(a.z, 9);
            expect(q.slope).toBeCloseTo(0 - a.slope, 9);
        }
    });

    it('is sampled where it bends, however long it is', () => {
        const end = { slope: 0, room: Infinity };
        const heights = { from: 0, to: 27, start: end, end };
        const long = new BCurve([
            { x: 0, y: 0 },
            { x: 900, y: 0 },
        ]);
        for (const reversed of [false, true]) {
            const path = new SegmentPath(long, heights, reversed);
            const points = samplePath(path, 0, path.length, 0.01);
            expect([points[0]!.s, points.at(-1)!.s]).toEqual([0, 900]);
            for (const [i, b] of points.slice(1).entries()) {
                const a = points[i]!;
                expect(b.s).toBeGreaterThan(a.s);
                const middle = path.at((a.s + b.s) / 2).z;
                expect(Math.abs((a.z + b.z) / 2 - middle)).toBeLessThan(0.011);
            }
            // Only the bends take more than a point or two.
            expect(points.length).toBeLessThan(24);
        }
    });

    it('spaces points by arc length', () => {
        const path = new SegmentPath(bend(), FLAT);
        for (let s = 0; s + 1 <= path.length; s += 7) {
            const a = path.at(s);
            const b = path.at(s + 1);
            expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeCloseTo(1, 2);
        }
    });

    it('samples a straight by its ends, and a curve within the error', () => {
        const line = new SegmentPath(straight(), FLAT);
        expect(samplePath(line, 5, 15).map(p => p.s)).toEqual([5, 15]);
        const path = new SegmentPath(bend(), FLAT);
        const samples = samplePath(path, 0, path.length, 0.004);
        for (let i = 1; i < samples.length; i++) {
            const a = samples[i - 1]!;
            const b = samples[i]!;
            const m = path.at((a.s + b.s) / 2);
            const off = Math.abs((m.x - a.x) * -a.hy + (m.y - a.y) * a.hx);
            const mid = Math.abs(
                ((a.x + b.x) / 2 - a.x) * -a.hy + ((a.y + b.y) / 2 - a.y) * a.hx
            );
            expect(Math.abs(off - mid)).toBeLessThan(0.006);
        }
        expect(samples.length).toBeGreaterThan(5);
    });
});

describe('plain detailed track', () => {
    const path = new SegmentPath(straight(), FLAT);

    it("sets the running faces a gauge apart, looking at the track's middle", () => {
        const left = plainRailRows(path, 1, 1.067, 0, 20);
        const right = plainRailRows(path, -1, 1.067, 0, 20);
        expect(left[0]!.y - right[0]!.y).toBeCloseTo(1.067, 9);
        expect(left[0]!.fy).toBeCloseTo(1, 9);
        expect(right[0]!.fy).toBeCloseTo(-1, 9);
    });

    it('gives the rail a head, a web and a foot on the sleepers', () => {
        const mesh = new DetailMesh({ running: true });
        mesh.rail(plainRailRows(path, 1, 1.067, 0, 20), true);
        const g = mesh.build();
        const vs = vertices(g);
        const zs = vs.map(v => v[2]);
        expect(Math.min(...zs)).toBeCloseTo(0.05, 6);
        expect(Math.max(...zs)).toBeCloseTo(0.2, 6);
        const at = (z: number) =>
            span(vs.filter(v => Math.abs(v[2] - z) < 1e-6).map(v => v[1]));
        expect(at(0.2)).toBeCloseTo(0.065, 6);
        expect(at(0.05)).toBeCloseTo(0.127, 6);
        expectWoundOutward(g);
        // Only the top runs bright, and it faces up.
        const running = g.getAttribute('aRunning');
        const normal = g.getAttribute('normal');
        for (let i = 0; i < vs.length; i++) {
            expect(running.getX(i)).toBe(normal.getZ(i) > 0.99 ? 1 : 0);
        }
    });

    it('closes a rail that ends in the open', () => {
        const count = (caps?: { start?: boolean; end?: boolean }) => {
            const mesh = new DetailMesh();
            mesh.rail(plainRailRows(path, 1, 1.067, 0, 20), true, caps);
            return mesh.build().getIndex()!.count;
        };
        const open = count();
        const start = count({ start: true });
        expect(start).toBeGreaterThan(open);
        expect(count({ end: true })).toBe(start);
        expect(count({ start: true, end: true }) - start).toBe(start - open);
    });

    it('stands sleepers of the right length square across the track', () => {
        const mesh = new DetailMesh();
        addSleeper(mesh, path, 5, 1.067, false);
        const g = mesh.build();
        const vs = vertices(g);
        expect(span(vs.map(v => v[0]))).toBeCloseTo(0.24, 6);
        expect(span(vs.map(v => v[1]))).toBeCloseTo(sleeperLength(1.067), 5);
        expect(Math.max(...vs.map(v => v[2]))).toBeCloseTo(0.05, 6);
        expectWoundOutward(g);
    });

    it('tilts sleepers with the grade, from either end', () => {
        const grade = { from: 0, to: 1 };
        for (const reversed of [false, true]) {
            const mesh = new DetailMesh();
            const path20 = new SegmentPath(straight(), grade, reversed);
            addSleeper(mesh, path20, 10, 1.067, false);
            for (const [x, , z] of vertices(mesh.build())) {
                expect(z - x * 0.05 > 0.025 ? 0.05 : 0).toBeCloseTo(
                    z - x * 0.05,
                    6
                );
            }
        }
    });

    it('stands a block under each rail on slab', () => {
        const mesh = new DetailMesh();
        addSleeper(mesh, path, 5, 1.435, true);
        const ys = vertices(mesh.build()).map(v => v[1]);
        expect(ys.every(y => Math.abs(Math.abs(y) - 0.75) < 0.2)).toBe(true);
        expect(span(ys)).toBeCloseTo(1.435 + 0.065 + 0.36, 6);
    });

    it('keeps the sleepers on the ballast top, and past the rails', () => {
        for (const gauge of [0.6, 0.762, 1, 1.067, 1.435, 1.676, 3]) {
            const half = sleeperLength(gauge) / 2;
            expect(half).toBeLessThan(ballastHalfWidthForGauge(gauge));
            // The outer edge of the rail's foot.
            expect(half).toBeGreaterThan(gauge / 2 + 0.096);
        }
    });
});

describe('coarse detailed track', () => {
    const path = new SegmentPath(straight(), FLAT);
    const rows = () => plainRailRows(path, 1, 1.067, 0, 20);
    const triangles = (g: BufferGeometry) => g.getIndex()!.count / 3;

    it('draws a rail as its top and two sides, as large as the fine one', () => {
        const [fine, coarse] = [false, true].map(coarse => {
            const mesh = new DetailMesh({ running: true, coarse });
            mesh.rail(rows(), true);
            const g = mesh.build();
            expectWoundOutward(g);
            return g;
        }) as [BufferGeometry, BufferGeometry];
        expect(triangles(fine)).toBe(22);
        expect(triangles(coarse)).toBe(6);
        for (const axis of [0, 1, 2]) {
            const [a, b] = [fine, coarse].map(g =>
                vertices(g).map(v => v[axis]!)
            ) as [number[], number[]];
            expect(Math.min(...b)).toBeCloseTo(Math.min(...a), 6);
            expect(Math.max(...b)).toBeCloseTo(Math.max(...a), 6);
        }
    });

    it('keeps only the top bright, also where a rail is planed', () => {
        const mesh = new DetailMesh({ running: true, coarse: true });
        mesh.rail(
            rows().map((r, i) => ({ ...r, width: i === 0 ? 0.006 : 0.065 })),
            true
        );
        const g = mesh.build();
        const bright = g.getAttribute('aRunning');
        const n = g.getAttribute('normal');
        const top = vertices(g).map((_, i) => n.getZ(i) > 0.99);
        expect(top.filter(Boolean)).toHaveLength(4);
        expect(top.map(Number)).toEqual([...bright.array]);
    });

    it('closes a rail that ends in the open', () => {
        const mesh = new DetailMesh({ running: true, coarse: true });
        mesh.rail(rows(), true, { start: true, end: true });
        const g = mesh.build();
        expect(triangles(g)).toBe(6 + 2 * 2);
        expectWoundOutward(g);
    });

    it('leaves out the sections that hardly bend a rail', () => {
        const curve = new SegmentPath(bend(), FLAT);
        const fine = plainRailRows(curve, 1, 1.067, 0, curve.length);
        const mesh = new DetailMesh({ running: true, coarse: true });
        mesh.rail(fine, true);
        const g = mesh.build();
        // Two vertices at every section, on each of three faces.
        const kept = g.getAttribute('position').count / 6;
        expect(kept).toBeGreaterThan(4);
        expect(kept).toBeLessThan(fine.length * 0.7);
        // The running face, along the top's inner edge.
        const face = vertices(g).filter(
            (_, i) => g.getAttribute('aRunning').getX(i) === 1 && i % 2 === 0
        );
        for (const r of fine) {
            const off = face.slice(1).map((q, i) => {
                const p = face[i]!;
                const [dx, dy] = [q[0] - p[0], q[1] - p[1]];
                const u =
                    ((r.x - p[0]) * dx + (r.y - p[1]) * dy) /
                    (dx * dx + dy * dy);
                const v = Math.min(1, Math.max(0, u));
                return Math.hypot(p[0] + dx * v - r.x, p[1] + dy * v - r.y);
            });
            expect(Math.min(...off)).toBeLessThan(0.011);
        }
    });

    it('draws a sleeper as its top and two long sides', () => {
        const mesh = new DetailMesh({ coarse: true });
        addSleeper(mesh, path, 10, 1.067, false);
        const g = mesh.build();
        expect(triangles(g)).toBe(6);
        expectWoundOutward(g);
        const n = g.getAttribute('normal');
        const facing = new Set(
            vertices(g).map((_, i) =>
                [n.getX(i), n.getY(i), n.getZ(i)]
                    .map(v => Math.round(v) + 0)
                    .join(' ')
            )
        );
        // The track runs along x, and so do the faces of a sleeper's sides.
        expect(facing).toEqual(new Set(['1 0 0', '-1 0 0', '0 0 1']));
    });
});
