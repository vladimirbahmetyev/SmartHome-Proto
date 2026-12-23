import {openEditor} from './devices.js';

const PRESETS = {
    '#ff2d2d': 'Красный', '#ff7a3c': 'Оранжевый', '#ffc83d': 'Жёлтый', '#2ee66b': 'Зелёный',
    '#22c7ff': 'Голубой', '#3d5bff': 'Синий', '#b13dff': 'Фиолетовый',
};
const PX_PER_METER = 260;   // как у кругов в style.css
const KEY_STEP = 0.01;
const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
const sliders = all('aside > main > .slider > input, section .slider > input');
const {lights} = window;

let state;
let selected = null;
let dragging = null;
let listKey = '';
const lampViews = new Map();   // id -> элементы лампы на сцене

const css = rgb => `rgb(${rgb.join(' ')})`;
const distance = ({x, y}) => Math.hypot(x, y);
const cm = device => `${Math.round(distance(device) * 100)} см`;
const shines = device => state.settings.power && device.connected && !device.turnedOffOutside;

function deviceStatus(device) {
    if (!device.connected) return 'нет связи';
    return device.turnedOffOutside ? 'выключена извне' : 'на связи';
}

function statusText() {
    const {settings, devices, captureError} = state;
    if (!devices.length) return 'Добавь первую лампу';
    if (settings.power && captureError) return 'Экран сейчас недоступен, жду…';
    return `Ламп на связи: ${devices.filter(d => d.connected).length} из ${devices.length}`;
}

const showValue = input => {
    input.parentElement.querySelector('output').textContent = input.value + input.dataset.unit;
};

// ---------- Сцена ----------
function placeLamp(device) {
    const {root, info} = lampViews.get(device.id);
    root.style.left = `calc(50% + ${device.x * PX_PER_METER}px)`;
    root.style.top = `calc(50% + ${device.y * PX_PER_METER}px)`;
    info.textContent = cm(device);
}

function moveLamp(id, x, y) {
    const device = state.devices.find(d => d.id === id);
    if (!device) return;
    const k = Math.max(1, Math.hypot(x, y));   // не дальше метра
    device.x = x / k;
    device.y = y / k;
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
        dot.setPointerCapture(event.pointerId);
        dragging = {id, dx: device.x * PX_PER_METER - event.clientX, dy: device.y * PX_PER_METER - event.clientY};
    };
    dot.onpointermove = event => {
        if (dragging?.id !== id) return;
        moveLamp(id, (event.clientX + dragging.dx) / PX_PER_METER, (event.clientY + dragging.dy) / PX_PER_METER);
    };
    dot.onlostpointercapture = () => { dragging = null; };
    dot.onfocus = () => select(id);
    dot.onkeydown = event => {
        const [dx, dy] = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[event.key] ?? [];
        if (dx === undefined) return;
        event.preventDefault();
        const device = state.devices.find(d => d.id === id);
        moveLamp(id, device.x + dx * KEY_STEP, device.y + dy * KEY_STEP);
    };
    $('scene').append(root);
    return {root, dot, name, info};
}

function renderScene() {
    const {screen, devices} = state;
    $('monitor').style.width = `${screen.width * PX_PER_METER}px`;
    $('monitor').style.height = `${screen.height * PX_PER_METER}px`;
    $('hint').hidden = !devices.length;

    for (const [id, view] of lampViews) {
        if (devices.some(d => d.id === id)) continue;
        view.root.remove();
        lampViews.delete(id);
    }
    for (const device of devices) {
        if (!lampViews.has(device.id)) lampViews.set(device.id, createLamp(device.id));
        const {root, dot, name} = lampViews.get(device.id);
        name.textContent = device.name;
        dot.setAttribute('aria-label', `${device.name}, ${cm(device)} от центра. Двигать стрелками`);
        root.classList.toggle('dark', !shines(device));
        root.classList.toggle('selected', device.id === selected);
        placeLamp(device);
    }
}

function renderPreview({lamps, screen}) {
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
    row.append(blink, button('Изменить', () => edit(device.id)), remove);
    more.append(label, row);
    return more;
}

function renderList() {
    const {devices, settings} = state;
    $('empty').hidden = devices.length > 0;
    // Перерисовываем только при изменениях, чтобы не сбивать фокус и движение ползунка.
    const key = JSON.stringify([selected, settings.power, devices.map(({x, y, ...rest}) => rest)]);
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
            if (device.id === selected) {
                item.className = 'selected';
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
    $('list').querySelector('.selected')?.scrollIntoView({block: 'nearest'});
}

function edit(id) {
    openEditor(state.devices.find(d => d.id === id) ?? null, state.devices.map(d => d.id));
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
    if (same) Object.assign(same, {x: held.x, y: held.y});
    if (!state.devices.some(d => d.id === selected)) selected = null;

    const {settings} = state;
    document.body.classList.toggle('off', !settings.power);
    $('status').textContent = statusText();
    $('power').checked = settings.power;
    $('autostart').checked = state.autostart;
    $('color').value = settings.color;
    all('input[name=mode]').forEach(input => { input.checked = input.value === settings.mode; });
    all('[data-mode]').forEach(el => { el.hidden = el.dataset.mode !== settings.mode; });
    for (const preset of $('presets').children) {
        preset.classList.toggle('chosen', preset.dataset.color === settings.color);
        preset.setAttribute('aria-pressed', preset.dataset.color === settings.color);
    }
    $('color').parentElement.classList.toggle('chosen', !(settings.color in PRESETS));
    for (const input of sliders) {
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
$('autostart').onchange = event => lights.autostart(event.target.checked);
$('color').oninput = event => lights.update({color: event.target.value});
$('add').onclick = () => edit(null);
all('input[name=mode]').forEach(input => { input.onchange = () => lights.update({mode: input.value}); });
all('input[name=tab]').forEach(input => { input.onchange = () => showTab(input.value); });
sliders.forEach(input => {
    input.oninput = () => {
        showValue(input);
        lights.update({[input.id]: Number(input.value)});
    };
});

lights.onState(render);
lights.onPreview(preview => { if (state) renderPreview(preview); });
render(await lights.state());
if (!state.devices.length) showTab('devices');
