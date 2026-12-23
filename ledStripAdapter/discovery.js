import dgram from 'node:dgram';
import {createRequire} from 'node:module';
import TuyAPI from 'tuyapi';

const require = createRequire(import.meta.url);
const {MessageParser} = require('tuyapi/lib/message-parser');
const {UDP_KEY} = require('tuyapi/lib/config');

const PORTS = [6666, 6667];   // сюда устройства Tuya раз в несколько секунд сообщают о себе
const timeout = (ms, message) => new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));

export function parseBroadcast(message) {
    for (const version of ['3.3', '3.5', '3.1']) {
        try {
            const {payload} = new MessageParser({key: UDP_KEY, version}).parse(message)[0];
            if (payload?.gwId && payload.ip) {
                return {id: payload.gwId, ip: payload.ip, version: String(payload.version ?? '3.3')};
            }
        } catch {
            // не тот вариант протокола, пробуем следующий
        }
    }
    return null;
}

// Слушает сеть и возвращает найденные устройства: [{id, ip, version}]. Ключи так не узнать.
export async function scan(ms = 7000) {
    const found = new Map();
    const sockets = PORTS.map(port => {
        const socket = dgram.createSocket({type: 'udp4', reuseAddr: true});
        socket.on('message', message => {
            const device = parseBroadcast(message);
            if (device) found.set(device.id, device);
        });
        socket.on('error', () => {});   // порт занят - хватит второго
        socket.bind(port);
        return socket;
    });
    await new Promise(r => setTimeout(r, ms));
    sockets.forEach(socket => { try { socket.close(); } catch { /* уже закрыт */ } });
    return [...found.values()];
}

// Подключается к лампе и читает её состояние. Возвращает IP или бросает понятную ошибку.
export async function probe({id, key, ip, version}) {
    const device = new TuyAPI({id, key, ip: ip || undefined, version, issueGetOnConnect: false});
    device.on('error', () => {});
    try {
        try {
            await device.find({timeout: 8});
            await Promise.race([device.connect(), timeout(6000, 'connect')]);
        } catch {
            throw new Error(ip ? `Лампа не отвечает по адресу ${ip}` : 'Лампа не нашлась в сети, попробуй указать IP');
        }
        const answer = await Promise.race([device.get({schema: true}), timeout(5000, 'get')]).catch(() => null);
        if (!answer?.dps) throw new Error('Лампа на связи, но не приняла ключ или версию протокола');
        if (!('20' in answer.dps)) throw new Error('Это устройство не похоже на поддерживаемую лампу');
        return device.device.ip;
    } finally {
        device.disconnect();
    }
}
