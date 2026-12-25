import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {SECTORS} from '../displayAdapter/color.js';
import {clampPosition} from '../ledStripAdapter/index.js';

const RESTART_MIN = 5000;
const RESTART_MAX = 120000;
const HELPERS = ['control', 'usb', 'hid', 'sdk', 'ram'];   // управление подсветкой; плата с разъёмами; беспроводные мышь и клавиатура, кольцо помпы; видеокарта; память

// Название и место на сцене для нового устройства, метры от центра экрана.
const KNOWN = {
    'asus-pc': ['ПК', 0.8, 0.1],
    'asus-board': ['Плата'],
    'asus-header1': ['Разъём 1'],
    'asus-header2': ['Разъём 2'],
    'asus-header3': ['Разъём 3'],
    'asus-vga': ['Видеокарта'],
    'asus-ring': ['Кольцо помпы'],
    'asus-ram': ['Оперативная память'],
    'asus-keyboard': ['Клавиатура', 0, 0.48],
    'asus-mouse': ['Мышь', 0.38, 0.5],
};

// Всё, что внутри корпуса, на сцене одно устройство с общим местом и цветом.
const CASE = 'asus-pc';
const isCasePart = id => /^asus-(board|header|vga|ring|ram)/.test(id);

// Помпа вспыхивает на каждую смену цвета. Из потока цветов экрана кольцу шлём только заметные перемены,
// а пока они частые, светим слабее, чтобы вспышки не бросались в глаза.
const RING = 'asus-ring';
const RING_STEP = 40;          // из 255, по самому изменившемуся каналу
const RING_WINDOW = 10000;     // мс, за которые считаем перемены
const RING_LEVELS = [255, 255, 210, 170, 130, 95, 64];   // яркость при 0, 1, 2... переменах; дальше последняя

export const isKeyboard = id => id.startsWith('asus-keyboard');

export function cleanAsusDevice(input) {
    if (typeof input?.id !== 'string' || !/^asus-[a-z0-9-]{1,30}$/.test(input.id)) return null;
    const [name, startX = 0.6, startY = 0] = KNOWN[input.id] ?? ['Устройство ASUS'];
    const fixed = isKeyboard(input.id);   // всегда под монитором
    const placed = !fixed && Number.isFinite(input.x) && Number.isFinite(input.y);
    return {
        id: input.id,
        name: (typeof input.name === 'string' && input.name.trim().slice(0, 40)) || name,
        used: input.used !== false,
        ...clampPosition(placed ? input.x : startX, placed ? input.y : startY),
        sector: !fixed && SECTORS.includes(input.sector) ? input.sector : null,
        fixed,
        part: isCasePart(input.id),
    };
}

const hex = rgb => rgb.map(c => Math.min(255, Math.max(0, Math.round(c))).toString(16).padStart(2, '0')).join('');

// Подсветка ПК на устройствах ASUS. Работу делают процессы-помощники (native/asus-light.cs).
export class AsusLights extends EventEmitter {
    #run;
    #helpers = new Map();   // режим -> {child, ids, delay, timer, error, settled, missing, any, setup}
    #sent = new Map();      // id -> последний отправленный цвет

    #ring = {rgb: null, changes: []};   // последний цвет экрана на кольце и время перемен
    now = () => performance.now();

    // run(mode, any) запускает помощника и возвращает процесс.
    constructor(devices = [], run = null) {
        super();
        this.#run = run;
        this.devices = devices.map(cleanAsusDevice).filter(Boolean);
        this.enabled = false;
        this.#addCase();
    }

    // То, что стоит на сцене. У корпуса есть список частей.
    get placed() {
        return this.devices.filter(d => !d.part).map(d => d.id === CASE ? {...d, parts: this.parts} : d);
    }

    get parts() { return this.devices.filter(d => d.part); }
    has(id) { return this.devices.some(d => d.id === id); }

    #addCase() {
        const parts = this.parts;
        if (!parts.length || this.has(CASE)) return;
        // В старой версии части стояли отдельно: корпус встаёт в сектор одной из них.
        const {sector} = parts.findLast(d => d.used && d.sector) ?? {};
        this.devices.push(cleanAsusDevice({id: CASE, sector}));
    }

    get available() { return !!this.#run; }
    get searching() { return this.enabled && HELPERS.some(mode => !this.#helpers.get(mode)?.settled); }
    get errors() { return this.enabled ? [...this.#helpers.values()].map(h => h.error).filter(Boolean) : []; }
    connected(id) {
        if (id === CASE) return this.parts.some(d => d.used && this.connected(d.id));
        return [...this.#helpers.values()].some(h => h.child && h.ids.has(id));
    }

    setEnabled(on) {
        if (on === this.enabled || !this.available) return;
        this.enabled = on;
        if (on) HELPERS.forEach(mode => this.#start(mode));
        else HELPERS.forEach(mode => this.#stop(mode));
        this.emit('change');
    }

    // Память есть, но помощника с правами администратора для неё ещё не поставили.
    get memorySetup() { return this.enabled && !!this.#helpers.get('ram')?.setup; }

    // После сна USB-контроллер забывает режим: подключаемся к нему заново.
    wake() { this.restart('usb'); }

    restart(mode) {
        if (!this.enabled) return;
        this.#stop(mode);
        this.#start(mode);
        this.emit('change');
    }

    // Один цвет [r, g, b] или список цветов зон слева направо. live - цвета экрана, идут потоком.
    show(id, rgb, live = false) {
        if (id === CASE) {
            this.parts.filter(d => d.used).forEach(d => this.show(d.id, rgb, live));
            return;
        }
        const color = id === RING ? this.#ringColor(rgb, live) : (Array.isArray(rgb[0]) ? rgb : [rgb]).map(hex).join(' ');
        if (this.#sent.get(id) === color) return;
        const helper = [...this.#helpers.values()].find(h => h.child && h.ids.has(id));
        if (!helper) return;
        this.#sent.set(id, color);
        helper.child.stdin.write(`${id} ${color}\n`);
    }

    #ringColor(rgb, live) {
        const ring = this.#ring;
        if (!live) {
            this.#ring = {rgb: null, changes: []};
            return hex(rgb);
        }
        const now = this.now();
        ring.changes = ring.changes.filter(at => now - at < RING_WINDOW);
        if (!ring.rgb || rgb.some((c, i) => Math.abs(c - ring.rgb[i]) >= RING_STEP)) {
            ring.rgb = [...rgb];
            ring.changes.push(now);
        }
        const level = RING_LEVELS[Math.min(ring.changes.length, RING_LEVELS.length - 1)];
        return `${hex(ring.rgb)} @${level.toString(16).padStart(2, '0')}`;
    }

    close() {
        this.enabled = false;
        HELPERS.forEach(mode => this.#stop(mode));
        this.removeAllListeners();
    }

    // any - согласны и на неполный список устройств: повторный поиск уже не помог.
    #start(mode, delay = RESTART_MIN, any = false) {
        const helper = {child: null, ids: new Set(), delay, timer: null, error: null, settled: false, missing: false, any, setup: false};
        this.#helpers.set(mode, helper);
        const child = helper.child = this.#run(mode, any);
        let tail = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', text => {
            if (this.#helpers.get(mode) !== helper) return;
            const lines = (tail + text).split('\n');
            tail = lines.pop();
            lines.forEach(line => this.#onLine(helper, line.trim()));
        });
        child.stdin.on('error', () => {});   // помощник упал, об этом скажет exit
        let ended = false;
        const onEnd = () => {
            if (ended || this.#helpers.get(mode) !== helper) return;
            ended = true;
            helper.child = null;
            helper.settled = true;
            helper.ids.forEach(id => this.#sent.delete(id));
            helper.error ??= 'модуль ASUS остановился, перезапускаю';
            helper.timer = setTimeout(() => this.#start(mode, Math.min(helper.delay * 2, RESTART_MAX), helper.missing), helper.delay);
            this.emit('change');
        };
        child.on('exit', onEnd);
        child.on('error', onEnd);
    }

    // Закрытый ввод - просьба вернуть управление Armoury Crate. Помощник выйдет сам, даже если мы уже закрылись.
    #stop(mode) {
        const helper = this.#helpers.get(mode);
        if (!helper) return;
        this.#helpers.delete(mode);
        clearTimeout(helper.timer);
        helper.ids.forEach(id => this.#sent.delete(id));
        helper.child?.stdin.end();
        helper.child?.unref?.();
    }

    #onLine(helper, line) {
        const [, command, rest] = /^@(device|ready|error|missing|setup)\s*(.*)$/.exec(line) ?? [];
        if (command === 'device') {
            const id = rest.split(' ')[0];
            const device = cleanAsusDevice({id});
            if (!device) return;
            helper.ids.add(id);
            if (!this.devices.some(d => d.id === id)) {
                this.devices.push(device);
                this.#addCase();
                this.emit('found');
            }
        } else if (command === 'ready') {
            helper.settled = true;
            helper.delay = RESTART_MIN;
            this.emit('change');
        } else if (command === 'setup') {
            helper.setup = true;
        } else if (command === 'missing') {
            helper.missing = true;
        } else if (command === 'error') {
            helper.error = rest;
        }
    }
}

export const runHelper = file => (mode, any) => spawn(file, any ? [mode, any === true ? 'any' : any] : [mode], {windowsHide: true, detached: true, stdio: ['pipe', 'pipe', 'ignore']});

const SETUP_ERRORS = {2: 'Windows не получила разрешения', 3: 'Разрешение должен дать тот же пользователь, который запустил программу'};

// Ставит помощника для памяти, Windows спросит разрешение. Возвращает текст ошибки или null.
export const installMemory = file => new Promise(resolve => {
    const child = spawn(file, ['ram-install'], {stdio: 'ignore'});
    child.on('error', error => resolve(error.message));
    child.on('exit', code => resolve(code === 0 ? null : SETUP_ERRORS[code] ?? 'Не удалось подключить память'));
});
