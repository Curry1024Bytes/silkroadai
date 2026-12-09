// Trusted host-mounted relay. The workspace never mounts its gateway directory.
/* eslint-disable @typescript-eslint/no-require-imports -- Executed as CommonJS by Bun. */
const { createServer, createConnection } = require('node:net');
const { unlinkSync, chmodSync } = require('node:fs');

const directory = '/run/toonflow';
let activeOperations = 0;
let lastActivityAt = new Date().toISOString();
let draining = false;

process.umask(0o117);

function clearSocket(path) {
    try {
        unlinkSync(path);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}

function bridge(target) {
    return createServer({ allowHalfOpen: true }, (client) => {
        if (draining) {
            client.destroy();
            return;
        }
        activeOperations += 1;
        lastActivityAt = new Date().toISOString();
        const upstream = createConnection({ ...target, allowHalfOpen: true });
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
        client.on('close', () => {
            activeOperations -= 1;
            lastActivityAt = new Date().toISOString();
            upstream.destroy();
        });
        upstream.on('close', () => client.destroy());
        client.pipe(upstream).pipe(client);
    });
}

const studioSocket = `${directory}/studio.sock`;
const controlSocket = `${directory}/control.sock`;
clearSocket(studioSocket);
clearSocket(controlSocket);
bridge({ host: '127.0.0.1', port: 3000 }).listen(studioSocket);
bridge({ path: `${directory}/model-api.sock` }).listen(39101, '127.0.0.1');

// A host-side health check and drain command never pass through the public gateway.
createServer((client) => {
    client.setTimeout(1000, () => client.destroy());
    let input = '';
    client.on('data', (buffer) => {
        input += buffer.toString('utf8');
        if (input.length > 32) return client.destroy();
        if (!input.endsWith('\n')) return;
        const action = input.trim();
        if (action === 'drain' && activeOperations === 0) draining = true;
        if (action === 'resume') draining = false;
        if (!['inspect', 'drain', 'resume'].includes(action)) return client.destroy();
        client.end(JSON.stringify({ activeOperations, lastActivityAt, draining }) + '\n');
    });
}).listen(controlSocket, () => chmodSync(controlSocket, 0o600));
