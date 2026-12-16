import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium, firefox } = createRequire(import.meta.url)(
    '../bench-tools/node_modules/playwright'
);
const root = fileURLToPath(new URL('../browser-dist/', import.meta.url));
const mime = {
    '.html': 'text/html',
    '.mjs': 'text/javascript',
    '.js': 'text/javascript',
    '.wasm': 'application/wasm',
    '.json': 'application/json',
};
const server = createServer(async (req, res) => {
    try {
        const path = resolve(
            root,
            '.' +
                new URL(req.url, 'http://localhost').pathname.replace(
                    /\/$/,
                    '/index.html'
                )
        );
        if (!path.startsWith(resolve(root) + sep)) {
            res.writeHead(403).end();
            return;
        }
        res.setHeader(
            'Content-Type',
            mime[extname(path)] ?? 'application/octet-stream'
        );
        res.end(await readFile(path));
    } catch {
        res.writeHead(404).end();
    }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
    for (const [name, engine] of [
        ['chromium', chromium],
        ['firefox', firefox],
    ]) {
        const browser = await engine.launch({ headless: true });
        try {
            const page = await browser.newPage();
            await page.goto('http://127.0.0.1:' + server.address().port + '/');
            await page.waitForFunction(
                () => window.trackResult || window.trackError,
                {},
                { timeout: 120000 }
            );
            const result = await page.evaluate(() => ({
                result: window.trackResult,
                error: window.trackError,
            }));
            if (result.error) throw Error(result.error);
            const report = {
                runtime: name + ' ' + browser.version(),
                ...result.result,
            };
            console.log('TRACK_RESULT', JSON.stringify(report));
            await writeFile(
                new URL('../bench-results/' + name + '.json', import.meta.url),
                JSON.stringify(report, null, 2)
            );
        } finally {
            await browser.close();
        }
    }
} finally {
    server.close();
}
