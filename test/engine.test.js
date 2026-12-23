import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {averageColor, frameGrid, lampWeights, rgbToHsv, screenSize, smooth, zoneColor} from '../displayAdapter/color.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {parseBroadcast} from '../ledStripAdapter/discovery.js';
import {cleanDevice, colourState, readSecrets, whiteState} from '../ledStripAdapter/index.js';
import {DEFAULTS, Engine, cleanSettings, screenToLight} from '../engine.js';

const require = createRequire(import.meta.url);

function frame(width, height, pixel) {
    const data = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
    return {data, width, height};
}

test('однотонный кадр даёт свой цвет, порядок каналов RGB', () => {
    assert.deepEqual(averageColor(frame(480, 270, () => [200, 100, 50])).map(Math.round), [200, 100, 50]);
});

test('чёрные полосы не затемняют цвет', () => {
    const color = averageColor(frame(480, 270, (x, y) => y < 40 || y >= 230 ? [0, 0, 0] : [200, 100, 50]));
    assert.deepEqual(color.map(Math.round), [200, 100, 50]);
});

test('чёрный кадр не ломает расчёт', () => {
    assert.deepEqual(averageColor(frame(480, 270, () => [0, 0, 0])), [0, 0, 0]);
});

test('насыщенные пиксели важнее серых', () => {
    const [r, g] = averageColor(frame(480, 270, x => x < 240 ? [128, 128, 128] : [255, 0, 0]));
    assert.ok(r - g > 180, `${r} ${g}`);
});

test('HSV и формат Tuya', () => {
    assert.deepEqual(rgbToHsv([0, 0, 255]), {h: 240, s: 1, v: 1});
    assert.deepEqual(colourState({h: 0, s: 1, v: 1}), {21: 'colour', 24: '000003e803e8'});
    assert.equal(colourState({h: 359.9, s: 1, v: 1})[24], '000003e803e8');
    assert.deepEqual(whiteState(0), {21: 'white', 22: 10});
});

test('сглаживание движется к цели, 0 мс - мгновенно', () => {
    const [x] = smooth([0], [100], 100, 300);
    assert.ok(x > 25 && x < 30);
    assert.deepEqual(smooth([0], [100], 100, 0), [100]);
});

test('порог белого с зазором', () => {
    const rgb = [200, 180, 172];   // насыщенность 0.14
    assert.equal(screenToLight(rgb, DEFAULTS, false).white, false);
    assert.equal(screenToLight(rgb, DEFAULTS, true).white, true);
});

test('яркость следует за экраном и не выходит за границы', () => {
    const v = rgb => screenToLight(rgb, DEFAULTS, false).v;
    assert.ok(v([0, 0, 0]) >= 0.05 && v([80, 0, 0]) < v([160, 0, 0]) && v([255, 0, 0]) <= 1);
});

test('усиление делает сцену ярче, но не выходит за потолок', () => {
    const v = (rgb, patch) => screenToLight(rgb, {...DEFAULTS, ...patch}, false).v;
    assert.ok(v([52, 43, 30]) > v([52, 43, 30], {gain: 100}) * 1.4);
    assert.ok(v([255, 0, 0], {gain: 500, brightness: 60}) <= 0.6);
    assert.ok(v([10, 0, 0]) < 0.25);
});

test('мусор в настройках отбрасывается', () => {
    assert.deepEqual(cleanSettings({mode: 'x', color: 'red', brightness: 500, power: 'да', extra: 1}), {brightness: 100});
    assert.deepEqual(cleanSettings(null), {});
});

function fakeStrip() {
    const calls = [];
    const lamps = new Map();
    const strip = Object.assign(new EventEmitter(), {
        lamps, setPower: on => calls.push(on), close() {},
        setDevices(devices) {
            const added = devices.filter(d => !lamps.has(d.id)).map(d => ({
                connected: true, apply: s => calls.push({id: d.id, ...s}), setPower() {}, connect() {}, id: d.id,
            }));
            [...lamps.keys()].filter(id => !devices.some(d => d.id === id)).forEach(id => lamps.delete(id));
            added.forEach(lamp => lamps.set(lamp.id, lamp));
            return added;
        },
    });
    return {strip, calls};
}
const lamp = {id: 'a', key: '0123456789abcdef', ip: '192.0.2.1'};

test('режимы и питание доходят до ламп', () => {
    const {strip, calls} = fakeStrip();
    const engine = new Engine({mode: 'white', brightness: 40}, [cleanDevice(lamp)], strip);
    engine.update({mode: 'color', color: '#00ff00'});
    engine.update({power: false});
    assert.deepEqual(calls[0], {id: 'a', 21: 'white', 22: 400});
    assert.deepEqual(calls[1], {id: 'a', 21: 'colour', 24: '007803e80190'});
    assert.equal(calls[2], false);
});

test('лампы добавляются, двигаются и удаляются на ходу; ключ не попадает в окно', () => {
    const {strip} = fakeStrip();
    const engine = new Engine({mode: 'white'}, [], strip);
    engine.setDevices([cleanDevice(lamp, 0), cleanDevice({...lamp, id: 'b'}, 1)]);
    engine.moveDevice('b', 3, 4);
    engine.moveDevice('b', NaN, 0);
    const {devices} = engine.state();
    assert.deepEqual(devices.map(d => [d.id, d.x, d.y]), [['a', -0.5, 0], ['b', 0.6, 0.8]]);
    assert.ok(!JSON.stringify(engine.state()).includes(lamp.key));
    engine.setDevices(engine.devices.slice(1));
    assert.deepEqual(engine.state().devices.map(d => d.id), ['b']);
});

test('лампа берёт цвет ближней части экрана, издалека цвета сближаются', () => {
    const grid = frameGrid(frame(480, 270, x => x < 240 ? [255, 0, 0] : [0, 0, 255]));
    const screen = screenSize(27, 16 / 9);
    const at = (x, y) => zoneColor(grid, lampWeights({x, y}, screen));
    const near = at(-0.35, 0), far = at(-1, 0), center = at(0, 0), right = at(0.35, 0);
    assert.ok(near[0] > near[2] * 4, String(near));
    assert.ok(right[2] > right[0] * 4, String(right));
    assert.ok(far[0] > far[2] && far[0] < near[0], String(far));
    assert.ok(Math.abs(center[0] - center[2]) < 1, String(center));
});

test('описание лампы и файл с ключами проверяются', () => {
    assert.throws(() => cleanDevice({...lamp, key: 'short'}), /16 символов/);
    assert.throws(() => cleanDevice({...lamp, ip: '300.1.1.1'}), /IP/);
    assert.throws(() => cleanDevice({...lamp, id: ' '}), /ID/);
    assert.equal(cleanDevice({...lamp, version: 3.4}).version, '3.4');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
    const file = path.join(dir, 's.json');
    const read = text => { fs.writeFileSync(file, text); return readSecrets(file); };
    try {
        assert.deepEqual(read('\uFEFF' + JSON.stringify([lamp])), [cleanDevice(lamp, 0)]);
        assert.throws(() => read('{oops'), /не JSON/);
        assert.throws(() => read('{}'), /список ламп/);
    } finally {
        fs.rmSync(dir, {recursive: true});
    }
});

test('объявление лампы в сети разбирается, мусор игнорируется', () => {
    const {UDP_KEY} = require('tuyapi/lib/config');
    const {MessageParser} = require('tuyapi/lib/message-parser');
    const packet = new MessageParser({key: UDP_KEY, version: '3.3'})
        .encode({data: {gwId: 'x1', ip: '192.0.2.7', version: '3.3'}, encrypted: true, commandByte: 19, sequenceN: 1});
    assert.deepEqual(parseBroadcast(packet), {id: 'x1', ip: '192.0.2.7', version: '3.3'});
    assert.equal(parseBroadcast(Buffer.from('hello')), null);
});
