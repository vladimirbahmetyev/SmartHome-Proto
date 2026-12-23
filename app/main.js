import {app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Tray} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {Engine} from '../engine.js';
import {probe, scan} from '../ledStripAdapter/discovery.js';
import {cleanDevice, projectSecrets, readSecrets} from '../ledStripAdapter/index.js';

const here = import.meta.dirname;
const asset = name => path.join(here, 'assets', name);
const settingsFile = path.join(app.getPath('userData'), 'settings.json');
const secretsFile = path.join(app.getPath('userData'), 'secrets.json');
const uiFile = path.join(here, 'ui', 'index.html');

const loginItem = {
    name: 'SmartHome Ambilight',
    path: process.execPath,
    args: app.isPackaged ? ['--hidden'] : [app.getAppPath(), '--hidden'],
};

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
        device = cleanDevice({...input, key: input?.key || old?.key, x: old?.x, y: old?.y}, engine.devices.length);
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
    if (current) Object.assign(device, {x: current.x, y: current.y});
    engine.setDevices(current ? engine.devices.map(d => d === current ? device : d) : [...engine.devices, device]);
    writeJson(secretsFile, engine.devices);
    return {ok: true, id: device.id};
}

function saveSettings() {
    clearTimeout(saveTimer);
    writeJson(settingsFile, engine.settings);
    if (moved) writeJson(secretsFile, engine.devices);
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

function showWindow() {
    if (!window) {
        window = new BrowserWindow({
            width: 920,
            height: 620,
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
    const {settings, devices} = engine.state();
    const online = devices.filter(d => d.connected).length;
    const auto = autostart();
    // Меню пересоздаём только при реальном изменении, иначе открытое меню закрывалось бы.
    const key = JSON.stringify([settings.power, settings.mode, online, devices.length, auto]);
    if (key === trayKey) return;
    trayKey = key;

    const mode = (id, label) => ({
        label, type: 'radio', checked: settings.mode === id, click: () => update({mode: id, power: true}),
    });
    tray.setToolTip(`Подсветка: ${settings.power ? 'включена' : 'выключена'}, ламп на связи ${online}/${devices.length}`);
    tray.setContextMenu(Menu.buildFromTemplate([
        {label: 'Открыть', click: showWindow},
        {type: 'separator'},
        {label: settings.power ? 'Выключить ленту' : 'Включить ленту', click: () => update({power: !settings.power})},
        {type: 'separator'},
        mode('screen', 'Цвет с монитора'),
        mode('color', 'Один цвет'),
        mode('white', 'Белый свет'),
        {type: 'separator'},
        {label: 'Запускать вместе с Windows', type: 'checkbox', checked: auto, click: item => setAutostart(item.checked)},
        {label: 'Выход', click: () => app.quit()},
    ]));
}

function start() {
    engine = new Engine(loadSettings(), loadDevices());
    tray = new Tray(nativeImage.createFromPath(asset('tray.png')));
    tray.on('click', showWindow);

    engine.on('change', publish);
    engine.on('preview', preview => {
        if (window?.isVisible()) window.webContents.send('preview', preview);
    });
    ipcMain.handle('state', fullState);
    ipcMain.on('update', (_event, patch) => update(patch));
    ipcMain.handle('scan', () => scan());
    ipcMain.handle('device:save', (_event, device, force) => saveDevice(device, force === true));
    ipcMain.handle('device:remove', (_event, id) => {
        engine.setDevices(engine.devices.filter(d => d.id !== id));
        writeJson(secretsFile, engine.devices);
    });
    ipcMain.on('device:move', (_event, id, x, y) => {
        engine.moveDevice(id, x, y);
        moved = true;
        saveSoon();
    });
    ipcMain.on('device:identify', (_event, id) => engine.identify(id));
    ipcMain.on('autostart', (_event, on) => setAutostart(on === true));

    updateTray();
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
        engine.stop();
    });
    app.whenReady().then(start).catch(error => {
        dialog.showErrorBox('Подсветка не запустилась', error.message);
        app.exit(1);
    });
}
