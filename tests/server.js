import { rejects } from 'node:assert';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { uWSServer } from '../lib/server.js';

const noop = () => {};
const log = { info: noop, warn: noop, error: noop };
const encoder = new TextEncoder();

describe('server', () => {

    let server, base;
    let streamCancelled = false;

    before(async () => {
        server = new uWSServer({
            port: 0,
            log,
            signals: false,
            handleUncaught: false,
            timeout: 100,
            fetch: async req => {
                let { pathname } = new URL(req.url);
                switch (pathname) {
                    case '/echo':
                        return new Response(await req.text());
                    // Waits before reading the body, data arrives while paused
                    case '/delay':
                        await delay(150);
                        return new Response(await req.text());
                    case '/json':
                        return Response.json(await req.json());
                    // Responds without reading the body
                    case '/ignore':
                        return new Response('ignored');
                    case '/stream':
                        return new Response(new ReadableStream({
                            async start (ctrl) {
                                for (let i = 0; i < 3; i++) {
                                    ctrl.enqueue(encoder.encode(`chunk${i}`));
                                    await delay(10);
                                }
                                ctrl.close();
                            }
                        }));
                    // Stream fails after the first chunk
                    case '/stream-error':
                        return new Response(new ReadableStream({
                            async pull (ctrl) {
                                ctrl.enqueue(encoder.encode('first'));
                                await delay(10);
                                ctrl.error(new Error('source failed'));
                            }
                        }));
                    // Slow infinite stream for client abort
                    case '/stream-slow':
                        return new Response(new ReadableStream({
                            async pull (ctrl) {
                                await delay(30);
                                ctrl.enqueue(encoder.encode('tick'));
                            },
                            cancel () {
                                streamCancelled = true;
                            }
                        }));
                    // Note: Multi-byte typed array (0x6261 is 'ab' little-endian)
                    case '/u16':
                        return new Response(new Uint16Array([0x6261, 0x6463]));
                    default:
                        return new Response(`${req.method} ${pathname}`);
                }
            }
        });
        await new Promise(res => server.listen(res));
        base = `http://localhost:${server.port}`;
    });

    after(async () => {
        await server.close();
    });

    it('should handle GET requests', async () => {
        let res = await fetch(`${base}/test`);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), 'GET /test');
    });

    it('should not lose body data received before the body is read', async () => {
        let res = await fetch(`${base}/delay`, { method: 'POST', body: 'hello world' });
        assert.equal(await res.text(), 'hello world');
    });

    it('should stream large bodies intact', async () => {
        let body = 'x'.repeat(4 * 1024 * 1024) + 'END';
        let res = await fetch(`${base}/echo`, { method: 'POST', body });
        assert.equal(await res.text(), body);
    });

    it('should handle empty bodies', async () => {
        let res = await fetch(`${base}/echo`, { method: 'POST' });
        assert.equal(await res.text(), '');
    });

    it('should parse json bodies', async () => {
        let res = await fetch(`${base}/json`, {
            method: 'POST',
            body: JSON.stringify({ a: 1 }),
            headers: { 'content-type': 'application/json' }
        });
        assert.deepEqual(await res.json(), { a: 1 });
    });

    it('should respond without reading the body', async () => {
        let res = await fetch(`${base}/ignore`, { method: 'POST', body: 'small' });
        assert.equal(await res.text(), 'ignored');
        // Small remainder is drained, connection stays reusable
        assert.notEqual(res.headers.get('connection'), 'close');
        let res2 = await fetch(`${base}/echo`, { method: 'POST', body: 'reused' });
        assert.equal(await res2.text(), 'reused');
    });

    it('should close the connection when a large body is unread', async () => {
        let res = await fetch(`${base}/ignore`, { method: 'POST', body: 'x'.repeat(1024 * 1024) });
        assert.equal(await res.text(), 'ignored');
        assert.equal(res.headers.get('connection'), 'close');
        // Client reconnects instead of reusing the poisoned connection
        let res2 = await fetch(`${base}/echo`, { method: 'POST', body: 'still alive' });
        assert.equal(await res2.text(), 'still alive');
    });

    it('should stream response bodies', async () => {
        let res = await fetch(`${base}/stream`);
        assert.equal(await res.text(), 'chunk0chunk1chunk2');
    });

    it('should terminate the connection when a response stream fails', async () => {
        await rejects(fetch(`${base}/stream-error`).then(res => res.text()));
        let res = await fetch(`${base}/echo`, { method: 'POST', body: 'still alive' });
        assert.equal(await res.text(), 'still alive');
    });

    it('should cancel the response stream when the client aborts', async () => {
        streamCancelled = false;
        let ac = new AbortController();
        let p = fetch(`${base}/stream-slow`, { signal: ac.signal });
        await delay(100);
        ac.abort();
        await p.catch(noop);
        await delay(200);
        assert.isTrue(streamCancelled);
    });

    it('should send multi-byte typed array bodies as bytes', async () => {
        let res = await fetch(`${base}/u16`);
        assert.equal(await res.text(), 'abcd');
    });

    it('should retry partial writes from the correct offset', async () => {
        // Mock socket accepts 10 bytes per tryEnd call, onWritable reports
        // absolute offsets like uWS
        let socket = {
            aborted: false,
            done: false,
            offset: 0,
            written: [],
            writableCb: null,
            cork (fn) { fn(); },
            writeStatus: noop,
            writeHeader: noop,
            tryEnd (chunk, total) {
                let n = Math.min(chunk.byteLength, 10);
                this.written.push(Buffer.from(chunk.subarray(0, n)));
                this.offset += n;
                let ok = n === chunk.byteLength;
                let done = this.offset >= total;
                if (!ok && !done) {
                    setImmediate(() => this.writableCb(this.offset));
                }
                return [ok, done];
            },
            onWritable (cb) { this.writableCb = cb; }
        };
        let body = 'abcdefghijklmnopqrstuvwxyz0123456789';
        await server.respond({ body, headers: new Headers(), status: 200, statusText: '' }, socket);
        await delay(50);
        assert.equal(Buffer.concat(socket.written).toString(), body);
        assert.isTrue(socket.done);
    });

    it('should survive a client abort mid upload', async () => {
        let ac = new AbortController();
        let stream = new ReadableStream({
            async start (ctrl) {
                ctrl.enqueue(new TextEncoder().encode('part1'));
                await delay(50);
                ac.abort();
            }
        });
        await rejects(fetch(`${base}/delay`, {
            method: 'POST',
            body: stream,
            duplex: 'half',
            signal: ac.signal
        }), /abort/i);
        await delay(100);
        let res = await fetch(`${base}/echo`, { method: 'POST', body: 'still alive' });
        assert.equal(await res.text(), 'still alive');
    });

});

describe('listen', () => {

    function create (opts) {
        return new uWSServer({
            log,
            signals: false,
            handleUncaught: false,
            timeout: 100,
            fetch: () => new Response('ok'),
            ...opts
        });
    }

    it('should fail to listen on a port that is in use by default', async () => {
        let a = create({ port: 0 });
        await new Promise(res => a.listen(res));
        let b = create({ port: a.port });
        await rejects(b.listen(), /failed to listen on/);
        await a.close();
    });

    it('should share a port when reusePort is enabled', async () => {
        let a = create({ port: 0, reusePort: true });
        await new Promise(res => a.listen(res));
        // Note: Port 0 skips SO_REUSEPORT, so rebind the allocated port
        let port = a.port;
        await a.close();
        a = create({ port, reusePort: true });
        let b = create({ port, reusePort: true });
        await new Promise(res => a.listen(res));
        await new Promise(res => b.listen(res));
        assert.equal(b.port, port);
        await Promise.all([a.close(), b.close()]);
    });

});

describe('close', () => {

    function create (opts) {
        return new uWSServer({
            port: 0,
            log,
            signals: false,
            handleUncaught: false,
            timeout: 100,
            fetch: () => new Response('ok'),
            ...opts
        });
    }

    // Opens a raw keep-alive connection and completes one request
    function keepAlive (port) {
        return new Promise((resolve, reject) => {
            let socket = connect(port, 'localhost');
            socket.on('error', reject);
            socket.once('data', () => resolve(socket));
            socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
        });
    }

    it('should close idle connections before shutdown handlers', async () => {
        let closedBeforeHandler = false;
        let server = create({
            // Note: Waits for the client to see the close, times out if the
            // server only closes idle connections after handlers
            shutdown: async () => {
                closedBeforeHandler = await Promise.race([
                    closed.then(() => true),
                    delay(200, false)
                ]);
            }
        });
        await new Promise(res => server.listen(res));
        let socket = await keepAlive(server.port);
        let closed = new Promise(res => socket.once('close', res));
        await server.close();
        assert.equal(closedBeforeHandler, true);
    });

    it('should send connection close on responses during shutdown', async () => {
        let started = Promise.withResolvers();
        let server = create({
            fetch: async () => {
                started.resolve();
                await delay(50);
                return new Response('ok');
            }
        });
        await new Promise(res => server.listen(res));
        let first = fetch(`http://localhost:${server.port}/`);
        await started.promise;
        let closing = server.close();
        let res = await first;
        assert.equal(res.headers.get('connection'), 'close');
        await closing;
    });

});

describe('signals', () => {

    let exit = process.exit;
    let exited;

    beforeEach(() => {
        exited = undefined;
        process.exit = code => { exited = code; };
    });

    afterEach(() => {
        process.removeAllListeners('SIGINT');
    });

    after(() => {
        process.exit = exit;
    });

    function create (opts) {
        return new uWSServer({
            fetch: () => new Response(),
            log,
            signals: 'SIGINT',
            handleUncaught: false,
            flush: false,
            ...opts
        });
    }

    it('should ignore repeated signals inside the window', async () => {
        let closed = 0;
        let server = create({
            shutdown: () => { closed++; }
        });
        process.emit('SIGINT', 'SIGINT');
        process.emit('SIGINT', 'SIGINT');
        await delay(20);
        assert.equal(closed, 1);
        assert.equal(exited, 0);
    });

    it('should force exit on repeated signals after the window', async () => {
        let server = create({
            exitOnSignal: false,
            shutdown: () => delay(100)
        });
        process.emit('SIGINT', 'SIGINT');
        await delay(10);
        server.signaled -= 2000;
        process.emit('SIGINT', 'SIGINT');
        assert.equal(exited, 130);
    });

    it('should share a single close across callers', async () => {
        let closed = 0;
        let server = create({
            signals: false,
            shutdown: () => { closed++; }
        });
        await Promise.all([server.close(), server.close()]);
        await server.close();
        assert.equal(closed, 1);
    });

});

describe('exit', () => {

    let exit = process.exit;
    let exited;

    beforeEach(() => {
        exited = undefined;
        process.exit = code => { exited = code; };
    });

    after(() => {
        process.exit = exit;
    });

    function create (opts) {
        return new uWSServer({
            fetch: () => new Response(),
            log,
            signals: false,
            handleUncaught: false,
            ...opts
        });
    }

    it('should wait for the logger to flush before exiting', async () => {
        let flushed = false;
        let server = create({
            log: {
                ...log,
                flush (cb) {
                    setTimeout(() => {
                        flushed = true;
                        cb();
                    }, 50);
                }
            }
        });
        let promise = server.exit(2);
        await delay(10);
        assert.equal(exited, undefined);
        await promise;
        assert.equal(flushed, true);
        assert.equal(exited, 2);
    });

    it('should exit after flushTimeout when flush never completes', async () => {
        let warned = false;
        let server = create({
            flushTimeout: 20,
            log: {
                ...log,
                warn: () => { warned = true; },
                flush: noop
            }
        });
        await server.exit();
        assert.equal(warned, true);
        assert.equal(exited, 0);
    });

    it('should exit when flush fails', async () => {
        let errored = false;
        let server = create({
            log: {
                ...log,
                error: () => { errored = true; },
                flush: cb => cb(new Error('destination failed'))
            }
        });
        await server.exit(1);
        assert.equal(errored, true);
        assert.equal(exited, 1);
    });

    it('should support custom flush functions', async () => {
        let called = false;
        let server = create({
            flush: async () => { called = true; }
        });
        await server.exit();
        assert.equal(called, true);
        assert.equal(exited, 0);
    });

    it('should skip flush when disabled', async () => {
        let called = false;
        let server = create({
            flush: false,
            log: { ...log, flush: () => { called = true; } }
        });
        await server.exit();
        assert.equal(called, false);
        assert.equal(exited, 0);
    });

});
