import {EventEmitter} from 'node:events';
import {ScreenCapture} from './displayAdapter/index.js';
import {gridPreview, hexToRgb, lampWeights, rgbToHsv, screenSize, smooth, zoneColor} from './displayAdapter/color.js';
import {LedStrip, clampPosition, colourState, whiteState} from './ledStripAdapter/index.js';

export const DEFAULTS = {
    power: true,
    mode: 'screen',        // screen - цвет с монитора, color - один цвет, white - белый свет
    color: '#ff7a3c',
    brightness: 100,       // %, общий потолок яркости
    gain: 230,             // %, усиление яркости картинки (только режим screen)
    minBrightness: 5,      // %, на чёрном экране (только режим screen)
    saturation: 130,       // %, усиление насыщенности (только режим screen)
    smoothing: 300,        // мс, плавность перехода (только режим screen)
    screenInches: 27,      // диагональ монитора, задаёт масштаб сцены
};

const LIMITS = {brightness: [1, 100], gain: [100, 500], minBrightness: [1, 50], saturation: [50, 200], smoothing: [0, 2000], screenInches: [10, 100]};
const MODES = ['screen', 'color', 'white'];

const TICK = 100;                // мс, как часто обновляем лампы
const TO_WHITE = 0.10;           // ниже этой насыщенности - белый канал
const TO_COLOUR = 0.18;          // выше этой - обратно в цвет; зазор убирает мигание
const WHITE_SCALE = 0.5;         // белый канал заметно ярче цветного
const BRIGHTNESS_CURVE = 0.7;    // приподнимает средние тона: средняя яркость кадра редко высокая

// Оставляет только известные поля с допустимыми значениями.
export function cleanSettings(input) {
    const out = {};
    if (typeof input?.power === 'boolean') out.power = input.power;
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

export class Engine extends EventEmitter {
    #grid = null;
    #aspect = 16 / 9;
    #zones = new Map();         // id -> {weights, current, white}
    #identifying = new Set();
    #lastTick = 0;
    #timer = null;

    constructor(settings = {}, devices = [], strip = new LedStrip()) {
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
        this.setDevices(devices);
    }

    start() {
        this.#lastTick = performance.now();
        this.#timer = setInterval(() => this.#tick(), TICK);
    }

    stop() {
        clearInterval(this.#timer);
        this.capture.stop();
        this.strip.close();
    }

    update(patch) {
        const clean = cleanSettings(patch);
        Object.assign(this.settings, clean);
        if ('power' in clean) this.strip.setPower(clean.power);
        if ('screenInches' in clean) this.#zones.forEach(zone => { zone.weights = null; });
        this.#sync();
        this.#changed();
    }

    setDevices(devices) {
        this.devices = devices;
        for (const id of this.#zones.keys()) {
            if (!devices.some(d => d.id === id)) this.#zones.delete(id);
        }
        for (const {id} of devices) {
            if (!this.#zones.has(id)) this.#zones.set(id, {weights: null, current: null, white: false});
        }
        const added = this.strip.setDevices(devices);
        added.forEach(lamp => lamp.setPower(this.settings.power));
        this.#sync();
        added.forEach(lamp => lamp.connect());
        this.#changed();
    }

    moveDevice(id, x, y) {
        const device = this.devices.find(d => d.id === id);
        if (!device || !Number.isFinite(x) || !Number.isFinite(y)) return;
        Object.assign(device, clampPosition(x, y));
        this.#zones.get(id).weights = null;
    }

    // Мигает лампой, чтобы понять, какая это из списка.
    async identify(id) {
        const lamp = this.strip.lamps.get(id);
        if (!lamp?.connected || lamp.turnedOffOutside || !this.settings.power || this.#identifying.has(id)) return;
        this.#identifying.add(id);
        for (let i = 0; i < 6; i++) {
            lamp.apply(colourState({h: 120, s: 1, v: i % 2 ? 0.05 : 1}));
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
            devices: this.devices.map(({id, name, ip, version, x, y}) => {
                const lamp = this.strip.lamps.get(id);
                return {id, name, ip, version, x, y, connected: !!lamp?.connected, turnedOffOutside: !!lamp?.turnedOffOutside};
            }),
            captureError: this.captureError,
            preview: this.#preview(),
        };
    }

    #preview() {
        const {mode, color} = this.settings;
        const same = mode === 'color' ? hexToRgb(color) : mode === 'white' ? [255, 244, 229] : null;
        return {
            lamps: Object.fromEntries([...this.#zones].map(([id, {current}]) => [id, same ?? (current ?? [0, 0, 0]).map(Math.round)])),
            screen: this.#grid && gridPreview(this.#grid),
        };
    }

    #sync() {
        const {power, mode, color, brightness} = this.settings;
        if (power && mode === 'screen') {
            this.capture.start();
            return;
        }
        this.capture.stop();
        this.captureError = null;
        this.#grid = null;
        this.#zones.forEach(zone => { zone.current = null; });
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
        for (const device of this.devices) {
            const zone = this.#zones.get(device.id);
            zone.weights ??= lampWeights(device, screenSize(settings.screenInches, this.#aspect));
            zone.current = smooth(zone.current, zoneColor(this.#grid, zone.weights), dt, settings.smoothing);
            const light = screenToLight(zone.current, settings, zone.white);
            zone.white = light.white;
            if (this.#identifying.has(device.id)) continue;
            this.strip.lamps.get(device.id).apply(light.white ? whiteState(light.v * WHITE_SCALE) : colourState(light));
        }
        this.emit('preview', this.#preview());
    }

    #changed() {
        this.emit('change', this.state());
    }
}
