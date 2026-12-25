import { DefaultBoardCamera } from '@ue-too/board';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { OrthographicCamera } from 'three';

import { type BoardView, applyTopDownCamera } from '../src/three/camera.js';
import { TrackScene } from '../src/three/track-scene.js';
import { TrackView3D } from '../src/three/track-view.js';
import { TrackGraph } from '../src/tracks/track.js';
import { layLine } from './track-helpers.js';

/**
 * A stand-in WebGL 2 context, enough for three's `WebGLRenderer` to build and
 * dispose: constants are distinct numbers, and other calls do nothing.
 */
function fakeWebGL2(): WebGL2RenderingContext {
    const constants = new Map<string, number>();
    const constant = (name: string) => {
        if (!constants.has(name)) constants.set(name, constants.size + 1);
        return constants.get(name)!;
    };
    const known: Record<string, unknown> = {
        getParameter: (parameter: number) => {
            if (parameter === constant('VERSION')) return 'WebGL 2.0';
            if (parameter === constant('SHADING_LANGUAGE_VERSION')) {
                return 'WebGL GLSL ES 3.00';
            }
            if (
                parameter === constant('VIEWPORT') ||
                parameter === constant('SCISSOR_BOX')
            ) {
                return [0, 0, 300, 150];
            }
            return 16;
        },
        getShaderPrecisionFormat: () => ({
            precision: 23,
            rangeMin: 127,
            rangeMax: 127,
        }),
        getExtension: (name: string) =>
            name === 'WEBGL_lose_context' ? { loseContext() {} } : null,
        getSupportedExtensions: () => [],
        getContextAttributes: () => ({ alpha: true, antialias: true }),
        isContextLost: () => false,
    };
    return new Proxy(known, {
        get(target, key) {
            if (typeof key !== 'string') return undefined;
            if (key in target) return target[key];
            if (/^[A-Z0-9_]+$/.test(key)) return constant(key);
            return () => ({});
        },
    }) as unknown as WebGL2RenderingContext;
}

/**
 * A canvas that hands out `fakeWebGL2`, and whose document ignores listeners
 * as it does (`OrbitControls` listens on both).
 */
function fakeCanvas(): HTMLCanvasElement {
    const gl = fakeWebGL2();
    const ignore = () => {};
    const document = { addEventListener: ignore, removeEventListener: ignore };
    return {
        ...document,
        width: 300,
        height: 150,
        style: {},
        ownerDocument: document,
        getRootNode: () => document,
        getContext: () => gl,
    } as unknown as HTMLCanvasElement;
}

function frustumOf(camera: OrthographicCamera) {
    const { left, right, top, bottom } = camera;
    return { left, right, top, bottom };
}

const WIDTH = 1280;
const HEIGHT = 720;

describe('TrackView3D.setTopDown', () => {
    let scene: TrackScene;
    let view: TrackView3D;
    const restores: Array<() => void> = [];

    beforeEach(() => {
        // three's renderer stops its animation loop on dispose; Bun has no
        // animation frames.
        if (typeof globalThis.cancelAnimationFrame !== 'function') {
            globalThis.cancelAnimationFrame = () => {};
            restores.push(() => {
                delete (globalThis as { cancelAnimationFrame?: unknown })
                    .cancelAnimationFrame;
            });
        }
        scene = new TrackScene(new TrackGraph());
        view = new TrackView3D(fakeCanvas(), scene, { autoRender: false });
    });

    afterEach(() => {
        view.dispose();
        scene.dispose();
        for (const restore of restores.splice(0)) restore();
    });

    /** The straight-down camera `view` draws with. */
    const topDownCamera = () => view['_topDownCamera'];

    /** The straight-down camera a plain copy of `board` gives. */
    function expectedCamera(board: BoardView): OrthographicCamera {
        const camera = new OrthographicCamera();
        applyTopDownCamera(camera, {
            position: { x: board.position.x, y: board.position.y },
            zoomLevel: board.zoomLevel,
            rotation: board.rotation,
            viewPortWidth: board.viewPortWidth,
            viewPortHeight: board.viewPortHeight,
        });
        return camera;
    }

    it('follows a real board camera, whose fields are getters', () => {
        const board = new DefaultBoardCamera({
            viewPortWidth: WIDTH,
            viewPortHeight: HEIGHT,
            position: { x: 120, y: -40 },
            zoomLevel: 2,
            rotation: Math.PI / 6,
        });

        view.setTopDown(board);

        const frustum = frustumOf(topDownCamera());
        for (const side of Object.values(frustum)) {
            expect(Number.isFinite(side)).toBe(true);
        }
        expect(frustum).toEqual({
            left: -WIDTH / 2 / 2,
            right: WIDTH / 2 / 2,
            top: HEIGHT / 2 / 2,
            bottom: -HEIGHT / 2 / 2,
        });
        expect(topDownCamera().position.toArray()).toEqual(
            expectedCamera(board).position.toArray()
        );
        expect(topDownCamera().up.toArray()).toEqual(
            expectedCamera(board).up.toArray()
        );
    });

    it('requests one render for the same view given twice', () => {
        const board = new DefaultBoardCamera({
            viewPortWidth: WIDTH,
            viewPortHeight: HEIGHT,
        });
        const requests = spyOn(view, 'requestRender');

        view.setTopDown(board);
        view.setTopDown(board);
        expect(requests).toHaveBeenCalledTimes(1);

        board.setPosition({ x: 10, y: 0 });
        view.setTopDown(board);
        expect(requests).toHaveBeenCalledTimes(2);
    });

    it('records a view set while orbiting, and comes back to it', () => {
        const board = new DefaultBoardCamera({
            viewPortWidth: WIDTH,
            viewPortHeight: HEIGHT,
        });
        view.setTopDown(board);
        view.enterOrbit();
        const requests = spyOn(view, 'requestRender');

        board.setPosition({ x: 300, y: 200 });
        view.setTopDown(board);
        expect(view.orbiting).toBe(true);
        expect(requests).not.toHaveBeenCalled();

        view.leaveOrbit();
        expect(requests).toHaveBeenCalledTimes(1);
        expect(topDownCamera().position.toArray()).toEqual(
            expectedCamera(board).position.toArray()
        );
    });
});

describe('TrackView3D while orbiting', () => {
    const hadCancel = typeof globalThis.cancelAnimationFrame === 'function';
    beforeEach(() => {
        if (!hadCancel) globalThis.cancelAnimationFrame = () => {};
    });
    afterEach(() => {
        if (!hadCancel) {
            delete (globalThis as { cancelAnimationFrame?: unknown })
                .cancelAnimationFrame;
        }
    });

    it('renders until the detail near the camera is built, and drops it on leaving', () => {
        const info = spyOn(console, 'info').mockImplementation(() => {});
        const graph = new TrackGraph();
        for (let y = 0; y < 60; y += 5) {
            layLine(graph, { x: -200, y }, { x: 200, y });
        }
        const scene = new TrackScene(graph);
        const view = new TrackView3D(fakeCanvas(), scene, {
            autoRender: false,
        });
        // three can't draw on the stand-in context.
        const render = spyOn(view['_renderer'], 'render').mockImplementation(
            () => {}
        );
        const radius = () => scene.materials.uniforms.uDetailRadius.value;
        // Every update stops after one piece of work.
        let clock = 0;
        const now = spyOn(performance, 'now').mockImplementation(
            () => (clock += 1000)
        );

        view.setTopDown({
            position: { x: 0, y: 0 },
            zoomLevel: 10,
            rotation: 0,
            viewPortWidth: WIDTH,
            viewPortHeight: HEIGHT,
        });
        expect(view.renderIfNeeded()).toBe(true);
        expect(view.renderIfNeeded()).toBe(false);
        expect(scene.scene.children).toHaveLength(8);

        view.enterOrbit();
        view['_orbitCamera'].position.set(0, 0, 40);
        let frames = 0;
        while (view.renderIfNeeded()) expect(++frames).toBeLessThan(1000);
        expect(frames).toBeGreaterThan(20);
        expect(render).toHaveBeenCalledTimes(1 + frames);
        expect(radius()).toBe(150);
        expect(scene.scene.children).toHaveLength(14);

        view.leaveOrbit();
        expect(view.renderIfNeeded()).toBe(true);
        expect(view.renderIfNeeded()).toBe(false);
        expect(radius()).toBe(0);
        expect(scene.scene.children).toHaveLength(8);

        now.mockRestore();
        view.dispose();
        scene.dispose();
        info.mockRestore();
    });

    it('opens the ground over cuttings, and closes it on leaving', () => {
        const info = spyOn(console, 'info').mockImplementation(() => {});
        const graph = new TrackGraph();
        const [a, b] = [0, 100].map(x =>
            graph.createNewEmptyJoint({ x, y: 0 }, { x: 1, y: 0 }, -3)
        ) as [number, number];
        graph.connectJoints(a, b, [{ x: 50, y: 0 }], 1.067);
        const scene = new TrackScene(graph);
        const view = new TrackView3D(fakeCanvas(), scene, {
            autoRender: false,
        });
        const mask = view['_openings'];
        let marked = 0;
        spyOn(view['_renderer'], 'render').mockImplementation(() => {
            marked = mask.geometry.getAttribute('position')?.count ?? 0;
        });
        view.setTopDown({
            position: { x: 0, y: 0 },
            zoomLevel: 10,
            rotation: 0,
            viewPortWidth: 800,
            viewPortHeight: 600,
        });
        view.renderIfNeeded();
        expect(marked).toBe(0);
        view.enterOrbit();
        expect(mask.visible).toBe(true);
        let frames = 0;
        while (view.renderIfNeeded()) expect(++frames).toBeLessThan(1000);
        expect(marked).toBeGreaterThan(0);
        view.leaveOrbit();
        expect(mask.visible).toBe(false);
        view.renderIfNeeded();
        expect(marked).toBe(0);
        view.dispose();
        // It no longer listens.
        scene.updateDetail(view['_orbitCamera'].position);
        expect(mask.geometry.getAttribute('position')?.count ?? 0).toBe(0);
        scene.dispose();
        info.mockRestore();
    });

    it('says how much a pixel covers, for a camera and a screen', () => {
        const graph = new TrackGraph();
        const scene = new TrackScene(graph);
        const view = new TrackView3D(fakeCanvas(), scene, {
            autoRender: false,
        });
        spyOn(view['_renderer'], 'render').mockImplementation(() => {});
        const update = spyOn(scene, 'updateDetail');
        view.setTopDown({
            position: { x: 0, y: 0 },
            zoomLevel: 10,
            rotation: 0,
            viewPortWidth: 1280,
            viewPortHeight: 800,
        });
        view.enterOrbit();
        const pixel = (ratio: number) => {
            view.resize(1280, 800, ratio);
            view.renderIfNeeded();
            return update.mock.lastCall![1]!;
        };
        // A 45° camera sees 0.828 m of what is a metre away.
        expect(pixel(1)).toBeCloseTo(0.8284 / 800, 6);
        expect(pixel(2)).toBeCloseTo(0.8284 / 1600, 6);
        view.dispose();
        scene.dispose();
    });
});
