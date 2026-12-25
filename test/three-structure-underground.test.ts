import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import type { TerrainSampler } from '../src/shared/terrain.js';
import { TrackPaths } from '../src/three/detail/track-paths.js';
import { planningPiers } from '../src/three/structure/piers.js';
import { trenchSide } from '../src/three/structure/sides.js';
import { type Hand, Site } from '../src/three/structure/site.js';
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

/** Segments along x that meet, laid east, or west where `west` has them. */
function chain(
    ends: readonly number[],
    height: (x: number) => number = () => 0,
    west: readonly number[] = []
): number[] {
    const layer = new Layer(graph);
    return ends.slice(1).map((end, i) => {
        const [a, b] = west.includes(i) ? [end, ends[i]!] : [ends[i]!, end];
        const heading = a < b ? 0 : Math.PI;
        const heights = [height(a), height(b)] as const;
        return layer.segment([a, 0], heading, [b, 0], heading, heights);
    });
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

    it('is roofed as far as the slopes of an embankment over it go', () => {
        const n = straight(0, 100, 0, [-4, -4]);
        new Layer(graph).segment(
            [50, -40],
            Math.PI / 2,
            [50, 40],
            Math.PI / 2,
            [1.3, 1.3]
        );
        // Its top is 1.7 m wide to a side at 1 m, and there is the headwall.
        const [, roof] = kinds(n);
        expect(roof![0]).toBe('tunnel');
        expect(50 - roof![1]).toBeCloseTo(1.7 + 1.5 + 0.4, 1);
        expect(roof![2] - 50).toBeCloseTo(1.7 + 1.5 + 0.4, 1);
        // On terrain they go on into the ground.
        const site = newSite({ getHeight: () => 0 });
        const [, deeper] = kinds(n, site);
        expect(50 - deeper![1]).toBeCloseTo(1.7 + 1.5 * 1.5 + 0.4, 1);
        // Neither comes through the roof.
        const soffit = (site: Site) =>
            site.cavity(n, site.path(n).at(50)).soffit;
        expect(soffit(newSite())).toBeCloseTo(-0.4, 6);
        expect(soffit(site)).toBeCloseTo(-0.5, 6);
    });

    it('is roofed from wall to wall under track that crosses askew', () => {
        const n = straight(0, 100, 0, [-4, -4]);
        const a = Math.PI / 4;
        const over = new Layer(graph).segment(
            [20, -30],
            a,
            [80, 30],
            a,
            [0, 0]
        );
        const site = newSite();
        const [, roof] = kinds(n, site);
        expect(roof![0]).toBe('tunnel');
        for (const s of [roof![1], roof![2]]) {
            for (const wall of [-2.9, 2.9])
                expect(site.nearest(over, s, wall).away).toBeGreaterThan(2.9);
        }
    });

    it('is not roofed under a viaduct, or beside track that stays up', () => {
        const n = straight(0, 100, 0, [-4, -4]);
        const over = new Layer(graph);
        over.segment([50, -40], Math.PI / 2, [50, 40], Math.PI / 2, [4, 4]);
        straight(0, 100, 4, [0, 0]);
        expect(names(n)).toEqual(['cutting']);
    });

    describe('beside or under track at a slight angle', () => {
        const flat = { getHeight: () => 0 };
        /** Every half metre of what segment `n` runs in, and its roof. */
        const along = (site: Site, n: number) => {
            const path = site.path(n);
            return Array.from({ length: 2 * path.length }, (_, k) => {
                const p = path.at(k / 2 + 0.2);
                const kind = site.footing(n, p.s);
                return { p, kind, soffit: site.cavity(n, p).soffit };
            });
        };

        for (const ground of [null, flat]) {
            const where = ground ? 'terrain' : 'level ground';
            for (const backwards of [false, true]) {
                const laid = backwards ? ', laid the other way' : '';

                it(`has no roof while the other climbs, on ${where}${laid}`, () => {
                    for (const apart of [3.6, 3.8, 4, 5]) {
                        graph = new TrackGraph();
                        const n = straight(0, 140, 0, [0, -4.2], backwards);
                        straight(0, 140, apart, [0, 4.2], backwards);
                        expect(names(n, newSite(ground))).not.toContain(
                            'tunnel'
                        );
                    }
                });

                it(`has none in a turnout with one branch up, on ${where}${laid}`, () => {
                    const layer = new Layer(graph, { backwards });
                    layer.segment([-40, 0], 0, [0, 0], 0);
                    const heights = [0, -4.2] as const;
                    const n = layer.segment([0, 0], 0, [140, 0], 0, heights);
                    const a = 0.5;
                    layer.segment(
                        [0, 0],
                        0,
                        [200 * Math.sin(a), 200 * (1 - Math.cos(a))],
                        a,
                        [0, 3]
                    );
                    expect(names(n, newSite(ground))).not.toContain('tunnel');
                });
            }

            for (const degrees of [10, 20, 28, 32, 60]) {
                it(`passes under track at ${degrees} degrees, on ${where}`, () => {
                    for (const [down, up] of [
                        [-4, 0],
                        [-3, 1],
                        [-3.5, 0.2],
                        [-4.9, 0],
                    ] as const) {
                        graph = new TrackGraph();
                        const n = straight(0, 160, 0, [down, down]);
                        const a = (degrees * Math.PI) / 180;
                        const [x, y] = [70 * Math.cos(a), 70 * Math.sin(a)];
                        const over = new Layer(graph).segment(
                            [80 - x, -y],
                            a,
                            [80 + x, y],
                            a,
                            [up, up]
                        );
                        const site = newSite(ground);
                        expect(names(n, site)).toEqual([
                            'cutting',
                            'tunnel',
                            'cutting',
                        ]);
                        const { shoulder, slope } = site.ballast(over);
                        for (const { p, kind, soffit } of along(site, n)) {
                            // No roof out of the ground, or in the track above.
                            if (soffit !== null)
                                expect(soffit).toBeLessThan(0.001);
                            if (kind === 'tunnel') continue;
                            // Nor does that track hang over the open cutting.
                            for (const hand of [1, -1] as const) {
                                const side = trenchSide(site, n, p, hand, kind);
                                const { away } = site.nearest(
                                    over,
                                    p.x,
                                    p.y + side.reach * hand
                                );
                                expect(away).toBeGreaterThan(
                                    shoulder + slope - 0.05
                                );
                            }
                        }
                    }
                });
            }
        }

        it('is walled to the ground beside a viaduct, not up to its deck', () => {
            const n = straight(0, 140, 0, [0, -4.2]);
            const up = straight(0, 140, 4, [0, 4.2]);
            const site = newSite();
            let seen = 0;
            for (const { p, kind } of along(site, n)) {
                const beside = site.nearest(up, p.x, p.y);
                if (site.footing(up, beside.s) !== 'viaduct') continue;
                seen++;
                const side = trenchSide(site, n, p, 1, kind);
                expect(side.edge).toBe('open');
                expect(side.top).toBeCloseTo(0.3, 5);
            }
            expect(seen).toBeGreaterThan(100);
        });

        it('has a roof under track that it only comes near, as far down', () => {
            // The ballast above reaches over the wall, and there is room.
            const n = straight(0, 100, 0, [-4, -4]);
            straight(0, 100, 2.8, [0, 0]);
            expect(names(n)).toEqual(['tunnel']);
        });
    });

    it('has no roof for a short dip or bump, wherever the track is split', () => {
        // 1 in 20 down and up again: 3 m of it are deep enough.
        for (const ends of [
            [0, 100, 200],
            [0, 99, 100, 200],
            [0, 100, 101, 104, 200],
        ]) {
            for (const west of [[], [0], [1, 2]]) {
                graph = new TrackGraph();
                const dip = (x: number) => -5 + Math.abs(x - 100) / 20;
                const segments = chain(ends, dip, west);
                const site = newSite();
                for (const n of segments)
                    expect(names(n, site)).not.toContain('tunnel');
            }
        }
        const bump = { getHeight: (x: number) => (x > 46 && x < 54 ? 6 : 4) };
        for (const split of [44, 46.5, 48, 50, 52.3, 53.9, 57]) {
            graph = new TrackGraph();
            const both = chain([0, split, 100], undefined, [1]);
            const site = newSite(bump);
            for (const n of both)
                expect(kinds(n, site)).toEqual([
                    ['cutting', 0, site.path(n).length],
                ]);
        }
    });

    it('has a roof all the same where a short piece is part of a long tunnel', () => {
        const long = { getHeight: (x: number) => (x > 46 && x < 60 ? 6 : 4) };
        const both = chain([0, 50, 100]);
        const site = newSite(long);
        expect(names(both[0]!, site)).toEqual(['cutting', 'tunnel']);
        expect(names(both[1]!, site)).toEqual(['tunnel', 'cutting']);
        // Up to the end of its track, too, there is nothing to open it for.
        graph = new TrackGraph();
        const end = straight(0, 50, 0, [0, 0]);
        expect(names(end, newSite(long))).toEqual(['cutting', 'tunnel']);
    });

    it('opens a tunnel that an edit beyond its end makes short', () => {
        const long = {
            getHeight: (x: number) => (x > 46 && x < 60 ? 5.1 : 4),
        };
        const layer = new Layer(graph);
        const first = layer.segment([0, 0], 0, [50, 0], 0);
        const second = layer.segment([50, 0], 0, [100, 0], 0);
        const site = newSite(long);
        expect(names(first, site)).toEqual(['cutting', 'tunnel']);
        graph.removeTrackSegment(second);
        expect(site.forget([second])).toContain(first);
        expect(names(first, site)).toEqual(['cutting', 'tunnel']);
        // Up 7 in 100: less than 6 m beyond are deep enough now.
        const other = layer.segment([50, 0], 0, [100, 0], 0, [0, 3.5]);
        expect(site.forget([other])).toContain(first);
        expect(names(first, site)).toEqual(['cutting']);
        expect(names(other, site)).toEqual(['cutting']);
    });

    it('goes straight into a cliff, whatever the angle', () => {
        for (const angle of [0, 0.3, 0.8, 1.2]) {
            graph = new TrackGraph();
            const n = straight(0, 100, 0, [0, 0]);
            const cliff = newSite({
                getHeight: (x, y) =>
                    (x - 40) * Math.cos(angle) + y * Math.sin(angle) > 0
                        ? 80
                        : 0,
            });
            expect(names(n, cliff)).toEqual(['ground', 'tunnel']);
            // From a cutting too, whose walls are no higher than is sensible.
            const lower = straight(0, 100, 1000, [-1, -1]);
            const site = newSite({
                getHeight: (x, y) =>
                    (x - 40) * Math.cos(angle) + (y + 1000) * Math.sin(angle) >
                    0
                        ? 80
                        : 0,
            });
            expect(names(lower, site)).toEqual(['cutting', 'tunnel']);
            for (let s = 30; s < 40; s += 0.1) {
                const p = site.path(lower).at(s);
                for (const hand of [1, -1] as const)
                    expect(
                        trenchSide(site, lower, p, hand, 'cutting').top
                    ).toBeLessThan(18);
            }
        }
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

describe('how far a cutting or tunnel reaches', () => {
    /** Its side at `s` of segment `n`, to the left or right. */
    const side = (n: number, s: number, hand: Hand, site = newSite()) => {
        const p = site.path(n).at(s);
        return trenchSide(site, n, p, hand, site.footing(n, s));
    };

    it('is its own width with nothing near, and walled all the way up', () => {
        const cutting = straight(0, 100);
        const tunnel = straight(0, 100, 100, [-10, -10]);
        for (const hand of [1, -1] as const) {
            const open = side(cutting, 50, hand);
            expect(open).toMatchObject({ edge: 'open', reach: 2.5 });
            expect(open.floor).toBeCloseTo(-3.3, 6);
            expect(open.low).toBe(open.high);
            expect(open.top).toBeCloseTo(0.3, 6);
            const deep = side(tunnel, 50, hand);
            expect(deep).toMatchObject({ edge: 'open', reach: 2.5 });
            expect(deep.low).toBe(deep.high);
            expect(deep.top).toBeCloseTo(-5.4, 6);
        }
    });

    it('goes up to the ground at the wall', () => {
        const n = straight(0, 100, 0, [0, 0]);
        // The board's y points down: the ground rises to the left.
        const site = newSite({ getHeight: (_, y) => 3 - y / 2 });
        expect(side(n, 50, 1, site).top).toBeCloseTo(3 + 2.9 / 2 + 0.3, 6);
        expect(side(n, 50, -1, site).top).toBeCloseTo(3 - 2.5 / 2 + 0.3, 6);
    });

    it('has hardly a kerb where it starts', () => {
        const n = straight(0, 100, 0, [0, -5]);
        const site = newSite();
        expect(side(n, 4.1, 1, site).top).toBeLessThan(0.1);
        expect(side(n, 30, 1, site).top).toBeCloseTo(0.3, 6);
    });

    it('is shared with a track beside it, whichever way that runs', () => {
        for (const height of [-3, -10]) {
            for (const backwards of [false, true]) {
                const y = 100 * height + (backwards ? 50 : 0);
                const a = straight(0, 100, y, [height, height]);
                const b = straight(0, 100, y + 4, [height, height], backwards);
                const inner = side(a, 50, 1);
                expect(inner.edge).toBe('joined');
                expect(inner.reach).toBeCloseTo(2, 1);
                expect(inner.low).toBe(inner.floor);
                expect(inner.high).toBe(inner.top);
                expect(side(a, 50, -1).edge).toBe('open');
                const other = side(b, 50, backwards ? 1 : -1);
                expect(other.edge).toBe('joined');
                expect(other.top).toBeCloseTo(inner.top, 6);
            }
        }
    });

    it('fills a narrow gap, but not a wide one', () => {
        const a = straight(0, 100, 0);
        straight(0, 100, 5.8);
        expect(side(a, 50, 1).edge).toBe('joined');
        const b = straight(0, 100, 100);
        straight(0, 100, 107);
        expect(side(b, 50, 1)).toMatchObject({ edge: 'open', reach: 2.5 });
    });

    it('has a wall up to the floor of higher track, which has none', () => {
        const low = straight(0, 100, 0, [-4.5, -4.5]);
        const high = straight(0, 100, 4, [-2, -2]);
        const site = newSite();
        const up = side(low, 50, 1, site);
        expect(up).toMatchObject({ edge: 'flush' });
        expect(up.reach).toBeCloseTo(2, 1);
        expect(up.low).toBeCloseTo(-2.3, 6);
        expect(up.high).toBe(up.top);
        const down = side(high, 50, -1, site);
        expect(down.edge).toBe('flush');
        expect(down.low).toBe(down.floor);
        expect(down.high).toBe(down.top);
    });

    it('is walled above the roof of a lower tunnel', () => {
        const low = straight(0, 100, 0, [-9, -9]);
        const high = straight(0, 100, 4, [-6, -6]);
        const site = newSite();
        // Its roof is at -4.4 and the other's at -1.4.
        const down = side(high, 50, -1, site);
        expect(down.low).toBe(down.floor);
        expect(down.high).toBeCloseTo(-4.4, 6);
        expect(down.top).toBeCloseTo(-1.4, 6);
        const up = side(low, 50, 1, site);
        expect(up.low).toBeCloseTo(-6.3, 6);
        expect(up.high).toBe(up.top);
    });

    it('has a wall over the roof where a cutting runs beside a tunnel', () => {
        const wired = straight(0, 100, 0, [-6, -6]);
        electrify(wired);
        const plain = straight(0, 100, 4, [-6, -6]);
        const site = newSite();
        expect(site.footing(wired, 50)).toBe('cutting');
        expect(site.footing(plain, 50)).toBe('tunnel');
        const open = side(wired, 50, 1, site);
        expect(open.low).toBe(open.floor);
        expect(open.high).toBeCloseTo(-1.4, 6);
        expect(open.top).toBeCloseTo(0.3, 6);
        const roofed = side(plain, 50, -1, site);
        expect(roofed.low).toBe(roofed.floor);
        expect(roofed.high).toBe(roofed.top);
    });

    it('has no kerb towards track on the ground beside it', () => {
        const n = straight(0, 100, 0, [-3, -3]);
        straight(0, 100, 4, [0, 0]);
        const wall = side(n, 50, 1);
        expect(wall.edge).toBe('flush');
        expect(wall.top).toBeCloseTo(0, 6);
        // Nor does what little there is of a wall get in the way of a branch.
        const main = straight(0, 100, 50, [-0.1, -0.1]);
        const dive = straight(0, 100, 51, [-0.3, -0.3]);
        const site = newSite();
        expect(site.footing(main, 50)).toBe('ground');
        expect(site.footing(dive, 50)).toBe('cutting');
        expect(side(dive, 50, -1, site).top).toBeLessThanOrEqual(0);
    });
});
