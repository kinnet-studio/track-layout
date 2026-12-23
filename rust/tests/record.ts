import { makeCurves, makePairs, recordStorage } from './record/curves.js';
import { pointers, recordSessions } from './record/graph.js';
import { recordLaying } from './record/laying.js';
import { records, seeded } from './record/shared.js';

/** Records what the TypeScript code does, for the Rust tests to replay. */
export async function recordAll(): Promise<void> {
    const curves = makeCurves(seeded(1));
    const pairs = makePairs(seeded(2));
    await Bun.write(
        new URL('curves.json', records),
        JSON.stringify({ curves, pairs })
    );
    console.log(
        'Recorded',
        curves.length,
        'curves and',
        pairs.length,
        'curve pairs'
    );
    const storage = recordStorage();
    await Bun.write(new URL('storage.json', records), JSON.stringify(storage));
    console.log(
        'Recorded',
        storage.stores.length,
        'storage and',
        storage.indexes.length,
        'index scripts'
    );
    const { sessions, saves } = await recordSessions();
    await Bun.write(
        new URL('graph-sessions.json', records),
        JSON.stringify(sessions)
    );
    await Bun.write(new URL('round-trip.json', records), JSON.stringify(saves));
    console.log(
        'Recorded',
        sessions.length,
        'graph sessions with',
        sessions.reduce((n, s) => n + s.steps.length, 0),
        'steps;',
        pointers.recorded,
        'pointers, leaving out',
        pointers.tooClose,
        'too close to call,',
        pointers.disagreed,
        'where TypeScript is further off,',
        pointers.tooSlack,
        'too near a cusp and',
        pointers.otherHeight,
        'with another height (D10)'
    );
    const laying = recordLaying();
    await Bun.write(
        new URL('laying-sessions.json', records),
        JSON.stringify(laying.sessions)
    );
    console.log(
        'Recorded',
        laying.sessions.length,
        'laying sessions with',
        laying.sessions.reduce((n, s) => n + s.steps.length, 0),
        'steps and',
        laying.commits,
        'commits, of which',
        laying.laid,
        'laid;',
        laying.cancelled,
        'cancelled that only the core would refuse'
    );
}
