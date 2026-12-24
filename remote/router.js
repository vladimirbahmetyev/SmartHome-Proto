// Просит роутер (UPnP) пропускать к нам порт из сети, к которой подключён сам роутер.
// Нужно, когда телефон сидит на вышестоящем роутере, а компьютер за своим.
import dgram from 'node:dgram';
import {isPrivate, lanAddress} from './net.js';

const LEASE = 3600;                 // с: если программу закрыли аварийно, порт закроется сам
const RENEW = 20 * 60 * 1000;       // мс
const RETRY = 60 * 1000;
const ONLY_PERMANENT = '725';       // роутер не умеет открывать порт на время
const NAME = 'Ambilight remote';
const TARGET = 'urn:schemas-upnp-org:device:InternetGatewayDevice:1';

const tag = (xml, name) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1];

// Из описания роутера достаёт, куда слать команды. Чужим адресам не верим.
export function parseRouter(xml, location) {
    for (const [service] of xml.matchAll(/<service>[\s\S]*?<\/service>/g)) {
        const type = tag(service, 'serviceType');
        if (!/^urn:schemas-upnp-org:service:WAN(IP|PPP)Connection:\d$/.test(type ?? '')) continue;
        const url = new URL(tag(service, 'controlURL') ?? '', location);
        if (url.protocol === 'http:' && isPrivate(url.hostname)) return {type, url: url.href};
    }
    return null;
}

function findRouter(address) {
    return new Promise(resolve => {
        const socket = dgram.createSocket('udp4');
        const finish = result => {
            clearTimeout(timer);
            socket.close();
            resolve(result);
        };
        const timer = setTimeout(() => finish(null), 4000);
        let done = false;
        socket.on('error', () => { if (!done) { done = true; finish(null); } });
        socket.on('message', async (message, from) => {
            const location = /^location:\s*(\S+)/im.exec(message)?.[1];
            if (done || !location || !URL.canParse(location) || new URL(location).hostname !== from.address || !isPrivate(from.address)) return;
            try {
                const xml = await (await fetch(location, {signal: AbortSignal.timeout(3000)})).text();
                const router = parseRouter(xml, location);
                if (!router || done) return;
                done = true;
                finish(router);
            } catch {
                // не роутер или не ответил, ждём других
            }
        });
        socket.bind(0, address, () => {
            const ask = `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${TARGET}\r\n\r\n`;
            socket.setMulticastInterface(address);
            socket.send(ask, 1900, '239.255.255.250', () => {});
        });
    });
}

async function command({type, url}, action, args) {
    const body = Object.entries(args).map(([name, value]) => `<${name}>${value}</${name}>`).join('');
    const response = await fetch(url, {
        method: 'POST', signal: AbortSignal.timeout(5000),
        headers: {'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${type}#${action}"`},
        body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${type}">${body}</u:${action}></s:Body></s:Envelope>`,
    });
    const text = await response.text();
    if (!response.ok) throw Object.assign(new Error('Роутер отказал'), {code: tag(text, 'errorCode')});
}

export class RouterPort {
    #timer = null;
    #run = 0;
    #router = null;
    #port = null;
    error = null;

    // Открывает порт и держит его открытым. Ждать можно первую попытку.
    async open(port) {
        await this.close();
        this.#port = port;
        await this.#renew(++this.#run);
    }

    async close() {
        this.#run++;
        clearTimeout(this.#timer);
        const router = this.#router, port = this.#port;
        this.#router = this.error = null;
        if (router) await command(router, 'DeletePortMapping', {NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP'}).catch(() => {});
    }

    async #renew(run) {
        let error = null, router = null;
        try {
            const address = await lanAddress();
            router = address && await findRouter(address);
            if (!router) throw new Error('роутер не отвечает на UPnP');
            const add = lease => command(router, 'AddPortMapping', {
                NewRemoteHost: '', NewExternalPort: this.#port, NewProtocol: 'TCP', NewInternalPort: this.#port,
                NewInternalClient: address, NewEnabled: 1, NewPortMappingDescription: NAME, NewLeaseDuration: lease,
            });
            await add(LEASE).catch(reason => {
                if (reason.code !== ONLY_PERMANENT) throw reason;
                return add(0);
            });
        } catch (reason) {
            error = reason.code ? `роутер не разрешил открыть порт (ошибка ${reason.code})` : reason.message;
        }
        if (run !== this.#run) return;
        this.#router = error ? null : router;
        this.error = error;
        this.#timer = setTimeout(() => this.#renew(run), error ? RETRY : RENEW);
        this.#timer.unref?.();
    }
}
