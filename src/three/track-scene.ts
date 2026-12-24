import { Box3, type BufferGeometry, Scene, type Vector3 } from 'three';

import type { TerrainSampler } from '../shared/terrain.js';
import type { TrackGraph } from '../tracks/track.js';
import { TrackDetail } from './detail/track-detail.js';
import { buildSegmentGeometries, segmentShapeOf } from './geometry.js';
import { ALL_DETAIL, TrackMaterials } from './materials.js';
import { type BatchHandle, SegmentBatch } from './segment-batch.js';
import type { StructureScans } from './structure/surfaces.js';
import { TrackStructures } from './structure/track-structures.js';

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

/** One segment's handles, and the box the bounds sum. */
type SegmentEntry = {
    parts: SegmentParts;
    box: Box3;
};

/**
 * A three.js `Scene` kept in step with a `TrackGraph`: one `BatchedMesh` per
 * part, shared by every segment, named `batch:<part>`. A segment is added,
 * rebuilt and removed in them as the graph's segment events fire. Every mesh
 * stays at an identity transform; the geometry is already in scene
 * coordinates (x, -y, height).
 *
 * A segment's surface is drawn twice, as ballast or slab and again as
 * sleepers, from one copy of the geometry in each batch. The materials are
 * shared by every segment and freed only by `dispose`.
 *
 * Between `updateDetail` and `clearDetail` two more meshes hold detailed track
 * around the camera, which the materials show in place of the simple rails and
 * sleepers there, and three more what raised track stands on: viaducts, their
 * piers and embankments.
 */
export class TrackScene {
    readonly scene = new Scene();
    /** @internal TrackView3D reads it. */
    readonly materials = new TrackMaterials();

    private readonly _batches: Record<PartName, SegmentBatch>;
    private readonly _entries = new Map<number, SegmentEntry>();
    private readonly _listeners = new Set<() => void>();
    private readonly _unsubscribes: Array<() => void>;
    /** Set from the first `updateDetail` to `clearDetail`. */
    private _detail: TrackDetail | null = null;
    private _structures: TrackStructures | null = null;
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
        this._unsubscribes = [
            manager.onAddTrackSegment(n => this._rebuild(n)),
            manager.onRemoveTrackSegment(n => this._remove(n)),
            manager.onSegmentStyleChanged(({ segmentNumber }) =>
                this._rebuild(segmentNumber)
            ),
            manager.onSegmentElevationChanged(n => this._rebuild(n)),
        ];
    }

    /** @internal For tests; not part of the API. */
    batchOf(part: PartName): SegmentBatch {
        return this._batches[part];
    }

    /**
     * Where segment `segment` is drawn, if it is.
     *
     * @internal For tests; not part of the API, and may change.
     */
    partsOf(segment: number): SegmentParts | undefined {
        return this._entries.get(segment)?.parts;
    }

    /** The layout's extent in scene coordinates; empty for no track. */
    bounds(): Box3 {
        const box = new Box3();
        for (const entry of this._entries.values()) box.union(entry.box);
        return box;
    }

    /**
     * The ground's height (m) at a point of the board, as the layout's y points
     * down; null for flat ground at 0, as it is at first. Track 0.35 m above it
     * and more stands on an embankment while orbiting, and from 1.5 m on a
     * viaduct. Call it again when the heights change, with the same sampler or
     * another.
     */
    setGround(ground: TerrainSampler | null): void {
        if (this._disposed) return;
        this._ground = ground;
        this._structures?.setGround(ground);
        this._notify();
    }

    /**
     * Photographs of concrete and grass for viaducts and embankments; null for
     * plain ones, as they are at first. They stay the caller's to dispose of.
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
            this.scene
        );
        // Two at work share the time.
        const { detail, structures } = this._busy;
        const share = detail && structures ? 0.5 : 1;
        this._busy = {
            detail: this._detail.update(camera, pixel, share),
            structures: this._structures.update(camera, pixel, share),
        };
        // The materials hide the simple track there, pixel by pixel. Don't
        // even draw the segments that would vanish altogether.
        const { uDetailRadius } = this.materials.uniforms;
        const hidden = ALL_DETAIL * uDetailRadius.value;
        for (const { parts, box } of this._entries.values())
            this._showSimple(parts, farthest(box, camera) >= hidden);
        return this._busy.detail || this._busy.structures;
    }

    /** @internal Free the detailed track, and what raised track stands on. */
    clearDetail(): void {
        if (this._detail === null) return;
        this._detail.dispose();
        this._detail = null;
        this._structures?.dispose();
        this._structures = null;
        for (const { parts } of this._entries.values())
            this._showSimple(parts, true);
    }

    /** Calls `listener` after any segment is added, rebuilt or removed. */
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
        this._listeners.clear();
        this.materials.dispose();
    }

    private _rebuild(n: number): void {
        if (this._disposed) return;
        this._build(n);
        this._detail?.segmentChanged(n);
        this._structures?.segmentChanged(n);
        this._notify();
    }

    private _remove(n: number): void {
        if (this._disposed) return;
        if (!this._discard(n)) return;
        this._detail?.segmentChanged(n);
        this._structures?.segmentChanged(n);
        this._notify();
    }

    /** Replace segment `n`'s parts with fresh ones, or just drop them if the segment is gone. */
    private _build(n: number): void {
        this._discard(n);
        const segment =
            this._graph.trackCurveManager.getTrackSegmentWithJoints(n);
        if (!segment) return;
        const shape = segmentShapeOf(segment);
        const built = buildSegmentGeometries(shape);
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
        this._entries.set(n, { parts, box });
    }

    /** Take segment `n` out of its batches; whether it was in them. */
    private _discard(n: number): boolean {
        const entry = this._entries.get(n);
        if (!entry) return false;
        this._entries.delete(n);
        for (const part of PART_NAMES) {
            const handle = entry.parts[part];
            if (handle) this._batches[part].remove(handle);
        }
        return true;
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

/** How far the farthest corner of `box` is from `p`. */
function farthest({ min, max }: Box3, p: Vector3): number {
    return Math.hypot(
        Math.max(p.x - min.x, max.x - p.x),
        Math.max(p.y - min.y, max.y - p.y),
        Math.max(p.z - min.z, max.z - p.z)
    );
}
