import {execFile} from 'node:child_process';
import dgram from 'node:dgram';
import {isIPv4} from 'node:net';
import os from 'node:os';

export const plainAddress = address => (address ?? '').replace(/^::ffff:/, '');

export const localAddresses = () => Object.values(os.networkInterfaces()).flat()
    .filter(a => a.family === 'IPv4').map(a => a.address);

export function isPrivate(address) {
    if (!isIPv4(address)) return false;
    const [a, b] = address.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
}

// Адрес своего роутера в вышестоящей сети: домашний, но не наш собственный.
export function cleanOutside(address) {
    const text = typeof address === 'string' ? address.trim() : '';
    return isPrivate(text) && !text.startsWith('127.') && !localAddresses().includes(text) ? text : null;
}

// Адрес компьютера в домашней сети. connect у UDP ничего не отправляет,
// но показывает, через какой сетевой интерфейс идёт выход наружу.
export async function lanAddress() {
    const socket = dgram.createSocket('udp4');
    try {
        const address = await new Promise((resolve, reject) => {
            socket.once('error', reject);
            socket.connect(9, '192.0.2.1', () => resolve(socket.address().address));
        });
        if (isPrivate(address) && !address.startsWith('127.')) return address;
    } catch {
        // нет маршрута наружу, ищем сами
    } finally {
        socket.close();
    }
    return localAddresses().find(a => isPrivate(a) && !a.startsWith('127.')) ?? null;
}

// Имя домашней сети в Windows, например «Дом». null - не узнали.
export async function networkName() {
    const address = await lanAddress();
    if (!isIPv4(address ?? '')) return null;
    const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
        + `(Get-NetConnectionProfile -InterfaceIndex (Get-NetIPAddress -IPAddress ${address}).InterfaceIndex).Name`;
    return new Promise(resolve => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 15000},
            (error, text) => resolve(error ? null : text.trim().slice(0, 60) || null));
    });
}

// Защита от чужих сайтов: они могут обратиться к нам только под именем домена, а не по IP.
// outside - адрес роутера, через который к нам приходят из вышестоящей сети.
export function hasIpHost(request, outside = null) {
    const host = (request.headers.host ?? '').replace(/:\d+$/, '');
    return localAddresses().includes(host) || (!!outside && host === outside);
}

export async function readJson(request, limit = 64 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > limit) throw new Error('Слишком большой запрос');
        chunks.push(chunk);
    }
    return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
