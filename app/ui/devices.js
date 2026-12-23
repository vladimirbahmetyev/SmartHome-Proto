// Окно добавления и изменения лампы.
const $ = id => document.getElementById(id);
const editor = $('editor');

let original = null;      // лампа, которую меняем; null - добавляем новую
let known = new Set();    // id уже добавленных
let found = [];
let session = 0;          // отличает ответы на запросы прошлого открытия окна

// Понимает наш secrets.json, devices.json от tinytuya и одну лампу {id, key, ip}.
export function parseDevices(text) {
    let data;
    try {
        data = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
        return [];
    }
    return (Array.isArray(data) ? data : [data])
        .map(d => ({
            id: d?.id ?? d?.device_id, key: d?.key ?? d?.local_key, ip: d?.ip ?? '', name: d?.name ?? '', version: d?.version,
        }))
        .filter(d => typeof d.id === 'string' && typeof d.key === 'string')
        .map(d => ({...d, ip: /^[\d.]+$/.test(d.ip) ? d.ip : ''}));
}

function fill(device) {
    $('fId').value = device.id;
    if (device.name) $('fName').value = device.name;
    $('fKey').value = device.key ?? '';
    $('fIp').value = device.ip ?? '';
    $('fVersion').value = device.version || '3.3';
    if (!$('fVersion').value) $('fVersion').value = '3.3';
    showError('');
    $(device.key ? 'save' : 'fKey').focus();
}

function showError(message, canForce = false) {
    $('formError').textContent = message;
    $('force').hidden = !canForce;
}

function showFound(note) {
    $('finderNote').textContent = note;
    $('found').replaceChildren(...found.filter(d => !known.has(d.id)).map(device => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = [device.name || device.id, device.ip, device.key ? 'ключ есть' : 'нужен ключ'].filter(Boolean).join(' · ');
        button.onclick = () => fill(device);
        const item = document.createElement('li');
        item.append(button);
        return item;
    }));
}

function offer(devices) {
    const fresh = devices.filter(d => !known.has(d.id));
    if (!devices.length) return showFound('Не нашёл здесь ламп: нужен JSON с полями id и key');
    if (!fresh.length) return showFound('Все эти лампы уже добавлены');
    // То же устройство могло найтись в сети: дополняем одно другим.
    for (const device of fresh) {
        const old = found.find(d => d.id === device.id);
        if (old) Object.assign(old, {...device, ip: old.ip || device.ip, version: old.version || device.version});
        else found.push(device);
    }
    showFound(fresh.length > 1 ? `Ламп в списке: ${fresh.length}. Выбери, какую добавить` : '');
    if (fresh.length === 1) fill(found.find(d => d.id === fresh[0].id));
}

export function openEditor(device, knownIds) {
    session++;
    original = device;
    known = new Set(knownIds);
    found = [];
    editor.querySelector('form').reset();
    $('editorTitle').textContent = device ? 'Изменить лампу' : 'Новая лампа';
    $('save').textContent = device ? 'Сохранить' : 'Добавить';
    $('finder').hidden = !!device;
    $('fKey').placeholder = device ? 'оставь пустым, чтобы не менять' : '16 символов';
    setBusy(false);
    $('scan').disabled = false;
    showError('');
    showFound('Можно просто вставить JSON с ключами: Ctrl+V');
    if (device) {
        $('fName').value = device.name;
        $('fId').value = device.id;
        $('fIp').value = device.ip;
        $('fVersion').value = device.version;
    }
    editor.showModal();
}

function setBusy(busy) {
    $('formError').classList.toggle('busy', busy);
    $('save').disabled = $('force').disabled = busy;
}

async function save(force) {
    const mine = session;
    showError('');
    setBusy(true);
    $('formError').textContent = force ? '' : 'Проверяю связь с лампой…';
    const result = await window.lights.saveDevice({
        originalId: original?.id, name: $('fName').value, id: $('fId').value, key: $('fKey').value.trim(),
        ip: $('fIp').value, version: $('fVersion').value,
    }, force);
    if (mine !== session) return;
    setBusy(false);
    if (result.error) return showError(result.error, result.canForce);

    known.add(result.id);
    const left = found.filter(d => !known.has(d.id)).length;
    if (original || !left) return editor.close();
    ['fName', 'fId', 'fKey', 'fIp'].forEach(id => { $(id).value = ''; });
    showError('');
    showFound(`Лампа добавлена. Осталось в списке: ${left}`);
}

editor.querySelector('form').onsubmit = event => {
    event.preventDefault();
    save(false);
};
$('force').onclick = () => save(true);
$('cancel').onclick = () => editor.close();
editor.onclose = () => { session++; };

$('scan').onclick = async () => {
    const mine = session;
    $('scan').disabled = true;
    $('finderNote').textContent = 'Слушаю сеть, это займёт 7 секунд…';
    const devices = await window.lights.scan();
    if (mine !== session) return;
    $('scan').disabled = false;
    for (const device of devices) {
        const old = found.find(d => d.id === device.id);
        if (old) Object.assign(old, device);
        else found.push(device);
    }
    const fresh = devices.filter(d => !known.has(d.id)).length;
    showFound(fresh ? `Найдено новых: ${fresh}` : devices.length
        ? 'Все найденные лампы уже добавлены'
        : 'Никого не слышно. Проверь, что лампы включены, а Windows разрешил приложению доступ к сети');
};
$('file').onchange = async event => {
    const [file] = event.target.files;
    event.target.value = '';
    if (file) offer(parseDevices(await file.text()));
};
editor.addEventListener('paste', event => {
    if (original) return;
    const text = event.clipboardData.getData('text');
    if (!/^\s*\uFEFF?\s*[[{]/.test(text)) return;   // обычная вставка в поле
    event.preventDefault();
    offer(parseDevices(text));
});
