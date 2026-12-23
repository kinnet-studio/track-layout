/**
 * Opens in TypeScript the saves written by the core's `write_saves` test, and
 * checks that saving each again gives it back.
 */
import { readdirSync } from 'node:fs';

import { TrackGraph } from '../../src/tracks/track.js';
import { validateSerializedTrackData } from '../../src/tracks/types.js';

const folder = new URL('../core/tests/records/from-rust/', import.meta.url);
const names = readdirSync(folder).filter(name => name.endsWith('.json'));
if (names.length === 0) {
    throw new Error('No saves: run the write_saves test first');
}

// Loading logs about draw order, which these checks don't use.
const { log, warn, info } = console;
console.log = console.warn = console.info = () => {};

for (const name of names) {
    const saved = await Bun.file(new URL(name, folder)).json();
    const checked = validateSerializedTrackData(saved);
    if (!checked.valid) {
        throw new Error(`${name}: ${checked.error}`);
    }
    const graph = new TrackGraph();
    await graph.loadFromSerializedData(saved, {
        yieldToFrame: async () => {},
    });
    const again = JSON.parse(JSON.stringify(graph.serialize()));
    if (!Bun.deepEquals(again, saved, true)) {
        throw new Error(`${name}: TypeScript saves it differently`);
    }
}
Object.assign(console, { log, warn, info });
console.log('Checked', names.length, 'saves from Rust');
