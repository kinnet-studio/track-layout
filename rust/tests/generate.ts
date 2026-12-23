import { recordAll } from './record.js';
import { makeFixtures } from './suite.js';

const fixtures = makeFixtures();
await Bun.write(
    new URL('../godot-demo/fixtures.json', import.meta.url),
    JSON.stringify(fixtures)
);
console.log('Generated', fixtures.length, 'reference cases');
await recordAll();
