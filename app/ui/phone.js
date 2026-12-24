// Окно «Управление с телефона» с QR-кодом. Есть только в приложении на компьютере.
const $ = id => document.getElementById(id);

function drawCode({size, data}) {
    const canvas = $('qr');
    const quiet = 4;   // белое поле вокруг кода, без него камеры ошибаются
    canvas.width = canvas.height = size + quiet * 2;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000';
    data.forEach((dark, i) => { if (dark) context.fillRect(quiet + i % size, quiet + Math.floor(i / size), 1, 1); });
}

function outsideText({outside, outsideError, outsideWorks}) {
    if (outsideError) return outsideError[0].toUpperCase() + outsideError.slice(1);
    if (!outside) return '';
    return outsideWorks ? 'Работает: код подходит для обеих сетей.'
        : 'Порт на роутере открыт, но проверить его отсюда не вышло. Отсканируй код телефоном из основной сети.';
}

function show(result) {
    const {enabled, link, code, error, network, outside} = result;
    $('outside').hidden = !code;
    if (outside) $('outside').open = true;
    $('outsideIp').value = outside ?? '';
    $('outsideNote').textContent = outsideText(result);
    $('remoteOn').checked = enabled;
    $('remoteReady').hidden = !code;
    $('remoteReset').hidden = !code;
    $('remoteNote').textContent = !enabled
        ? 'Телефон должен быть в той же сети Wi-Fi. Пока выключено, из сети сюда не попасть.'
        : error ? `Не получилось включить: ${error}`
            : code ? `${network && !outside ? `Компьютер в сети «${network}», телефон должен быть в ней же. ` : ''}Наведи камеру телефона на код. Если Windows спросит про доступ к сети, разреши.`
                : 'Не вижу домашней сети. Проверь подключение компьютера.';
    if (!code) return;
    drawCode(code);
    $('remoteLink').textContent = link.replace(/\?.*/, '');
}

$('phone').onclick = async () => {
    show(await window.lights.remote());
    $('remoteDialog').showModal();
};
$('remoteOn').onchange = async event => show(await window.lights.remote({enabled: event.target.checked}));
$('remoteReset').onclick = async () => show(await window.lights.remote({reset: true}));
$('outsideSave').onclick = async () => {
    const typed = $('outsideIp').value;
    $('outsideSave').disabled = true;
    $('outsideNote').textContent = 'Договариваюсь с роутером…';
    const result = await window.lights.remote({outside: typed});
    $('outsideSave').disabled = false;
    show(result);
    if (result.outsideError) $('outsideIp').value = typed;
};
$('remoteClose').onclick = () => $('remoteDialog').close();
$('outsideIp').onkeydown = event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();   // иначе форма закрыла бы окно
    $('outsideSave').click();
};
