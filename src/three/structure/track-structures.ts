import { Box3, type Scene, Vector3 } from 'three';

import type { TerrainSampler } from '../../shared/terrain.js';
import type { TrackGraph } from '../../tracks/track.js';
import { TrackPaths } from '../detail/track-paths.js';
import type { TrackMaterials } from '../materials.js';
import { type BatchHandle, SegmentBatch } from '../segment-batch.js';
import { PLAIN_PIXEL } from './dims.js';
import type { FootingRun } from './footing.js';
import { addPier, planningPiers } from './piers.js';
import { Site } from './site.js';
import { type Stretch, buildStretch, stretchesOf } from './stretches.js';
import { StructureMesh } from './structure-mesh.js';

/**
 * How long one update may go on building: a share of the time since the last,
 * within limits (ms), as for the detailed track. It always builds something.
 */
const BUILD = { share: 0.25, least: 4, most: 16 };
/** After an edit to more segments than this, all are looked at again. */
const MANY = 50;

/** Triangles on the board where the ground is open: `x, y` by `x, y`. */
export type GroundOpening = readonly number[];

/** Something built, both ways it can be drawn. */
type Drawn = {
    batch: SegmentBatch;
    box: Box3;
    fine: BatchHandle;
    plain: BatchHandle;
    /** Which of the two shows, or neither. */
    shows: 'fine' | 'plain' | null;
};

/** A segment whose deck, embankment or tunnel is to be built, or on the way. */
type Job = {
    /** What is left to build; null before the segment is cut up. */
    left: Stretch[] | null;
    built: Drawn[];
    openings: GroundOpening[];
};

/** Viaducts that stand on the same piers, or near each other. */
type Bridge = {
    segments: number[];
    piers: Drawn[];
    /** Its piers don't show yet: those they replace still do. */
    waits: boolean;
};

/**
 * What raised track stands on and sunken track runs in, all over the layout, in
 * four batched meshes.
 * It is built nearest first, a few milliseconds a frame. After an edit what is
 * near it is built again, and the old shows until that is done.
 */
export class TrackStructures {
    readonly girders: SegmentBatch;
    readonly piers: SegmentBatch;
    readonly banks: SegmentBatch;
    readonly tunnels: SegmentBatch;
    /** Where cuttings leave no ground. Another array whenever that changes. */
    openings: readonly GroundOpening[] = [];
    private _site: Site;
    private _ground: TerrainSampler | null;
    /** Changed since the last update: these segments, or null for all. */
    private _changed: Set<number> | null = null;
    /** The openings of each segment, and whether another has been built. */
    private readonly _open = new Map<number, GroundOpening[]>();
    private _opened = false;
    /** What each segment stands on or runs in, but for its piers. */
    private readonly _decks = new Map<number, Drawn[]>();
    private readonly _jobs = new Map<number, Job>();
    private readonly _bridges = new Map<number, Bridge>();
    /** The segments whose piers are to be planned, and the planning of them. */
    private readonly _unplanned = new Set<number>();
    private _planning: Generator<void> | null = null;
    /** The bridge being planned. */
    private _bridge: Bridge | null = null;
    /** Piers that show until the planning is done. */
    private _outgoing: Drawn[] = [];
    /** Hidden, and to be taken out of the batches when there is time. */
    private _hidden: Drawn[] = [];
    /** When the last update was, if it left more to build. */
    private _building: number | null = null;
    private readonly _camera = new Vector3();
    /** From here on the plain version shows (m). */
    private _plainFrom = Infinity;

    constructor(
        private readonly _graph: TrackGraph,
        materials: TrackMaterials,
        ground: TerrainSampler | null,
        scene: Scene,
        /** Told what segment `n` stands on or runs in, once that is built. */
        private readonly _onBuilt: (
            n: number,
            runs: readonly FootingRun[]
        ) => void = () => {}
    ) {
        this._ground = ground;
        this._site = this._newSite();
        const capacity = { vertices: 16384, indices: 32768, instances: 256 };
        const batch = (name: 'girders' | 'piers' | 'banks' | 'tunnels') => {
            const made = new SegmentBatch(
                materials[name],
                `batch:${name}`,
                capacity
            );
            scene.add(made.mesh);
            return made;
        };
        this.girders = batch('girders');
        this.piers = batch('piers');
        this.banks = batch('banks');
        this.tunnels = batch('tunnels');
    }

    /** Segment `n` was added, rebuilt or removed. The next update follows it. */
    segmentChanged(n: number): void {
        this._changed?.add(n);
    }

    /** The ground is another, or has changed. The next update follows it. */
    setGround(ground: TerrainSampler | null): void {
        this._ground = ground;
        this._changed = null;
    }

    /**
     * Go on building, nearest to `camera` first, for `share` of the usual time.
     * A pixel covers `pixel` metres of what is a metre away. Whether more is
     * left to build for the next frame.
     */
    update(camera: Vector3, pixel: number, share = 1): boolean {
        this._camera.copy(camera);
        this._plainFrom = pixel > 0 ? PLAIN_PIXEL / pixel : Infinity;
        this._follow();
        for (const decks of this._decks.values()) this._showAll(decks);
        for (const bridge of new Set(this._bridges.values())) {
            if (!bridge.waits) this._showAll(bridge.piers);
        }
        this._showAll(this._outgoing);

        const now = performance.now();
        const since = now - (this._building ?? now);
        const time = Math.min(
            BUILD.most,
            Math.max(BUILD.least, BUILD.share * since)
        );
        const until = now + share * time;
        const jobs = this._nearestLast(this._jobs.keys());
        do {
            const n = jobs[jobs.length - 1];
            if (n !== undefined && this._buildSome(n)) jobs.pop();
            this._planSome();
            this._dropSome();
        } while (this._busy && performance.now() < until);
        this._building = this._busy ? now : null;
        if (this._opened && this._jobs.size === 0) this._publish();
        return this._busy;
    }

    dispose(): void {
        for (const batch of [
            this.girders,
            this.piers,
            this.banks,
            this.tunnels,
        ]) {
            batch.mesh.removeFromParent();
            batch.dispose();
        }
        this._decks.clear();
        this._open.clear();
        this._jobs.clear();
        this._bridges.clear();
        this._unplanned.clear();
        this._planning = null;
        this._bridge = null;
        this._outgoing = [];
        this._hidden = [];
    }

    private get _busy(): boolean {
        return (
            this._jobs.size > 0 ||
            this._planning !== null ||
            this._hidden.length > 0
        );
    }

    private _newSite(): Site {
        const site = new Site(this._graph, new TrackPaths(this._graph));
        site.ground = this._ground;
        return site;
    }

    /** Take in the changes since the last update. */
    private _follow(): void {
        const changed = this._changed;
        if (changed?.size === 0) return;
        this._changed = new Set();
        let touched: Set<number>;
        if (changed === null || changed.size > MANY) {
            this._site = this._newSite();
            touched = new Set(this._graph.trackCurveManager.livingEntities);
            // And those that are gone, however far their building had come.
            for (const known of [
                this._decks.keys(),
                this._jobs.keys(),
                this._bridges.keys(),
                this._unplanned,
            ]) {
                for (const n of known) touched.add(n);
            }
        } else {
            touched = this._site.forget(changed);
        }

        const stale = new Set(touched);
        for (const n of touched) {
            this._startAgain(n);
            const bridge = this._bridges.get(n);
            if (bridge === undefined) continue;
            for (const segment of bridge.segments) {
                this._bridges.delete(segment);
                stale.add(segment);
            }
            this._retire(bridge);
        }
        // Its plans are out of date too, and what it shows stays until later.
        if (this._bridge !== null) {
            for (const n of this._bridge.segments) stale.add(n);
            this._retire(this._bridge);
            this._bridge = null;
        }
        for (const n of stale) {
            if (this._stands(n)) this._unplanned.add(n);
            else this._unplanned.delete(n);
        }
        this._planning = this._plan();
    }

    /** Take a bridge's piers away, once there are others if they show. */
    private _retire({ piers, waits }: Bridge): void {
        if (waits) this._remove(piers);
        else this._outgoing.push(...piers);
    }

    /** Whether segment `n` is there, and may be raised. */
    private _stands(n: number): boolean {
        return this._site.box(n) !== undefined && !this._site.lies(n);
    }

    /** Build segment `n` from scratch, or drop it if there is nothing to it. */
    private _startAgain(n: number): void {
        this._remove(this._jobs.get(n)?.built ?? []);
        this._jobs.delete(n);
        if (this._stands(n)) {
            this._jobs.set(n, { left: null, built: [], openings: [] });
        } else {
            this._remove(this._decks.get(n) ?? []);
            this._decks.delete(n);
            this._setOpen(n, []);
            if (this._site.box(n) !== undefined)
                this._onBuilt(n, this._site.runs(n));
        }
    }

    /** Build one more stretch of segment `n`. Whether that was its last. */
    private _buildSome(n: number): boolean {
        const job = this._jobs.get(n)!;
        job.left ??= stretchesOf(this._site, n);
        const stretch = job.left.pop();
        if (stretch !== undefined) {
            const { fine, plain, opening } = buildStretch(this._site, stretch);
            if (opening !== undefined) job.openings.push(opening);
            const drawn = this._add(this._batchFor(stretch), fine, plain);
            if (drawn !== null) {
                job.built.push(drawn);
                // Nothing to wait for where nothing was before.
                if (!this._decks.has(n)) this._show(drawn);
            }
        }
        if (job.left.length > 0) return false;
        this._jobs.delete(n);
        this._remove(this._decks.get(n) ?? []);
        if (job.built.length > 0) this._decks.set(n, job.built);
        else this._decks.delete(n);
        this._showAll(job.built);
        this._setOpen(n, job.openings);
        this._onBuilt(n, this._site.runs(n));
        return true;
    }

    private _batchFor({ kind }: Stretch): SegmentBatch {
        if (kind === 'viaduct') return this.girders;
        return kind === 'embankment' ? this.banks : this.tunnels;
    }

    private _setOpen(n: number, openings: GroundOpening[]): void {
        const before = this._open.get(n) ?? [];
        if (same(before, openings)) return;
        if (openings.length > 0) this._open.set(n, openings);
        else this._open.delete(n);
        this._opened = true;
    }

    /** Publish the openings: not one by one, as others follow each change. */
    private _publish(): void {
        this._opened = false;
        this.openings = [...this._open.values()].flat();
    }

    private _planSome(): void {
        if (this._planning?.next().done) this._planning = null;
    }

    /** Plan the piers of what is unplanned, one bridge after the other. */
    private *_plan(): Generator<void> {
        const site = this._site;
        const onViaduct = (n: number) =>
            site.runs(n).some(({ kind }) => kind === 'viaduct');
        const order = this._nearestLast(this._unplanned);
        for (;;) {
            const first = order.pop();
            if (first === undefined) break;
            if (!this._unplanned.has(first)) continue;
            yield;
            this._unplanned.delete(first);
            if (!onViaduct(first)) continue;
            const waits = this._outgoing.length > 0;
            const bridge: Bridge = { segments: [first], piers: [], waits };
            this._bridge = bridge;
            for (const n of bridge.segments) {
                for (const other of site.around(n)) {
                    if (!this._unplanned.has(other)) continue;
                    yield;
                    if (!onViaduct(other)) continue;
                    this._unplanned.delete(other);
                    bridge.segments.push(other);
                }
            }
            for (const pier of planningPiers(site, bridge.segments)) {
                if (pier !== null) {
                    const [fine, plain] = [false, true].map(plain => {
                        const mesh = new StructureMesh();
                        addPier(mesh, pier, plain);
                        return mesh;
                    });
                    const drawn = this._add(this.piers, fine!, plain!);
                    if (drawn !== null) {
                        bridge.piers.push(drawn);
                        if (!waits) this._show(drawn);
                    }
                }
                yield;
            }
            for (const n of bridge.segments) this._bridges.set(n, bridge);
            this._bridge = null;
        }
        this._remove(this._outgoing);
        this._outgoing = [];
        for (const bridge of new Set(this._bridges.values())) {
            bridge.waits = false;
            this._showAll(bridge.piers);
        }
    }

    private _add(
        batch: SegmentBatch,
        fine: StructureMesh,
        plain: StructureMesh
    ): Drawn | null {
        if (fine.empty || plain.empty) return null;
        const box = new Box3();
        const [near, far] = [fine, plain].map(mesh => {
            const geometry = mesh.geometry();
            geometry.computeBoundingBox();
            box.union(geometry.boundingBox!);
            const handle = batch.add(geometry);
            batch.setVisible(handle, false);
            geometry.dispose();
            return handle;
        });
        return { batch, box, fine: near!, plain: far!, shows: null };
    }

    private _showAll(all: readonly Drawn[]): void {
        for (const drawn of all) this._show(drawn);
    }

    /** Show `drawn` as its distance from the camera asks for. */
    private _show(drawn: Drawn): void {
        const { batch, box, fine, plain, shows } = drawn;
        const far = box.distanceToPoint(this._camera) > this._plainFrom;
        const next = far ? 'plain' : 'fine';
        if (next === shows) return;
        drawn.shows = next;
        batch.setVisible(fine, !far);
        batch.setVisible(plain, far);
    }

    /** Hide `all` for good. three takes long to remove many at once. */
    private _remove(all: readonly Drawn[]): void {
        for (const drawn of all) {
            const { batch, shows } = drawn;
            if (shows !== null) batch.setVisible(drawn[shows], false);
            this._hidden.push(drawn);
        }
    }

    private _dropSome(): void {
        const drawn = this._hidden.pop();
        if (drawn === undefined) return;
        drawn.batch.remove(drawn.fine);
        drawn.batch.remove(drawn.plain);
    }

    private _nearestLast(segments: Iterable<number>): number[] {
        const { x, y } = this._camera;
        return [...segments]
            .map((n): [number, number] => {
                const { min, max } = this._site.box(n)!;
                const dx = Math.max(min.x - x, 0, x - max.x);
                const dy = Math.max(min.y - y, 0, y - max.y);
                return [n, dx * dx + dy * dy];
            })
            .sort((a, b) => b[1] - a[1])
            .map(([n]) => n);
    }
}

function same(a: readonly GroundOpening[], b: readonly GroundOpening[]) {
    return (
        a.length === b.length &&
        a.every((opening, i) => {
            const other = b[i]!;
            return (
                opening.length === other.length &&
                opening.every((value, k) => value === other[k])
            );
        })
    );
}
