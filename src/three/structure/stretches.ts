import { ABUTMENT } from './dims.js';
import type { Footing, FootingRun } from './footing.js';
import { type Site, farSide } from './site.js';
import {
    type BankStation,
    type DeckStation,
    PLAIN_STRAY,
    type TrenchStation,
    bankStations,
    deckStations,
    thinned,
    trenchStations,
} from './stations.js';
import {
    type Ends,
    StructureMesh,
    addAbutment,
    addBank,
    addDeck,
} from './structure-mesh.js';
import {
    type Trench,
    type TrenchEnd,
    addTrench,
    openingOf,
} from './trench-mesh.js';

/** The most of a segment that is built at once (m). */
const LONGEST = 40;

/** A part of a segment's viaduct or embankment, built in one go. */
type RaisedStretch = {
    kind: 'viaduct' | 'embankment';
    segment: number;
    from: number;
    to: number;
    /** The ends where the structure stops. */
    ends: Ends;
    /** Those of a viaduct that run onto an embankment or the ground. */
    abutments: Ends;
};

/** A part of a segment's cutting or tunnel. */
type SunkenStretch = {
    kind: Trench['kind'];
    segment: number;
    from: number;
    to: number;
    start: TrenchEnd;
    end: TrenchEnd;
};
export type Stretch = RaisedStretch | SunkenStretch;

/** The meshes of a stretch, close by and from afar. */
export type StretchMeshes = {
    fine: StructureMesh;
    plain: StructureMesh;
    /** Where it leaves no ground: triangles on the board, `x, y` by `x, y`. */
    opening?: readonly number[];
};

/** What segment `n` needs built under it, or round it. */
export function stretchesOf(site: Site, n: number): Stretch[] {
    const runs = site.runs(n);
    const { t0Joint, t1Joint } =
        site.graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
    const stretches: Stretch[] = [];
    runs.forEach((run, i) => {
        const { kind } = run;
        if (kind === 'ground') return;
        const first = i === 0;
        const last = i === runs.length - 1;
        const count = Math.max(1, Math.ceil(lengthOf(run) / LONGEST - 1e-6));
        const parts = Array.from({ length: count }, (_, k) => ({
            segment: n,
            from: run.from + (lengthOf(run) * k) / count,
            to:
                k === count - 1
                    ? run.to
                    : run.from + (lengthOf(run) * (k + 1)) / count,
        }));
        if (kind === 'cutting' || kind === 'tunnel') {
            const before = first
                ? endAt(site, n, kind, t0Joint)
                : endBy(kind, runs[i - 1]!.kind);
            const after = last
                ? endAt(site, n, kind, t1Joint)
                : endBy(kind, runs[i + 1]!.kind);
            parts.forEach((part, k) =>
                stretches.push({
                    kind,
                    ...part,
                    start: k === 0 ? before : ON,
                    end: k === count - 1 ? after : ON,
                })
            );
            return;
        }
        const stops: Ends = {
            start: !first || !carriesOn(site, n, t0Joint),
            end: !last || !carriesOn(site, n, t1Joint),
        };
        parts.forEach((part, k) => {
            const start = k === 0;
            const end = k === count - 1;
            const bridge = kind === 'viaduct';
            stretches.push({
                kind,
                ...part,
                ends: { start: start && stops.start, end: end && stops.end },
                abutments: {
                    start: bridge && start && !first,
                    end: bridge && end && !last,
                },
            });
        });
    });
    return stretches;
}

const lengthOf = ({ from, to }: FootingRun) => to - from;

const ON: TrenchEnd = { kind: 'on' };
/** Where a cutting goes on in a tunnel of the same track. */
const INTO_TUNNEL: TrenchEnd = {
    kind: 'on',
    beyond: { floor: -Infinity, soffit: Infinity },
};

/** How a cutting or tunnel ends where its track goes on to run in `next`. */
function endBy(kind: Trench['kind'], next: Footing): TrenchEnd {
    if (kind === 'cutting') {
        if (next === 'tunnel') return INTO_TUNNEL;
        return next === 'ground' ? { kind: 'step' } : ON;
    }
    return { kind: next === 'cutting' ? 'mouth' : 'cliff' };
}

/** How the cutting or tunnel of segment `n` ends at `joint`. */
function endAt(
    site: Site,
    n: number,
    kind: Trench['kind'],
    joint: number
): TrenchEnd {
    const beyond = farSide(site.graph, joint, n).map(m => {
        const path = site.path(m);
        const { t0Joint } =
            site.graph.trackCurveManager.getTrackSegmentWithJoints(m)!;
        const p = path.at(t0Joint === joint ? 0 : path.length);
        const footing = site.footing(m, p.s);
        return { footing, cavity: site.cavity(m, p, footing) };
    });
    if (beyond.length === 0) return { kind: 'closed' };
    // Of a turnout's branches, the one that is most like it says how.
    const like = (footing: Footing) =>
        beyond.find(other => other.footing === footing);
    const same = like(kind);
    if (same !== undefined) return { kind: 'on', beyond: same.cavity };
    const other =
        like('tunnel') ?? like('cutting') ?? like('ground') ?? beyond[0]!;
    const end = endBy(kind, other.footing);
    return end.kind === 'on' ? { ...end, beyond: other.cavity } : end;
}

/** Whether track as deep as segment `n` carries on past `joint`. */
function carriesOn(site: Site, n: number, joint: number): boolean {
    const beyond = farSide(site.graph, joint, n);
    return beyond.some(other => site.trackDepth(other) === site.trackDepth(n));
}

/** Build `stretch`, near and far. */
export function buildStretch(site: Site, stretch: Stretch): StretchMeshes {
    const { segment, from, to } = stretch;
    const fine = new StructureMesh();
    const plain = new StructureMesh();
    if ('start' in stretch) {
        const { kind, start, end } = stretch;
        const stations = trenchStations(site, segment, kind, from, to);
        const near: Trench = {
            kind,
            segment,
            stations: thinned<TrenchStation>(stations),
            start,
            end,
        };
        addTrench(fine, site, near);
        addTrench(plain, site, {
            ...near,
            stations: thinned<TrenchStation>(stations, PLAIN_STRAY),
        });
        return kind === 'tunnel'
            ? { fine, plain }
            : { fine, plain, opening: openingOf(near) };
    }
    const { ends, abutments } = stretch;
    if (stretch.kind === 'embankment') {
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
