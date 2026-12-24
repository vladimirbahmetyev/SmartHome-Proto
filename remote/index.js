// Управление с телефона: отдаёт в домашнюю сеть ту же страницу, что и в окне приложения.
// Войти можно только по ссылке с секретным ключом (она в QR-коде).
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {EventEmitter} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import {hasIpHost, isPrivate, lanAddress, plainAddress, readJson} from './net.js';

export const REMOTE_PORT = 8787;
const COOKIE = 'ambilight';
const PREVIEW_INTERVAL = 200;   // мс, телефону хватает 5 обновлений в секунду
const HEARTBEAT = 10000;        // мс: по тишине телефон понимает, что компьютер перезагрузился
const YEAR = 365 * 24 * 3600;

const ui = name => new URL(`../app/ui/${name}`, import.meta.url);
const FILES = {
    '/': [ui('index.html'), 'text/html; charset=utf-8'],
    '/style.css': [ui('style.css'), 'text/css; charset=utf-8'],
    '/renderer.js': [ui('renderer.js'), 'text/javascript; charset=utf-8'],
    '/devices.js': [ui('devices.js'), 'text/javascript; charset=utf-8'],
    '/remote.js': [ui('remote.js'), 'text/javascript; charset=utf-8'],
    '/icon.png': [ui('icon.png'), 'image/png'],
    '/touch-icon.png': [ui('touch-icon.png'), 'image/png'],
    '/manifest.json': [ui('manifest.json'), 'application/manifest+json; charset=utf-8'],
};
// Телефон скачивает значки без cookie; секретов в них нет.
const PUBLIC = ['/icon.png', '/touch-icon.png', '/manifest.json'];
const HEADERS = {
    'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};
const LOCKED = `<!DOCTYPE html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Подсветка</title><link rel="icon" href="/icon.png"><body style="font:18px/1.5 system-ui;padding:24px"><h1>Нужен QR-код</h1>
<p>Открой «Подсветку» на компьютере, нажми «Управление с телефона» и отсканируй код.</p>
<script>const key = new URLSearchParams(location.hash.slice(1)).get('k');
if (key) location.replace('/?k=' + encodeURIComponent(key));</script>`;

export const createToken = () => randomBytes(24).toString('base64url');

export class RemoteServer extends EventEmitter {
    #server = null;
    #clients = new Set();
    #lastPreview = 0;
    #heartbeat = null;

    // actions: {имя: (...аргументы) => void} - всё, что разрешено с телефона.
    constructor({getState, actions, port = REMOTE_PORT}) {
        super();
        this.getState = getState;
        this.actions = actions;
        this.port = port;
        this.token = null;
        this.error = null;
        this.outside = null;   // адрес роутера, если пускаем и из вышестоящей сети
    }

    get running() { return !!this.#server?.listening; }
    address() { return this.#server?.address(); }

    start(token) {
        this.stop();
        this.token = token;
        this.error = null;
        const server = this.#server = http.createServer((request, response) => {
            this.#serve(request, response).catch(() => {
                if (!response.headersSent) response.writeHead(400, HEADERS);
                response.end();
            });
        });
        server.on('error', error => {
            this.error = error.code === 'EADDRINUSE' ? `порт ${this.port} занят другой программой` : error.message;
            this.#server = null;
            this.emit('change');
        });
        server.listen(this.port, '0.0.0.0', () => this.emit('change'));
        this.#heartbeat = setInterval(() => this.#broadcast('beat', 0), HEARTBEAT);
    }

    stop() {
        clearInterval(this.#heartbeat);
        this.#clients.clear();
        this.#server?.close();
        this.#server?.closeAllConnections();
        this.#server = null;
    }

    async link() {
        const address = this.outside ?? await lanAddress();
        return address && this.running ? `http://${address}:${this.address().port}/?k=${this.token}` : null;
    }

    // Доходит ли до нас запрос через роутер. false бывает и когда роутер просто не заворачивает свои же запросы.
    async reachable() {
        try {
            return (await fetch(`http://${this.outside}:${this.address().port}/ping`, {signal: AbortSignal.timeout(3000)})).status === 204;
        } catch {
            return false;
        }
    }

    sendState() { this.#broadcast('state', this.getState()); }

    sendPreview(preview) {
        const now = Date.now();
        if (now - this.#lastPreview < PREVIEW_INTERVAL) return;
        this.#lastPreview = now;
        this.#broadcast('preview', preview);
    }

    #broadcast(event, data) {
        if (!this.#clients.size) return;
        const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const client of this.#clients) {
            if (client.writableLength < 256 * 1024) client.write(message);   // спящий телефон не копит очередь
        }
    }

    #valid(token) {
        const hash = text => createHash('sha256').update(text).digest();
        return !!token && timingSafeEqual(hash(token), hash(this.token));
    }

    async #serve(request, response) {
        const send = (status, body = '', type = 'text/plain; charset=utf-8', extra = {}) => {
            response.writeHead(status, {...HEADERS, 'Content-Type': type, ...extra});
            response.end(body);
        };
        if (!isPrivate(plainAddress(request.socket.remoteAddress)) || !hasIpHost(request, this.outside)) return send(403);

        const url = new URL(request.url, 'http://local');
        if (request.method === 'GET' && url.pathname === '/ping') return send(204);   // так телефон узнаёт, что компьютер снова включён
        if (request.method === 'GET' && url.pathname === '/' && url.searchParams.has('k')) {
            if (!this.#valid(url.searchParams.get('k'))) return send(401, LOCKED, 'text/html; charset=utf-8');
            // Ключ хранится в cookie и после # в адресе: эта часть в сеть не уходит, но остаётся в закладке
            // и ярлыке на экране, где cookie может не быть.
            return send(303, '', undefined, {
                Location: `/#k=${this.token}`, 'Set-Cookie': `${COOKIE}=${this.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${YEAR}`,
            });
        }
        if (request.method === 'GET' && PUBLIC.includes(url.pathname)) return send(200, await fs.readFile(FILES[url.pathname][0]), FILES[url.pathname][1]);
        const cookie = (request.headers.cookie ?? '').split(/;\s*/).find(c => c.startsWith(`${COOKIE}=`));
        if (!this.#valid(cookie?.slice(COOKIE.length + 1))) {
            return send(401, LOCKED, 'text/html; charset=utf-8');
        }

        if (request.method === 'GET') {
            if (url.pathname === '/api/state') return send(200, JSON.stringify(this.getState()), 'application/json');
            if (url.pathname === '/api/events') {
                response.writeHead(200, {...HEADERS, 'Content-Type': 'text/event-stream'});
                response.write(`event: state\ndata: ${JSON.stringify(this.getState())}\n\n`);
                this.#clients.add(response);
                response.on('close', () => this.#clients.delete(response));
                return;
            }
            const file = Object.hasOwn(FILES, url.pathname) && FILES[url.pathname];
            return file ? send(200, await fs.readFile(file[0]), file[1]) : send(404);
        }
        if (request.method === 'POST' && url.pathname === '/api/call') {
            if (request.headers['content-type'] !== 'application/json') return send(415);
            const {name, args} = await readJson(request);
            if (!Object.hasOwn(this.actions, name) || !Array.isArray(args)) return send(404);
            this.actions[name](...args);
            return send(204);
        }
        send(405);
    }
}
