import type { TrackGraph } from '../../tracks/track.js';
import { branchesAt } from '../detail/turnout.js';
import { ABUTMENT } from './dims.js';
import type { FootingRun } from './footing.js';
import type { Site } from './site.js';
import {
    type BankStation,
    type DeckStation,
    PLAIN_STRAY,
    bankStations,
    deckStations,
    thinned,
} from './stations.js';
import {
    type Ends,
    StructureMesh,
    addAbutment,
    addBank,
    addDeck,
} from './structure-mesh.js';

/** The most of a segment that is built at once (m). */
const LONGEST = 40;

/** A part of a segment's viaduct or embankment, built in one go. */
export type Stretch = {
    kind: 'viaduct' | 'embankment';
    segment: number;
    from: number;
    to: number;
    /** The ends where the structure stops. */
    ends: Ends;
    /** Those of a viaduct that run onto an embankment or the ground. */
    abutments: Ends;
};

/** The meshes of a stretch, close by and from afar. */
export type StretchMeshes = { fine: StructureMesh; plain: StructureMesh };

/** What segment `n` needs built under it. */
export function stretchesOf(site: Site, n: number): Stretch[] {
    const runs = site.runs(n);
    const { t0Joint, t1Joint } =
        site.graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
    const stretches: Stretch[] = [];
    runs.forEach((run, i) => {
        const { kind } = run;
        if (kind !== 'viaduct' && kind !== 'embankment') return;
        const first = i === 0;
        const last = i === runs.length - 1;
        const stops: Ends = {
            start: !first || !carriesOn(site, n, t0Joint),
            end: !last || !carriesOn(site, n, t1Joint),
        };
        const count = Math.max(1, Math.ceil(lengthOf(run) / LONGEST - 1e-6));
        for (let k = 0; k < count; k++) {
            const start = k === 0;
            const end = k === count - 1;
            const bridge = kind === 'viaduct';
            stretches.push({
                kind,
                segment: n,
                from: run.from + (lengthOf(run) * k) / count,
                to: end ? run.to : run.from + (lengthOf(run) * (k + 1)) / count,
                ends: { start: start && stops.start, end: end && stops.end },
                abutments: {
                    start: bridge && start && !first,
                    end: bridge && end && !last,
                },
            });
        }
    });
    return stretches;
}

const lengthOf = ({ from, to }: FootingRun) => to - from;

/** Whether track as deep as segment `n` carries on past `joint`. */
function carriesOn(site: Site, n: number, joint: number): boolean {
    const beyond = farSide(site.graph, joint, n);
    return beyond.some(other => site.trackDepth(other) === site.trackDepth(n));
}

/** The segments that leave `joint` on the other side from segment `n`. */
export function farSide(graph: TrackGraph, joint: number, n: number): number[] {
    const near = branchesAt(graph, joint, 'tangent');
    const far = branchesAt(graph, joint, 'reverseTangent');
    const other = near.some(({ segment }) => segment === n) ? far : near;
    return other.map(({ segment }) => segment);
}

/** Build `stretch`, near and far. */
export function buildStretch(site: Site, stretch: Stretch): StretchMeshes {
    const { kind, segment, from, to, ends, abutments } = stretch;
    const fine = new StructureMesh();
    const plain = new StructureMesh();
    if (kind === 'embankment') {
        const stations = bankStations(site, segment, from, to);
        addBank(fine, site, thinned<BankStation>(stations), ends);
        const few = thinned<BankStation>(stations, PLAIN_STRAY);
        addBank(plain, site, few, ends);
        return { fine, plain };
    }
    const stations = deckStations(site, segment, from, to);
    addDeck(fine, thinned<DeckStation>(stations), ends);
    addDeck(plain, thinned<DeckStation>(stations, PLAIN_STRAY), ends, true);
    // Not out at the other end of a bridge that is hardly there.
    const long = Math.min(ABUTMENT.length, to - from);
    for (const mesh of [fine, plain]) {
        if (abutments.start) addAbutment(mesh, site, stations[0]!, long);
        if (abutments.end)
            addAbutment(mesh, site, stations[stations.length - 1]!, -long);
    }
    return { fine, plain };
}
