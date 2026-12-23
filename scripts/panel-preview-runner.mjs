// Start the compiler watcher and preview server as one managed process.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { watchFile, unwatchFile } from 'node:fs';

const require = createRequire(import.meta.url);
const previewScript = fileURLToPath(new URL('./panel-preview.mjs', import.meta.url));
const children = new Set();
let stopping = false;
function stop(code) {
    if (stopping) return;
    stopping = true;
    unwatchFile(previewScript);
    for (const child of children) if (child.exitCode === null && !child.killed) child.kill();
    process.exitCode = code;
}
function start(args) {
    const child = spawn(process.execPath, args, { stdio: 'inherit' });
    children.add(child);
    child.on('error', error => { console.error(error.message); stop(1); });
    child.on('exit', code => {
        children.delete(child);
        if (!stopping && !child.previewRestart) stop(code || 1);
    });
    return child;
}
start([require.resolve('typescript/bin/tsc'), '--watch', '-p', '.']);
let server = start([previewScript, ...process.argv.slice(2)]);
let restarting = false;
watchFile(previewScript, { interval: 500 }, (current, previous) => {
    if (stopping || restarting || current.mtimeMs === previous.mtimeMs || !current.mtimeMs) return;
    restarting = true;
    const old = server;
    old.previewRestart = true;
    old.once('exit', () => {
        restarting = false;
        if (!stopping) server = start([previewScript, ...process.argv.slice(2)]);
    });
    old.kill();
});
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
