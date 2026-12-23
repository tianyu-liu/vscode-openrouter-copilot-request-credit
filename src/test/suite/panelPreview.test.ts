import * as assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

suite('panel preview', () => {
    test('a partial build withholds the timestamp and reloads on the first complete poll', () => checkRecovery());
    test('truncated JavaScript serves a waiting page that reloads after repair', () => checkRecovery(true));

    async function checkRecovery(truncated = false) {
        const root = resolve(__dirname, '../../..');
        const fixture = await mkdtemp(join(tmpdir(), 'panel-preview-'));
        try {
            const out = join(fixture, 'out');
            const restoreOutput = (file: string) => copyFile(join(root, 'out', file), join(out, file));
            const script = join(fixture, 'scripts', 'panel-preview.mjs');
            await mkdir(out);
            await mkdir(join(fixture, 'scripts'));
            await copyFile(join(root, 'scripts', 'panel-preview.mjs'), script);
            for (const file of await readdir(join(root, 'out'))) {
                if (file.endsWith('.js') && file !== 'panel.js') await restoreOutput(file);
            }
            const { handlePreviewRequest } = await import(pathToFileURL(script).href);
            const request = (url: string) => {
                let status = 0, type = '', body = '';
                handlePreviewRequest({ url }, {
                    writeHead(code: number, headers: Record<string, string>) {
                        status = code;
                        type = headers['content-type'];
                    },
                    end(value: string) { body = value; },
                });
                return { status, type, body };
            };
            assert.strictEqual(request('/__mtime').status, 503);
            assert.strictEqual(request('/').status, 503);
            assert.strictEqual(request('/model-info').status, 503);
            if (truncated) {
                await writeFile(join(out, 'panel.js'), 'function renderPanelHtml(');
                await writeFile(join(out, 'modelInfo.js'), 'function buildModelInfo(');
                const modelWaiting = request('/model-info');
                assert.strictEqual(modelWaiting.status, 503);
                assert.match(modelWaiting.body, /location.reload/);
            }
            const waiting = request('/panel');
            assert.strictEqual(waiting.status, 503);
            assert.match(waiting.type, /^text\/html/);
            let poll!: () => void;
            let reloads = 0;
            runInNewContext(waiting.body.match(/<script>([\s\S]*?)<\/script>/)![1], {
                setInterval: (fn: () => void) => { poll = fn; },
                fetch: async (url: string) => {
                    const response = request(url);
                    return { ok: response.status === 200, text: async () => response.body };
                },
                location: { reload: () => reloads++ },
            });
            if (truncated) {
                await restoreOutput('modelInfo.js');
            } else {
                poll();
                await new Promise(resolve => setImmediate(resolve));
                assert.strictEqual(reloads, 0);
            }
            await restoreOutput('panel.js');
            assert.strictEqual(request('/__mtime').status, 200);
            poll();
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(reloads, 1);
            assert.strictEqual(request('/panel').status, 200);
            assert.strictEqual(request('/model-info').status, 200);
            for (const file of ['logic.js', 'modelInfo.js']) {
                await rm(join(out, file));
                assert.strictEqual(request('/__mtime').status, 503);
                await restoreOutput(file);
            }
        } finally {
            await rm(fixture, { recursive: true, force: true });
        }
    }
});
