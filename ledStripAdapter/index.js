import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {isIPv4} from 'node:net';
import TuyAPI from 'tuyapi';
import {SECTORS} from '../displayAdapter/color.js';

// Параметры (DPS) ламп:
// 20 - вкл/выкл, 21 - режим white/colour, 22 - яркость белого 10-1000,
// 24 - цвет: hhhhssssvvvv в hex, h 0-360, s и v 0-1000
const DPS = {power: '20', mode: '21', white: '22', colour: '24'};

const RECONNECT_MIN = 2000;
const RECONNECT_MAX = 30000;

export const projectSecrets = new URL('./secrets.json', import.meta.url);
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const hex4 = n => n.toString(16).padStart(4, '0');

const VERSIONS = ['3.1', '3.3', '3.4', '3.5'];
export const MAX_DISTANCE = 1;   // м от центра экрана
const START_POSITIONS = [[-0.5, 0], [0.5, 0], [0, -0.45], [0, 0.45], [-0.5, -0.4], [0.5, -0.4], [-0.5, 0.4], [0.5, 0.4]];

export function clampPosition(x, y) {
    const k = Math.max(1, Math.hypot(x, y) / MAX_DISTANCE);
    return {x: x / k, y: y / k};
}

// Проверяет описание лампы и дополняет его. index задаёт место на сцене для новой лампы.
export function cleanDevice(input, index = 0) {
    const text = value => typeof value === 'string' ? value.trim() : '';
    const [id, key, ip] = [text(input?.id), text(input?.key), text(input?.ip)];
    if (!id) throw new Error('Укажи ID устройства');
    if (key.length !== 16) throw new Error(`Ключ должен быть из 16 символов, сейчас ${key.length}`);
    if (ip && !isIPv4(ip)) throw new Error('IP-адрес должен быть вида 192.168.1.20');
    const version = String(input.version || '3.3');
    if (!VERSIONS.includes(version)) throw new Error(`Протокол ${version} не поддерживается`);
    const placed = Number.isFinite(input.x) && Number.isFinite(input.y);
    const [x, y] = placed ? [input.x, input.y] : START_POSITIONS[index % START_POSITIONS.length];
    const sector = SECTORS.includes(input.sector) ? input.sector : null;   // null - лампа стоит свободно, в точке x, y
    return {id, key, ip, version, name: text(input.name).slice(0, 40) || `Лампа ${index + 1}`, ...clampPosition(x, y), sector};
}

// Файл с лампами: [{"id": "...", "key": "...", "ip": "..."}], остальное необязательно.
export function readSecrets(file = projectSecrets) {
    let list;
    try {
        list = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
        throw new Error(error instanceof SyntaxError ? 'Файл с ключами - не JSON' : `Не удалось прочитать файл с ключами: ${error.code}`);
    }
    if (!Array.isArray(list)) throw new Error('В файле должен быть список ламп');
    return list.map(cleanDevice);
}

const connection = ({id, key, ip, version}) => ({id, key, ip: ip || undefined, version});

// s и v: 0-1. Округляем до процента, чтобы не слать незаметные изменения.
export function colourState({h, s, v}) {
    const hue = Math.round(h) % 360;
    const sat = Math.round(clamp(s, 0, 1) * 100) * 10;
    const val = Math.round(clamp(v, 0.01, 1) * 100) * 10;
    return {[DPS.mode]: 'colour', [DPS.colour]: hex4(hue) + hex4(sat) + hex4(val)};
}

export function whiteState(brightness) {
    return {[DPS.mode]: 'white', [DPS.white]: Math.round(clamp(brightness, 0.01, 1) * 100) * 10};
}

class Lamp extends EventEmitter {
    #device;
    #sent = {};
    #desired = {};
    #retryDelay = RECONNECT_MIN;
    #retryTimer = null;
    #closed = false;

    constructor(device) {
        super();
        this.id = device.id;
        this.signature = JSON.stringify(connection(device));
        this.connected = false;
        this.turnedOffOutside = false;   // выключили пультом/приложением: не мешаем

        this.#device = new TuyAPI(connection(device));
        this.#device.on('error', () => {});   // причина видна по статусу, переподключение ниже
        this.#device.on('connected', () => {
            this.connected = true;
            this.#retryDelay = RECONNECT_MIN;
            this.#sent = {};
            this.emit('change');
            this.#flush();
        });
        this.#device.on('disconnected', () => {
            this.connected = false;
            this.emit('change');
            this.#scheduleReconnect();
        });
        this.#device.on('data', data => this.#onReport(data));
        this.#device.on('dp-refresh', data => this.#onReport(data));
    }

    async connect() {
        if (this.#closed) return;
        try {
            await this.#device.find();
            await this.#device.connect();
            if (this.#closed) this.#device.disconnect();   // лампу удалили, пока шло подключение
        } catch {
            this.#scheduleReconnect();
        }
    }

    // Запоминает желаемое состояние и отправляет одной командой только то, что изменилось.
    apply(state) {
        this.#desired = {...this.#desired, ...state};
        this.#flush();
    }

    setPower(on) {
        this.turnedOffOutside = false;
        delete this.#sent[DPS.power];
        this.apply({[DPS.power]: on});
    }

    close() {
        this.#closed = true;
        this.removeAllListeners();
        clearTimeout(this.#retryTimer);
        this.#device.disconnect();
    }

    #onReport(data) {
        const power = data?.dps?.[DPS.power];
        if (typeof power !== 'boolean') return;
        const off = !power && this.#desired[DPS.power] === true;
        if (off !== this.turnedOffOutside) {
            this.turnedOffOutside = off;
            if (!off) this.#sent = {[DPS.power]: true};
            this.emit('change');
            this.#flush();
        }
    }

    #flush() {
        if (!this.connected || this.turnedOffOutside) return;
        // Выключенной лампе цвет не шлём: некоторые от этого включаются.
        const wanted = this.#desired[DPS.power] === false ? {[DPS.power]: false} : this.#desired;
        const changed = Object.entries(wanted).filter(([key, value]) => this.#sent[key] !== value);
        if (!changed.length) return;

        const data = Object.fromEntries(changed);
        Object.assign(this.#sent, data);
        this.#device.set({multiple: true, data, shouldWaitForResponse: false})
            .catch(() => { this.#sent = {}; });
        this.#forgetOldResolvers();
    }

    // tuyapi 7.7 хранит обработчик ответа на каждую команду и не удаляет его для команд
    // без ожидания ответа. При потоке цветов это утечка памяти, поэтому чистим сами.
    #forgetOldResolvers() {
        const resolvers = this.#device._resolvers;
        const oldest = this.#device._currentSequenceN - 200;
        for (const n of Object.keys(resolvers)) {
            if (Number(n) >= oldest) break;
            delete resolvers[n];
        }
    }

    #scheduleReconnect() {
        if (this.#closed) return;
        clearTimeout(this.#retryTimer);
        this.#retryTimer = setTimeout(() => this.connect(), this.#retryDelay);
        this.#retryDelay = Math.min(this.#retryDelay * 2, RECONNECT_MAX);
    }
}

// Все подключённые лампы.
export class LedStrip extends EventEmitter {
    lamps = new Map();

    // Приводит подключения к списку: лишние закрывает, новые открывает, остальные не трогает.
    // Возвращает только что добавленные лампы.
    setDevices(devices) {
        const wanted = new Map(devices.map(d => [d.id, JSON.stringify(connection(d))]));
        for (const [id, lamp] of this.lamps) {
            if (wanted.get(id) === lamp.signature) continue;
            lamp.close();
            this.lamps.delete(id);
        }
        const added = [];
        for (const device of devices) {
            if (this.lamps.has(device.id)) continue;
            const lamp = new Lamp(device);
            lamp.on('change', () => this.emit('change'));
            this.lamps.set(device.id, lamp);
            added.push(lamp);
        }
        return added;
    }

    apply(state) { this.lamps.forEach(lamp => lamp.apply(state)); }
    setPower(on) { this.lamps.forEach(lamp => lamp.setPower(on)); }
    close() { this.lamps.forEach(lamp => lamp.close()); }
}
