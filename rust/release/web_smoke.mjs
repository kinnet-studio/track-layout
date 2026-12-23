// Runs the exported demo's smoke.gd in Chromium and Firefox: node web_smoke.mjs <export folder>
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, resolve, sep } from 'node:path';

const { chromium, firefox } = createRequire(import.meta.url)(
    '../bench-tools/node_modules/playwright'
);
const root = resolve(process.argv[2]);
const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.wasm': 'application/wasm',
};
const server = createServer(async (req, res) => {
    const path = join(root, new URL(req.url, 'http://localhost').pathname);
    try {
        if (!path.startsWith(root + sep)) throw Error('outside the export');
        let body = await readFile(path);
        if (path.endsWith('index.html')) {
            const page = body.toString();
            body = page.replace(
                '"args":[]',
                '"args":["--script","res://smoke.gd"]'
            );
            if (body === page) throw Error('no arguments to replace');
        }
        res.setHeader(
            'Content-Type',
            mime[extname(path)] ?? 'application/octet-stream'
        );
        res.end(body);
    } catch {
        res.writeHead(404).end();
    }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));

const run = async (name, engine, options) => {
    const browser = await engine.launch(options);
    try {
        const page = await browser.newPage();
        const log = [];
        const finished = new Promise((done, fail) => {
            page.on('console', message => {
                log.push(message.text());
                if (message.text().includes('TRACK_RESULT')) done();
                if (/ERROR:/.test(message.text())) fail(Error('Godot error'));
            });
            page.on('pageerror', fail);
            setTimeout(() => fail(Error('timed out')), 120000).unref();
        });
        // Failing before the page has loaded is reported below.
        finished.catch(() => {});
        try {
            await page.goto(
                `http://127.0.0.1:${server.address().port}/index.html`
            );
            await finished;
        } catch (error) {
            throw Error(`${name}: ${error.message}\n${log.join('\n')}`);
        }
        console.log(
            name,
            browser.version(),
            log.find(line => line.includes('TRACK_RESULT'))
        );
    } finally {
        await browser.close();
    }
};

try {
    await run('chromium', chromium, {
        args: [
            '--use-gl=angle',
            '--use-angle=swiftshader',
            '--enable-unsafe-swiftshader',
        ],
    });
    // Without a window Firefox has no WebGL on a machine with no graphics card.
    await run('firefox', firefox, {
        headless: false,
        firefoxUserPrefs: { 'webgl.force-enabled': true },
    });
} finally {
    server.close();
}
