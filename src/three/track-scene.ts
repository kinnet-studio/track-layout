import { Box3, type BufferGeometry, Scene, type Vector3 } from 'three';

import type { TerrainSampler } from '../shared/terrain.js';
import type { SegmentEnd, SegmentHeights } from '../tracks/height-profile.js';
import type { TrackGraph } from '../tracks/track.js';
import { TrackDetail } from './detail/track-detail.js';
import { buildSegmentGeometries, segmentShapeOf } from './geometry.js';
import { ALL_DETAIL, TrackMaterials } from './materials.js';
import { type BatchHandle, SegmentBatch } from './segment-batch.js';
import type { FootingRun } from './structure/footing.js';
import type { StructureScans } from './structure/surfaces.js';
import {
    type GroundOpening,
    TrackStructures,
} from './structure/track-structures.js';

export type PartName =
    | 'ballast'
    | 'ballastSleepers'
    | 'slab'
    | 'slabSleepers'
    | 'bed'
    | 'rails'
    | 'catenary';

/**
 * The order the batches are created and added to the scene. It is not the
 * draw order: three sorts opaque meshes by material id and transparent ones by
 * depth.
 */
const PART_NAMES: readonly PartName[] = [
    'ballast',
    'ballastSleepers',
    'slab',
    'slabSleepers',
    'bed',
    'rails',
    'catenary',
];

/** The parts that the detail around the camera takes the place of. */
const SIMPLE_PARTS: readonly PartName[] = [
    'ballastSleepers',
    'slabSleepers',
    'rails',
];

/** @internal Where a segment is drawn: its handle in each batch it uses. */
export type SegmentParts = Readonly<Partial<Record<PartName, BatchHandle>>>;

/** What is drawn of a segment, and the box the bounds sum. */
type SegmentEntry = {
    parts: SegmentParts;
    box: Box3;
    joints: readonly [number, number];
    heights: SegmentHeights;
};

/**
 * A three.js `Scene` kept in step with a `TrackGraph`: one `BatchedMesh` per
 * part, shared by every segment, named `batch:<part>`. It follows the graph's
 * segment events before it is next rendered or asked for its bounds. An edit
 * can change the slope at a segment's joints, and with it the segments beyond
 * them, which are drawn anew too. Every mesh stays at an identity transform;
 * the geometry is already in scene coordinates (x, -y, height).
 *
 * A segment's surface is drawn twice, as ballast or slab and again as
 * sleepers, from one copy of the geometry in each batch. The materials are
 * shared by every segment and freed only by `dispose`.
 *
 * Between `updateDetail` and `clearDetail` two more meshes hold detailed track
 * around the camera, which the materials show in place of the simple rails and
 * sleepers there, and four more what raised track stands on, viaducts, their
 * piers and embankments, and what sunken track runs in, cuttings and tunnels.
 */
export class TrackScene {
    readonly scene = new Scene();
    /** @internal TrackView3D reads it. */
    readonly materials = new TrackMaterials();

    private readonly _batches: Record<PartName, SegmentBatch>;
    private readonly _entries = new Map<number, SegmentEntry>();
    /** Segments added, changed or removed since they were last built. */
    private readonly _changed = new Set<number>();
    /** Joints whose slope may have changed. */
    private readonly _joints = new Set<number>();
    private readonly _listeners = new Set<() => void>();
    private readonly _openingListeners = new Set<() => void>();
    private readonly _unsubscribes: Array<() => void>;
    /** Set from the first `updateDetail` to `clearDetail`. */
    private _detail: TrackDetail | null = null;
    private _structures: TrackStructures | null = null;
    private _openings: readonly GroundOpening[] = [];
    /** Where electrified segments run in a tunnel, which has no masts. */
    private readonly _tunnels = new Map<number, readonly FootingRun[]>();
    private _ground: TerrainSampler | null = null;
    /** Whether the detail, or the structures, had more to build. */
    private _busy = { detail: false, structures: false };
    private _disposed = false;

    constructor(private readonly _graph: TrackGraph) {
        const batches: Partial<Record<PartName, SegmentBatch>> = {};
        for (const part of PART_NAMES) {
            const batch = new SegmentBatch(
                this.materials[part],
                `batch:${part}`
            );
            batches[part] = batch;
            this.scene.add(batch.mesh);
        }
        this._batches = batches as Record<PartName, SegmentBatch>;
        const manager = _graph.trackCurveManager;
        for (const n of manager.livingEntities) this._build(n);
        const change = (n: number) => this._change(n);
        this._unsubscribes = [
            manager.onAddTrackSegment(change),
            manager.onRemoveTrackSegment(change),
            manager.onSegmentStyleChanged(({ segmentNumber }) =>
                change(segmentNumber)
            ),
            manager.onSegmentElevationChanged(change),
        ];
        this.scene.onBeforeRender = () => this._follow();
    }

    /** @internal For tests; not part of the API. */
    batchOf(part: PartName): SegmentBatch {
        this._follow();
        return this._batches[part];
    }

    /**
     * Where segment `segment` is drawn, if it is.
     *
     * @internal For tests; not part of the API, and may change.
     */
    partsOf(segment: number): SegmentParts | undefined {
        this._follow();
        return this._entries.get(segment)?.parts;
    }

    /** The layout's extent in scene coordinates; empty for no track. */
    bounds(): Box3 {
        // Slopes at the joints change nothing here: track between them stays
        // within their heights.
        this._buildChanged();
        const box = new Box3();
        for (const entry of this._entries.values()) box.union(entry.box);
        return box;
    }

    /**
     * The ground's height (m) at a point of the board, as the layout's y points
     * down; null for flat ground at 0, as it is at first. Track 0.35 m above it
     * and more stands on an embankment while orbiting, and from 1.5 m on a
     * viaduct. Track 0.2 m below it and more runs in a cutting, and from about
     * 5 m on in a tunnel. Call it again when the heights change, with the same sampler or
     * another.
     */
    setGround(ground: TerrainSampler | null): void {
        if (this._disposed) return;
        this._ground = ground;
        this._structures?.setGround(ground);
        this._notify();
    }

    /**
     * Where cuttings leave no ground, while orbiting: leave that out of what is
     * drawn for the ground. Each is a list of triangles on the board, `x, y` by
     * `x, y`, with y down as the layout's. Triangles may overlap. It is the same
     * array until the openings change.
     */
    get openings(): readonly GroundOpening[] {
        return this._openings;
    }

    /** Calls `listener` after `openings` has changed, once they are all known. */
    onOpeningsChange(listener: () => void): () => void {
        this._openingListeners.add(listener);
        return () => {
            this._openingListeners.delete(listener);
        };
    }

    /**
     * Photographs of concrete and grass for viaducts, tunnels and embankments;
     * null for plain ones, as they are at first. They stay the caller's to dispose of.
     */
    setScans(scans: StructureScans | null): void {
        if (this._disposed) return;
        this.materials.setScans(scans);
        this._notify();
    }

    /**
     * Draw detailed track around a perspective camera at `camera`, in scene
     * coordinates. Call it before each render; it returns whether there is
     * more to build, for the next frame.
     *
     * `pixel` is how much a pixel of the drawing buffer covers of what is a
     * metre away (m). The detail is coarser where that is much; with 0 it is
     * fine everywhere. What raised track stands on is drawn all over the
     * layout.
     *
     * @internal TrackView3D calls it while orbiting.
     */
    updateDetail(camera: Vector3, pixel = 0): boolean {
        if (this._disposed) return false;
        this._follow();
        this._detail ??= new TrackDetail(
            this._graph,
            this.materials,
            () => this._boxes(),
            this.scene
        );
        this._structures ??= new TrackStructures(
            this._graph,
            this.materials,
            this._ground,
            this.scene,
            (n, runs) => this._takeTunnels(n, runs)
        );
        // Two at work share the time.
        const { detail, structures } = this._busy;
        const share = detail && structures ? 0.5 : 1;
        this._busy = {
            detail: this._detail.update(camera, pixel, share),
            structures: this._structures.update(camera, pixel, share),
        };
        this._setOpenings(this._structures.openings);
        // The materials hide the simple track there, pixel by pixel. Don't
        // even draw the segments that would vanish altogether.
        const { uDetailRadius } = this.materials.uniforms;
        const hidden = ALL_DETAIL * uDetailRadius.value;
        for (const { parts, box } of this._entries.values())
            this._showSimple(parts, farthest(box, camera) >= hidden);
        return this._busy.detail || this._busy.structures;
    }

    /** @internal Free the detailed track, and what it stands on or runs in. */
    clearDetail(): void {
        if (this._detail === null) return;
        this._detail.dispose();
        this._detail = null;
        this._structures?.dispose();
        this._structures = null;
        const bare = [...this._tunnels.keys()];
        this._tunnels.clear();
        for (const n of bare) this._build(n);
        this._setOpenings([]);
        for (const { parts } of this._entries.values())
            this._showSimple(parts, true);
    }

    /**
     * Calls `listener` after any segment is added, changed or removed. The edit
     * may still be going on, so render after it, in the next frame say.
     */
    onChange(listener: () => void): () => void {
        this._listeners.add(listener);
        return () => {
            this._listeners.delete(listener);
        };
    }

    dispose(): void {
        if (this._disposed) return;
        this._disposed = true;
        for (const off of this._unsubscribes) off();
        this.clearDetail();
        for (const part of PART_NAMES) {
            const batch = this._batches[part];
            batch.mesh.removeFromParent();
            batch.dispose();
        }
        this._entries.clear();
        this._changed.clear();
        this._joints.clear();
        this._listeners.clear();
        this._openingListeners.clear();
        this.materials.dispose();
    }

    private _change(n: number): void {
        if (this._disposed) return;
        this._changed.add(n);
        this._detail?.segmentChanged(n);
        this._structures?.segmentChanged(n);
        this._notify();
    }

    /** Build what has changed. An edit may still be going on. */
    private _buildChanged(): void {
        for (const n of this._changed) {
            this._touch(n);
            this._build(n);
            this._touch(n);
        }
        this._changed.clear();
    }

    /** The slope at segment `n`'s joints, as it is drawn, may be another now. */
    private _touch(n: number): void {
        for (const joint of this._entries.get(n)?.joints ?? [])
            this._joints.add(joint);
    }

    /**
     * Follow the edits since the last time. Not while one goes on: the graph
     * notifies before it has connected a new segment to its joints.
     */
    private _follow(): void {
        this._buildChanged();
        for (const joint of this._joints) {
            const at = this._graph.getJoint(joint);
            for (const n of at?.connections.values() ?? []) {
                const drawn = this._entries.get(n)?.heights;
                const now = this._graph.getSegmentHeights(n);
                if (!drawn || !now || sameTrack(drawn, now)) continue;
                this._build(n);
                this._detail?.segmentChanged(n);
                this._structures?.segmentChanged(n);
            }
        }
        this._joints.clear();
    }

    /** Replace segment `n`'s parts with fresh ones, or just drop them if the segment is gone. */
    private _build(n: number): void {
        this._discard(n);
        const segment =
            this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
        if (!segment) {
            this._tunnels.delete(n);
            return;
        }
        const heights = this._graph.getSegmentHeights(n)!;
        const shape = segmentShapeOf(segment, heights);
        const tunnels = this._tunnels.get(n) ?? [];
        const built = buildSegmentGeometries(shape, s =>
            tunnels.some(({ from, to }) => s >= from && s <= to)
        );
        const slab = shape.trackStyle === 'slab';
        const placements: Array<[PartName, BufferGeometry]> = [
            [slab ? 'slab' : 'ballast', built.surface],
            [slab ? 'slabSleepers' : 'ballastSleepers', built.surface],
            ['rails', built.rails],
        ];
        if (built.bed) placements.push(['bed', built.bed]);
        if (built.catenary) placements.push(['catenary', built.catenary]);
        const parts: Partial<Record<PartName, BatchHandle>> = {};
        for (const [part, geometry] of placements) {
            parts[part] = this._batches[part].add(geometry);
        }
        const box = new Box3();
        // The surface is shared by two parts, so union and free each once.
        for (const geometry of new Set(placements.map(([, g]) => g))) {
            geometry.computeBoundingBox();
            if (geometry.boundingBox) box.union(geometry.boundingBox);
            geometry.dispose();
        }
        const joints = [segment.t0Joint, segment.t1Joint] as const;
        this._entries.set(n, { parts, box, joints, heights });
    }

    /** Take in what segment `n` runs in, as far as its masts go. */
    private _takeTunnels(n: number, runs: readonly FootingRun[]): void {
        const segment =
            this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
        const tunnels = segment?.electrified
            ? runs.filter(({ kind }) => kind === 'tunnel')
            : [];
        const before = this._tunnels.get(n) ?? [];
        const same =
            before.length === tunnels.length &&
            before.every(
                ({ from, to }, i) =>
                    from === tunnels[i]!.from && to === tunnels[i]!.to
            );
        if (same) return;
        if (tunnels.length > 0) this._tunnels.set(n, tunnels);
        else this._tunnels.delete(n);
        this._build(n);
    }

    private _setOpenings(openings: readonly GroundOpening[]): void {
        const none = openings.length === 0 && this._openings.length === 0;
        if (none || openings === this._openings) return;
        this._openings = openings;
        for (const listener of [...this._openingListeners]) listener();
    }

    /** Take segment `n` out of its batches, if it is in them. */
    private _discard(n: number): void {
        const entry = this._entries.get(n);
        if (!entry) return;
        this._entries.delete(n);
        for (const part of PART_NAMES) {
            const handle = entry.parts[part];
            if (handle) this._batches[part].remove(handle);
        }
    }

    private _showSimple(parts: SegmentParts, visible: boolean): void {
        for (const part of SIMPLE_PARTS) {
            const handle = parts[part];
            if (handle) this._batches[part].setVisible(handle, visible);
        }
    }

    private *_boxes(): Generator<readonly [number, Box3]> {
        for (const [n, { box }] of this._entries) yield [n, box];
    }

    private _notify(): void {
        for (const listener of [...this._listeners]) listener();
    }
}

/** Whether a segment runs the same with either heights. */
function sameTrack(a: SegmentHeights, b: SegmentHeights): boolean {
    if (a.from !== b.from || a.to !== b.to) return false;
    // Level track never bends.
    if (a.from === a.to) return true;
    return sameEnd(a.start, b.start) && sameEnd(a.end, b.end);
}

function sameEnd(a?: SegmentEnd, b?: SegmentEnd): boolean {
    return a?.slope === b?.slope && a?.room === b?.room;
}

/** How far the farthest corner of `box` is from `p`. */
function farthest({ min, max }: Box3, p: Vector3): number {
    return Math.hypot(
        Math.max(p.x - min.x, max.x - p.x),
        Math.max(p.y - min.y, max.y - p.y),
        Math.max(p.z - min.z, max.z - p.z)
    );
}
