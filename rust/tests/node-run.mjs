import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { benchmark, verify } from '../browser-dist/suite.mjs';

const native = createRequire(import.meta.url)(
    '../wasm/pkg/track_layout_wasm.js'
);
const fixtures = JSON.parse(
    readFileSync(new URL('../godot-demo/fixtures.json', import.meta.url))
);
const result = {
    runtime: 'Node.js ' + process.version,
    ...verify(native, fixtures),
    benchmark: benchmark(native),
};
console.log('TRACK_RESULT', JSON.stringify(result));
writeFileSync(
    new URL('../bench-results/node.json', import.meta.url),
    JSON.stringify(result, null, 2)
);
