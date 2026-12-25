import { BCurve } from '@ue-too/curve';
import { type Point, PointCal } from '@ue-too/math';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { type Container, type Graphics, Texture } from 'pixi.js';

import {
    TrackRenderSystem,
    type TrackRenderSystemOptions,
    type TrackTextureRenderer,
    getElevationColorRgb,
} from '../src/pixi/track-render-system.js';
import type { TerrainSampler } from '../src/pixi/tunnel-geometry.js';
import { TrackGraph } from '../src/tracks/track.js';
import {
    RecordingLayerHost,
    type StrokedLine,
    camera,
    drawKey,
    fakeCatenaryLayoutSource,
    fakeCurveCreationSource,
    fakeDuplicateToSideSource,
    strokedLines,
    textsIn,
    textureRenderer,
    zoomTo,
} from './pixi-helpers.js';
import { layTrack } from './station-placement-helpers.js';
import { layLine } from './track-helpers.js';

const A = { x: 0, y: 0 };
const B = { x: 100, y: 0 };
const C = { x: 200, y: 0 };
const KEY = drawKey(0);
/** Distance from a track's centre line to its portal bars, for gauge 1.067. */
const P = 1.067 / 2 + 1.5;
/** How far a wing reaches along the track: MARK_LENGTH at 45 degrees. */
const W = 1.5 * Math.SQRT1_2;

/** A renderer on a fresh graph, with the texture stub unless options say otherwise. */
function scene(options: TrackRenderSystemOptions = {}) {
    const host = new RecordingLayerHost();
    const graph = new TrackGraph();
    const cam = camera();
    const renderer = new TrackRenderSystem(host, graph.trackCurveManager, cam, {
        textureRenderer,
        ...options,
    });
    return { host, graph, camera: cam, renderer };
}

/** Lays one straight segment from A to B, ramping from `from` to `to`. */
function layRamp(graph: TrackGraph, from: number, to: number) {
    const start = graph.createNewEmptyJoint(A, { x: 1, y: 0 }, from);
    const end = graph.createNewEmptyJoint(B, { x: 1, y: 0 }, to);
    graph.connectJoints(start, end, [{ x: 50, y: 0 }]);
}

/** Terrain at one height everywhere. */
const flatTerrain = (height: number): TerrainSampler => ({
    getHeight: () => height,
});

/** The overlay that holds the highlights and the projection dots. */
function topOverlay(host: RecordingLayerHost): Container {
    return host.overlays[0]!;
}

/** Whether a graphics object has anything drawn in it. */
function drawn(graphics: Container | undefined): boolean {
    return (graphics as Graphics).context.instructions.length > 0;
}

/** What the curve tool previews for `curve`, laid at ground level. */
function previewData(
    graph: TrackGraph,
    curve = new BCurve([A, { x: 50, y: 0 }, B])
) {
    return graph.trackCurveManager.getPreviewDrawData(curve, 0, 0);
}

describe('getElevationColorRgb', () => {
    it('colours a height by its band', () => {
        expect(getElevationColorRgb(10)).toEqual(getElevationColorRgb(5));
        expect(getElevationColorRgb(500)).toEqual(getElevationColorRgb(30));
    });
});

describe('TrackRenderSystem: laid track', () => {
    it('draws ground track in the ground band, with no shadow or bed', () => {
        const { host, graph } = scene();

        layTrack(graph, [A, B]);

        expect(host.bandKeys).toEqual([
            `__rail__${KEY}`,
            '__simplified__0',
            KEY,
        ]);
        expect(host.sublayerOf(KEY)).toBe('drawable');
        expect(host.sublayerOf(`__rail__${KEY}`)).toBe('rail');
        expect(host.sublayerOf('__simplified__0')).toBe('rail');
        expect(host.bandOf(KEY)).toBe(3);
        expect(host.shadowKeys).toEqual([]);
        expect(host.bedKeys).toEqual([]);
    });

    it('draws elevated track in its band and its shadow one level below', () => {
        const { host, graph } = scene();

        layTrack(graph, [A, B], 20);

        expect(host.bandOf(KEY)).toBe(5);
        expect(host.bandOf(`__rail__${KEY}`)).toBe(5);
        expect(host.shadowElevationOf(KEY)).toBe(10);
    });

    it('draws a ramp in the band of its higher end', () => {
        const { host, graph } = scene();

        layRamp(graph, 0, 10);

        expect(host.bandOf(KEY)).toBe(4);
        expect(host.shadowElevationOf(KEY)).toBe(0);
    });

    it('draws a bed at the track level and catenary in the catenary sublayer', () => {
        const { host, graph } = scene();
        graph.setNewSegmentStyle({ bed: true, electrified: true });

        layTrack(graph, [A, B], 10);

        expect(host.bedElevationOf(KEY)).toBe(10);
        expect(host.sublayerOf(`__catenary__${KEY}`)).toBe('catenary');
        expect(host.bandOf(`__catenary__${KEY}`)).toBe(4);
    });

    it('draws no rails or shadows without a texture renderer', () => {
        const { host, graph } = scene({ textureRenderer: null });

        layTrack(graph, [A, B], 10);

        expect(host.bandKeys).toEqual(['__simplified__0', KEY]);
        expect(host.shadowKeys).toEqual([]);
    });

    it('removes everything a deleted segment registered', () => {
        const { host, graph } = scene();
        graph.setNewSegmentStyle({ bed: true, electrified: true });
        const { segments } = layTrack(graph, [A, B, C], 10);

        graph.removeTrackSegment(segments[0]!);

        const other = drawKey(1);
        expect(host.bandKeys).toEqual([
            `__catenary__${other}`,
            `__rail__${other}`,
            '__simplified__1',
            other,
        ]);
        expect(host.bedKeys).toEqual([other]);
        expect(host.shadowKeys).toEqual([other]);
    });

    it('reports the band of a draw-data piece, or null for an unknown one', () => {
        const { renderer, graph } = scene();
        layTrack(graph, [A, B], 10);

        expect(
            renderer.getTrackBandIndex({
                trackSegmentNumber: 0,
                tValInterval: { start: 0, end: 1 },
            })
        ).toBe(4);
        expect(
            renderer.getTrackBandIndex({
                trackSegmentNumber: 7,
                tValInterval: { start: 0, end: 1 },
            })
        ).toBeNull();
    });
});

describe('TrackRenderSystem: removing track', () => {
    /** Ten parallel segments at ground level, with the order numbers recorded. */
    function parallelTrack() {
        const { host, graph, renderer } = scene();
        const segments = Array.from({ length: 10 }, (_, i) =>
            layLine(graph, { x: 0, y: 5 * i }, { x: 100, y: 5 * i })
        );
        return {
            graph,
            renderer,
            segments,
            order: spyOn(host, 'setOrderInBand'),
        };
    }

    it('renumbers the remaining pieces once when many go together', async () => {
        const { graph, segments, order } = parallelTrack();

        segments.slice(0, 7).forEach(s => graph.removeTrackSegment(s));
        await Promise.resolve();

        // The platforms' and previews' numbers count on these being the
        // places among the pieces that are left.
        const numbers = new Map(order.mock.calls);
        const left = segments.slice(7).map(s => drawKey(s));
        expect(left.map(key => numbers.get(key)).sort()).toEqual([0, 1, 2]);
        expect(left.map(key => numbers.get(`__rail__${key}`)).sort()).toEqual([
            0, 1, 2,
        ]);
        expect(order.mock.calls).toHaveLength(6);
    });

    it('knows at once that a removed piece has no band', () => {
        const { graph, renderer, segments } = parallelTrack();
        const band = (trackSegmentNumber: number) =>
            renderer.getTrackBandIndex({
                trackSegmentNumber,
                tValInterval: { start: 0, end: 1 },
            });
        const ground = band(segments[1]!);

        graph.removeTrackSegment(segments[0]!);

        expect(band(segments[0]!)).toBeNull();
        expect(band(segments[1]!)).toBe(ground);
    });

    it('renumbers nothing after a cleanup', async () => {
        const { graph, renderer, segments, order } = parallelTrack();

        graph.removeTrackSegment(segments[0]!);
        order.mockClear();
        renderer.cleanup();
        await Promise.resolve();

        expect(order).not.toHaveBeenCalled();
    });
});

describe('TrackRenderSystem: adding track', () => {
    /** Ten parallel segments at ground level, saved. */
    function savedTrack() {
        const graph = new TrackGraph();
        for (let i = 0; i < 10; i++) {
            layLine(graph, { x: 0, y: 5 * i }, { x: 100, y: 5 * i });
        }
        return graph.serialize();
    }

    const bandOf = (renderer: TrackRenderSystem, trackSegmentNumber: number) =>
        renderer.getTrackBandIndex({
            trackSegmentNumber,
            tValInterval: { start: 0, end: 1 },
        });

    it('numbers the pieces once when many are loaded together', async () => {
        const { host, graph } = scene();
        const order = spyOn(host, 'setOrderInBand');

        await graph.loadFromSerializedData(savedTrack());
        await Promise.resolve();

        const numbers = new Map(order.mock.calls);
        const keys = Array.from({ length: 10 }, (_, i) => drawKey(i));
        const places = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
        const placesOf = (names: string[]) =>
            names.map(name => numbers.get(name)!).sort((a, b) => a - b);
        expect(placesOf(keys)).toEqual(places);
        expect(placesOf(keys.map(key => `__rail__${key}`))).toEqual(places);
        expect(order.mock.calls).toHaveLength(20);
    });

    it.each(['detailed', 'centerline'] as const)(
        'knows at once which band a new piece is in when drawn %s',
        style => {
            const { graph, renderer } = scene();
            renderer.renderStyle = style;

            const ground = layLine(graph, A, B);
            expect(bandOf(renderer, ground)).toBe(3);

            const high = layLine(graph, C, { x: 300, y: 0 }, 20);
            expect(bandOf(renderer, high)).toBe(5);
        }
    );

    it('sets only the new piece to show or hide, not all there are', () => {
        const { host, graph } = scene();
        layLine(graph, A, B);
        const looks = spyOn(host, 'getDrawable');

        layLine(graph, { x: 0, y: 50 }, { x: 100, y: 50 });

        expect(looks.mock.calls).toEqual([[drawKey(1)]]);
        expect(host.bandItem(drawKey(1))!.visible).toBe(false);
    });

    it("never works out a curve's whole table of lengths", () => {
        const { graph } = scene();
        graph.setNewSegmentStyle({ bed: true, electrified: true });
        const table = spyOn(BCurve.prototype, 'getArcLengthLUT');

        try {
            layRamp(graph, 5, 10);
            layTrack(graph, [C, { x: 300, y: 0 }], -10);
            expect(table).not.toHaveBeenCalled();
        } finally {
            table.mockRestore();
        }
    });
});

describe('TrackRenderSystem: display settings', () => {
    it('shows the simplified track below zoom 5 and the detailed track from 5', async () => {
        const { host, graph, camera } = scene();
        graph.setNewSegmentStyle({ bed: true });
        layTrack(graph, [A, B], 10);
        const detailed = () => [
            host.bandItem(KEY)!.visible,
            host.bandItem(`__rail__${KEY}`)!.visible,
            host.shadow(KEY)!.visible,
        ];

        expect(host.bandItem('__simplified__0')!.visible).toBe(true);
        expect(detailed()).toEqual([false, false, false]);

        await zoomTo(camera, 5);
        expect(host.bandItem('__simplified__0')!.visible).toBe(false);
        expect(detailed()).toEqual([true, true, true]);

        await zoomTo(camera, 4.9);
        expect(host.bandItem('__simplified__0')!.visible).toBe(true);
    });

    it('swaps solid and gradient ballast when the elevation gradient is toggled', () => {
        const { host, graph, renderer } = scene();
        layTrack(graph, [A, B]);
        const ballast = host.bandItem(KEY)!.children[0]!;
        const [gradient, solid] = ballast.children;

        expect([gradient!.visible, solid!.visible]).toEqual([false, true]);
        renderer.showElevationGradient = true;
        expect([gradient!.visible, solid!.visible]).toEqual([true, false]);
    });

    it('moves a level shadow with the sun angle', () => {
        const { host, graph, renderer } = scene();
        layTrack(graph, [A, B], 10);
        const shadow = host.shadow(KEY)!;
        const before = { x: shadow.position.x, y: shadow.position.y };

        renderer.sunAngle = 90;

        expect(renderer.sunAngle).toBe(90);
        expect(before.x).toBeLessThan(0);
        expect(shadow.position.x).toBeCloseTo(0);
        expect(shadow.position.y).toBeCloseTo(-before.x * Math.SQRT2);
    });
});

describe('TrackRenderSystem: terrain', () => {
    it('treats missing terrain as flat ground, so track below ground is in a tunnel', () => {
        const { host, graph } = scene();

        layTrack(graph, [A, B], -10);

        expect(host.sublayerOf(`__tunnel_wall__${KEY}`)).toBe('drawable');
        expect(host.sublayerOf(`__tunnel_ceiling__${KEY}`)).toBe('catenary');
        expect(host.bandOf(`__tunnel_wall__${KEY}`)).toBe(2);
        expect(host.bandOf('__underground__0')).toBe(3);
    });

    it('puts ground-level track under higher terrain in a tunnel', () => {
        const { host, graph } = scene({ terrain: flatTerrain(20) });

        layTrack(graph, [A, B]);

        expect(host.bandOf(`__tunnel_wall__${KEY}`)).toBe(3);
        expect(host.bandOf('__underground__0')).toBe(5);
    });

    it('gives a ramp that crosses the terrain a cutting and a cover', () => {
        const { host, graph } = scene({ terrain: flatTerrain(5) });

        layRamp(graph, 0, 10);

        expect(host.sublayerOf(`__cutting__${KEY}`)).toBe('drawable');
        expect(host.sublayerOf(`__cutting_cover__${KEY}`)).toBe('catenary');
    });

    it('draws no tunnel for track above the terrain', () => {
        const { host, graph } = scene({ terrain: flatTerrain(5) });

        layTrack(graph, [A, B], 10);

        expect(host.bandKeys.filter(key => key.includes('tunnel'))).toEqual([]);
    });
});

describe('TrackRenderSystem: previews and highlights', () => {
    it('draws curve-tool preview track and clears it on undefined', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph } = scene({ curveCreation: curveCreation.source });

        curveCreation.emit('onPreviewDrawDataChange', previewData(graph));
        expect(host.bandKeys).toEqual(['__preview__0', '__preview_rail__0']);
        expect(host.sublayerOf('__preview__0')).toBe('drawable');
        expect(host.sublayerOf('__preview_rail__0')).toBe('rail');

        curveCreation.emit('onPreviewDrawDataChange', undefined);
        expect(host.bandKeys).toEqual([]);
    });

    it('replaces the previous preview rather than adding to it', () => {
        const duplicateToSide = fakeDuplicateToSideSource();
        const { host, graph } = scene({
            duplicateToSide: duplicateToSide.source,
        });

        duplicateToSide.emit('onPreviewDrawDataChange', previewData(graph));
        duplicateToSide.emit('onPreviewDrawDataChange', previewData(graph));

        expect(host.bandKeys).toEqual(['__preview__0', '__preview_rail__0']);
    });

    it('shows and hides the projection dots', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph } = scene({ curveCreation: curveCreation.source });
        layTrack(graph, [A, B]);
        const projection = graph.project({ x: 30, y: 0 });
        const [startDot, endDot] = topOverlay(host).children.slice(4);

        expect([startDot!.visible, endDot!.visible]).toEqual([false, false]);
        curveCreation.emit('onPreviewStartProjectionChange', projection);
        curveCreation.emit('onPreviewEndProjectionChange', projection);
        expect([startDot!.visible, endDot!.visible]).toEqual([true, true]);
        expect(startDot!.position.x).toBeCloseTo(30);

        curveCreation.emit('onPreviewStartProjectionChange', null);
        expect(startDot!.visible).toBe(false);
    });

    it('draws each tool highlight on its own graphics and clears it on null', () => {
        const curveCreation = fakeCurveCreationSource();
        const duplicateToSide = fakeDuplicateToSideSource();
        const catenaryLayout = fakeCatenaryLayoutSource();
        const { host, graph } = scene({
            curveCreation: curveCreation.source,
            duplicateToSide: duplicateToSide.source,
            catenaryLayout: catenaryLayout.source,
        });
        layTrack(graph, [A, B]);
        const [duplicate, deletion, catenary, catenaryPreview] =
            topOverlay(host).children;

        duplicateToSide.emit('onHighlightChange', {
            segmentNumber: 0,
            kind: 'hover',
        });
        curveCreation.emit('onDeletionHighlightChange', { segmentNumber: 0 });
        catenaryLayout.emit('onHighlightChange', {
            segmentNumber: 0,
            kind: 'selected',
        });
        catenaryLayout.emit('onPreviewChange', { segmentNumber: 0, side: 1 });
        expect(
            [duplicate, deletion, catenary, catenaryPreview].map(drawn)
        ).toEqual([true, true, true, true]);

        duplicateToSide.emit('onHighlightChange', null);
        curveCreation.emit('onDeletionHighlightChange', null);
        catenaryLayout.emit('onHighlightChange', null);
        catenaryLayout.emit('onPreviewChange', null);
        expect(
            [duplicate, deletion, catenary, catenaryPreview].map(drawn)
        ).toEqual([false, false, false, false]);
    });

    it('draws no highlight for a segment that does not exist', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host } = scene({ curveCreation: curveCreation.source });

        curveCreation.emit('onDeletionHighlightChange', { segmentNumber: 9 });

        expect(drawn(topOverlay(host).children[1])).toBe(false);
    });
});

describe('TrackRenderSystem: cleanup', () => {
    it('removes everything it registered with the host', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph, renderer } = scene({
            curveCreation: curveCreation.source,
            terrain: flatTerrain(5),
        });
        graph.setNewSegmentStyle({ bed: true, electrified: true });
        layTrack(graph, [A, B], 10);
        layRamp(graph, -10, 0);
        curveCreation.emit(
            'onPreviewDrawDataChange',
            graph.trackCurveManager.getPreviewDrawData(
                new BCurve([C, { x: 250, y: 0 }, { x: 300, y: 0 }]),
                0,
                0
            )
        );
        expect(host.bandKeys.length).toBeGreaterThan(0);

        renderer.cleanup();

        expect(host.bandKeys).toEqual([]);
        expect(host.bedKeys).toEqual([]);
        expect(host.shadowKeys).toEqual([]);
        expect(host.overlays).toEqual([]);
    });

    it('destroys every texture it generated, tunnel and cutting textures included', () => {
        const generated: Texture[] = [];
        const recording: TrackTextureRenderer = {
            renderer: {
                textureGenerator: {
                    generateTexture: () => {
                        const texture = new Texture();
                        generated.push(texture);
                        return texture;
                    },
                },
            },
        };
        const { host, graph, renderer } = scene({
            textureRenderer: recording,
            terrain: flatTerrain(5),
        });
        graph.setNewSegmentStyle({ bed: true, electrified: true });
        layTrack(
            graph,
            [
                { x: 0, y: 50 },
                { x: 100, y: 50 },
            ],
            -10
        );
        layRamp(graph, 0, 10);
        expect(host.bandKeys).toContain(`__tunnel_wall__${KEY}`);
        expect(host.bandKeys).toContain(`__cutting__${drawKey(1)}`);

        renderer.cleanup();

        expect(generated.length).toBeGreaterThan(0);
        expect(generated.filter(texture => !texture.destroyed).length).toBe(0);
    });
});

describe('TrackRenderSystem: track that exists when it is built', () => {
    /** Lays two elevated, bedded, electrified segments and a ramp into `graph`. */
    function layLayout(graph: TrackGraph) {
        graph.setNewSegmentStyle({ bed: true, electrified: true });
        layTrack(graph, [A, B, C], 10);
        layRamp(graph, 0, 10);
    }

    /** A renderer built over a graph that already holds the layout. */
    function builtAfterLaying() {
        const host = new RecordingLayerHost();
        const graph = new TrackGraph();
        layLayout(graph);
        const cam = camera();
        const renderer = new TrackRenderSystem(
            host,
            graph.trackCurveManager,
            cam,
            { textureRenderer }
        );
        return { host, graph, camera: cam, renderer };
    }

    it('draws the same pieces as a renderer built before the track was laid', () => {
        const before = scene();
        layLayout(before.graph);

        const after = builtAfterLaying();

        expect(after.host.bandKeys.length).toBeGreaterThan(0);
        expect(after.host.bandKeys).toEqual(before.host.bandKeys);
        expect(after.host.bedKeys).toEqual(before.host.bedKeys);
        expect(after.host.shadowKeys).toEqual(before.host.shadowKeys);
        for (const key of after.host.bandKeys) {
            expect(after.host.bandOf(key)).toBe(before.host.bandOf(key));
        }
    });

    it('shows existing track at the zoom level it is built at', async () => {
        const { host, camera } = builtAfterLaying();

        expect(host.bandItem('__simplified__0')!.visible).toBe(true);
        expect(host.bandItem(KEY)!.visible).toBe(false);

        await zoomTo(camera, 5);
        expect(host.bandItem('__simplified__0')!.visible).toBe(false);
        expect(host.bandItem(KEY)!.visible).toBe(true);
    });

    it('removes existing track when the graph deletes it', () => {
        const { host, graph } = builtAfterLaying();

        graph.removeTrackSegment(0);

        expect(
            host.bandKeys.filter(
                key =>
                    key.includes('"trackSegmentNumber":0,') ||
                    key === '__simplified__0'
            )
        ).toEqual([]);
        expect(host.bedElevationOf(KEY)).toBeUndefined();
    });
});

/** Expects `line` to run from x = 0 to x = 100 at a constant `y`. */
function expectStraightAlongX(line: StrokedLine, y: number) {
    expect(line.points[0]!.x).toBeCloseTo(0);
    expect(line.points.at(-1)!.x).toBeCloseTo(100);
    for (const point of line.points) {
        expect(point.y).toBeCloseTo(y);
    }
}

/** The distance from `point` to the nearest of 4000 points along `curve`. */
function distanceToCurve(point: Point, curve: BCurve): number {
    let nearest = Infinity;
    for (let i = 0; i <= 4000; i++) {
        const onCurve = curve.get(i / 4000);
        nearest = Math.min(
            nearest,
            Math.hypot(point.x - onCurve.x, point.y - onCurve.y)
        );
    }
    return nearest;
}

describe('TrackRenderSystem: line styles', () => {
    it('draws track as a line at every zoom level, and nothing else', async () => {
        const { host, graph, camera, renderer } = scene();
        renderer.renderStyle = 'centerline';
        graph.setNewSegmentStyle({ bed: true, electrified: true });

        layTrack(graph, [A, B], 10);

        expect(host.bandKeys).toEqual(['__simplified__0']);
        expect(host.bandOf('__simplified__0')).toBe(4);
        expect(host.bedKeys).toEqual([]);
        expect(host.shadowKeys).toEqual([]);
        await zoomTo(camera, 10);
        expect(host.bandItem('__simplified__0')!.visible).toBe(true);
    });

    it('draws the centerline down the middle of the track', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        layTrack(graph, [A, B]);

        const lines = strokedLines(host.bandItem('__simplified__0'));
        expect(lines).toHaveLength(1);
        expectStraightAlongX(lines[0]!, 0);
    });

    it("draws the rails the segment's gauge apart", () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'rails';
        const start = graph.createNewEmptyJoint(A, { x: 1, y: 0 });
        const end = graph.createNewEmptyJoint(B, { x: 1, y: 0 });

        graph.connectJoints(start, end, [{ x: 50, y: 0 }], 1.435);

        const lines = strokedLines(host.bandItem('__simplified__0'));
        expect(lines).toHaveLength(2);
        const [lower, upper] = [...lines].sort(
            (a, b) => a.points[0]!.y - b.points[0]!.y
        );
        expectStraightAlongX(lower!, -0.7175);
        expectStraightAlongX(upper!, 0.7175);
    });

    it('keeps each rail half the gauge from the middle around a curve', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'rails';
        const corner = { x: 100, y: 0 };
        const end = { x: 100, y: 100 };
        const startJoint = graph.createNewEmptyJoint(A, { x: 1, y: 0 });
        const endJoint = graph.createNewEmptyJoint(end, { x: 0, y: 1 });

        graph.connectJoints(startJoint, endJoint, [corner]);

        const lines = strokedLines(host.bandItem('__simplified__0'));
        expect(lines).toHaveLength(2);
        const curve = new BCurve([A, corner, end]);
        for (const point of lines.flatMap(line => line.points)) {
            expect(distanceToCurve(point, curve)).toBeCloseTo(1.067 / 2, 2);
        }
    });

    it('draws lines without a texture renderer', async () => {
        const { host, graph, camera, renderer } = scene({
            textureRenderer: null,
        });
        renderer.renderStyle = 'rails';

        layTrack(graph, [A, B]);
        await zoomTo(camera, 10);

        expect(host.bandItem('__simplified__0')!.visible).toBe(true);
        expect(strokedLines(host.bandItem('__simplified__0'))).toHaveLength(2);
    });

    it('draws underground track lighter and dashed, with no overlay', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        layTrack(graph, [A, B], -10);

        expect(host.bandKeys).toEqual(['__simplified__0']);
        const lines = strokedLines(host.bandItem('__simplified__0'));
        expect(lines.length).toBeGreaterThan(1);
        for (const line of lines) {
            expect(line.color).toBe(0x808080);
        }
    });

    it('draws a ramp solid above ground and dashed below, with a portal', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        layRamp(graph, -10, 10);

        const lines = strokedLines(host.bandItem('__simplified__0'));
        const black = lines.filter(line => line.color === 0x000000);
        expect(black).toHaveLength(2);
        // The portal's bar runs across the track; the line runs along it.
        const acrossTrack = (line: StrokedLine) =>
            line.points.some(point => Math.abs(point.y) > 0.1);
        const portal = black.find(acrossTrack)!;
        const above = black.find(line => !acrossTrack(line))!;
        expect(above.points[0]!.x).toBeCloseTo(50);
        expect(above.points.at(-1)!.x).toBeCloseTo(100);
        expect(portal.points[1]!.x).toBeCloseTo(50);
        expect(Math.abs(portal.points[1]!.y)).toBeCloseTo(P);
        const grey = lines.filter(line => line.color !== 0x000000);
        expect(grey.length).toBeGreaterThan(0);
        for (const line of grey) {
            expect(line.color).toBe(0x808080);
            for (const point of line.points) {
                expect(point.x).toBeLessThanOrEqual(50 + 1e-6);
            }
        }
    });

    it('decides underground with the terrain', () => {
        const { host, graph, renderer } = scene({ terrain: flatTerrain(5) });
        renderer.renderStyle = 'centerline';

        layTrack(graph, [A, B]);

        const lines = strokedLines(host.bandItem('__simplified__0'));
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
            expect(line.color).toBe(0x808080);
        }
    });

    it('draws each segment in its line style', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        graph.setNewSegmentStyle({ lineStyle: { preset: 'disused' } });

        layTrack(graph, [A, B]);

        const dotted = strokedLines(host.bandItem('__simplified__0'));
        expect(dotted.length).toBeGreaterThan(10);
        for (const line of dotted) {
            expect(line.color).toBe(0x999999);
        }

        graph.setSegmentStyle(0, { lineStyle: { color: 0xff0000 } });

        const red = strokedLines(host.bandItem('__simplified__0'));
        expect(red).toHaveLength(1);
        expect(red[0]!.color).toBe(0xff0000);
    });

    it('draws a wider line at its width in world units', async () => {
        const { host, graph, camera, renderer } = scene();
        renderer.renderStyle = 'centerline';
        graph.setNewSegmentStyle({ lineStyle: { width: 3 } });

        layTrack(graph, [A, B]);

        const wide = strokedLines(host.bandItem('__simplified__0'));
        expect(wide.length).toBeGreaterThan(0);
        for (const line of wide) {
            expect(line.width).toBe(3);
            expect(line.pixelLine).toBe(false);
        }

        await zoomTo(camera, 2);

        const zoomed = strokedLines(host.bandItem('__simplified__0'));
        expect(zoomed.length).toBeGreaterThan(0);
        for (const line of zoomed) {
            expect(line.width).toBe(1.5);
            expect(line.pixelLine).toBe(false);
        }
    });

    it('re-strokes styled lines only at √2 zoom steps', async () => {
        const { host, graph, camera, renderer } = scene();
        renderer.renderStyle = 'centerline';
        graph.setNewSegmentStyle({ lineStyle: { preset: 'planned' } });
        layTrack(graph, [A, B]);
        graph.setNewSegmentStyle({ lineStyle: undefined });
        layTrack(graph, [C, { x: 300, y: 0 }]);
        const plain = host.bandItem('__simplified__1') as Graphics;
        const cleared = spyOn(plain, 'clear');

        expect(strokedLines(host.bandItem('__simplified__0'))).toHaveLength(10);

        await zoomTo(camera, 1.3);
        expect(strokedLines(host.bandItem('__simplified__0'))).toHaveLength(10);

        await zoomTo(camera, 1.5);
        expect(strokedLines(host.bandItem('__simplified__0'))).toHaveLength(15);

        expect(cleared).not.toHaveBeenCalled();
    });

    it('gives a lone tunnel segment a portal at each end', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        graph.setNewSegmentStyle({ lineStyle: { preset: 'tunnel' } });

        layTrack(graph, [A, B]);

        const lines = strokedLines(host.bandItem('__simplified__0'));
        const portals = lines
            .filter(line => line.color === 0x000000)
            .sort((a, b) => a.points[1]!.x - b.points[1]!.x);
        expect(portals).toHaveLength(2);
        expect(portals[0]!.points[1]!.x).toBeCloseTo(0);
        expect(portals[1]!.points[1]!.x).toBeCloseTo(100);
        const rest = lines.filter(line => line.color !== 0x000000);
        expect(rest.length).toBeGreaterThan(0);
        for (const line of rest) {
            expect(line.color).toBe(0x808080);
        }
    });

    it('draws the preview in the new-track line style and underground', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph, renderer } = scene({
            curveCreation: curveCreation.source,
        });
        renderer.renderStyle = 'centerline';
        graph.setNewSegmentStyle({ lineStyle: { preset: 'planned' } });

        curveCreation.emit('onPreviewDrawDataChange', previewData(graph));

        const lines = strokedLines(host.bandItem('__preview_rail__0'));
        expect(lines.length).toBeGreaterThan(1);
        for (const line of lines) {
            expect(line.color).toBe(0x000000);
        }
    });

    it('keeps the detailed style as it was', () => {
        const { host, graph } = scene();
        graph.setNewSegmentStyle({ lineStyle: { preset: 'planned' } });

        layTrack(graph, [A, B], -10);

        const lines = strokedLines(host.bandItem('__simplified__0'));
        expect(lines).toHaveLength(1);
        expect(lines[0]!.color).toBe(0x000000);
        expect(host.bandKeys).toContain('__underground__0');
    });

    it('still reports the band of a draw-data piece', () => {
        const { renderer, graph } = scene();
        renderer.renderStyle = 'rails';

        layTrack(graph, [A, B], 10);

        expect(
            renderer.getTrackBandIndex({
                trackSegmentNumber: 0,
                tValInterval: { start: 0, end: 1 },
            })
        ).toBe(4);
    });

    it('draws nothing more when a segment is restyled', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B], 10);

        graph.setSegmentStyle(0, { bed: true, electrified: true });

        expect(host.bandKeys).toEqual(['__simplified__0']);
        expect(host.bedKeys).toEqual([]);
    });

    it('draws the preview as lines, without a tunnel', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph, renderer } = scene({
            curveCreation: curveCreation.source,
            terrain: flatTerrain(5),
        });
        renderer.renderStyle = 'rails';

        curveCreation.emit('onPreviewDrawDataChange', previewData(graph));

        expect(host.bandKeys).toEqual(['__preview_rail__0']);
        expect(host.sublayerOf('__preview_rail__0')).toBe('rail');
        // The preview is under the terrain at 5, so it is lighter and dashed.
        const lines = strokedLines(host.bandItem('__preview_rail__0'));
        expect(lines.length).toBeGreaterThan(2);
        for (const line of lines) {
            expect(line.color).toBe(0x808080);
        }
    });

    it('draws the preview curve arcs too', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph, renderer } = scene({
            curveCreation: curveCreation.source,
        });
        renderer.renderStyle = 'centerline';
        renderer.showPreviewCurveArcs = true;

        curveCreation.emit(
            'onPreviewDrawDataChange',
            previewData(
                graph,
                new BCurve([A, { x: 100, y: 0 }, { x: 100, y: 100 }])
            )
        );

        expect(
            textsIn(host.bandItem('__preview__0')).some(text =>
                text.startsWith('R ')
            )
        ).toBe(true);
    });

    it('redraws laid track when the style changes', async () => {
        const { host, graph, camera, renderer } = scene();
        graph.setNewSegmentStyle({ bed: true, electrified: true });
        layTrack(graph, [A, B], 10);
        const detailedKeys = host.bandKeys;
        await zoomTo(camera, 5);

        renderer.renderStyle = 'rails';

        expect(host.bandKeys).toEqual(['__simplified__0']);
        expect(host.bedKeys).toEqual([]);
        expect(host.shadowKeys).toEqual([]);
        expect(host.bandItem('__simplified__0')!.visible).toBe(true);
        expect(strokedLines(host.bandItem('__simplified__0'))).toHaveLength(2);

        renderer.renderStyle = 'detailed';

        expect(host.bandKeys).toEqual(detailedKeys);
        expect(host.bedKeys).toEqual([KEY]);
        expect(host.shadowKeys).toEqual([KEY]);
        expect(host.bandItem(KEY)!.visible).toBe(true);
        expect(host.bandItem('__simplified__0')!.visible).toBe(false);
    });

    it('redraws the current preview when the style changes', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph, renderer } = scene({
            curveCreation: curveCreation.source,
        });
        curveCreation.emit('onPreviewDrawDataChange', previewData(graph));

        renderer.renderStyle = 'centerline';

        expect(host.bandKeys).toEqual(['__preview_rail__0']);
        expect(strokedLines(host.bandItem('__preview_rail__0'))).toHaveLength(
            1
        );

        renderer.renderStyle = 'detailed';

        expect(host.bandKeys).toEqual(['__preview__0', '__preview_rail__0']);
    });

    it('removes its lines on cleanup', () => {
        const curveCreation = fakeCurveCreationSource();
        const { host, graph, renderer } = scene({
            curveCreation: curveCreation.source,
        });
        renderer.renderStyle = 'rails';
        layTrack(graph, [A, B], -10);
        curveCreation.emit(
            'onPreviewDrawDataChange',
            previewData(
                graph,
                new BCurve([C, { x: 250, y: 0 }, { x: 300, y: 0 }])
            )
        );
        expect(host.bandKeys.length).toBeGreaterThan(0);

        renderer.cleanup();

        expect(host.bandKeys).toEqual([]);
    });
});

const GAP = P + 0.5; // half-gap at 90°
const DECK = 1.067 / 2 + 1.5; // half-deck at 90°
const linesOf = (host: RecordingLayerHost, n: number) =>
    strokedLines(host.bandItem(`__simplified__${n}`));
const xSpans = (lines: StrokedLine[]) =>
    lines
        .map(line => [
            Math.min(...line.points.map(point => point.x)),
            Math.max(...line.points.map(point => point.x)),
        ])
        .sort((a, b) => a[0]! - b[0]!);
/** h along y = 0, then v across it at x = 50, one level up. */
function crossing(graph: TrackGraph) {
    const h = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
    const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 }, 10);
    return { h, v };
}
function expectBridge(host: RecordingLayerHost, h: number, v: number) {
    const spans = xSpans(linesOf(host, h));
    expect(spans).toHaveLength(2);
    expect(spans[0]![1]).toBeCloseTo(50 - GAP, 6);
    expect(spans[1]![0]).toBeCloseTo(50 + GAP, 6);
    const parapets = linesOf(host, v).filter(
        line => Math.abs(line.points[1]!.x - 50) > 1
    );
    const xs = parapets.map(line => line.points[1]!.x).sort((a, b) => a - b);
    expect(xs).toHaveLength(2);
    expect(xs[0]).toBeCloseTo(50 - P, 6);
    expect(xs[1]).toBeCloseTo(50 + P, 6);
    for (const parapet of parapets) {
        expect(parapet.points[0]!.y).toBeCloseTo(-DECK - W, 6);
        expect(parapet.points.at(-1)!.y).toBeCloseTo(DECK + W, 6);
    }
}

describe('TrackRenderSystem: crossings and runs', () => {
    it('draws a bridge where track crosses over other track', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        const { h, v } = crossing(graph);

        expectBridge(host, h, v);
    });

    it('draws the bridge when the upper track is laid first', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 }, 10);
        const h = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });

        expectBridge(host, h, v);
    });

    it('cuts every rail of the lower track', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'rails';

        const { h, v } = crossing(graph);

        expect(linesOf(host, h)).toHaveLength(4);
        expect(linesOf(host, v)).toHaveLength(4);
    });

    it('restores the lower line when the upper track is removed', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h, v } = crossing(graph);
        expect(xSpans(linesOf(host, h))).toHaveLength(2);

        graph.removeTrackSegment(v);

        const spans = xSpans(linesOf(host, h));
        expect(spans).toHaveLength(1);
        expect(spans[0]![0]).toBeCloseTo(0, 6);
        expect(spans[0]![1]).toBeCloseTo(100, 6);
    });

    it('restores every track a deleted upper track crossed', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const h1 = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        const h2 = layLine(graph, { x: 0, y: 20 }, { x: 100, y: 20 });
        const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 }, 10);
        expect(xSpans(linesOf(host, h1))).toHaveLength(2);
        expect(xSpans(linesOf(host, h2))).toHaveLength(2);

        graph.removeTrackSegment(v);

        expect(xSpans(linesOf(host, h1))).toHaveLength(1);
        expect(xSpans(linesOf(host, h2))).toHaveLength(1);
    });

    it('cuts a gap at each of two crossings', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const h = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        layLine(graph, { x: 20, y: -40 }, { x: 80, y: -40 }, 10, {
            x: 50,
            y: 120,
        });

        const spans = xSpans(linesOf(host, h));

        expect(spans).toHaveLength(3);
        for (const u of [
            (320 - Math.sqrt(51200)) / 640,
            (320 + Math.sqrt(51200)) / 640,
        ]) {
            const x = 20 + 60 * u;
            expect(spans.some(([from, to]) => from! <= x && x <= to!)).toBe(
                false
            );
        }
    });

    it('draws nothing at a level crossing', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const h = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 });

        expect(linesOf(host, h)).toHaveLength(1);
        expect(linesOf(host, v)).toHaveLength(1);
    });

    it('draws nothing where the lower track is underground', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const h = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 }, -10);
        const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 });
        const alone = scene();
        alone.renderer.renderStyle = 'centerline';
        const same = layLine(
            alone.graph,
            { x: 0, y: 0 },
            { x: 100, y: 0 },
            -10
        );

        expect(linesOf(host, h)).toEqual(linesOf(alone.host, same));
        expect(linesOf(host, v)).toHaveLength(1);
    });

    it('treats a tunnel preset as underground at a crossing', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const h = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        graph.setNewSegmentStyle({ lineStyle: { preset: 'tunnel' } });
        const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 }, 10);

        expect(linesOf(host, h)).toHaveLength(1);
        const acrossV = linesOf(host, v).filter(
            line => Math.abs(line.points[1]!.x - 50) > 1
        );
        const ys = acrossV.map(line => line.points[1]!.y).sort((a, b) => a - b);
        expect(ys).toHaveLength(2);
        expect(ys[0]).toBeCloseTo(-50, 6);
        expect(ys[1]).toBeCloseTo(50, 6);
    });

    it('redraws the lower track when the upper becomes a tunnel', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h, v } = crossing(graph);
        expect(linesOf(host, h)).toHaveLength(2);

        graph.setSegmentStyle(v, { lineStyle: { preset: 'tunnel' } });

        expect(linesOf(host, h)).toHaveLength(1);
    });

    it('draws bridges after loading a saved layout', async () => {
        const source = new TrackGraph();
        crossing(source);
        const saved = source.serialize();
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        await graph.loadFromSerializedData(saved, {
            yieldToFrame: async () => {},
        });

        expectBridge(host, 0, 1);
    });

    it('keeps bridges right across render-style switches', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h, v } = crossing(graph);

        renderer.renderStyle = 'rails';
        expect(linesOf(host, h)).toHaveLength(4);

        renderer.renderStyle = 'detailed';
        renderer.renderStyle = 'centerline';
        expectBridge(host, h, v);
        expect(
            host.bandKeys.filter(key => key.startsWith('__simplified__'))
        ).toEqual(['__simplified__0', '__simplified__1']);
    });

    it('draws each segment once when a style switch redraws laid track', () => {
        const { host, graph, renderer } = scene();
        const { h, v } = crossing(graph);
        const draw = spyOn(
            TrackRenderSystem.prototype as any,
            '_drawLineSegment'
        );
        try {
            renderer.renderStyle = 'centerline';

            expect(draw).toHaveBeenCalledTimes(2);
        } finally {
            draw.mockRestore();
        }
        expectBridge(host, h, v);
    });

    it('keeps run ends right when a style switch draws a tunnel run', () => {
        const { host, graph, renderer } = scene();
        layTrack(graph, [A, B, C]);
        const tunnel = { lineStyle: { preset: 'tunnel' as const } };
        graph.setSegmentStyle(0, tunnel);
        graph.setSegmentStyle(1, tunnel);
        const draw = spyOn(
            TrackRenderSystem.prototype as any,
            '_drawLineSegment'
        );
        try {
            renderer.renderStyle = 'centerline';

            expect(draw).toHaveBeenCalledTimes(2);
        } finally {
            draw.mockRestore();
        }
        const portalXs = (n: number) =>
            linesOf(host, n)
                .filter(line => line.color === 0x000000)
                .map(line => line.points[1]!.x);
        expect(portalXs(0)).toHaveLength(1);
        expect(portalXs(0)[0]).toBeCloseTo(0, 6);
        expect(portalXs(1)).toHaveLength(1);
        expect(portalXs(1)[0]).toBeCloseTo(200, 6);
    });

    it('puts tunnel portals only at the ends of a tunnel run', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B, C]);
        const tunnel = { lineStyle: { preset: 'tunnel' as const } };
        const portalXs = (n: number) =>
            linesOf(host, n)
                .filter(line => line.color === 0x000000)
                .map(line => line.points[1]!.x)
                .sort((a, b) => a - b);

        graph.setSegmentStyle(0, tunnel);
        const alone = portalXs(0);
        expect(alone).toHaveLength(2);
        expect(alone[0]).toBeCloseTo(0, 6);
        expect(alone[1]).toBeCloseTo(100, 6);

        graph.setSegmentStyle(1, tunnel);
        const first = portalXs(0);
        const second = portalXs(1);
        expect(first).toHaveLength(1);
        expect(first[0]).toBeCloseTo(0, 6);
        expect(second).toHaveLength(1);
        expect(second[0]).toBeCloseTo(200, 6);

        graph.removeTrackSegment(1);
        expect(portalXs(0)).toHaveLength(2);
    });

    it('puts viaduct wings only at the ends of a bridge run', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B, C]);
        const bridge = { lineStyle: { preset: 'bridge' as const } };
        const parapets = (n: number) =>
            linesOf(host, n).filter(line => Math.abs(line.points[1]!.y) > 1);

        graph.setSegmentStyle(0, bridge);
        const alone = parapets(0);
        expect(alone).toHaveLength(2);
        for (const parapet of alone) {
            expect(parapet.points.at(-1)!.x).toBeCloseTo(100 + W, 6);
        }

        graph.setSegmentStyle(1, bridge);
        const first = parapets(0);
        const second = parapets(1);
        expect(first).toHaveLength(2);
        expect(second).toHaveLength(2);
        for (const parapet of first) {
            expect(parapet.points.at(-1)!.x).toBeCloseTo(100, 6);
        }
        for (const parapet of second) {
            expect(parapet.points[0]!.x).toBeCloseTo(100, 6);
        }
    });
});

describe('TrackRenderSystem: marks across joints', () => {
    const GAP = P + 0.5; // half-gap at 90°
    const DECK = 1.067 / 2 + 1.5; // half-deck at 90°
    const linesOf = (host: RecordingLayerHost, n: number) =>
        strokedLines(host.bandItem(`__simplified__${n}`));
    const xSpans = (lines: StrokedLine[]) =>
        lines
            .map(line => [
                Math.min(...line.points.map(point => point.x)),
                Math.max(...line.points.map(point => point.x)),
            ])
            .sort((a, b) => a[0]! - b[0]!);
    /** The parapets of a deck: the lines that run P either side of the centre line. */
    const parapetsOf = (lines: StrokedLine[]) =>
        lines.filter(line => Math.abs(Math.abs(line.points[1]!.y) - P) < 1e-6);
    const expectSpans = (
        spans: number[][],
        expected: [number, number][]
    ): void => {
        expect(spans).toHaveLength(expected.length);
        expected.forEach(([from, to], i) => {
            expect(spans[i]![0]).toBeCloseTo(from, 6);
            expect(spans[i]![1]).toBeCloseTo(to, 6);
        });
    };

    /** Track A–B–C at ground level, and an upper track across it at x = 99, 1 m short of the joint. */
    function layGapScene(graph: TrackGraph) {
        layTrack(graph, [A, B, C]);
        return layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 }, 10);
    }
    const carriedGap: [number, number][][] = [
        [[0, 99 - GAP]],
        [[99 + GAP, 200]],
    ];

    it('carries a gap across the joint onto the next segment', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        layGapScene(graph);

        expectSpans(xSpans(linesOf(host, 0)), carriedGap[0]!);
        expectSpans(xSpans(linesOf(host, 1)), carriedGap[1]!);
    });

    it('carries a deck across the joint, with wings only at its true ends', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B, C], 10);

        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 });

        const first = parapetsOf(linesOf(host, 0));
        expect(first).toHaveLength(2);
        for (const parapet of first) {
            expect(parapet.points[0]!.x).toBeCloseTo(99 - DECK - W, 6);
            expect(parapet.points.at(-1)!.x).toBeCloseTo(100, 6);
        }
        const second = parapetsOf(linesOf(host, 1));
        expect(second).toHaveLength(2);
        for (const parapet of second) {
            expect(parapet.points[0]!.x).toBeCloseTo(100, 6);
            expect(parapet.points.at(-1)!.x).toBeCloseTo(99 + DECK + W, 6);
        }
    });

    it('carries a gap onto every branch at a junction', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const tangent = { x: 1, y: 0 };
        const [a, b, c, d] = [A, B, C, { x: 200, y: 60 }].map(point =>
            graph.createNewEmptyJoint(point, tangent)
        );
        graph.connectJoints(a!, b!, [{ x: 50, y: 0 }]);
        graph.connectJoints(b!, c!, [{ x: 150, y: 0 }]);
        graph.connectJoints(b!, d!, [{ x: 150, y: 0 }]);
        const bc = graph.getJoint(b!)!.connections.get(c!)!;
        const bd = graph.getJoint(b!)!.connections.get(d!)!;

        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 }, 10);

        const minX = (n: number) => xSpans(linesOf(host, n))[0]![0]!;
        expect(minX(bc)).toBeCloseTo(99 + GAP, 6);
        expect(Math.abs(minX(bd) - (99 + GAP))).toBeLessThan(0.1);
    });

    it('chains a gap across a short segment', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B, { x: 105, y: 0 }, C]);
        const angle = (20 * Math.PI) / 180;
        const reach = 50;

        layLine(
            graph,
            { x: 99 - reach * Math.cos(angle), y: -reach * Math.sin(angle) },
            { x: 99 + reach * Math.cos(angle), y: reach * Math.sin(angle) },
            10
        );

        const half = (P + 0.5) / Math.sin(angle);
        expectSpans(xSpans(linesOf(host, 0)), [[0, 99 - half]]);
        expect(linesOf(host, 1)).toHaveLength(0);
        expectSpans(xSpans(linesOf(host, 2)), [[99 + half, 200]]);
    });

    it('carries no deck onto a bridge segment, whose parapets run its length', () => {
        const layBridgeRun = (graph: TrackGraph) => {
            layTrack(graph, [A, B, C], 10);
            graph.setSegmentStyle(1, { lineStyle: { preset: 'bridge' } });
        };
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layBridgeRun(graph);
        const alone = scene();
        alone.renderer.renderStyle = 'centerline';
        layBridgeRun(alone.graph);

        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 });

        expect(linesOf(host, 1)).toEqual(linesOf(alone.host, 1));
        // The deck on the first segment still ends at the joint, with no wing.
        const first = parapetsOf(linesOf(host, 0));
        expect(first).toHaveLength(2);
        for (const parapet of first) {
            expect(parapet.points[0]!.x).toBeCloseTo(99 - DECK - W, 6);
            expect(parapet.points.at(-1)!.x).toBeCloseTo(100, 6);
            expect(Math.abs(parapet.points.at(-1)!.y)).toBeCloseTo(P, 6);
        }
    });

    it('carries no gap onto a tunnel segment', () => {
        const layTunnel = (graph: TrackGraph) => {
            layTrack(graph, [A, B, C]);
            graph.setSegmentStyle(1, { lineStyle: { preset: 'tunnel' } });
        };
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTunnel(graph);
        const alone = scene();
        alone.renderer.renderStyle = 'centerline';
        layTunnel(alone.graph);

        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 }, 10);

        expectSpans(xSpans(linesOf(host, 0)), carriedGap[0]!);
        expect(linesOf(host, 1)).toEqual(linesOf(alone.host, 1));
    });

    it('carries no gap onto track that is below the terrain where the gap enters it', () => {
        // The ground rises past x = 99.5, so the segment from B is buried.
        const terrain: TerrainSampler = {
            getHeight: x => (x > 99.5 ? 10 : -10),
        };
        const { host, graph, renderer } = scene({ terrain });
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B, C]);
        const alone = scene({ terrain });
        alone.renderer.renderStyle = 'centerline';
        layTrack(alone.graph, [A, B, C]);

        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 }, 10);

        // The first segment has its own gap (and a portal where it goes under).
        const centreLine = linesOf(host, 0).filter(line =>
            line.points.every(point => Math.abs(point.y) < 1e-9)
        );
        expectSpans(xSpans(centreLine), carriedGap[0]!);
        expect(linesOf(host, 1)).toEqual(linesOf(alone.host, 1));
    });

    it('carries no deck onto a tunnel segment', () => {
        const layTunnel = (graph: TrackGraph) => {
            layTrack(graph, [A, B, C], 10);
            graph.setSegmentStyle(1, { lineStyle: { preset: 'tunnel' } });
        };
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTunnel(graph);
        const alone = scene();
        alone.renderer.renderStyle = 'centerline';
        layTunnel(alone.graph);

        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 });

        expect(parapetsOf(linesOf(host, 0))).toHaveLength(2);
        expect(linesOf(host, 1)).toEqual(linesOf(alone.host, 1));
    });

    it('ends a deck at an open end with a wing', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B], 10);

        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 });

        const parapets = parapetsOf(linesOf(host, 0));
        expect(parapets).toHaveLength(2);
        for (const parapet of parapets) {
            expect(parapet.points.at(-1)!.x).toBeCloseTo(100 + W, 6);
        }
    });

    it('ends a deck that chains over a short segment with a wing at the open end', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B, { x: 105, y: 0 }], 10);
        const angle = (20 * Math.PI) / 180;
        const reach = 50;

        layLine(
            graph,
            { x: 99 - reach * Math.cos(angle), y: -reach * Math.sin(angle) },
            { x: 99 + reach * Math.cos(angle), y: reach * Math.sin(angle) }
        );

        // The deck is longer than the 5 m segment past the joint, so it covers it whole.
        const second = parapetsOf(linesOf(host, 1));
        expect(second).toHaveLength(2);
        for (const parapet of second) {
            expect(parapet.points[0]!.x).toBeCloseTo(100, 6);
            expect(parapet.points.at(-1)!.x).toBeCloseTo(105 + W, 6);
        }
    });

    it('restores both sides of the joint when the upper track is removed', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const upper = layGapScene(graph);

        graph.removeTrackSegment(upper);

        expectSpans(xSpans(linesOf(host, 0)), [[0, 100]]);
        expectSpans(xSpans(linesOf(host, 1)), [[100, 200]]);
    });

    it('restores the next segment when the crossed lower segment is removed', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layGapScene(graph);
        expectSpans(xSpans(linesOf(host, 1)), carriedGap[1]!);

        graph.removeTrackSegment(0);

        expectSpans(xSpans(linesOf(host, 1)), [[100, 200]]);
    });

    it('restores both sides of the joint when the upper track becomes a tunnel', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const upper = layGapScene(graph);

        graph.setSegmentStyle(upper, { lineStyle: { preset: 'tunnel' } });

        expectSpans(xSpans(linesOf(host, 0)), [[0, 100]]);
        expectSpans(xSpans(linesOf(host, 1)), [[100, 200]]);
    });

    it('draws carried gaps after loading a saved layout', async () => {
        const source = new TrackGraph();
        layGapScene(source);
        const saved = source.serialize();
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';

        await graph.loadFromSerializedData(saved, {
            yieldToFrame: async () => {},
        });

        expectSpans(xSpans(linesOf(host, 0)), carriedGap[0]!);
        expectSpans(xSpans(linesOf(host, 1)), carriedGap[1]!);
    });

    it('carries a gap onto track laid after the crossing', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { joints } = layTrack(graph, [A, B]);
        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 }, 10);

        const end = graph.createNewEmptyJoint(C, { x: 1, y: 0 });
        expect(graph.connectJoints(joints[1]!, end, [{ x: 150, y: 0 }])).toBe(
            true
        );
        const next = graph.getJoint(joints[1]!)!.connections.get(end)!;

        expectSpans(xSpans(linesOf(host, next)), [[99 + GAP, 200]]);
    });

    it('carries a gap onto the neighbour that was laid before the crossed segment', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const tangent = { x: 1, y: 0 };
        const [a, b, c] = [A, B, C].map(point =>
            graph.createNewEmptyJoint(point, tangent)
        );
        expect(graph.connectJoints(b!, c!, [{ x: 150, y: 0 }])).toBe(true);
        const next = graph.getJoint(b!)!.connections.get(c!)!;
        layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 }, 10);
        expectSpans(xSpans(linesOf(host, next)), [[100, 200]]);

        expect(graph.connectJoints(a!, b!, [{ x: 50, y: 0 }])).toBe(true);

        expectSpans(xSpans(linesOf(host, next)), [[99 + GAP, 200]]);
    });

    it('keeps one gap when the lower segment is split near the crossing', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { segments } = layTrack(graph, [A, C]);
        const upper = layLine(graph, { x: 99, y: -50 }, { x: 99, y: 50 }, 10);

        graph.insertJointIntoTrackSegmentUsingTrackNumber(segments[0]!, 0.5);

        const lower = [...graph.trackCurveManager.livingEntities]
            .filter(n => n !== upper)
            .map(n => xSpans(linesOf(host, n)))
            .sort((a, b) => a[0]![0]! - b[0]![0]!);
        expect(lower).toHaveLength(2);
        expectSpans(lower[0]!, [[0, 99 - GAP]]);
        expectSpans(lower[1]!, [[99 + GAP, 200]]);
    });

    it('stops walking at a loop of track shorter than the reach', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const crossings = spyOn(graph.trackCurveManager, 'getCrossings');
        const tangent = { x: 1, y: 0 };
        // A triangle with 7 m sides: its 21 m loop is inside the 25 m reach.
        const [left, right, bottom] = [
            { x: 95, y: 0 },
            { x: 102, y: 0 },
            { x: 98.5, y: -6 },
        ].map(point => graph.createNewEmptyJoint(point, tangent));
        expect(graph.connectJoints(left!, right!, [{ x: 98.5, y: 0 }])).toBe(
            true
        );
        expect(
            graph.connectJoints(right!, bottom!, [{ x: 100.25, y: -3 }])
        ).toBe(true);
        expect(graph.connectJoints(bottom!, left!, [{ x: 96.75, y: -3 }])).toBe(
            true
        );
        const top = graph.getJoint(left!)!.connections.get(right!)!;

        layLine(graph, { x: 96, y: 5 }, { x: 96, y: -0.5 }, 10);

        expectSpans(xSpans(linesOf(host, top)), [[96 + GAP, 102]]);
        // Walking from the top side's start, the other two sides are each
        // visited once, by their shortest way, and the walk ends there.
        const visits: { number: number; distance: number }[] = [];
        (renderer as any)._walkJoints(
            top,
            { joint: left!, position: { x: 95, y: 0 } },
            ({ number, distance }: (typeof visits)[number]) =>
                visits.push({ number, distance })
        );
        const leftSide = graph.getJoint(bottom!)!.connections.get(left!)!;
        const rightSide = graph.getJoint(right!)!.connections.get(bottom!)!;
        expect(visits.map(visit => visit.number)).toEqual([
            leftSide,
            rightSide,
        ]);
        expect(visits[0]!.distance).toBe(0);
        expect(visits[1]!.distance).toBeCloseTo(Math.hypot(3.5, 6), 3);
        // Four segments, and four additions that each look a segment up at
        // most once: not a lap round the loop for every one.
        expect(crossings.mock.calls.length).toBeLessThanOrEqual(4 * 4);
    });

    it('carries a gap the short way round a loop, not the way with fewer segments', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const tangent = { x: 1, y: 0 };
        const joint = (x: number, y: number) =>
            graph.createNewEmptyJoint({ x, y }, tangent);
        const [far, j0, j1, k, end] = [
            joint(-20, 0),
            joint(0, 0),
            joint(4, 0),
            joint(2, 0.3),
            joint(30, 0),
        ];
        const segmentBetween = (from: number, to: number) =>
            graph.getJoint(from)!.connections.get(to)!;
        // The track `n` ends at j0. From there j1 is 4.04 m away through k
        // (two segments) and 5.2 m away by the curved segment, which is one.
        expect(graph.connectJoints(far!, j0!, [{ x: -10, y: 0 }])).toBe(true);
        expect(graph.connectJoints(j0!, j1!, [{ x: 2, y: -3 }])).toBe(true);
        expect(graph.connectJoints(j0!, k!, [{ x: 1, y: 0.15 }])).toBe(true);
        expect(graph.connectJoints(k!, j1!, [{ x: 3, y: 0.15 }])).toBe(true);
        expect(graph.connectJoints(j1!, end!, [{ x: 17, y: 0 }])).toBe(true);
        const n = segmentBetween(far!, j0!);
        const shortWay = 2 * Math.hypot(2, 0.3);

        // The track at 10° over m, 10 m along it, puts a gap on m that reaches
        // 4.6 m past j1: more than the short way, less than the long one.
        const angle = (10 * Math.PI) / 180;
        layLine(
            graph,
            { x: 14 + 50 * Math.cos(angle), y: -50 * Math.sin(angle) },
            { x: 14 - 50 * Math.cos(angle), y: 50 * Math.sin(angle) },
            10
        );

        const overflow = (P + 0.5) / Math.sin(angle) - 10;
        expect(overflow).toBeGreaterThan(shortWay);
        expect(overflow).toBeLessThan(5.1);
        expectSpans(xSpans(linesOf(host, n)), [[-20, -(overflow - shortWay)]]);
    });

    it('finds the crossings of a segment at most once per event, and keeps them for the next', () => {
        const { graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { joints, segments } = layTrack(
            graph,
            [0, 10, 20, 30, 40, 50, 60].map(x => ({ x, y: 0 }))
        );
        const upper = layLine(graph, { x: 25, y: -20 }, { x: 25, y: 20 }, 10);
        const crossings = spyOn(graph.trackCurveManager, 'getCrossings');
        /** The segments `event` looks up, in order; none of them twice. */
        const askedBy = (event: () => void): number[] => {
            crossings.mockClear();
            event();
            const asked = crossings.mock.calls.map(([segment]) => segment);
            expect(new Set(asked).size).toBe(asked.length);
            return asked.sort((a, b) => a - b);
        };
        const living = () =>
            [...graph.trackCurveManager.livingEntities].sort((a, b) => a - b);

        let next = -1;
        const added = askedBy(() => {
            const end = graph.createNewEmptyJoint(
                { x: 70, y: 0 },
                { x: 1, y: 0 }
            );
            graph.connectJoints(joints[6]!, end, [{ x: 65, y: 0 }]);
            next = graph.getJoint(joints[6]!)!.connections.get(end)!;
        });
        expect(added).toContain(next);
        expect(added).not.toContain(upper);
        expect(added).not.toContain(segments[2]!);

        let far = -1;
        expect(
            askedBy(
                () => (far = layLine(graph, { x: 500, y: 0 }, { x: 600, y: 0 }))
            )
        ).toEqual([far]);
        expect(
            askedBy(() =>
                graph.setSegmentStyle(segments[3]!, {
                    lineStyle: { color: 0x2266cc },
                })
            )
        ).toEqual([]);
        expect(
            askedBy(() =>
                graph.setSegmentStyle(segments[3]!, {
                    lineStyle: { preset: 'bridge' },
                })
            )
        ).toEqual([segments[3]!]);
        const removed = askedBy(() => graph.removeTrackSegment(segments[4]!));
        expect(removed).not.toContain(upper);
        expect(removed).not.toContain(segments[2]!);

        expect(askedBy(() => (renderer.renderStyle = 'rails'))).toEqual(
            living()
        );
        expect(askedBy(() => (renderer.bridgeGapClearance = 3))).toEqual(
            living()
        );
    });

    it('finds a crossing that only the crossed segment reports when it is drawn again', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const manager = graph.trackCurveManager;
        const h = layLine(graph, A, B);
        // Crossings are found approximately, so one can be missed from one
        // side: here no segment but h reports any. Adding or removing v then
        // doesn't redraw h, so a style change draws it again.
        const real = manager.getCrossings.bind(manager);
        const crossings = spyOn(manager, 'getCrossings').mockImplementation(
            n => (n === h ? real(n) : [])
        );
        const redrawH = (color: number) =>
            graph.setSegmentStyle(h, { lineStyle: { color } });
        try {
            const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 }, 10);

            redrawH(0x2266cc);
            expectSpans(xSpans(linesOf(host, h)), [
                [0, 50 - GAP],
                [50 + GAP, 100],
            ]);

            // Drawn again, v records only its own crossings, which miss h.
            graph.setSegmentStyle(v, { lineStyle: { color: 0x2266cc } });
            graph.removeTrackSegment(v);
            redrawH(0xcc2266);
            expectSpans(xSpans(linesOf(host, h)), [[0, 100]]);
        } finally {
            crossings.mockRestore();
        }
    });

    it('finds the marks again when a crossing track stops or starts being a tunnel', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h, v } = layCrossing(graph);

        graph.setSegmentStyle(v, { lineStyle: { preset: 'tunnel' } });
        expectSpans(xSpans(linesOf(host, h)), [[0, 100]]);

        graph.setSegmentStyle(v, { lineStyle: undefined });
        expectSpans(xSpans(linesOf(host, h)), [
            [0, 50 - GAP],
            [50 + GAP, 100],
        ]);
    });

    it('redraws only the restyled segment when its preset stays the same', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const upper = layGapScene(graph);
        const disused = { preset: 'disused', pattern: 'solid' } as const;
        graph.setSegmentStyle(1, { lineStyle: disused });
        const draw = spyOn(renderer as any, '_drawLineSegment');
        const drawnBy = (event: () => void): number[] => {
            draw.mockClear();
            event();
            return draw.mock.calls.map(([segment]) => segment as number);
        };

        expect(
            drawnBy(() =>
                graph.setSegmentStyle(1, {
                    lineStyle: { ...disused, color: 0xff0000 },
                })
            )
        ).toEqual([1]);
        expect(
            drawnBy(() =>
                graph.setSegmentStyle(upper, {
                    lineStyle: { pattern: 'dashed', width: 3 },
                })
            )
        ).toEqual([upper]);
        expect(
            drawnBy(() => graph.setSegmentStyle(0, { trackStyle: 'slab' }))
        ).toEqual([0]);

        // The redrawn segments keep what their neighbours put on them.
        const red = linesOf(host, 1);
        expect(red.length).toBeGreaterThan(0);
        for (const line of red) expect(line.color).toBe(0xff0000);
        expect(xSpans(red)[0]![0]).toBeCloseTo(99 + GAP, 6);
        expectSpans(xSpans(linesOf(host, 0)), carriedGap[0]!);
    });

    it('finds its own marks again when a track becomes a bridge and stops being one', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { v } = layCrossing(graph);
        const decked = linesOf(host, v);
        const bridge = { lineStyle: { preset: 'bridge' as const } };
        const alone = scene();
        alone.renderer.renderStyle = 'centerline';
        const same = layLine(
            alone.graph,
            { x: 50, y: -50 },
            { x: 50, y: 50 },
            10
        );
        alone.graph.setSegmentStyle(same, bridge);

        graph.setSegmentStyle(v, bridge);
        expect(linesOf(host, v)).toEqual(linesOf(alone.host, same));

        graph.setSegmentStyle(v, { lineStyle: undefined });
        expect(linesOf(host, v)).toEqual(decked);
    });

    it('finds the marks again for the new style after a render-style switch', () => {
        const angle = Math.PI / 4;
        const layAt45 = (graph: TrackGraph) => {
            const h = layLine(graph, A, B);
            layLine(
                graph,
                { x: 50 - 50 * Math.cos(angle), y: -50 * Math.sin(angle) },
                { x: 50 + 50 * Math.cos(angle), y: 50 * Math.sin(angle) },
                10
            );
            return h;
        };
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const h = layAt45(graph);
        const inRails = scene();
        inRails.renderer.renderStyle = 'rails';
        const same = layAt45(inRails.graph);

        renderer.renderStyle = 'rails';

        expect(linesOf(host, h)).toEqual(linesOf(inRails.host, same));
    });

    it('cuts both segments once at a crossing on the joint', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layTrack(graph, [A, B, C]);

        layLine(graph, { x: 100, y: -50 }, { x: 100, y: 50 }, 10);

        expectSpans(xSpans(linesOf(host, 0)), [[0, 100 - GAP]]);
        expectSpans(xSpans(linesOf(host, 1)), [[100 + GAP, 200]]);
    });

    /** h along y = 0, then v across it at x = 50, one level up. */
    function layCrossing(graph: TrackGraph) {
        const h = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        const v = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 }, 10);
        return { h, v };
    }

    it('takes the gap clearance from its options', () => {
        const { host, graph, renderer } = scene({ bridgeGapClearance: 3 });
        renderer.renderStyle = 'centerline';

        const { h } = layCrossing(graph);

        expectSpans(xSpans(linesOf(host, h)), [
            [0, 50 - (P + 3)],
            [50 + (P + 3), 100],
        ]);
    });

    it('redraws gaps in place when the clearance changes', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h } = layCrossing(graph);
        const before = host.bandItem(`__simplified__${h}`);
        expect(before).toBeDefined();
        expectSpans(xSpans(linesOf(host, h)), [
            [0, 50 - GAP],
            [50 + GAP, 100],
        ]);

        renderer.bridgeGapClearance = 0;

        expectSpans(xSpans(linesOf(host, h)), [
            [0, 50 - P],
            [50 + P, 100],
        ]);
        expect(host.bandItem(`__simplified__${h}`)).toBe(before);
    });

    it('redraws carried gaps when the clearance changes', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layGapScene(graph);
        expectSpans(xSpans(linesOf(host, 1)), carriedGap[1]!);

        renderer.bridgeGapClearance = 3;

        expectSpans(xSpans(linesOf(host, 0)), [[0, 99 - (P + 3)]]);
        expectSpans(xSpans(linesOf(host, 1)), [[99 + P + 3, 200]]);
    });

    it('redraws nothing when the clearance is unchanged', () => {
        const { graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        layCrossing(graph);
        const redraw = spyOn(renderer as any, '_redrawLineSegment');

        renderer.bridgeGapClearance = 0.5;
        expect(redraw).not.toHaveBeenCalled();

        renderer.bridgeGapClearance = 3;
        const redrawn = redraw.mock.calls.length;
        expect(redrawn).toBe(2);
        renderer.bridgeGapClearance = 3;
        renderer.bridgeGapClearance = Number.NaN;
        expect(redraw.mock.calls).toHaveLength(redrawn);
    });

    it('keeps the clearance across render-style switches', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h } = layCrossing(graph);

        renderer.bridgeGapClearance = 2;
        renderer.renderStyle = 'rails';
        renderer.renderStyle = 'centerline';

        expect(renderer.bridgeGapClearance).toBe(2);
        expectSpans(xSpans(linesOf(host, h)), [
            [0, 50 - (P + 2)],
            [50 + (P + 2), 100],
        ]);
    });

    it('uses a clearance set in detailed once a line style is chosen', () => {
        const { host, graph, renderer } = scene();
        const { h } = layCrossing(graph);

        renderer.bridgeGapClearance = 2;
        renderer.renderStyle = 'centerline';

        expectSpans(xSpans(linesOf(host, h)), [
            [0, 50 - (P + 2)],
            [50 + (P + 2), 100],
        ]);
    });

    it('clamps the clearance and ignores a non-number', () => {
        const { renderer } = scene();
        expect(renderer.bridgeGapClearance).toBe(0.5);

        renderer.bridgeGapClearance = -1;
        expect(renderer.bridgeGapClearance).toBe(0);
        renderer.bridgeGapClearance = Number.POSITIVE_INFINITY;
        expect(renderer.bridgeGapClearance).toBe(0);
        renderer.bridgeGapClearance = 99;
        expect(renderer.bridgeGapClearance).toBe(25);
        renderer.bridgeGapClearance = Number.NaN;
        expect(renderer.bridgeGapClearance).toBe(25);

        expect(
            scene({ bridgeGapClearance: 99 }).renderer.bridgeGapClearance
        ).toBe(25);
        expect(
            scene({ bridgeGapClearance: -1 }).renderer.bridgeGapClearance
        ).toBe(0);
        expect(
            scene({ bridgeGapClearance: Number.NaN }).renderer
                .bridgeGapClearance
        ).toBe(0.5);
    });

    it('changes nothing in detailed', () => {
        const { host, graph, renderer } = scene();
        layCrossing(graph);
        const keys = host.bandKeys;
        expect(keys.length).toBeGreaterThan(0);

        renderer.bridgeGapClearance = 3;

        expect(renderer.bridgeGapClearance).toBe(3);
        expect(host.bandKeys).toEqual(keys);
    });
});

for (const style of ['centerline', 'rails'] as const) {
    describe(`TrackRenderSystem: shared bridges (${style})`, () => {
        const GAP = P + 0.5; // half-gap at 90°
        const DECK = 1.067 / 2 + 1.5; // half-deck at 90°
        /** Lines a track draws besides its parapets. */
        const LINES = style === 'rails' ? 2 : 1;
        const linesOf = (host: RecordingLayerHost, n: number) =>
            strokedLines(host.bandItem(`__simplified__${n}`));
        /** A straight upper track across y = 0 at `x`, laid toward +y. */
        const upper = (graph: TrackGraph, x: number, elevation = 10) =>
            layLine(graph, { x, y: -50 }, { x, y: 50 }, elevation);
        /** The lower track, along y = 0. */
        const lower = (graph: TrackGraph) =>
            layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        /** The x of each parapet of a vertical track whose centre line is at `x`, sorted. */
        const parapetXs = (host: RecordingLayerHost, n: number, x: number) =>
            linesOf(host, n)
                .map(line => line.points[1]!.x)
                .filter(px => Math.abs(Math.abs(px - x) - P) < 1e-6)
                .sort((a, b) => a - b);
        const expectXs = (actual: number[], expected: number[]) => {
            expect(actual).toHaveLength(expected.length);
            expected.forEach((x, i) => expect(actual[i]).toBeCloseTo(x, 6));
        };
        /** The lower line's pieces as [min x, max x], one per piece whatever the style. */
        const cutsOf = (host: RecordingLayerHost, n: number) => {
            const spans = linesOf(host, n)
                .map(line => [
                    Math.min(...line.points.map(point => point.x)),
                    Math.max(...line.points.map(point => point.x)),
                ])
                .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!);
            return spans.filter(
                (span, i) =>
                    i === 0 ||
                    Math.abs(span[0]! - spans[i - 1]![0]!) > 1e-6 ||
                    Math.abs(span[1]! - spans[i - 1]![1]!) > 1e-6
            );
        };
        const expectCuts = (
            actual: number[][],
            expected: [number, number][]
        ) => {
            expect(actual).toHaveLength(expected.length);
            expected.forEach(([from, to], i) => {
                expect(actual[i]![0]).toBeCloseTo(from, 6);
                expect(actual[i]![1]).toBeCloseTo(to, 6);
            });
        };
        function lineScene() {
            const made = scene();
            made.renderer.renderStyle = style;
            return made;
        }
        /** A lower track with upper tracks at 48 and 52, 4 m apart. */
        function sideBySide() {
            const made = lineScene();
            const h = lower(made.graph);
            const u1 = upper(made.graph, 48);
            const u2 = upper(made.graph, 52);
            return { ...made, h, u1, u2 };
        }
        function expectSharedPair(
            host: RecordingLayerHost,
            h: number,
            u1: number,
            u2: number
        ) {
            expectXs(parapetXs(host, u1, 48), [48 - P]);
            expectXs(parapetXs(host, u2, 52), [52 + P]);
            for (const n of [u1, u2]) {
                const parapet = linesOf(host, n).find(
                    line => Math.abs(line.points[1]!.x - 50) > 3
                )!;
                expect(parapet.points[0]!.y).toBeCloseTo(-DECK - W, 6);
                expect(parapet.points.at(-1)!.y).toBeCloseTo(DECK + W, 6);
            }
            expectCuts(cutsOf(host, h), [
                [0, 48 - GAP],
                [52 + GAP, 100],
            ]);
        }

        it('draws side-by-side decks as one bridge', () => {
            const { host, h, u1, u2 } = sideBySide();

            expectSharedPair(host, h, u1, u2);
        });

        it('joins the gaps of a shared bridge', () => {
            // 5.5 m apart: within 2P + 2, but further than 2 * GAP.
            const { host, graph } = lineScene();
            const h = lower(graph);
            const u1 = upper(graph, 47.25);
            const u2 = upper(graph, 52.75);

            expect(parapetXs(host, u1, 47.25)).toHaveLength(1);
            expect(parapetXs(host, u2, 52.75)).toHaveLength(1);
            expectCuts(cutsOf(host, h), [
                [0, 47.25 - GAP],
                [52.75 + GAP, 100],
            ]);
        });

        it('keeps decks 8 m apart as two bridges', () => {
            const { host, graph } = lineScene();
            const h = lower(graph);
            const u1 = upper(graph, 46);
            const u2 = upper(graph, 54);

            expectXs(parapetXs(host, u1, 46), [46 - P, 46 + P]);
            expectXs(parapetXs(host, u2, 54), [54 - P, 54 + P]);
            expect(cutsOf(host, h)).toHaveLength(3);
        });

        it('keeps decks at different levels apart', () => {
            const { host, graph } = lineScene();
            lower(graph);
            const u1 = upper(graph, 48);
            const u2 = upper(graph, 52, 20);

            expect(parapetXs(host, u1, 48)).toHaveLength(2);
            expect(parapetXs(host, u2, 52)).toHaveLength(2);
        });

        it('draws no parapets on the middle of three', () => {
            const { host, graph } = lineScene();
            const h = lower(graph);
            const u1 = upper(graph, 46);
            const u2 = upper(graph, 50);
            const u3 = upper(graph, 54);

            expect(parapetXs(host, u2, 50)).toHaveLength(0);
            expectXs(parapetXs(host, u1, 46), [46 - P]);
            expectXs(parapetXs(host, u3, 54), [54 + P]);
            expectCuts(cutsOf(host, h), [
                [0, 46 - GAP],
                [54 + GAP, 100],
            ]);
        });

        it('brings back the inner parapet when a neighbour is removed', () => {
            const { host, graph, u1, u2 } = sideBySide();
            expectXs(parapetXs(host, u1, 48), [48 - P]);

            graph.removeTrackSegment(u2);

            expectXs(parapetXs(host, u1, 48), [48 - P, 48 + P]);
        });

        it('leaves out the inner parapet when a neighbour is added', () => {
            const { host, graph } = lineScene();
            lower(graph);
            const u1 = upper(graph, 48);
            expect(parapetXs(host, u1, 48)).toHaveLength(2);

            upper(graph, 52);

            expectXs(parapetXs(host, u1, 48), [48 - P]);
        });

        it('brings back the inner parapet when a neighbour becomes a tunnel or a bridge', () => {
            const { host, graph, u1, u2 } = sideBySide();
            expectXs(parapetXs(host, u1, 48), [48 - P]);

            graph.setSegmentStyle(u2, { lineStyle: { preset: 'tunnel' } });
            expect(parapetXs(host, u1, 48)).toHaveLength(2);

            graph.setSegmentStyle(u2, { lineStyle: undefined });
            expectXs(parapetXs(host, u1, 48), [48 - P]);

            graph.setSegmentStyle(u2, { lineStyle: { preset: 'bridge' } });
            expect(parapetXs(host, u1, 48)).toHaveLength(2);
        });

        it('merges the branches of a junction that diverge over the track', () => {
            const { host, graph } = lineScene();
            const j0 = graph.createNewEmptyJoint(
                { x: 50, y: -40 },
                { x: 0, y: 1 },
                10
            );
            const j1 = graph.createNewEmptyJoint(
                { x: 50, y: 20 },
                { x: 0, y: 1 },
                10
            );
            const j2 = graph.createNewEmptyJoint(
                { x: 60, y: 20 },
                PointCal.unitVector({ x: 10, y: 30 }),
                10
            );
            expect(graph.connectJoints(j0, j1, [{ x: 50, y: -10 }])).toBe(true);
            expect(graph.connectJoints(j0, j2, [{ x: 50, y: -10 }])).toBe(true);
            const b1 = graph.getJoint(j0)!.connections.get(j1)!;
            const b2 = graph.getJoint(j0)!.connections.get(j2)!;

            // b2 crosses y = 0 at x ≈ 54.44, about 12.5° off b1.
            const h = lower(graph);

            expectXs(parapetXs(host, b1, 50), [50 - P]);
            expect(linesOf(host, b2)).toHaveLength(LINES + 1);
            expect(cutsOf(host, h)).toHaveLength(2);
        });

        it('merges tracks laid in opposite directions', () => {
            const { host, graph } = lineScene();
            lower(graph);
            const u1 = upper(graph, 48);
            const u2 = layLine(graph, { x: 52, y: 50 }, { x: 52, y: -50 }, 10);

            expectXs(parapetXs(host, u1, 48), [48 - P]);
            expectXs(parapetXs(host, u2, 52), [52 + P]);
        });

        it('merges decks when the lower track is laid last', () => {
            const { host, graph } = lineScene();
            const u1 = upper(graph, 48);
            const u2 = upper(graph, 52);

            const h = lower(graph);

            expectSharedPair(host, h, u1, u2);
        });

        it('keeps two decks where the upper tracks cross over the lower track', () => {
            const { host, graph } = lineScene();
            lower(graph);
            const u1 = layLine(graph, { x: 40, y: -50 }, { x: 60, y: 50 }, 10);
            const u2 = layLine(graph, { x: 60, y: -50 }, { x: 40, y: 50 }, 10);

            expect(linesOf(host, u1)).toHaveLength(LINES + 2);
            expect(linesOf(host, u2)).toHaveLength(LINES + 2);
        });

        it('keeps two decks where the upper tracks cross each other on the bridge', () => {
            // A diamond centred 1 m from the lower track, its tracks 30° either
            // side of +y: they cross the lower track 1.15 m apart.
            const { host, graph } = lineScene();
            lower(graph);
            const [dx, dy] = [25, 50 * Math.cos(Math.PI / 6)];
            const u1 = layLine(
                graph,
                { x: 50 - dx, y: -1 - dy },
                { x: 50 + dx, y: -1 + dy },
                10
            );
            const u2 = layLine(
                graph,
                { x: 50 + dx, y: -1 - dy },
                { x: 50 - dx, y: -1 + dy },
                10
            );

            expect(linesOf(host, u1)).toHaveLength(LINES + 2);
            expect(linesOf(host, u2)).toHaveLength(LINES + 2);
        });

        /**
         * An upper track at `x` in two segments joined at y = 1, so its deck
         * (half-length DECK, about 2.03 m) runs 1.03 m past the joint. The
         * top segment runs toward -y when `reversed`. Returns [bottom, top].
         */
        function splitUpper(graph: TrackGraph, x: number, reversed = false) {
            const [low, mid, high] = [-50, 1, 50].map(y =>
                graph.createNewEmptyJoint({ x, y }, { x: 0, y: 1 }, 10)
            ) as [number, number, number];
            expect(graph.connectJoints(low, mid, [{ x, y: -24.5 }])).toBe(true);
            const bottom = graph.getJoint(low)!.connections.get(mid)!;
            const [from, to] = reversed ? [high, mid] : [mid, high];
            expect(graph.connectJoints(from, to, [{ x, y: 25.5 }])).toBe(true);
            return [bottom, graph.getJoint(from)!.connections.get(to)!];
        }
        /** The parapet of track `n` at `x`. */
        const parapetAt = (host: RecordingLayerHost, n: number, x: number) =>
            linesOf(host, n).find(
                line => Math.abs(line.points[1]!.x - x) < 1e-6
            )!;

        it('keeps the shared side on a deck carried across a joint', () => {
            const { host, graph } = lineScene();
            lower(graph);
            const [bottom1, top1] = splitUpper(graph, 48);
            const [bottom2, top2] = splitUpper(graph, 52);

            expectXs(parapetXs(host, bottom1!, 48), [48 - P]);
            expectXs(parapetXs(host, bottom2!, 52), [52 + P]);
            expectXs(parapetXs(host, top1!, 48), [48 - P]);
            expectXs(parapetXs(host, top2!, 52), [52 + P]);
            for (const [n, x] of [
                [top1!, 48 - P],
                [top2!, 52 + P],
            ] as const) {
                const parapet = parapetAt(host, n, x);
                expect(parapet.points[0]!.y).toBeCloseTo(1, 6);
                expect(parapet.points.at(-1)!.y).toBeCloseTo(DECK + W, 6);
            }
        });

        it('swaps the shared side for a segment laid the other way', () => {
            const { host, graph } = lineScene();
            lower(graph);
            splitUpper(graph, 48);
            const [, top2] = splitUpper(graph, 52, true);

            expectXs(parapetXs(host, top2!, 52), [52 + P]);
        });

        it('keeps two decks when a lower-track joint lies between them', () => {
            const { host, graph } = lineScene();
            layTrack(graph, [
                { x: 0, y: 0 },
                { x: 50, y: 0 },
                { x: 100, y: 0 },
            ]);
            const u1 = upper(graph, 48);
            const u2 = upper(graph, 52);

            expect(parapetXs(host, u1, 48)).toHaveLength(2);
            expect(parapetXs(host, u2, 52)).toHaveLength(2);
        });

        it('draws a shared bridge the same after loading a saved layout', async () => {
            const source = new TrackGraph();
            const h = lower(source);
            const u1 = upper(source, 48);
            const u2 = upper(source, 52);
            const saved = source.serialize();
            const { host, graph } = lineScene();

            await graph.loadFromSerializedData(saved, {
                yieldToFrame: async () => {},
            });

            expectSharedPair(host, h, u1, u2);
        });
    });
}

describe('TrackRenderSystem: joint height changes', () => {
    /** Sets both joints of a segment to `metres`. */
    function setHeight(graph: TrackGraph, segment: number, metres: number) {
        const { t0Joint, t1Joint } =
            graph.trackCurveManager.getTrackSegmentWithJoints(segment)!;
        expect(graph.setJointElevation(t0Joint, metres)).toBeNull();
        expect(graph.setJointElevation(t1Joint, metres)).toBeNull();
    }

    it('moves the zoomed-out line and the piece to the new band', () => {
        const { host, graph } = scene();
        const n = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        expect(host.bandOf('__simplified__0')).toBe(3);

        setHeight(graph, n, 10);

        expect(host.bandOf('__simplified__0')).toBe(4);
        expect(host.bandOf(drawKey(0))).toBe(4);
    });

    it('keeps the zoomed-out line hidden while zoomed in', async () => {
        const { host, graph, camera } = scene();
        const n = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        await zoomTo(camera, 5);
        expect(host.bandItem('__simplified__0')!.visible).toBe(false);

        setHeight(graph, n, 10);

        expect(host.bandOf('__simplified__0')).toBe(4);
        expect(host.bandItem('__simplified__0')!.visible).toBe(false);
    });

    it('adds and removes the underground indicator with the height', () => {
        const { host, graph } = scene();
        const n = layLine(graph, { x: 0, y: 0 }, { x: 100, y: 0 });
        expect(host.bandOf('__underground__0')).toBeUndefined();

        setHeight(graph, n, -10);
        expect(host.bandOf('__underground__0')).toBe(3);

        setHeight(graph, n, 0);
        expect(host.bandOf('__underground__0')).toBeUndefined();
    });

    it('draws and removes a bridge as the upper track comes down and up', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h, v } = crossing(graph);
        expectBridge(host, h, v);

        setHeight(graph, v, 0);
        const spans = xSpans(linesOf(host, h));
        expect(spans).toHaveLength(1);
        expect(spans[0]![0]).toBeCloseTo(0, 6);
        expect(spans[0]![1]).toBeCloseTo(100, 6);
        expect(host.bandOf(`__simplified__${v}`)).toBe(3);

        setHeight(graph, v, 10);
        expectBridge(host, h, v);
    });

    it('swaps which track is cut when the lower one is raised over the other', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const { h, v } = crossing(graph);

        setHeight(graph, h, 20);

        // h is now the bridge: its centreline is whole, beside its parapets.
        const hSpans = xSpans(linesOf(host, h));
        expect(hSpans[0]![0]).toBeCloseTo(0, 6);
        expect(hSpans[0]![1]).toBeCloseTo(100, 6);
        expect(hSpans.filter(([from]) => from! < 40)).toHaveLength(1);
        const ySpans = linesOf(host, v)
            .map(line => [
                Math.min(...line.points.map(point => point.y)),
                Math.max(...line.points.map(point => point.y)),
            ])
            .sort((a, b) => a[0]! - b[0]!);
        expect(ySpans).toHaveLength(2);
        expect(ySpans[0]![1]).toBeCloseTo(-GAP, 6);
        expect(ySpans[1]![0]).toBeCloseTo(GAP, 6);
    });

    it('keeps cutting a track under two joined segments when their shared joint is raised', () => {
        const { host, graph, renderer } = scene();
        renderer.renderStyle = 'centerline';
        const {
            joints: [, shared],
            segments: [first, second],
        } = layTrack(graph, [A, B, C], 10);
        const under = layLine(graph, { x: 50, y: -50 }, { x: 50, y: 50 }, 0);
        const cutOf = () =>
            linesOf(host, under)
                .map(line => [
                    Math.min(...line.points.map(point => point.y)),
                    Math.max(...line.points.map(point => point.y)),
                ])
                .sort((a, b) => a[0]! - b[0]!);
        expect(cutOf()).toHaveLength(2);

        expect(graph.setJointElevation(shared!, 20)).toBeNull();

        // The track below is still cut where the first segment crosses it.
        const ySpans = cutOf();
        expect(ySpans).toHaveLength(2);
        expect(ySpans[0]![1]).toBeCloseTo(-GAP, 6);
        expect(ySpans[1]![0]).toBeCloseTo(GAP, 6);
        // Both joined segments are in the band of their higher end, 20 m.
        expect(host.bandOf(`__simplified__${first}`)).toBe(5);
        expect(host.bandOf(`__simplified__${second}`)).toBe(5);
    });
});

describe('TrackRenderSystem: drawLaidTrack', () => {
    // The graph logs as it lays track; keep these tests quiet.
    let quiet: ReturnType<typeof spyOn> | undefined;
    beforeEach(() => {
        quiet = spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => {
        quiet?.mockRestore();
    });

    /** Whether `key` is one the renderer gives to a piece of the preview. */
    const isPreview = (key: string) => key.startsWith('__preview');

    /**
     * The pieces the renderer gave the host, named by their key (beds,
     * shadows and unbanded drawables by kind and key): those of the preview,
     * or those of laid track. Laid track puts nothing in the overlays, which
     * hold the highlights and the projection dots.
     */
    function pieces(
        host: RecordingLayerHost,
        preview = false
    ): [string, Container][] {
        const ours = (key: string) => isPreview(key) === preview;
        return [
            ...host.bandKeys
                .filter(ours)
                .map((key): [string, Container] => [key, host.bandItem(key)!]),
            ...host.bedKeys
                .filter(ours)
                .map((key): [string, Container] => [
                    `bed ${key}`,
                    host.bed(key)!,
                ]),
            ...host.shadowKeys
                .filter(ours)
                .map((key): [string, Container] => [
                    `shadow ${key}`,
                    host.shadow(key)!,
                ]),
            ...host.drawableKeys
                .filter(ours)
                .map((key): [string, Container] => [
                    `drawable ${key}`,
                    host.getDrawable(key)!,
                ]),
        ];
    }

    /** The names of the pieces of laid track that are shown. */
    const shownLaid = (host: RecordingLayerHost) =>
        pieces(host)
            .filter(([, piece]) => piece.visible)
            .map(([name]) => name);

    /** Whether a piece of laid track is drawn zoomed out, rather than zoomed in. */
    const zoomedOut = (name: string) =>
        name.startsWith('__simplified__') || name.startsWith('__underground__');

    /**
     * Expects laid track shown as the zoom level alone has it in `detailed`:
     * the zoomed-out pieces below zoom 5, and the rest from 5.
     */
    function expectShownByZoom(host: RecordingLayerHost, zoomedIn: boolean) {
        expect(shownLaid(host)).toEqual(
            pieces(host)
                .map(([name]) => name)
                .filter(name => zoomedOut(name) !== zoomedIn)
        );
    }

    /**
     * Lays track with every kind of piece, over terrain at 5 m: a ramp from
     * 0 to 10 m along A to B (a cutting and its cover), a segment at 10 m
     * (a shadow) and one at -10 m (tunnel walls and a ceiling, and the
     * dashed underground line), all bedded and electrified.
     */
    function layEverything(graph: TrackGraph) {
        graph.setNewSegmentStyle({ bed: true, electrified: true });
        layRamp(graph, 0, 10);
        layTrack(
            graph,
            [
                { x: 0, y: 50 },
                { x: 100, y: 50 },
            ],
            10
        );
        layTrack(
            graph,
            [
                { x: 0, y: -50 },
                { x: 100, y: -50 },
            ],
            -10
        );
    }

    it('starts true, and hides every piece of laid track at every zoom level while false', async () => {
        const { host, graph, camera, renderer } = scene({
            terrain: flatTerrain(5),
        });
        layEverything(graph);
        await zoomTo(camera, 10);
        const names = pieces(host).map(([name]) => name);
        for (const kind of [
            '__rail__',
            '__catenary__',
            '__cutting__',
            '__cutting_cover__',
            '__tunnel_wall__',
            '__tunnel_ceiling__',
            '__simplified__',
            '__underground__',
            'bed ',
            'shadow ',
        ]) {
            expect(names.some(name => name.startsWith(kind))).toBe(true);
        }
        expect(names).toContain(KEY);
        expect(renderer.drawLaidTrack).toBe(true);
        expectShownByZoom(host, true);

        renderer.drawLaidTrack = false;

        expect(renderer.drawLaidTrack).toBe(false);
        expect(shownLaid(host)).toEqual([]);
        await zoomTo(camera, 1);
        expect(shownLaid(host)).toEqual([]);

        renderer.drawLaidTrack = true;

        expectShownByZoom(host, false);
        await zoomTo(camera, 10);
        expectShownByZoom(host, true);
    });

    it('hides laid track but keeps the preview, highlights and projection dots while false', async () => {
        const curveCreation = fakeCurveCreationSource();
        const catenaryLayout = fakeCatenaryLayoutSource();
        const { host, graph, camera, renderer } = scene({
            curveCreation: curveCreation.source,
            catenaryLayout: catenaryLayout.source,
            terrain: flatTerrain(5),
        });
        layEverything(graph);
        await zoomTo(camera, 10);
        // Under the terrain, with a bed: a tunnel and a bed in the preview.
        curveCreation.emit(
            'onPreviewDrawDataChange',
            previewData(
                graph,
                new BCurve([
                    { x: 0, y: 100 },
                    { x: 50, y: 100 },
                    { x: 100, y: 100 },
                ])
            )
        );
        const previewPieces = () => pieces(host, true);
        const previewNames = previewPieces().map(([name]) => name);
        expect(previewNames).toContain('__preview__0');
        expect(previewNames).toContain('bed __preview_bed__0');
        expect(previewNames).toContain('__preview_tunnel_wall__0');

        renderer.drawLaidTrack = false;

        expect(shownLaid(host)).toEqual([]);
        expect(previewPieces().filter(([, piece]) => !piece.visible)).toEqual(
            []
        );

        await zoomTo(camera, 1);
        curveCreation.emit(
            'onPreviewDrawDataChange',
            previewData(
                graph,
                new BCurve([C, { x: 250, y: 0 }, { x: 300, y: 0 }])
            )
        );
        curveCreation.emit('onDeletionHighlightChange', { segmentNumber: 0 });
        catenaryLayout.emit('onHighlightChange', {
            segmentNumber: 0,
            kind: 'hover',
        });
        const projection = graph.project({ x: 30, y: 0 });
        curveCreation.emit('onPreviewStartProjectionChange', projection);
        curveCreation.emit('onPreviewEndProjectionChange', projection);

        expect(shownLaid(host)).toEqual([]);
        expect(previewPieces().length).toBeGreaterThan(0);
        expect(previewPieces().filter(([, piece]) => !piece.visible)).toEqual(
            []
        );
        const overlay = topOverlay(host);
        const [, deletion, catenary, , startDot, endDot] = overlay.children;
        expect(overlay.visible).toBe(true);
        expect([deletion, catenary].map(drawn)).toEqual([true, true]);
        expect(
            [deletion, catenary, startDot, endDot].map(
                graphics => graphics!.visible
            )
        ).toEqual([true, true, true, true]);
    });

    for (const zoom of [1, 10]) {
        it(`draws track laid, raised or restyled while false hidden, and shows it when true (zoom ${zoom})`, async () => {
            const { host, graph, camera, renderer } = scene({
                terrain: flatTerrain(5),
            });
            await zoomTo(camera, zoom);
            renderer.drawLaidTrack = false;

            layEverything(graph);
            expect(shownLaid(host)).toEqual([]);

            // The ramp goes under the ground at both ends: a tunnel and the
            // dashed underground line replace its cutting.
            const ramp = graph.trackCurveManager.getTrackSegmentWithJoints(0)!;
            expect(graph.setJointElevation(ramp.t1Joint, -10)).toBeNull();
            expect(host.bandKeys).toContain('__underground__0');
            expect(shownLaid(host)).toEqual([]);

            graph.setSegmentStyle(0, { bed: false, electrified: false });
            expect(shownLaid(host)).toEqual([]);

            renderer.drawLaidTrack = true;

            expectShownByZoom(host, zoom >= 5);
        });
    }

    it('shows track laid while zoomed in as the zoom level has it', async () => {
        const { host, graph, camera } = scene({ terrain: flatTerrain(5) });
        await zoomTo(camera, 10);

        layEverything(graph);

        expectShownByZoom(host, true);
    });

    for (const style of ['centerline', 'rails'] as const) {
        it(`hides the ${style} lines, with their bridges, and what is drawn while false`, async () => {
            const { host, graph, camera, renderer } = scene();
            renderer.renderStyle = style;
            const { h, v } = crossing(graph);
            expect(shownLaid(host)).toEqual([
                `__simplified__${h}`,
                `__simplified__${v}`,
            ]);

            renderer.drawLaidTrack = false;

            expect(shownLaid(host)).toEqual([]);
            await zoomTo(camera, 10);
            expect(shownLaid(host)).toEqual([]);

            // A new segment under the upper track, which is drawn again; then
            // raised over it, which swaps the bridge and the gap.
            const n = layLine(graph, { x: 0, y: 20 }, { x: 100, y: 20 });
            expect(shownLaid(host)).toEqual([]);
            const { t0Joint, t1Joint } =
                graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
            expect(graph.setJointElevation(t0Joint, 20)).toBeNull();
            expect(graph.setJointElevation(t1Joint, 20)).toBeNull();
            expect(shownLaid(host)).toEqual([]);
            graph.setSegmentStyle(v, { lineStyle: { preset: 'tunnel' } });
            expect(shownLaid(host)).toEqual([]);
            renderer.bridgeGapClearance = 2;
            expect(shownLaid(host)).toEqual([]);

            renderer.drawLaidTrack = true;

            expect(shownLaid(host)).toEqual(
                [h, v, n].map(segment => `__simplified__${segment}`)
            );
            await zoomTo(camera, 1);
            expect(shownLaid(host)).toHaveLength(3);
        });
    }

    it('keeps track hidden across render-style switches', () => {
        const { host, graph, renderer } = scene({ terrain: flatTerrain(5) });
        layEverything(graph);
        renderer.drawLaidTrack = false;

        for (const style of ['centerline', 'rails', 'detailed'] as const) {
            renderer.renderStyle = style;
            expect(pieces(host).length).toBeGreaterThan(0);
            expect(shownLaid(host)).toEqual([]);
        }

        renderer.drawLaidTrack = true;

        expectShownByZoom(host, false);
    });

    it('only shows and hides what is drawn, so turning it back on is instant', async () => {
        const { host, graph, camera, renderer } = scene({
            terrain: flatTerrain(5),
        });
        layEverything(graph);
        await zoomTo(camera, 10);
        const before = pieces(host);
        const changes = [
            spyOn(host, 'addToBand'),
            spyOn(host, 'removeFromBand'),
            spyOn(host, 'addBed'),
            spyOn(host, 'removeBed'),
            spyOn(host, 'addShadow'),
            spyOn(host, 'removeShadow'),
        ];

        renderer.drawLaidTrack = false;
        renderer.drawLaidTrack = true;

        for (const change of changes) {
            expect(change).not.toHaveBeenCalled();
        }
        const after = pieces(host);
        expect(after.map(([name]) => name)).toEqual(
            before.map(([name]) => name)
        );
        expect(
            after.every(
                ([, piece], i) => piece === before[i]![1] && !piece.destroyed
            )
        ).toBe(true);
    });

    it('changes nothing when set to the value it has', () => {
        const { host, graph, renderer } = scene();
        layTrack(graph, [A, B]);
        const looked = spyOn(host, 'getDrawable');

        renderer.drawLaidTrack = true;
        expect(looked).not.toHaveBeenCalled();

        renderer.drawLaidTrack = false;
        renderer.drawLaidTrack = false;
        expect(looked).toHaveBeenCalledTimes(1);
    });
});
