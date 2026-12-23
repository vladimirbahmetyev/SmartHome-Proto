import {EventEmitter} from 'node:events';

const RESTART = 30000;
const TIMER = /^[0-4]$/;   // номер таймера сна в устройстве: 1, 2, 3, 5 или 10 минут

// Не даёт беспроводным мыши и клавиатуре ASUS уснуть, пока включена подсветка.
// Прежний таймер сна помним на диске: если программу прервут, вернём его в следующий раз.
export class SleepGuard extends EventEmitter {
    #run;
    #child = null;
    #timer = null;
    #on = false;

    // run(mode, saved) запускает помощника и возвращает процесс.
    constructor(run = null, saved = {}) {
        super();
        this.#run = run;
        this.saved = Object.fromEntries(Object.entries(saved ?? {}).filter(([id, value]) => /^asus-[a-z]+$/.test(id) && TIMER.test(value)));
    }

    setEnabled(on) {
        if (on === this.#on || !this.#run) return;
        this.#on = on;
        clearTimeout(this.#timer);
        if (on) {
            this.#start();
            return;
        }
        this.#child?.stdin.end();   // помощник вернёт таймер и выйдет, даже если мы уже закрылись
        this.#child?.unref?.();
        this.#child = null;
    }

    #start() {
        const child = this.#child = this.#run('awake', Object.entries(this.saved).map(pair => pair.join('=')).join(','));
        let tail = '';
        child.stdout.setEncoding('utf8');
        // Слушаем и после выключения: последним приходит подтверждение, что таймер вернули.
        child.stdout.on('data', text => {
            const lines = (tail + text).split('\n');
            tail = lines.pop();
            lines.forEach(line => this.#onLine(line.trim()));
        });
        child.stdin.on('error', () => {});
        const onEnd = () => {
            if (this.#child !== child) return;
            this.#child = null;
            this.#timer = setTimeout(() => this.#start(), RESTART);
        };
        child.on('exit', onEnd);
        child.on('error', onEnd);
    }

    #onLine(line) {
        const [, command, id, value] = /^@(sleep|restored) (asus-[a-z]+) ?(\d*)$/.exec(line) ?? [];
        if (command === 'sleep' && TIMER.test(value)) this.saved[id] = Number(value);
        else if (command === 'restored') delete this.saved[id];
        else return;
        this.emit('change');
    }
}
