import {app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, Tray} from 'electron';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import {AsusLights, installMemory, runHelper} from '../asusAdapter/index.js';
import {SleepGuard} from '../asusAdapter/sleep.js';
import {Engine} from '../engine.js';
import {LedStrip} from '../ledStripAdapter/index.js';
import {probe, scan} from '../ledStripAdapter/discovery.js';
import {REMOTE_PORT, RemoteServer, createToken} from '../remote/index.js';
import {cleanOutside, networkName} from '../remote/net.js';
import {RouterPort} from '../remote/router.js';
import {cleanDevice, projectSecrets, readSecrets} from '../ledStripAdapter/index.js';

const here = import.meta.dirname;
const asset = name => path.join(here, 'assets', name);
const settingsFile = path.join(app.getPath('userData'), 'settings.json');
const secretsFile = path.join(app.getPath('userData'), 'secrets.json');
const remoteFile = path.join(app.getPath('userData'), 'remote.json');
const asusFile = path.join(app.getPath('userData'), 'asus.json');
const sleepFile = path.join(app.getPath('userData'), 'asus-sleep.json');
const uiFile = path.join(here, 'ui', 'index.html');

const loginItem = {
    name: 'SmartHome Ambilight',
    path: process.execPath,
    args: app.isPackaged ? ['--hidden'] : [app.getAppPath(), '--hidden'],
};

let remote;
let network = null;   // имя сети, в которой компьютер: телефон должен быть в той же
let remoteSettings = {enabled: false, token: null, outside: null};
const routerPort = new RouterPort();
let engine, tray, window, saveTimer, trayKey;
let quitting = false;
let moved = false;

function loadSettings() {
    try {
        return JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    } catch {
        return {};   // первый запуск или повреждённый файл
    }
}

// Ключи не входят в установщик: лампы добавляют в окне, и они хранятся у пользователя.
function loadDevices() {
    if (fs.existsSync(secretsFile)) {
        try {
            return readSecrets(secretsFile);
        } catch (error) {
            const backup = secretsFile.replace(/json$/, 'broken.json');
            fs.renameSync(secretsFile, backup);
            dialog.showErrorBox('Не удалось прочитать список ламп', `${error.message}\n\nФайл сохранён как ${backup}`);
        }
    } else if (!app.isPackaged && fs.existsSync(projectSecrets)) {
        return readSecrets();
    }
    return [];
}

// Помощник может работать ещё минуту после выхода, возвращая управление Armoury Crate.
// Запускаем копию, чтобы он не мешал обновить программу.
function asusHelper() {
    const source = path.join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'build/Release/asus-light.exe');
    if (!fs.existsSync(source)) return null;
    const folder = path.join(app.getPath('userData'), 'helper');
    const name = `asus-light-${createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 12)}.exe`;
    const target = path.join(folder, name);
    fs.mkdirSync(folder, {recursive: true});
    for (const old of fs.readdirSync(folder)) {
        if (old !== name) fs.rm(path.join(folder, old), () => {});   // занятый файл удалим в другой раз
    }
    if (!fs.existsSync(target)) fs.copyFileSync(source, target);
    return target;
}

let asusExe = null;

function loadAsus() {
    let devices = [];
    try {
        devices = JSON.parse(fs.readFileSync(asusFile, 'utf8'));
    } catch {
        // ещё не включали
    }
    let sleep = {};
    try {
        sleep = JSON.parse(fs.readFileSync(sleepFile, 'utf8'));
    } catch {
        // таймер сна не меняли
    }
    const file = asusExe = asusHelper();
    const run = file && runHelper(file);
    const guard = new SleepGuard(run, sleep);
    guard.on('change', () => writeJson(sleepFile, guard.saved));
    return [new AsusLights(Array.isArray(devices) ? devices : [], run), guard];
}

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2));
    fs.renameSync(file + '.tmp', file);   // замена целиком: сбой не оставит половину файла
}

// Добавляет или меняет лампу. force - сохранить, даже если она сейчас не отвечает.
async function saveDevice(input, force) {
    const old = engine.devices.find(d => d.id === input?.originalId);
    let device;
    try {
        device = cleanDevice({...input, key: input?.key || old?.key, x: old?.x, y: old?.y, sector: old?.sector}, engine.devices.length);
    } catch (error) {
        return {error: error.message};
    }
    if (engine.devices.some(d => d.id === device.id && d !== old)) return {error: 'Лампа с таким ID уже добавлена'};

    const sameConnection = old && ['id', 'key', 'ip', 'version'].every(k => old[k] === device[k]);
    if (!sameConnection && !force) {
        try {
            device.ip = await probe(device);
        } catch (error) {
            return {error: error.message, canForce: true};
        }
    }
    // Пока шла проверка, лампу могли передвинуть или удалить: берём свежий список.
    const current = engine.devices.find(d => d.id === input.originalId);
    if (current) Object.assign(device, {x: current.x, y: current.y, sector: current.sector});
    engine.setDevices(current ? engine.devices.map(d => d === current ? device : d) : [...engine.devices, device]);
    writeJson(secretsFile, engine.devices);
    return {ok: true, id: device.id};
}

function saveSettings() {
    clearTimeout(saveTimer);
    writeJson(settingsFile, engine.settings);
    if (moved) {
        writeJson(secretsFile, engine.devices);
        writeJson(asusFile, engine.asus.devices);
    }
    moved = false;
}

// openAtLogin не учитывает своё имя записи, поэтому ищем её сами. enabled = не отключена в Диспетчере задач.
const autostart = () => app.getLoginItemSettings(loginItem).launchItems
    .some(item => item.name === loginItem.name && item.enabled);

function setAutostart(on) {
    app.setLoginItemSettings({...loginItem, openAtLogin: on});
    publish();
}

const fullState = () => ({...engine.state(), autostart: autostart()});

function publish() {
    if (window?.isVisible()) window.webContents.send('state', fullState());
    remote?.sendState();
    updateTray();
}

function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveSettings, 500);
}

function update(patch) {
    engine.update(patch);   // вызовет change -> publish
    saveSoon();
}

function moveDevice(id, x, y) {
    engine.moveDevice(id, x, y);
    moved = true;
    saveSoon();
}

function placeDevice(id, sector) {
    engine.placeDevice(id, sector);
    moved = true;
    saveSoon();
    publish();
}

function updatePcDevice(id, change) {
    engine.updatePcDevice(id, change);
    moved = true;
    saveSoon();
}

// ---------- Управление с телефона ----------
async function findNetwork() {
    network = await networkName() ?? network;
    remote.sendState();
}

function startRemote() {
    remote = new RemoteServer({
        // Телефону не нужны IP ламп: меньше данных уходит в сеть.
        getState: () => {
            const state = fullState();
            return {...state, network: remote.outside ? null : network, devices: state.devices.map(({ip, ...device}) => device)};
        },
        actions: {
            update,
            moveDevice: (id, x, y) => {
                moveDevice(id, x, y);
                publish();
            },
            placeDevice,
            identify: id => engine.identify(id),
        },
    });
    try {
        const saved = JSON.parse(fs.readFileSync(remoteFile, 'utf8'));
        if (typeof saved.token === 'string' && saved.token.length >= 32) remoteSettings = {enabled: saved.enabled === true, token: saved.token, outside: cleanOutside(saved.outside)};
    } catch {
        // ещё не включали
    }
    if (!remoteSettings.enabled) return;
    remote.outside = remoteSettings.outside;
    remote.start(remoteSettings.token);
    if (remoteSettings.outside) routerPort.open(REMOTE_PORT);
    findNetwork();
}

async function changeRemote({enabled, reset, outside} = {}) {
    if (typeof enabled === 'boolean') remoteSettings.enabled = enabled;
    let outsideError = null;
    if (typeof outside === 'string') {
        const address = cleanOutside(outside);
        if (outside.trim() && !address) outsideError = 'Нужен адрес вида 192.168.1.50, не адрес самого компьютера';
        else remoteSettings.outside = address;
    }
    if (reset || !remoteSettings.token) remoteSettings.token = createToken();
    if (typeof enabled === 'boolean' || reset || (typeof outside === 'string' && !outsideError)) {
        writeJson(remoteFile, remoteSettings);
        remote.stop();
        remote.outside = remoteSettings.outside;
        if (remoteSettings.enabled && remoteSettings.outside) await routerPort.open(REMOTE_PORT);
        else await routerPort.close();
        if (remoteSettings.enabled) {
            const ready = new Promise(resolve => remote.once('change', resolve));
            remote.start(remoteSettings.token);
            await ready;
        }
    }
    const link = await remote.link();
    if (link && !network) await findNetwork();
    else if (link) findNetwork();   // окно не ждёт, имя обновится к следующему разу
    const modules = link && QRCode.create(link, {errorCorrectionLevel: 'M'}).modules;
    return {
        enabled: remoteSettings.enabled, error: remote.error, link, network,
        outside: remoteSettings.outside, outsideError: outsideError ?? routerPort.error,
        outsideWorks: !!link && !!remote.outside && await remote.reachable(),
        code: modules && {size: modules.size, data: [...modules.data]},
    };
}

function showWindow() {
    if (!window) {
        window = new BrowserWindow({
            width: 920,
            height: 814,
            useContentSize: true,
            resizable: false,
            maximizable: false,
            fullscreenable: false,
            autoHideMenuBar: true,
            show: false,
            title: 'Подсветка',
            icon: asset('icon.png'),
            webPreferences: {preload: path.join(here, 'preload.cjs')},
        });
        window.removeMenu();
        window.loadFile(uiFile);
        window.once('ready-to-show', () => window.show());
        window.on('show', publish);
        window.on('close', event => {
            if (quitting) return;
            event.preventDefault();   // крестик прячет окно в трей
            window.hide();
        });
        return;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
}

function updateTray() {
    const {settings, devices: all, pc} = engine.state();
    const devices = all.filter(d => d.used);
    const online = devices.filter(d => d.connected).length;
    const auto = autostart();
    // Меню пересоздаём только при реальном изменении, иначе открытое меню закрывалось бы.
    const key = JSON.stringify([settings.power, settings.mode, settings.pcLights, online, devices.length, auto]);
    if (key === trayKey) return;
    trayKey = key;

    const mode = (id, label) => ({
        label, type: 'radio', checked: settings.mode === id, click: () => update({mode: id, power: true}),
    });
    tray.setToolTip(`Подсветка: ${settings.power ? 'включена' : 'выключена'}, на связи ${online}/${devices.length}`);
    tray.setContextMenu(Menu.buildFromTemplate([
        {label: 'Открыть', click: showWindow},
        {type: 'separator'},
        {label: settings.power ? 'Выключить ленту' : 'Включить ленту', click: () => update({power: !settings.power})},
        {type: 'separator'},
        mode('screen', 'Цвет с монитора'),
        mode('color', 'Один цвет'),
        mode('white', 'Белый свет'),
        ...(pc.available ? [{type: 'separator'}, {
            label: 'Синхронизировать подсветку ПК', type: 'checkbox', checked: settings.pcLights, click: item => update({pcLights: item.checked}),
        }] : []),
        {type: 'separator'},
        {label: 'Запускать вместе с Windows', type: 'checkbox', checked: auto, click: item => setAutostart(item.checked)},
        {label: 'Выход', click: () => app.quit()},
    ]));
}

function start() {
    engine = new Engine(loadSettings(), loadDevices(), new LedStrip(), ...loadAsus());
    engine.asus.on('found', () => {
        moved = true;
        saveSoon();
    });
    powerMonitor.on('resume', () => {
        engine.asus.wake();
        if (remoteSettings.enabled) findNetwork();
    });
    tray = new Tray(nativeImage.createFromPath(asset('tray.png')));
    tray.on('click', showWindow);

    engine.on('change', publish);
    engine.on('preview', preview => {
        if (window?.isVisible()) window.webContents.send('preview', preview);
        remote.sendPreview(preview);
    });
    ipcMain.handle('state', fullState);
    ipcMain.on('update', (_event, patch) => update(patch));
    ipcMain.handle('scan', () => scan());
    ipcMain.handle('device:save', (_event, device, force) => saveDevice(device, force === true));
    ipcMain.handle('device:remove', (_event, id) => {
        engine.setDevices(engine.devices.filter(d => d.id !== id));
        writeJson(secretsFile, engine.devices);
    });
    ipcMain.on('device:move', (_event, id, x, y) => moveDevice(id, x, y));
    ipcMain.on('device:place', (_event, id, sector) => placeDevice(id, sector));
    ipcMain.on('device:pc', (_event, id, change) => updatePcDevice(id, change));
    ipcMain.handle('memory', async () => {
        const error = await installMemory(asusExe);
        if (!error) engine.asus.restart('ram');
        return error;
    });
    ipcMain.handle('remote', (_event, change) => changeRemote(change));
    ipcMain.on('device:identify', (_event, id) => engine.identify(id));
    ipcMain.on('autostart', (_event, on) => setAutostart(on === true));

    updateTray();
    startRemote();
    engine.start();
    if (!process.argv.includes('--hidden')) showWindow();
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.setAppUserModelId('com.smarthome.ambilight');   // тот же, что у ярлыков установщика
    app.on('second-instance', () => { if (engine) showWindow(); });
    app.on('window-all-closed', () => {});   // живём в трее
    app.on('before-quit', () => {
        quitting = true;
        if (!engine) return;
        saveSettings();
        remote.stop();
        routerPort.close();   // не успеет - порт закроется сам в течение часа
        engine.stop();
    });
    app.whenReady().then(start).catch(error => {
        dialog.showErrorBox('Подсветка не запустилась', error.message);
        app.exit(1);
    });
}
