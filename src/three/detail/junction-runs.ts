import type { TrackGraph } from '../../tracks/track.js';
import type { Span } from './chain.js';
import { Track } from './junction-track.js';
import type { Junction, Junctions } from './junctions.js';

/**
 * The tracks of a junction. Segments that follow each other over a joint where
 * nothing else meets them are one track, so splitting a segment changes
 * nothing.
 */
export function tracksOf(
    junction: Junction,
    junctions: Junctions,
    graph: TrackGraph
): Track[] {
    const { windows } = junction;
    const taken = new Set<Span>();
    const tracks: Track[] = [];
    for (const [n, spans] of windows) {
        const { gauge } = graph.trackCurveManager.getTrackSegmentWithJoints(n)!;
        const chain = junctions.chain(n);
        for (const window of spans) {
            if (taken.has(window)) continue;
            taken.add(window);
            const span = { ...window };
            const segments = new Set([n]);
            for (const way of [1, -1] as const) {
                for (;;) {
                    const end = way > 0 ? span.to : span.from;
                    const next = chain.follows(end, way);
                    if (next === null) break;
                    const { segment, start, path, reversed } = next;
                    // The window that carries on from there, if there is one.
                    const near = way > 0 === reversed ? path.length : 0;
                    const on = windows
                        .get(segment)
                        ?.find(
                            w =>
                                !taken.has(w) &&
                                near > w.from - 1e-6 &&
                                near < w.to + 1e-6
                        );
                    if (on === undefined) break;
                    // A loop has to be cut where it crosses itself.
                    if (crosses(junction, segment, segments)) break;
                    taken.add(on);
                    segments.add(segment);
                    const far = near === 0 ? on.to : on.from;
                    const to = start + (reversed ? path.length - far : far);
                    if (way > 0) span.to = to;
                    else span.from = to;
                }
            }
            tracks.push(new Track(n, chain, span, gauge / 2));
        }
    }
    return tracks;
}

function crosses(
    { crossings }: Junction,
    n: number,
    segments: ReadonlySet<number>
): boolean {
    return crossings.some(
        ({ a, b }) =>
            (a === n && segments.has(b)) || (b === n && segments.has(a))
    );
}
