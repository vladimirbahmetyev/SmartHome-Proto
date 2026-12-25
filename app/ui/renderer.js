import {openEditor} from './devices.js';

const PRESETS = {
    '#ff2d2d': 'Красный', '#ff7a3c': 'Оранжевый', '#ffc83d': 'Жёлтый', '#2ee66b': 'Зелёный',
    '#22c7ff': 'Голубой', '#3d5bff': 'Синий', '#b13dff': 'Фиолетовый',
};
// Секторы вокруг экрана: столбец и строка относительно монитора
const SECTORS = {
    'top-left': ['слева сверху', -1, -1], top: ['сверху', 0, -1], 'top-right': ['справа сверху', 1, -1],
    left: ['слева', -1, 0], right: ['справа', 1, 0],
    'bottom-left': ['слева снизу', -1, 1], bottom: ['снизу', 0, 1], 'bottom-right': ['справа снизу', 1, 1],
};
const BAND = 0.4;          // м, ширина сектора
const KEY_STEP = 0.01;
const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
const sliders = all('aside > main > .slider > input, section .slider > input');
const {lights} = window;
const isRemote = document.documentElement.classList.contains('remote');

let state;
let scale = 260;           // пикселей в метре, зависит от размера сцены
let selected = null;
let dragging = null;
let arranging = false;     // расставляем лампы по секторам
let listKey = '';
const lampViews = new Map();   // id -> элементы лампы на сцене

const css = rgb => `rgb(${rgb.join(' ')})`;
const distance = ({x, y}) => Math.hypot(x, y);
const onScene = () => state.devices.filter(d => d.used);
const place = device => device.sector ? SECTORS[device.sector][0] : `${Math.round(distance(device) * 100)} см`;
const shines = device => state.settings.power && device.connected && !device.turnedOffOutside;

function deviceStatus(device) {
    if (!device.used) return 'не участвует';
    if (device.pc && !device.connected) return state.pc.searching ? 'ищу…' : 'нет связи';
    if (!device.connected) return 'нет связи';
    return device.turnedOffOutside ? 'выключена извне' : 'на связи';
}

function statusText() {
    const {settings, captureError} = state;
    const devices = onScene();
    if (!devices.length) return 'Добавь первую лампу';
    if (settings.power && captureError) return 'Экран сейчас недоступен, жду…';
    return `На связи: ${devices.filter(d => d.connected).length} из ${devices.length}`;
}

function pcText({available, searching, errors}, on) {
    if (!available || !on) return 'Сейчас ею управляет Armoury Crate';
    if (searching) return 'Ищу устройства ASUS, около 30 секунд…';
    return errors.join('. ');
}

const showValue = input => {
    input.parentElement.querySelector('output').textContent = input.value + input.dataset.unit;
};

// ---------- Сцена ----------
const blockSize = size => Math.max(size, BAND);   // у маленького монитора секторы не должны стать узкими

// Где рисовать лампу, в метрах от центра.
function position(device) {
    if (dragging?.id === device.id && dragging.at) return dragging.at;
    if (!device.sector) return device;
    const [, col, row] = SECTORS[device.sector];
    const {width, height} = state.screen;
    // Соседей по сектору раздвигаем, чтобы было видно каждую лампу.
    const same = onScene().filter(d => d.sector === device.sector);
    const shift = (same.indexOf(device) - (same.length - 1) / 2) * 0.14;
    return {
        x: col * (blockSize(width) + BAND) / 2 + (row ? shift : 0),
        y: row * (blockSize(height) + BAND) / 2 + (row ? 0 : shift),
    };
}

function sectorAt({x, y}) {
    const {width, height} = state.screen;
    const side = (value, size) => Math.abs(value) <= blockSize(size) / 2 ? 0 : Math.sign(value);
    const [col, row] = [side(x, width), side(y, height)];
    return Object.keys(SECTORS).find(key => SECTORS[key][1] === col && SECTORS[key][2] === row) ?? null;
}

function putInSector(id, sector) {
    const device = state.devices.find(d => d.id === id);
    if (!device || device.fixed || !sector) return;
    device.sector = sector;
    lights.placeDevice(id, sector);
    renderScene();
    renderList();
}

function setArranging(on) {
    arranging = on;
    document.documentElement.classList.toggle('arranging', on);
    if (on && !selected) selected = onScene().find(d => !d.fixed)?.id ?? null;
    renderScene();
    renderList();
    if (on && isRemote) $('scene').scrollIntoView({block: 'center', behavior: 'smooth'});
}

function placeLamp(device) {
    const {root, info} = lampViews.get(device.id);
    const {x, y} = position(device);
    root.style.left = `calc(50% + ${x * scale}px)`;
    root.style.top = `calc(50% + ${y * scale}px)`;
    info.textContent = device.pc && !device.sector ? '' : place(device);   // устройства ПК стоят тесно
}

function renderSectors(target) {
    const {screen, devices} = state;
    const box = $('sectors');
    box.hidden = !arranging;
    box.style.gridTemplateColumns = [BAND, blockSize(screen.width), BAND].map(m => `${m * scale}px`).join(' ');
    box.style.gridTemplateRows = [BAND, blockSize(screen.height), BAND].map(m => `${m * scale}px`).join(' ');
    const chosen = target ?? devices.find(d => d.id === selected)?.sector;
    for (const cell of box.children) {
        cell.classList.toggle('chosen', cell.dataset.sector === chosen);
        cell.setAttribute('aria-pressed', cell.dataset.sector === chosen);
    }
}

function moveLamp(id, x, y) {
    const device = state.devices.find(d => d.id === id);
    if (!device) return;
    const k = Math.max(1, Math.hypot(x, y));   // не дальше метра
    device.x = x / k;
    device.y = y / k;
    device.sector = null;
    placeLamp(device);
    lights.moveDevice(id, device.x, device.y);
    showDistance(device);
}

function createLamp(id) {
    const make = (tag, name) => Object.assign(document.createElement(tag), {className: name});
    const root = make('div', 'lamp'), dot = make('button', 'dot'), tag = make('div', 'tag');
    const name = document.createElement('b'), info = document.createElement('span');
    dot.type = 'button';
    tag.append(name, info);
    root.append(make('div', 'glow'), dot, tag);

    dot.onpointerdown = event => {
        const device = state.devices.find(d => d.id === id);
        select(id);
        if (device.fixed || (isRemote && !arranging)) return;   // на телефоне лампу легко задеть при прокрутке
        const {x, y} = position(device);
        dot.setPointerCapture(event.pointerId);
        dragging = {id, dx: x * scale - event.clientX, dy: y * scale - event.clientY};
    };
    dot.onpointermove = event => {
        if (dragging?.id !== id) return;
        const [x, y] = [(event.clientX + dragging.dx) / scale, (event.clientY + dragging.dy) / scale];
        if (!arranging) return moveLamp(id, x, y);
        dragging.at = {x, y};
        placeLamp(state.devices.find(d => d.id === id));
        renderSectors(sectorAt(dragging.at));
    };
    dot.onlostpointercapture = () => {
        const at = dragging?.at;
        dragging = null;
        if (!at) return;
        putInSector(id, sectorAt(at));
        renderScene();   // бросили на экран: лампа возвращается на место
    };
    dot.onfocus = () => select(id);
    dot.onkeydown = event => {
        const [dx, dy] = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[event.key] ?? [];
        if (dx === undefined || arranging || isRemote) return;
        event.preventDefault();
        const device = state.devices.find(d => d.id === id);
        if (device.fixed) return;
        const {x, y} = position(device);
        moveLamp(id, x + dx * KEY_STEP, y + dy * KEY_STEP);
    };
    $('scene').append(root);
    return {root, dot, name, info};
}

function renderScene() {
    const {screen} = state;
    const devices = onScene();
    scale = Math.round(Math.min($('scene').clientWidth, $('scene').clientHeight) * 0.448) || scale;
    $('scene').style.setProperty('--meter', `${scale}px`);
    $('monitor').style.width = `${screen.width * scale}px`;
    $('monitor').style.height = `${screen.height * scale}px`;
    $('hint').textContent = arranging ? 'Выбери устройство и нажми на сектор' : 'Перетащи лампы так, как они стоят вокруг монитора';
    $('hint').hidden = !devices.length || (isRemote && !arranging);
    $('arrange').hidden = !devices.length;
    $('arrange').textContent = arranging ? 'Готово' : isRemote ? 'Изменить расположение' : 'По секторам';
    $('arrange').setAttribute('aria-pressed', arranging);
    $('arrange').classList.toggle('primary', arranging);
    renderSectors();

    for (const [id, view] of lampViews) {
        if (devices.some(d => d.id === id)) continue;
        view.root.remove();
        lampViews.delete(id);
    }
    for (const device of devices) {
        if (!lampViews.has(device.id)) lampViews.set(device.id, createLamp(device.id));
        const {root, dot, name} = lampViews.get(device.id);
        name.textContent = device.name;
        dot.setAttribute('aria-label', device.sector ? `${device.name}, ${place(device)}` : `${device.name}, ${place(device)} от центра`);
        root.classList.toggle('pc-device', !!device.pc);
        root.classList.toggle('keyboard', !!device.fixed);
        root.classList.toggle('dark', !shines(device));
        root.classList.toggle('selected', device.id === selected);
        placeLamp(device);
    }
}

function renderPreview({lamps, zones, screen}) {
    for (const [id, {root}] of lampViews) {
        const colors = zones[id];
        root.style.setProperty('--bar', colors ? `linear-gradient(90deg, ${colors.map(css).join(', ')})` : 'var(--light)');
    }
    for (const [id, rgb] of Object.entries(lamps)) lampViews.get(id)?.root.style.setProperty('--light', css(rgb));
    const canvas = $('monitor');
    const context = canvas.getContext('2d');
    if (!screen) return context.clearRect(0, 0, canvas.width, canvas.height);
    const image = context.createImageData(canvas.width, canvas.height);
    for (let i = 0, k = 0; i < image.data.length; i += 4, k += 3) {
        image.data.set([screen[k], screen[k + 1], screen[k + 2], 255], i);
    }
    context.putImageData(image, 0, 0);
}

// ---------- Список ламп ----------
function showDistance(device) {
    const input = $('distance');
    if (!input || device.id !== selected) return;
    input.value = Math.round(distance(device) * 100);
    showValue(input);
}

function button(text, onclick, className = '') {
    return Object.assign(document.createElement('button'), {type: 'button', textContent: text, onclick, className});
}

function deviceDetails(device) {
    const more = Object.assign(document.createElement('div'), {className: 'more'});
    const where = Object.assign(document.createElement('p'), {
        className: 'note', textContent: device.sector ? `Сектор: ${place(device)}` : `До центра экрана ${place(device)}`,
    });
    const label = Object.assign(document.createElement('label'), {className: 'slider', textContent: 'До центра экрана '});
    const input = Object.assign(document.createElement('input'), {type: 'range', id: 'distance', min: 0, max: 100});
    input.dataset.unit = ' см';
    let direction = null;   // запоминаем направление: у центра его уже не вычислить
    input.onpointerdown = input.onfocus = () => { direction = null; };
    input.oninput = () => {
        const current = state.devices.find(d => d.id === device.id);
        const length = distance(current);
        if (length > 0.02) direction = [current.x / length, current.y / length];
        direction ??= [-1, 0];
        const meters = input.value / 100;
        moveLamp(device.id, direction[0] * meters, direction[1] * meters);
    };
    label.append(document.createElement('output'), input);

    if (device.fixed) where.textContent = 'Всегда под монитором: 8 зон повторяют нижний край экрана';
    if (device.pc) return pcDetails(device, more, device.fixed || device.sector || (isRemote && !arranging) ? where : label);

    const remove = button('Удалить', () => {
        if (remove.dataset.sure) return lights.removeDevice(device.id);
        remove.dataset.sure = '1';
        remove.textContent = 'Точно?';
        setTimeout(() => { delete remove.dataset.sure; remove.textContent = 'Удалить'; }, 3000);
    }, 'danger');
    const blink = button('Мигнуть', () => lights.identify(device.id));
    blink.disabled = !shines(device);
    blink.title = 'Лампа помигает зелёным, чтобы понять, какая это';
    const row = Object.assign(document.createElement('div'), {className: 'row'});
    row.append(blink);
    if (!isRemote) row.append(button('Изменить', () => edit(device.id)), remove);
    more.append(device.sector || (isRemote && !arranging) ? where : label, row);
    return more;
}

// Память красит отдельный помощник с правами администратора: ставим его один раз.
function memorySetup() {
    const box = Object.assign(document.createElement('div'), {className: 'setup'});
    const note = Object.assign(document.createElement('p'), {className: 'note', textContent: 'Windows один раз спросит разрешение администратора'});
    const add = button('Подключить оперативную память', async () => {
        add.disabled = true;
        const error = await lights.setupMemory();
        add.disabled = false;
        if (error) note.textContent = error;
    });
    note.setAttribute('role', 'status');
    box.append(add, note);
    return box;
}

function pcDetails(device, more, whereNow) {
    const row = Object.assign(document.createElement('div'), {className: 'row'});
    const blink = button('Мигнуть', () => lights.identify(device.id));
    blink.disabled = !shines(device);
    if (device.used) {
        more.append(whereNow);
        row.append(blink);
    }
    if (!isRemote) {
        const name = Object.assign(document.createElement('input'), {className: 'name', value: device.name, maxLength: 40});
        name.setAttribute('aria-label', 'Название');
        name.onchange = () => lights.updatePcDevice(device.id, {name: name.value});
        more.prepend(name);
        row.append(button(device.used ? 'Не использовать' : 'Использовать', () => lights.updatePcDevice(device.id, {used: !device.used})));
    }
    if (!isRemote && device.used) {
        for (const part of device.parts ?? []) {
            const label = Object.assign(document.createElement('label'), {className: 'part'});
            const input = Object.assign(document.createElement('input'), {type: 'checkbox', checked: part.used});
            input.onchange = () => lights.updatePcDevice(part.id, {used: input.checked});
            label.append(input, part.connected ? part.name : `${part.name}: ${state.pc.searching ? 'ищу…' : 'нет связи'}`);
            more.append(label);
        }
        if (device.parts && state.pc.memorySetup) more.append(memorySetup());
    }
    if (row.children.length) more.append(row);
    return more;
}

function renderList() {
    const {devices, settings} = state;
    $('empty').hidden = devices.length > 0;
    // Перерисовываем только при изменениях, чтобы не сбивать фокус и движение ползунка.
    const key = JSON.stringify([state.pc.searching, state.pc.memorySetup, selected, arranging, settings.power, devices.map(({x, y, ...rest}) => rest)]);
    if (key !== listKey) {
        listKey = key;
        $('list').replaceChildren(...devices.map(device => {
            const item = document.createElement('li');
            const head = button('', () => select(device.id === selected ? null : device.id), 'head');
            head.setAttribute('aria-expanded', device.id === selected);
            head.append(
                Object.assign(document.createElement('b'), {textContent: device.name}),
                Object.assign(document.createElement('span'), {className: 'sub', textContent: [deviceStatus(device), device.ip].filter(Boolean).join(' · ')}),
            );
            item.append(head);
            item.classList.toggle('unused', !device.used);
            if (device.id === selected) {
                item.classList.add('selected');
                item.append(deviceDetails(device));
            }
            return item;
        }));
    }
    const current = devices.find(d => d.id === selected);
    if (current) showDistance(current);
}

function select(id) {
    if (id === selected) return;
    selected = id;
    renderScene();
    renderList();
    if (!isRemote) $('list').querySelector('.selected')?.scrollIntoView({block: 'nearest'});
}

function edit(id) {
    openEditor(state.devices.find(d => d.id === id) ?? null, state.devices.filter(d => !d.pc).map(d => d.id));
}

function showTab(name) {
    $('light').hidden = name !== 'light';
    $('devices').hidden = name !== 'devices';
    all('input[name=tab]').forEach(input => { input.checked = input.value === name; });
}

// ---------- Общее ----------
function render(next) {
    // Во время перетаскивания позиция из окна свежее, чем из главного процесса.
    const held = dragging && state?.devices.find(d => d.id === dragging.id);
    state = next;
    const same = held && state.devices.find(d => d.id === held.id);
    if (same) Object.assign(same, {x: held.x, y: held.y, sector: held.sector});
    if (!state.devices.some(d => d.id === selected)) selected = null;

    const {settings} = state;
    document.body.classList.toggle('off', !settings.power);
    $('status').textContent = statusText();
    $('power').checked = settings.power;
    $('pcRow').hidden = !state.pc.available;
    $('keyboardRow').hidden = !state.devices.some(d => d.fixed && d.used);
    $('pcLights').checked = settings.pcLights;
    $('awakeRow').hidden = !state.pc.available || !settings.pcLights;
    $('keepAwake').checked = settings.keepAwake;
    $('pcNote').textContent = pcText(state.pc, settings.pcLights);
    $('autostart').checked = state.autostart;
    $('color').value = settings.color;
    all('input[name=mode]').forEach(input => { input.checked = input.value === settings.mode; });
    all('input[name=dominant]').forEach(input => { input.checked = !!input.value === settings.dominant; });
    all('input[name=mono]').forEach(input => { input.checked = !!input.value === settings.mono; });
    all('[data-mode]').forEach(el => { el.hidden = el.dataset.mode !== settings.mode; });
    for (const preset of $('presets').children) {
        preset.classList.toggle('chosen', preset.dataset.color === settings.color);
        preset.setAttribute('aria-pressed', preset.dataset.color === settings.color);
    }
    $('color').parentElement.classList.toggle('chosen', !(settings.color in PRESETS));
    for (const input of sliders) {
        if (input.matches(':active')) continue;   // не вырываем ползунок из-под пальца
        input.value = settings[input.id];
        showValue(input);
    }
    renderScene();
    renderList();
    renderPreview(state.preview);
}

for (const [color, name] of Object.entries(PRESETS)) {
    const preset = button('', () => lights.update({color}), 'swatch');
    preset.dataset.color = color;
    preset.style.background = color;
    preset.title = name;
    preset.setAttribute('aria-label', name);
    $('presets').append(preset);
}
$('power').onchange = event => lights.update({power: event.target.checked});
$('keepAwake').onchange = event => lights.update({keepAwake: event.target.checked});
$('pcLights').onchange = event => lights.update({pcLights: event.target.checked});
$('autostart').onchange = event => lights.autostart(event.target.checked);
$('color').oninput = event => lights.update({color: event.target.value});
for (const [sector, [name, col, row]] of Object.entries(SECTORS)) {
    const cell = button('', () => putInSector(selected, sector));
    cell.dataset.sector = sector;
    cell.title = name;
    cell.setAttribute('aria-label', name);
    cell.style.gridArea = `${row + 2} / ${col + 2}`;
    $('sectors').append(cell);
}
$('arrange').onclick = () => setArranging(!arranging);
$('add').onclick = () => edit(null);
all('input[name=mode]').forEach(input => { input.onchange = () => lights.update({mode: input.value}); });
all('input[name=dominant]').forEach(input => { input.onchange = () => lights.update({dominant: !!input.value}); });
all('input[name=mono]').forEach(input => { input.onchange = () => lights.update({mono: !!input.value}); });
all('input[name=tab]').forEach(input => { input.onchange = () => showTab(input.value); });
sliders.forEach(input => {
    input.oninput = () => {
        showValue(input);
        lights.update({[input.id]: Number(input.value)});
    };
});

new ResizeObserver(() => { if (state) renderScene(); }).observe($('scene'));
lights.onState(render);
lights.onPreview(preview => { if (state) renderPreview(preview); });
render(await lights.state());
if (!state.devices.length) showTab('devices');
