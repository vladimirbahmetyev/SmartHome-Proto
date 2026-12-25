import {EventEmitter} from 'node:events';
import {ScreenCapture} from './displayAdapter/index.js';
import {AsusLights, isKeyboard} from './asusAdapter/index.js';
import {SleepGuard} from './asusAdapter/sleep.js';
import {SECTORS, dominantColor, gridPreview, hexToRgb, hsvToRgb, keyboardWeights, lampWeights, rgbToHsv, screenSize, sectorWeights, smooth, zoneColor} from './displayAdapter/color.js';
import {LedStrip, clampPosition, colourState, whiteState} from './ledStripAdapter/index.js';

export const DEFAULTS = {
    power: true,
    mode: 'screen',        // screen - цвет с монитора, color - один цвет, white - белый свет
    color: '#ff7a3c',
    brightness: 100,       // %, общий потолок яркости
    gain: 230,             // %, усиление яркости картинки (только режим screen)
    minBrightness: 5,      // %, на чёрном экране (только режим screen)
    saturation: 130,       // %, усиление насыщенности (только режим screen)
    keyboardBoost: 200,    // %, сочность клавиатуры: её диоды светят бледнее ламп (только режим screen)
    smoothing: 300,        // мс, плавность перехода (только режим screen)
    screenInches: 27,      // диагональ монитора, задаёт масштаб сцены
    dominant: false,       // самый заметный цвет вместо среднего (только режим screen)
    mono: false,           // один средний цвет экрана на всё, а не по месту на сцене (только режим screen)
    keepAwake: false,      // не давать беспроводным мыши и клавиатуре ASUS уснуть, пока их подсветка включена
    pcLights: false,       // синхронизировать подсветку ПК (устройства ASUS); иначе ими управляет Armoury Crate
};

const LIMITS = {brightness: [1, 100], gain: [100, 500], minBrightness: [1, 50], saturation: [50, 200], keyboardBoost: [100, 300], smoothing: [0, 2000], screenInches: [10, 100]};
const MODES = ['screen', 'color', 'white'];

const WHITE_RGB = [255, 244, 229];
const BLACK = [0, 0, 0];
const TICK = 100;                // мс, как часто обновляем лампы
const TO_WHITE = 0.10;           // ниже этой насыщенности - белый канал
const TO_COLOUR = 0.18;          // выше этой - обратно в цвет; зазор убирает мигание
const WHITE_SCALE = 0.5;         // белый канал заметно ярче цветного
const BRIGHTNESS_CURVE = 0.7;    // приподнимает средние тона: средняя яркость кадра редко высокая

// Оставляет только известные поля с допустимыми значениями.
export function cleanSettings(input) {
    const out = {};
    if (typeof input?.power === 'boolean') out.power = input.power;
    if (typeof input?.pcLights === 'boolean') out.pcLights = input.pcLights;
    if (typeof input?.keepAwake === 'boolean') out.keepAwake = input.keepAwake;
    if (typeof input?.dominant === 'boolean') out.dominant = input.dominant;
    if (typeof input?.mono === 'boolean') out.mono = input.mono;
    if (MODES.includes(input?.mode)) out.mode = input.mode;
    if (/^#[0-9a-f]{6}$/i.test(input?.color)) out.color = input.color;
    for (const [key, [min, max]] of Object.entries(LIMITS)) {
        if (Number.isFinite(input?.[key])) out[key] = Math.min(max, Math.max(min, input[key]));
    }
    return out;
}

// Цвет экрана -> что показать на лампе.
export function screenToLight(rgb, settings, wasWhite) {
    const {h, s, v} = rgbToHsv(rgb);
    const top = settings.brightness / 100;
    const bottom = Math.min(settings.minBrightness / 100, top);
    const boosted = Math.min(1, v * settings.gain / 100);
    const brightness = bottom + (top - bottom) * boosted ** BRIGHTNESS_CURVE;
    const white = v < 0.03 || s < (wasWhite ? TO_COLOUR : TO_WHITE);   // у почти чёрного оттенок случайный
    return {white, h, s: Math.min(1, s * settings.saturation / 100), v: brightness};
}

// Почти серое показываем белым, как на лампах: иначе слабый оттенок асфальта превращался бы в голубой.
const pcColor = light => light.white ? WHITE_RGB.map(c => c * light.v) : hsvToRgb(light);

// Цвет экрана -> цвет клавиатуры: ярче и насыщеннее, но серое остаётся почти серым,
// а общий потолок яркости и яркость на чёрном не меняются.
export function screenToKeyboard(rgb, settings) {
    const boost = settings.keyboardBoost / 100;
    const light = screenToLight(rgb, {...settings, gain: settings.gain * boost}, false);
    return pcColor({...light, s: 1 - (1 - light.s) ** boost});
}

export class Engine extends EventEmitter {
    #grid = null;
    #aspect = 16 / 9;
    #zones = new Map();         // id -> {weights, current, white}
    #identifying = new Set();
    #lastTick = 0;
    #timer = null;

    constructor(settings = {}, devices = [], strip = new LedStrip(), asus = new AsusLights(), guard = new SleepGuard()) {
        super();
        this.settings = {...DEFAULTS, ...cleanSettings(settings)};
        this.devices = [];
        this.captureError = null;
        this.strip = strip;
        this.strip.on('change', () => this.#changed());
        this.capture = new ScreenCapture({
            onFrame: (grid, aspect) => {
                this.#grid = grid;
                if (aspect === this.#aspect) return;
                this.#aspect = aspect;
                this.#zones.forEach(zone => { zone.weights = null; });
                this.#changed();
            },
            onError: error => {
                const message = error?.message ?? null;
                if (message === this.captureError) return;
                this.captureError = message;
                this.#changed();
            },
        });
        this.asus = asus;
        this.guard = guard;
        this.asus.on('change', () => {
            this.#sync();
            this.#changed();
        });
        this.setDevices(devices);
        this.asus.setEnabled(this.settings.pcLights);
        this.#guard();
    }

    // Лампы и включённые устройства ПК: всё, что стоит на сцене.
    #placed() {
        return this.settings.pcLights && this.asus.available ? [...this.devices, ...this.asus.devices.filter(d => d.used && !d.part)] : this.devices;
    }

    #find(id) {
        return this.#placed().find(d => d.id === id);
    }

    #zone(id) {
        if (!this.#zones.has(id)) this.#zones.set(id, {weights: null, current: null, white: false});
        return this.#zones.get(id);
    }

    #isPc(id) {
        return this.asus.devices.some(d => d.id === id);
    }

    start() {
        this.#lastTick = performance.now();
        this.#timer = setInterval(() => this.#tick(), TICK);
    }

    stop() {
        clearInterval(this.#timer);
        this.capture.stop();
        this.strip.close();
        this.asus.close();
        this.guard.setEnabled(false);
    }

    // Когда подсветка выключена, мышь и клавиатура спят как обычно.
    #guard() {
        const {keepAwake, pcLights, power} = this.settings;
        this.guard.setEnabled(keepAwake && pcLights && power);
    }

    update(patch) {
        const clean = cleanSettings(patch);
        Object.assign(this.settings, clean);
        if ('power' in clean) this.strip.setPower(clean.power);
        if ('screenInches' in clean) this.#zones.forEach(zone => { zone.weights = null; });
        if ('pcLights' in clean) this.asus.setEnabled(clean.pcLights);
        this.#guard();
        this.#sync();
        this.#changed();
    }

    // Название устройства ПК и участвует ли оно в синхронизации.
    updatePcDevice(id, {name, used} = {}) {
        const device = this.asus.devices.find(d => d.id === id);
        if (!device) return;
        if (typeof name === 'string' && name.trim()) device.name = name.trim().slice(0, 40);
        if (typeof used === 'boolean') device.used = used;
        if (!device.used) this.asus.show(id, BLACK);
        this.#sync();
        this.#changed();
    }

    setDevices(devices) {
        this.devices = devices;
        for (const id of this.#zones.keys()) {
            if (!devices.some(d => d.id === id) && !this.#isPc(id)) this.#zones.delete(id);
        }
        const added = this.strip.setDevices(devices);
        added.forEach(lamp => lamp.setPower(this.settings.power));
        this.#sync();
        added.forEach(lamp => lamp.connect());
        this.#changed();
    }

    moveDevice(id, x, y) {
        const device = this.#find(id);
        if (!device || device.fixed || !Number.isFinite(x) || !Number.isFinite(y)) return;
        Object.assign(device, clampPosition(x, y), {sector: null});
        this.#zone(id).weights = null;
    }

    placeDevice(id, sector) {
        const device = this.#find(id);
        if (!device || device.fixed || !SECTORS.includes(sector)) return;
        device.sector = sector;
        this.#zone(id).weights = null;
    }

    // Мигает лампой, чтобы понять, какая это из списка.
    async identify(id) {
        if (!this.settings.power || this.#identifying.has(id)) return;
        const lamp = this.strip.lamps.get(id);
        const pc = this.#isPc(id) && this.#find(id);
        if (!pc && (!lamp?.connected || lamp.turnedOffOutside)) return;
        this.#identifying.add(id);
        for (let i = 0; i < 6; i++) {
            const light = {h: 120, s: 1, v: i % 2 ? 0.05 : 1};
            if (pc) this.asus.show(id, hsvToRgb(light));
            else lamp.apply(colourState(light));
            await new Promise(r => setTimeout(r, 350));
        }
        this.#identifying.delete(id);
        this.#sync();
    }

    // Ключи ламп наружу не отдаём.
    state() {
        return {
            settings: {...this.settings},
            screen: screenSize(this.settings.screenInches, this.#aspect),
            pc: {available: this.asus.available, searching: this.asus.searching, errors: this.asus.errors, memorySetup: this.asus.memorySetup},
            devices: [...this.devices.map(({id, name, ip, version, x, y, sector}) => {
                const lamp = this.strip.lamps.get(id);
                return {id, name, ip, version, x, y, sector, connected: !!lamp?.connected, turnedOffOutside: !!lamp?.turnedOffOutside, used: true};
            }), ...(this.settings.pcLights && this.asus.available ? this.asus.placed : []).map(device => ({
                ...device, parts: device.parts?.map(({id, name, used}) => ({id, name, used, connected: this.asus.connected(id)})), pc: true, connected: this.asus.connected(device.id), turnedOffOutside: false,
            }))],
            captureError: this.captureError,
            preview: this.#preview(),
        };
    }

    #preview() {
        const {mode, color} = this.settings;
        const same = mode === 'color' ? hexToRgb(color) : mode === 'white' ? WHITE_RGB : null;
        return {
            lamps: Object.fromEntries(this.#placed().map(({id}) => [id, same ?? (this.#zones.get(id)?.current ?? BLACK).map(Math.round)])),
            zones: Object.fromEntries([...this.#zones].filter(([, zone]) => zone.colors).map(([id, {colors}]) => [id, colors.map(c => c.map(Math.round))])),
            screen: this.#grid && gridPreview(this.#grid),
        };
    }

    #sync() {
        const {power, mode, color, brightness} = this.settings;
        const pcColor = !power ? BLACK : mode === 'screen' ? null : (mode === 'white' ? WHITE_RGB : hexToRgb(color)).map(c => c * brightness / 100);
        if (pcColor) this.#placed().filter(d => this.#isPc(d.id) && !this.#identifying.has(d.id)).forEach(d => this.asus.show(d.id, pcColor));
        if (power && mode === 'screen') {
            this.capture.start();
            return;
        }
        this.capture.stop();
        this.captureError = null;
        this.#grid = null;
        this.#zones.forEach(zone => { zone.current = zone.colors = null; });
        if (mode === 'screen') return;
        const {h, s, v} = rgbToHsv(hexToRgb(color));
        const state = mode === 'white' ? whiteState(brightness / 100) : colourState({h, s, v: v * brightness / 100});
        this.strip.lamps.forEach((lamp, id) => {
            if (!this.#identifying.has(id)) lamp.apply(state);
        });
    }

    #tick() {
        const now = performance.now();
        const dt = now - this.#lastTick;
        this.#lastTick = now;
        if (!this.#grid) return;

        const {settings} = this;
        for (const device of this.#placed()) {
            const zone = this.#zone(device.id);
            if (isKeyboard(device.id) && !settings.mono) {
                this.#showKeyboard(device.id, zone, dt);
                continue;
            }
            zone.colors = null;
            zone.weights ??= device.sector
                ? sectorWeights(device.sector)
                : lampWeights(device, screenSize(settings.screenInches, this.#aspect));
            zone.current = smooth(zone.current, this.#pick(zone, 0, settings.mono ? null : zone.weights), dt, settings.smoothing);
            const light = screenToLight(zone.current, settings, zone.white);
            zone.white = light.white;
            if (this.#identifying.has(device.id)) continue;
            if (isKeyboard(device.id)) this.asus.show(device.id, screenToKeyboard(zone.current, settings));
            else if (this.#isPc(device.id)) this.asus.show(device.id, pcColor(light), true);
            else this.strip.lamps.get(device.id).apply(light.white ? whiteState(light.v * WHITE_SCALE) : colourState(light));
        }
        this.emit('preview', this.#preview());
    }

    // Цвет клеток экрана выбранным способом. index - номер зоны внутри устройства.
    #pick(zone, index, weights) {
        const average = zoneColor(this.#grid, weights);
        if (!this.settings.dominant) return average;
        zone.groups ??= [];
        const {color, group} = dominantColor(this.#grid, weights, average, zone.groups[index] ?? null);
        zone.groups[index] = group;
        return color;
    }

    #showKeyboard(id, zone, dt) {
        zone.colors = keyboardWeights.map((weights, i) =>
            smooth(zone.colors?.[i], this.#pick(zone, i, weights), dt, this.settings.smoothing));
        zone.current = [0, 1, 2].map(k => zone.colors.reduce((sum, color) => sum + color[k], 0) / zone.colors.length);
        if (this.#identifying.has(id)) return;
        this.asus.show(id, zone.colors.map(color => screenToKeyboard(color, this.settings)));
    }

    #changed() {
        this.emit('change', this.state());
    }
}
