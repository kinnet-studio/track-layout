import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import type { TerrainSampler } from '../src/shared/terrain.js';
import { TrackPaths } from '../src/three/detail/track-paths.js';
import { planningPiers } from '../src/three/structure/piers.js';
import { Site } from '../src/three/structure/site.js';
import { TrackGraph } from '../src/tracks/track.js';
import { Layer } from './junction-layouts.js';

let graph: TrackGraph;
let infoSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    graph = new TrackGraph();
});
afterEach(() => infoSpy.mockRestore());

function newSite(ground: TerrainSampler | null = null): Site {
    const site = new Site(graph, new TrackPaths(graph));
    site.ground = ground;
    return site;
}

/** A straight segment along x at `y`, from `from` to `to`. */
const straight = (
    from: number,
    to: number,
    y = 0,
    heights: [number, number] = [-3, -3],
    backwards = false
) =>
    new Layer(graph, { backwards }).segment(
        [from, y],
        0,
        [to, y],
        0,
        backwards ? [heights[1], heights[0]] : heights
    );

const electrify = (n: number) =>
    graph.setSegmentStyle(n, { electrified: true });

describe('what track below the ground runs in', () => {
    const kinds = (n: number, site = newSite()) =>
        site.runs(n).map(({ kind, from, to }) => [kind, from, to] as const);
    const names = (n: number, site = newSite()) =>
        site.runs(n).map(({ kind }) => kind);

    it('goes from the ground through a cutting into a tunnel down a ramp', () => {
        const runs = kinds(straight(0, 200, 0, [0, -10]));
        expect(runs.map(([kind]) => kind)).toEqual([
            'ground',
            'cutting',
            'tunnel',
        ]);
        // 1 m in 20: 0.2 m and 5 m down, less half a centimetre.
        expect(runs[0]![2]).toBeCloseTo(3.9, 1);
        expect(runs[1]![2]).toBeCloseTo(99.9, 1);
        expect(runs[2]![2]).toBeCloseTo(200, 6);
    });

    it('needs more depth for a tunnel where there is a wire', () => {
        const n = straight(0, 200, 0, [0, -10]);
        electrify(n);
        expect(kinds(n)[1]![2]).toBeCloseTo(129.9, 1);
    });

    it('is one kind on the level, by the depth', () => {
        for (const [height, kind] of [
            [0, 'ground'],
            [-0.1, 'ground'],
            [-0.19, 'ground'],
            [-0.2, 'cutting'],
            [-4.99, 'cutting'],
            [-5, 'tunnel'],
            [-40, 'tunnel'],
        ] as const) {
            const n = straight(0, 50, height * 1000, [height, height]);
            expect(kinds(n)).toEqual([[kind, 0, 50]]);
        }
    });

    it('is measured from the terrain, at the walls too for a tunnel', () => {
        const n = straight(0, 100, 0, [0, 0]);
        const hill = newSite({ getHeight: x => (x > 40 ? 8 : 0) });
        expect(names(n, hill)).toEqual(['ground', 'tunnel']);
        expect(kinds(n, hill)[1]![1]).toBeCloseTo(40, 1);
        expect(names(n, newSite({ getHeight: () => 5 }))).toEqual(['tunnel']);
        // The slope falls away to one side, the scene's or the board's left.
        for (const way of [1, -1]) {
            const slope = {
                getHeight: (_: number, y: number) => 5.5 + way * y,
            };
            expect(names(n, newSite(slope))).toEqual(['cutting']);
        }
    });

    it('has no roof for a bump, but daylight between two tunnels', () => {
        const n = straight(0, 100, 0, [0, 0]);
        const bump = (length: number, high: number, low: number) =>
            newSite({
                getHeight: x => (x > 40 && x < 40 + length ? high : low),
            });
        expect(kinds(n, bump(6, 6, 4))).toEqual([['cutting', 0, 100]]);
        expect(names(n, bump(20, 6, 4))).toHaveLength(3);
        expect(names(n, bump(6, 4, 6))).toEqual([
            'tunnel',
            'cutting',
            'tunnel',
        ]);
    });

    it('is roofed where other track crosses close above it', () => {
        const n = straight(0, 100, 0, [-4, -4]);
        const over = new Layer(graph);
        over.segment([50, -40], Math.PI / 2, [50, 40], Math.PI / 2, [0, 0]);
        const runs = kinds(n);
        expect(runs.map(([kind]) => kind)).toEqual([
            'cutting',
            'tunnel',
            'cutting',
        ]);
        expect(runs[1]![1]).toBeCloseTo(47, 1);
        expect(runs[1]![2]).toBeCloseTo(53, 1);
    });

    it('is not roofed under a viaduct, or beside track that stays up', () => {
        const n = straight(0, 100, 0, [-4, -4]);
        const over = new Layer(graph);
        over.segment([50, -40], Math.PI / 2, [50, 40], Math.PI / 2, [4, 4]);
        straight(0, 100, 4, [0, 0]);
        expect(names(n)).toEqual(['cutting']);
    });

    it('follows an edit to the track above', () => {
        const n = straight(0, 100, 0, [-4, -4]);
        const site = newSite();
        expect(names(n, site)).toEqual(['cutting']);
        const over = new Layer(graph).segment(
            [50, -40],
            Math.PI / 2,
            [50, 40],
            Math.PI / 2,
            [0, 0]
        );
        expect(site.forget([over])).toContain(n);
        expect(names(n, site)).toEqual(['cutting', 'tunnel', 'cutting']);
        graph.removeTrackSegment(over);
        expect(site.forget([over])).toContain(n);
        expect(names(n, site)).toEqual(['cutting']);
    });

    it('is plain only for track that lies on level ground', () => {
        const lies = (from: number, to: number) => {
            const n = straight(0, 50, 1000 * (from + to), [from, to]);
            return newSite().lies(n);
        };
        expect(lies(0, 0)).toBe(true);
        expect(lies(-0.1, 0.3)).toBe(true);
        expect(lies(-0.2, 0)).toBe(false);
        expect(lies(0, 0.5)).toBe(false);
    });
});

describe('the piers of a viaduct over a cutting', () => {
    it('stand clear of its walls', () => {
        for (let x = 40; x < 60; x += 2) {
            graph = new TrackGraph();
            const over = straight(0, 100, 0, [6, 6]);
            const under = new Layer(graph).segment(
                [x, -40],
                Math.PI / 2,
                [x, 40],
                Math.PI / 2,
                [-3, -3]
            );
            const site = newSite();
            const piers = [...planningPiers(site, [over])];
            const columns = piers.flatMap(pier =>
                (pier?.columns ?? []).map(column => ({ ...pier!, ...column }))
            );
            expect(columns.length).toBeGreaterThan(2);
            for (const { x, y, along } of columns) {
                const { away } = site.nearest(under, x, y);
                expect(away - along / 2).toBeGreaterThan(2.9);
            }
        }
    });
});

describe('the space track runs in', () => {
    const cavity = (n: number, s: number, site = newSite()) =>
        site.cavity(n, site.path(n).at(s));

    it('has a floor at the foot of the ballast, and a roof in a tunnel', () => {
        const open = cavity(straight(0, 100), 50);
        expect(open.floor).toBeCloseTo(-3.3, 6);
        expect(open.soffit).toBeNull();
        const deep = straight(0, 100, 100, [-10, -10]);
        expect(cavity(deep, 50).floor).toBeCloseTo(-10.3, 6);
        expect(cavity(deep, 50).soffit).toBeCloseTo(-5.4, 6);
        electrify(deep);
        expect(cavity(deep, 50).soffit).toBeCloseTo(-3.9, 6);
    });

    it('has a lower roof under other track, and comes up again beside it', () => {
        const n = straight(0, 100, 0, [-12, -12]);
        electrify(n);
        new Layer(graph).segment(
            [50, -40],
            Math.PI / 2,
            [50, 40],
            Math.PI / 2,
            [-6, -6]
        );
        // 0.4 m of roof under its floor at -6.3.
        expect(cavity(n, 50).soffit).toBeCloseTo(-6.7, 6);
        expect(cavity(n, 53).soffit).toBeCloseTo(-6.7, 6);
        const beside = cavity(n, 57).soffit!;
        expect(beside).toBeGreaterThan(-6.6);
        expect(cavity(n, 90).soffit).toBeCloseTo(-5.9, 6);
        // However near that is, a train fits, but for its top.
        const shallow = straight(0, 100, 200, [-4, -4]);
        new Layer(graph).segment(
            [50, 160],
            Math.PI / 2,
            [50, 240],
            Math.PI / 2,
            [-1.5, -1.5]
        );
        expect(cavity(shallow, 50).soffit).toBeCloseTo(-1, 6);
    });
});
