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

    const events = new EventSource('/api/events');
    for (const name of ['state', 'preview']) {
        events.addEventListener(name, event => listeners[name].forEach(callback => callback(JSON.parse(event.data))));
    }
    events.onopen = () => document.body.classList.remove('offline');
    events.onerror = () => {
        document.body.classList.add('offline');
        if (events.readyState === EventSource.CLOSED) setTimeout(() => location.reload(), 3000);
    };
}
