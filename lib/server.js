import {
    defaults,
    each,
    getType,
    ipFamily,
    isFunction,
    isPromise,
    isTypedArray,
    mono,
    noop,
    toArray,
    TYPES
} from 'lo';
import process from 'node:process';
import { Readable } from 'node:stream';
import {
    BODY,
    BODY_TYPES,
    DISCARD_MAX,
    METHODS_UWS as METHODS,
    SIGNAL_WINDOW,
    SIGNALS,
    SYMBOLS
} from './constants.js';
import { Request, uWSRequest } from './request.js';
import { uWSResponse } from './response.js';
import { Sockets } from './sockets.js';
import {
    getScheme,
    ResponseError,
    ServerError,
    strToUint8Array,
    timer,
    uWSImport
} from './util.js';

// Default flush, calls logger flush method if exists
// Note: Resolves immediately for loggers without flush (console)
function flush (log) {
    return new Promise((resolve, reject) => {
        if (isFunction(log?.flush)) {
            let res = log.flush(err => err ? reject(err) : resolve());
            if (isPromise(res)) {
                res.then(resolve, reject);
            }
        } else {
            resolve();
        }
    });
}

const defs = {
    fetch: undefined,
    bind: '::',
    port: undefined,
    reusePort: false,
    defaultHost: undefined,
    ssl: false,
    http3: false,
    createServer,
    appOptions: undefined,
    uws: undefined,
    globals: true,
    discardMax: DISCARD_MAX,
    showError: true,
    showStack: false,
    log: undefined,
    flush,
    flushTimeout: 1000,
    timeout: 10000,
    listen: false,
    signals: ['SIGINT', 'SIGTERM'],
    exitOnSignal: true,
    handleUncaught: true,
    exitOnUncaught: true,
    shutdown: undefined
};

// Accepts a fetch function directly or an app object with a fetch method
// Note: Bound so app objects that rely on 'this' still work
function resolveFetch (fetch) {
    if (!isFunction(fetch) && isFunction(fetch?.fetch)) {
        fetch = fetch.fetch.bind(fetch);
    }
    if (!isFunction(fetch)) {
        throw new ServerError('Fetch required');
    }
    return fetch;
}

// Note: App options are required (uWS throws on undefined)
function createServer (uws, appOptions={}, ssl, http3) {
    if (http3) {
        return uws.H3App(appOptions);
    }
    if (ssl) {
        return uws.SSLApp(appOptions);
    }
    return uws.App(appOptions);
}

export class uWSServer {

    constructor (opts, fn, supp) {

        if (isFunction(opts)) {
            [opts, fn] = [fn, opts];
        }

        // Note: Normalize opts
        opts = this.opts = defaults(opts, supp, defs);

        opts.fetch = resolveFetch(opts.fetch);
        opts.log ||= console;

        if (opts.flush === true) {
            opts.flush = flush;
        }

        this.uws = opts.uws;
        this.app = null;
        this.socket = null;
        this.port = null;
        this.sockets = new Sockets();
        // Note: HTTP/3 is always TLS
        this.scheme = getScheme(opts.ssl || opts.http3);
        this.family = ipFamily(opts.bind);
        this.shutdownHandlers = new Set(toArray(opts.shutdown));
        this.log = opts.log;
        this.exiting = false;
        this.closing = false;
        this.signaled = 0;
        this.handlers = [];
        this.promise = {
            init: undefined,
            listen: undefined,
            close: undefined
        };

        this.registerFetchHandler();

        if (opts.globals) {
            this.installGlobals();
        }
        if (opts.signals) {
            this.handleSignals();
        }
        if (opts.handleUncaught) {
            this.handleUncaught();
        }
        if (opts.listen || fn) {
            this.listen(fn);
        }

    }

    // Register the fetch handler to uWS
    registerFetchHandler () {

        let server = this;
        let { sockets, scheme, log, opts: { fetch, defaultHost, discardMax }} = this;
        let reqOpts = { defaultHost, scheme };

        this.register(METHODS.any, '/*', async (socket, inc) => {
            let req, res;
            socket.onAborted(() => {
                socket.aborted = true;
                socket.onAbort?.();
                if (req) {
                    req.abort();
                }
                sockets.delete(socket);
            });
            sockets.add(socket);
            try {
                req = new uWSRequest(inc, socket, reqOpts);
            } catch (err) {
                log.error(new ServerError(err, 'Uncaught request exception'));
                return this.clientError(err, socket);
            }
            try {
                res = await fetch(req, { req: inc, socket, server });
            } catch (err) {
                log.error(new ServerError(err, 'Uncaught fetch exception'));
                req.discard(discardMax);
                return this.serverError(err, socket);
            }
            try {
                req.discard(discardMax);
                await this.respond(res, socket);
            } catch (err) {
                log.error(new ServerError(err, 'Uncaught response exception'));
                this.error(err, socket);
            }
        });

    }

    // Replace global Request and Response with uWS aware versions
    installGlobals () {
        if (globalThis.Request !== Request) {
            Object.defineProperty(globalThis, 'Request', {
                value: Request
            });
        }
        if (globalThis.Response !== uWSResponse) {
            Object.defineProperty(globalThis, 'Response', {
                value: uWSResponse
            });
        }
    }

    // Handle shutdown signals
    // Note: A supervisor and a TTY can both deliver the same signal
    // Note: Duplicates within SIGNAL_WINDOW are coalesced, otherwise repeats
    // trigger a force-exit
    handleSignals () {
        each(this.opts.signals, signal => {
            process.on(signal, async signal => {
                if (this.signaled) {
                    if (mono.ms() - this.signaled > SIGNAL_WINDOW) {
                        this.log.warn('Received signal: %s again, exiting', signal);
                        process.exit(128 + (SIGNALS[signal] ?? 0));
                    }
                    return;
                }
                this.signaled = mono.ms();
                this.log.info('Received signal: %s, shutting down', signal);
                await this.close();
                if (this.opts.exitOnSignal) {
                    await this.exit();
                }
            });
        });
    }

    // Handle uncaught exceptions and promise rejections
    handleUncaught () {
        let onError = msg => async err => {
            this.log.error(new ServerError(err, msg));
            if (this.opts.exitOnUncaught) {
                await this.close();
                await this.exit(1);
            }
        };
        process.on('uncaughtException', onError('Uncaught exception'));
        process.on('unhandledRejection', onError('Unhandled promise rejection'));
    }

    // Initialize app instance (idempotent)
    async init () {

        let init = this.promise.init;
        if (init) {
            return init.promise;
        }
        init = this.promise.init = Promise.withResolvers();

        let uws = this.uws ||= await uWSImport();
        let { createServer, appOptions, ssl, http3 } = this.opts;

        this.app = createServer(uws, appOptions, ssl, http3);

        each(this.handlers, ([method, route, fn]) => {
            this.app[METHODS[method]](route, fn);
        });

        init.resolve();

    }

    // Accepts function or promise
    addShutdownHandler (handler) {
        if (handler) {
            this.shutdownHandlers.add(handler);
        }
    }

    register (method=METHODS.get, route, fn) {
        if (!METHODS[method]) {
            throw new ServerError('Method not supported: %s', method);
        }
        if (this.app) {
            this.app[METHODS[method]](route, fn);
        } else {
            this.handlers.push([method, route, fn]);
        }
    }

    // Bind listen socket (idempotent)
    async listen (fn) {
        let listen = this.promise.listen;
        if (listen) {
            return listen.promise;
        }
        listen = this.promise.listen = Promise.withResolvers();
        await this.init();
        let { uws, app, log, opts: { bind, port, reusePort }} = this;
        // Note: SO_REUSEPORT enabled by default (disable via the exclusive flag)
        let flags = reusePort ? uws.LIBUS_LISTEN_DEFAULT : uws.LIBUS_LISTEN_EXCLUSIVE_PORT;
        app.listen(bind, port, flags, socket => {
            if (socket) {
                this.socket = socket;
                this.port = uws.us_socket_local_port(socket);
                let addr = this.address();
                if (fn) {
                    fn(addr, this);
                } else {
                    log.info('uWS server listening on %s:%d', addr.address, addr.port);
                }
            } else {
                // Note: Error code not provided (missing socket is the only signal for a bind failure)
                // Common causes: EADDRINUSE, EACCES, EADDRNOTAVAIL, EAFNOSUPPORT, EMFILE
                listen.reject(new ServerError('Server failed to listen on %s:%s', bind, port));
            }
        });
        return listen.promise;
    }

    // Stop accepting new connections
    stop () {
        if (this.socket) {
            this.uws.us_listen_socket_close(this.socket);
            this.socket = null;
        }
    }

    // Exit process (optionally flush logs)
    // Note: Bounded by flushTimeout
    async exit (code=0) {
        if (!this.exiting) {
            this.exiting = true;
            let { log, opts: { flush, flushTimeout }} = this;
            log.info('Exiting process with code: %d', code);
            if (isFunction(flush)) {
                log.info('Flushing logs');
                try {
                    let res = await Promise.race([flush(log), timer(flushTimeout, SYMBOLS.timeout)]);
                    if (res === SYMBOLS.timeout) {
                        log.warn('Flush timed out after: %d ms', flushTimeout);
                    }
                } catch (err) {
                    log.error(new ServerError(err, 'Flush failed'));
                }
            }
            process.exit(code);
        }
    }

    // Drain open connections
    // Note: Keep-alive timeout is hardcoded to 10s
    // https://github.com/uNetworking/uWebSockets/blob/master/src/HttpContext.h#L44
    drain () {
        return new Promise((resolve, reject) => {
            let { log, sockets, opts: { timeout }} = this;
            if (!sockets.size) {
                log.info('Connections empty');
                resolve();
            } else {
                log.info('Waiting: %d ms for: %d connections to drain', timeout, sockets.size);
                let timer = setTimeout(() => {
                    sockets.off('empty', clear);
                    log.info('Closing remaining connections: %d', sockets.size);
                    each(sockets, socket => {
                        if (!socket.aborted && !socket.done) {
                            try {
                                socket.close();
                            } catch (err) {
                                log.warn('Failed to close socket: %s', err);
                            }
                        }
                        sockets.delete(socket);
                    });
                    log.info('Connections closed');
                    resolve();
                }, timeout);
                let clear = () => {
                    clearTimeout(timer);
                    log.info('Connections drained');
                    resolve();
                };
                sockets.once('empty', clear);
            }
        });
    }

    // Graceful shutdown (idempotent)
    async close () {
        let close = this.promise.close;
        if (close) {
            return close.promise;
        }
        close = this.promise.close = Promise.withResolvers();
        let { log, shutdownHandlers, promise } = this;
        this.closing = true;
        log.info('Closing listen socket');
        this.stop();
        log.info('Draining connections');
        // Note: Drain only handles in-flight requests
        await this.drain();
        log.info('Closing idle connections');
        // Note: Force close remaining idle keep-alive connections
        this.app?.close();
        log.info('Executing shutdown handlers');
        await each(shutdownHandlers, async handler => {
            try {
                await (isFunction(handler) ? handler(this) : handler);
            } catch (err) {
                log.error(new ServerError(err, 'Shutdown handler failed'));
            }
        });
        log.info('Shutdown complete');
        promise.listen?.resolve();
        close.resolve();
    }

    address () {
        let { socket, family, port, opts: { bind }} = this;
        if (!socket) {
            return null;
        }
        return { address: bind, family, port };
    }

    errorResponse (err, { msg='Unknown Error', status=500 }={}) {
        if (err?.getResponse) {
            return err.getResponse();
        }
        let { showError, showStack } = this.opts;
        if (!(err instanceof Error)) {
            err = new Error(`Unknown Error: ${err}`, { cause: err });
        }
        if (showStack) {
            msg = `${msg}: ${err.stack}`;
        } else if (showError) {
            msg = `${msg}: ${err}`;
        }
        return new Response(msg, { status: err.status || status });
    }

    error (err, socket, { msg='Server Error', status=500 }={}) {
        this.respond(this.errorResponse(err, { msg, status }), socket);
    }

    clientError (err, socket, opts) {
        this.error(err, socket, { msg: 'Client Error', status: 400, ...opts });
    }

    serverError (err, socket, opts) {
        this.error(err, socket, { msg: 'Server Error', status: 500, ...opts });
    }

    // Handles multiple response body types directly
    // Serializes JSON types (except null)
    // Supports ReadableStreams, TypedArrays, Blobs, Files, and Promises
    // Note: uWS sets content-length automatically
    async respond (res, socket) {

        if (socket.aborted || socket.done) {
            return;
        }

        if (res[SYMBOLS.res]) {
            res = res[SYMBOLS.res];
        }

        let buf, { body, headers, status, statusText } = res;

        let type = getType(body);

        if (type === TYPES.Promise) {
            type = getType(body = await body);
        }

        let cat = BODY_TYPES.get(type) ?? BODY.unknown;

        switch (cat) {
            case BODY.string:
                buf = strToUint8Array(body);
                break;
            case BODY.blob:
                buf = new Uint8Array(await body.arrayBuffer());
                break;
            case BODY.file:
                cat = BODY.stream;
                body = body.stream();
                break;
            // Note: Hono uses null to signify an empty response
            case BODY.empty:
            // Web streams
            case BODY.stream:
                break;
            case BODY.transform:
                cat = BODY.stream;
                body = body.readable;
                break;
            // Node streams
            case BODY.readable:
                cat = BODY.stream;
                body = Readable.toWeb(body);
                break;
            // JSON types
            case BODY.json:
                headers.set('content-type', 'application/json');
                buf = strToUint8Array(JSON.stringify(body));
                break;
            // Note: Multi-byte views are normalized to byte views, the
            // write retry offset is in bytes
            case BODY.view:
                buf = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
                break;
            case BODY.arraybuffer:
                buf = new Uint8Array(body);
                break;
            // uWS supported types
            case BODY.bytes:
                buf = body;
                break;
            default:
                // Uint8ClampedArray
                // Float16Array
                // BigUint64Array
                // BigInt64Array
                if (isTypedArray(body)) {
                    buf = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
                }
                break;
        }

        if (body && !headers.has('content-type')) {
            headers.set('content-type', 'text/plain; charset=utf-8');
        }

        // Note: Socket may have aborted while a body was awaited
        if (socket.aborted || socket.done) {
            return;
        }

        // Note: Corking signals uWS to collect writes for batching into one syscall
        // Synchronus code inside a uWS callback is already corked, but anything
        // async needs to be corked again before each write
        // https://unetworking.github.io/uWebSockets.js/generated/interfaces/HttpResponse.html#cork
        // https://github.com/uNetworking/uWebSockets.js/discussions/909#discussioncomment-6020785
        // https://github.com/uNetworking/uWebSockets/blob/master/misc/READMORE.md#corking
        socket.cork(() => {

            if (statusText) {
                socket.writeStatus(`${status} ${statusText}`);
            } else {
                socket.writeStatus(`${status}`);
            }

            if (headers) {
                for (const [key, val] of headers) {
                    socket.writeHeader(key, val);
                }
            }

            // Note: Set when a large unread body remains or the server is
            // shutting down
            // Note: Client closes the connection instead of reusing
            if ((socket.shouldClose || this.closing) && !headers?.has('connection')) {
                socket.writeHeader('connection', 'close');
            }

            if (buf) {
                let len = buf.byteLength;
                // Note: Synchronous code inside uWS callback, already corked
                // Note: The onWritable offset is absolute for the whole response,
                // always slice from the original buffer
                const write = offset => {
                    if (socket.aborted || socket.done) {
                        return true;
                    }
                    let [ok, done] = socket.tryEnd(offset ? buf.subarray(offset) : buf, len);
                    if (done) {
                        socket.done = true;
                        this.sockets.delete(socket);
                        return true;
                    }
                    if (!ok) {
                        socket.onWritable(write);
                    }
                    return ok;
                }
                write(0);
            } else {
                switch (cat) {
                    case BODY.empty:
                        // Note: Already corked
                        if (headers.has('content-length')) {
                            socket.endWithoutBody();
                        } else {
                            socket.endWithoutBody(0);
                        }
                        socket.done = true;
                        this.sockets.delete(socket);
                        break;
                    case BODY.stream:
                        if (body.locked) {
                            throw new ResponseError('Response body ReadableStream locked');
                        }
                        let reader = body.getReader();
                        // Note: Cancel reader if the client aborts while a read is pending
                        socket.onAbort = () => {
                            reader.cancel().catch(noop);
                        };
                        // Note: Chunked encoding mode
                        // Note: Asynchronous code, needs to be corked on every write
                        const write = async () => {
                            let done, value;
                            try {
                                ({ done, value } = await reader.read());
                            } catch (err) {
                                // Note: Headers are already sent, terminating the
                                // connection is the only error signal left
                                this.log.error(new ResponseError(err, 'Response body stream failed'));
                                if (!socket.aborted && !socket.done) {
                                    socket.done = true;
                                    socket.close();
                                }
                                this.sockets.delete(socket);
                                return;
                            }
                            if (socket.aborted || socket.done) {
                                reader.cancel().catch(noop);
                                return;
                            }
                            socket.cork(() => {
                                if (done) {
                                    socket.endWithoutBody();
                                    socket.done = true;
                                    socket.onAbort = null;
                                    this.sockets.delete(socket);
                                } else {
                                    if (socket.write(value)) {
                                        write();
                                    } else {
                                        socket.onWritable(() => {
                                            write();
                                            return true;
                                        });
                                    }
                                }
                            });
                        }
                        write();
                        break;
                    default:
                        throw new ResponseError('Response body type not supported: %s', type.name);
                }
            }

        });

    }

    static factory (defs) {
        const Fn = this;
        return function factory (opts, fn) {
            return new Fn(opts, fn, defs);
        }
    }

}

export const Server = uWSServer.factory();

export function serve (opts, fn) {
    return new uWSServer(opts, fn).listen();
}
