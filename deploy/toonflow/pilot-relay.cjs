// Bridge host Nginx's Unix socket to the studio's private loopback listener.
const { createServer, createConnection } = require('node:net');
const { unlinkSync } = require('node:fs');

const socketPath = '/run/toonflow/studio.sock';

// With a setgid gateway directory, the socket inherits nginx's group.
// Only its owner and group can connect.
process.umask(0o117);
try {
    unlinkSync(socketPath);
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}

const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = createConnection({
        host: '127.0.0.1',
        port: 3000,
        allowHalfOpen: true,
    });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
});

server.listen(socketPath);
