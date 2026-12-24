// На телефоне страница открыта в браузере: заменяем window.lights запросами к компьютеру.
if (!window.lights) {
    document.documentElement.classList.add('remote');
    const listeners = {state: [], preview: []};
    const pending = new Map();
    let busy = false;

    // Пока запрос в пути, новые изменения копим: ползунок не завалит сеть запросами.
    async function flush() {
        if (busy) return;
        busy = true;
        while (pending.size) {
            const [key, {name, args}] = pending.entries().next().value;
            pending.delete(key);
            try {
                await fetch('/api/call', {
                    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name, args}),
                });
            } catch {
                // о пропавшей связи скажет поток событий
            }
        }
        busy = false;
    }
    function call(key, name, ...args) {
        pending.set(key, {name, args});
        flush();
    }

    async function load() {
        const response = await fetch('/api/state');
        if (response.status === 401) location.reload();   // доступ сбросили: покажем просьбу отсканировать код
        return response.json();
    }

    window.lights = {
        state: load,
        update(patch) {
            const waiting = pending.get('update')?.args[0];
            call('update', 'update', {...waiting, ...patch});
        },
        moveDevice: (id, x, y) => call(`move ${id}`, 'moveDevice', id, x, y),
        placeDevice: (id, sector) => call(`place ${id}`, 'placeDevice', id, sector),
        identify: id => call(`identify ${id}`, 'identify', id),
        onState: callback => listeners.state.push(callback),
        onPreview: callback => listeners.preview.push(callback),
    };

    const SILENCE = 25000;   // мс: сервер подаёт голос каждые 10 с
    let heard = Date.now();
    let checking = false;
    const heardNow = () => { heard = Date.now(); };

    // Свою сеть Wi-Fi браузер телефона не сообщает, поэтому показываем сеть компьютера и помним её для подсказки.
    const status = document.getElementById('status');
    const place = Object.assign(document.createElement('p'), {id: 'network'});
    status.after(place);
    function showNetwork(name) {
        if (name) localStorage.setItem('network', name);
        name ??= localStorage.getItem('network');
        place.textContent = name ? `Компьютер в сети «${name}»` : '';
        status.dataset.offline = `Нет связи. Проверь, что ${name ? `телефон в сети «${name}»` : 'телефон в домашней сети Wi-Fi'}, а компьютер включён`;
    }
    showNetwork(null);
    listeners.state.push(({network}) => showNetwork(network));

    const events = new EventSource('/api/events');
    for (const name of ['state', 'preview']) {
        events.addEventListener(name, event => {
            heardNow();
            listeners[name].forEach(callback => callback(JSON.parse(event.data)));
        });
    }
    events.addEventListener('beat', heardNow);
    events.onopen = () => {
        heardNow();
        document.body.classList.remove('offline');
    };
    events.onerror = () => document.body.classList.add('offline');

    // Обновляем страницу, только когда компьютер снова отвечает: иначе телефон застрял бы на «нет соединения».
    async function check() {
        const lost = events.readyState === EventSource.CLOSED || Date.now() - heard > SILENCE;
        if (!lost || checking || document.hidden) return;
        checking = true;
        document.body.classList.add('offline');
        try {
            await fetch('/ping', {cache: 'no-store', signal: AbortSignal.timeout(3000)});
            location.reload();
        } catch {
            checking = false;   // ещё выключен, попробуем снова
        }
    }
    setInterval(check, 3000);
    document.addEventListener('visibilitychange', check);
}
