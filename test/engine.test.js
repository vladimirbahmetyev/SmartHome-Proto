import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {KEYBOARD_ZONES, SECTORS, averageColor, dominantColor, frameGrid, keyboardWeights, lampWeights, rgbToHsv, screenSize, sectorWeights, smooth, zoneColor} from '../displayAdapter/color.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {parseBroadcast} from '../ledStripAdapter/discovery.js';
import {cleanDevice, colourState, readSecrets, whiteState} from '../ledStripAdapter/index.js';
import {RemoteServer, createToken} from '../remote/index.js';
import {cleanOutside, hasIpHost, isPrivate} from '../remote/net.js';
import {parseRouter} from '../remote/router.js';
import {PassThrough} from 'node:stream';
import {AsusLights, cleanAsusDevice} from '../asusAdapter/index.js';
import {SleepGuard} from '../asusAdapter/sleep.js';
import {DEFAULTS, screenToKeyboard, Engine, cleanSettings, screenToLight} from '../engine.js';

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

test('сектор повторяет только свой край экрана', () => {
    const color = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];   // лево, право, верх, низ
    const grid = frameGrid(frame(480, 270, (x, y) => y < 60 ? color[2] : y >= 210 ? color[3] : x < 90 ? color[0] : x >= 390 ? color[1] : [255, 255, 255]));
    const at = sector => zoneColor(grid, sectorWeights(sector)).map(Math.round);
    assert.deepEqual(['left', 'right', 'top', 'bottom'].map(at), color);
    for (const sector of SECTORS) assert.ok(sectorWeights(sector).some(w => w > 0), sector);
});

test('клавиатура: зоны слева направо, место закреплено, недостающее устройство ищем заново', async () => {
    const grid = frameGrid(frame(480, 270, (x, y) => y < 180 ? [255, 255, 255] : x < 240 ? [255, 0, 0] : [0, 0, 255]));
    const zones = keyboardWeights.map(w => zoneColor(grid, w).map(Math.round));
    assert.equal(zones.length, KEYBOARD_ZONES);
    assert.deepEqual([zones[0], zones.at(-1)], [[255, 0, 0], [0, 0, 255]]);

    const runs = [];
    const run = (mode, any) => {
        const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), text: ''});
        child.stdin.on('data', d => { child.text += d; });
        runs.push({mode, any, child});
        return child;
    };
    const {strip} = fakeStrip();
    const engine = new Engine({mode: 'color', pcLights: true, smoothing: 0}, [], strip, new AsusLights([], run));
    engine.capture.start = engine.capture.stop = () => {};
    engine.update({mode: 'screen'});
    const {child} = runs[1];
    child.stdout.write('@device asus-keyboard 114\n@ready\n');
    await new Promise(resolve => setTimeout(resolve, 20));
    engine.moveDevice('asus-keyboard', 0.9, 0);
    engine.placeDevice('asus-keyboard', 'top');
    const {x, y, sector} = engine.asus.devices[0];
    assert.deepEqual([x, y, sector], [0, 0.48, null]);
    engine.capture.onFrame(grid, 16 / 9);
    engine.start();
    await new Promise(resolve => setTimeout(resolve, 150));
    engine.stop();
    const colors = child.text.trim().split('\n').at(-1).split(' ').slice(1);
    assert.equal(colors.length, KEYBOARD_ZONES);
    assert.match(colors[0], /^[0-9a-f]{2}0000$/);
    assert.match(colors.at(-1), /^0000[0-9a-f]{2}$/);
});

test('один цвет на всё: место на сцене не влияет', async () => {
    const {strip, calls} = fakeStrip();
    const engine = new Engine({mode: 'color', smoothing: 0}, [cleanDevice({...lamp, sector: 'left'}, 0), cleanDevice({...lamp, id: 'b', sector: 'right'}, 1)], strip);
    engine.capture.start = () => {};   // кадры подаём сами
    engine.capture.stop = () => {};
    const colors = async mono => {
        engine.update({mode: 'screen', mono});
        calls.length = 0;
        await new Promise(resolve => setTimeout(resolve, 250));
        return ['a', 'b'].map(id => calls.findLast(c => c.id === id)[24]);
    };
    engine.capture.onFrame(frameGrid(frame(480, 270, x => x < 200 ? [255, 0, 0] : [0, 0, 255])), 16 / 9);
    engine.start();
    try {
        const [left, right] = await colors(false);
        assert.notEqual(left, right);
        const [a, b] = await colors(true);
        assert.equal(a, b);
    } finally {
        engine.stop();
    }
});

test('лампа ставится в сектор, а сдвиг возвращает свободное место', () => {
    const {strip} = fakeStrip();
    const engine = new Engine({mode: 'white'}, [cleanDevice(lamp, 0)], strip);
    const sector = () => engine.state().devices[0].sector;
    assert.equal(sector(), null);
    engine.placeDevice('a', 'top-left');
    engine.placeDevice('a', 'constructor');
    engine.placeDevice('нет такой', 'top');
    assert.equal(sector(), 'top-left');
    assert.equal(cleanDevice({...engine.devices[0]}).sector, 'top-left');
    assert.equal(cleanDevice({...lamp, sector: 'x'}).sector, null);
    engine.moveDevice('a', 0.1, 0.2);
    assert.equal(sector(), null);
});

test('подсветка ПК: тумблер, цвета, исключение устройства, падение помощника', async () => {
    const started = [];
    const run = mode => {
        const child = Object.assign(new EventEmitter(), {mode, stdin: new PassThrough(), stdout: new PassThrough(), text: '', ended: false});
        child.stdin.on('data', d => { child.text += d; });
        child.stdin.on('end', () => { child.ended = true; });
        started.push(child);
        return child;
    };
    const soon = () => new Promise(resolve => setTimeout(resolve, 20));
    const {strip} = fakeStrip();
    const engine = new Engine({mode: 'color', color: '#ff0000', brightness: 50}, [cleanDevice(lamp)], strip, new AsusLights([], run));
    try {
        assert.equal(started.length, 0);   // по умолчанию подсветкой ПК управляет Armoury Crate
        assert.equal(engine.state().devices.length, 1);

        engine.update({pcLights: true});
        const [usb, sdk] = started;
        usb.stdout.write('мусор модуля\n@device asus-board 3\n@device asus-header2 120\n@rea');
        usb.stdout.write('dy\n');
        await soon();
        assert.equal(usb.text, 'asus-board 800000\nasus-header2 800000\n');
        assert.equal(engine.state().pc.searching, true);
        sdk.stdout.write('@device asus-mouse 9\n@ready\n');
        await soon();
        assert.equal(sdk.text, 'asus-mouse 800000\n');
        assert.deepEqual(engine.state().devices.map(d => [d.id, d.connected]), [['a', true], ['asus-pc', true], ['asus-mouse', true]]);

        usb.text = '';
        engine.updatePcDevice('asus-header2', {used: false, name: ' Пусто '});
        engine.update({color: '#0000ff'});
        engine.placeDevice('asus-pc', 'right');
        await soon();
        assert.equal(usb.text, 'asus-header2 000000\nasus-board 000080\n');
        const saved = engine.asus.devices.find(d => d.id === 'asus-header2');
        assert.deepEqual([saved.name, saved.used], ['Пусто', false]);
        assert.deepEqual(engine.state().devices.find(d => d.id === 'asus-pc').parts.map(d => d.used), [true, false]);
        const old = new AsusLights([{id: 'asus-board', sector: 'top'}, {id: 'asus-vga', sector: 'right'}]);
        assert.equal(old.placed[0].sector, 'right');   // переход со старой версии

        assert.equal(cleanAsusDevice({id: 'asus-ring'}).part, true);   // кольцо помпы внутри корпуса

        const inside = new AsusLights([], run);
        inside.setEnabled(true);
        const [hid, , ram] = started.slice(-3);
        hid.stdout.write('@device asus-ring 1\n@ready\n');
        ram.stdout.write('@setup asus-ram\n@ready\n');
        await soon();
        assert.equal(inside.memorySetup, true);
        let time = 0;
        inside.now = () => time;
        const ringGets = async (rgb, live, text) => {
            hid.text = '';
            inside.show('asus-pc', rgb, live);
            await soon();
            assert.equal(hid.text, text && `asus-ring ${text}\n`);
        };
        await ringGets([255, 0, 0], false, 'ff0000');
        await ringGets([250, 0, 0], true, 'fa0000 @ff');
        await ringGets([220, 30, 0], true, '');            // мелкая перемена
        await ringGets([0, 250, 0], true, '00fa00 @d2');   // частые перемены - слабее
        for (let i = 0; i < 8; i++) inside.show('asus-pc', i % 2 ? [0, 250, 0] : [0, 0, 250], true);
        await soon();
        assert.ok(hid.text.endsWith('asus-ring 00fa00 @40\n'));
        time = 10001;
        await ringGets([0, 250, 0], true, '00fa00 @ff');   // успокоилось - полная яркость
        await ringGets([0, 0, 255], false, '0000ff');

        inside.restart('ram');   // помощника с правами поставили
        assert.equal(ram.stdin.writableEnded, true);
        const worker = started.at(-1);
        worker.stdout.write('@device asus-ram 1\n@ready\n');
        await soon();
        assert.equal(inside.memorySetup, false);
        inside.show('asus-pc', [0, 250, 0], true);
        await soon();
        assert.equal(worker.text, 'asus-ram 00fa00\n');
        inside.close();

        sdk.emit('exit', 1);
        assert.equal(engine.state().devices.find(d => d.id === 'asus-mouse').connected, false);
        assert.equal(engine.state().devices[0].connected, true);

        engine.update({power: false});
        await soon();
        assert.ok(usb.text.endsWith('asus-board 000000\n'));
        engine.update({pcLights: false});
        await soon();
        assert.equal(usb.ended, true);
        assert.equal(engine.state().devices.length, 1);
    } finally {
        engine.stop();
    }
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

test('управление с телефона: без ключа нельзя, с ключом только разрешённое', async () => {
    const calls = [];
    const server = new RemoteServer({
        getState: () => ({ok: true}), port: 0, actions: {update: patch => calls.push(patch)},
    });
    const token = createToken();
    const ready = new Promise(resolve => server.once('change', resolve));
    server.start(token);
    await ready;
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const get = (url, headers) => fetch(base + url, {headers, redirect: 'manual'});
        for (const url of ['/', '/api/state', '/api/events', '/renderer.js', '/?k=wrong']) assert.equal((await get(url)).status, 401, url);
        assert.equal((await get('/api/state', {Cookie: 'ambilight=wrong'})).status, 401);

        const login = await get(`/?k=${token}`);
        assert.equal(login.status, 303);
        const Cookie = login.headers.get('set-cookie').split(';')[0];
        assert.equal((await get('/', {Cookie})).status, 200);
        assert.deepEqual(await (await get('/api/state', {Cookie})).json(), {ok: true});
        assert.equal((await get('/../package.json', {Cookie})).status, 404);
        assert.equal((await get('/ping')).status, 204);
        for (const url of ['/icon.png', '/touch-icon.png', '/manifest.json']) assert.equal((await get(url)).status, 200, url);
        assert.equal(login.headers.get('location'), `/#k=${token}`);   // ярлык на телефоне войдёт и без cookie

        const post = (body, type = 'application/json') => fetch(`${base}/api/call`, {
            method: 'POST', headers: {Cookie, 'Content-Type': type}, body: JSON.stringify(body),
        }).then(r => r.status);
        assert.equal(await post({name: 'update', args: [{power: false}]}), 204);
        assert.equal(await post({name: 'constructor', args: []}), 404);
        assert.equal(await post({name: 'update', args: [{}]}, 'text/plain'), 415);
        assert.deepEqual(calls, [{power: false}]);
    } finally {
        server.stop();
    }
});

test('адреса домашней сети', () => {
    assert.deepEqual(['192.168.0.5', '10.1.1.1', '172.20.0.1', '127.0.0.1'].map(isPrivate), [true, true, true, true]);
    assert.deepEqual(['8.8.8.8', '25.21.1.1', '172.32.0.1', '::1', ''].map(isPrivate), [false, false, false, false, false]);
});

test('сочность клавиатуры: цвет ярче и насыщеннее, серое и потолок яркости на месте', () => {
    const settings = {...DEFAULTS, gain: 100, saturation: 100, brightness: 60};
    const at = (rgb, keyboardBoost) => rgbToHsv(screenToKeyboard(rgb, {...settings, keyboardBoost}));
    const plain = at([90, 60, 50], 100), rich = at([90, 60, 50], 200);
    assert.ok(rich.s > plain.s * 1.3 && rich.v > plain.v * 1.3, JSON.stringify([plain, rich]));
    assert.ok(Math.abs(rich.h - plain.h) < 1);
    assert.ok(at([120, 126, 131], 300).s < 0.11);   // асфальт остаётся белым, а не голубым
    assert.ok(at([255, 40, 40], 300).v <= 0.6 + 1e-9);
    assert.ok(Math.abs(at([0, 0, 0], 300).v - 0.05) < 1e-9);
});

test('мышь и клавиатура не спят, только пока подсветка ПК включена; прежний таймер помним до возврата', async () => {
    const runs = [];
    const run = (mode, saved) => {
        const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough()});
        runs.push({mode, saved, child});
        return child;
    };
    const guard = new SleepGuard(run, {'asus-mouse': 3, 'asus-keyboard': 255, bad: 1});
    assert.deepEqual(guard.saved, {'asus-mouse': 3});
    const {strip} = fakeStrip();
    const engine = new Engine({mode: 'color', keepAwake: true}, [], strip, new AsusLights([], null), guard);
    assert.equal(runs.length, 0);
    engine.update({pcLights: true});
    assert.deepEqual([runs[0].mode, runs[0].saved], ['awake', 'asus-mouse=3']);
    const {child} = runs[0];
    child.stdout.write('@sleep asus-keyboard 2\n@awake asus-keyboard\n');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(guard.saved, {'asus-mouse': 3, 'asus-keyboard': 2});
    engine.update({power: false});
    assert.ok(child.stdin.writableEnded);
    child.stdout.write('@restored asus-keyboard\n');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(guard.saved, {'asus-mouse': 3});   // мышь спала: её таймер вернём позже
    engine.update({power: true});
    assert.equal(runs[1].saved, 'asus-mouse=3');
    engine.stop();
    assert.ok(runs[1].child.stdin.writableEnded);
});

test('преобладающий цвет: не смешивает, серое остаётся серым, яркость как у среднего', () => {
    const pick = (pixel, previous = null) => {
        const grid = frameGrid(frame(480, 270, pixel));
        const average = zoneColor(grid);
        const {color, group} = dominantColor(grid, null, average, previous);
        return {...rgbToHsv(color), group, average: rgbToHsv(average)};
    };
    const mix = pick(x => x < 260 ? [220, 20, 20] : [20, 20, 220]);
    assert.ok(mix.h < 5 || mix.h > 355, JSON.stringify(mix));   // красный, а не фиолетовый
    assert.ok(mix.s > 0.85 && Math.abs(mix.v - mix.average.v) < 0.01);

    const asphalt = pick((x, y) => (x + y) % 5 ? [88, 94, 102] : [70, 82, 98]);
    assert.equal(asphalt.s, 0);
    assert.ok(pick(x => x < 400 ? [90, 96, 104] : [40, 70, 110]).s === 0);   // немного синих теней
    assert.ok(pick(x => x < 330 ? [90, 96, 104] : [230, 30, 20]).s > 0.8);   // крупная красная машина заметнее
    assert.deepEqual(pick(() => [0, 0, 0]).v, 0);

    // Почти равные цвета: остаёмся на прежнем, цвет не мигает.
    const red = pick(x => x < 250 ? [220, 20, 20] : [20, 20, 220]).group;
    const kept = pick(x => x < 230 ? [220, 20, 20] : [20, 20, 220], red);
    assert.equal(kept.group, red);
    assert.notEqual(pick(x => x < 120 ? [220, 20, 20] : [20, 20, 220], red).group, red);
});

test('доступ через роутер: свой адрес роутера пускаем, чужие имена и адреса нет', () => {
    assert.equal(cleanOutside(' 192.168.1.50 '), '192.168.1.50');
    for (const bad of ['', '127.0.0.1', '8.8.8.8', 'evil.com', null]) assert.equal(cleanOutside(bad), null);
    const from = host => ({headers: {host}});
    assert.equal(hasIpHost(from('192.168.1.50:8787'), '192.168.1.50'), true);
    assert.equal(hasIpHost(from('192.168.1.50:8787')), false);
    assert.equal(hasIpHost(from('evil.com'), '192.168.1.50'), false);

    const xml = (type, url) => `<service><serviceType>${type}</serviceType><controlURL>${url}</controlURL></service>`;
    const wan = 'urn:schemas-upnp-org:service:WANIPConnection:1';
    const at = 'http://192.168.0.1:1900/root.xml';
    assert.deepEqual(parseRouter(xml('urn:other', '/a') + xml(wan, '/ctl'), at), {type: wan, url: 'http://192.168.0.1:1900/ctl'});
    assert.equal(parseRouter(xml(wan, 'http://8.8.8.8/ctl'), at), null);
});
