import {createRequire} from 'node:module';
import {frameGrid} from './color.js';

// Собирается из native/capture.cc при npm install
const {grab, close} = createRequire(import.meta.url)('../build/Release/screen_capture.node');

const FRAME_INTERVAL = 100;   // мс между кадрами; чаще незачем, лампы обновляются с той же частотой
const WAIT_CHANGE = 500;      // мс, сколько ждать изменения картинки
const RETRY_DELAY = 1000;     // пауза, если захват недоступен (блокировка, UAC, смена режима)

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Непрерывно снимает основной монитор и отдаёт сетку цветов в onFrame.
export class ScreenCapture {
    #run = null;
    #previous = Promise.resolve();

    constructor({onFrame, onError}) {
        this.onFrame = onFrame;
        this.onError = onError;
    }

    start() {
        if (this.#run) return;
        const run = this.#run = {active: true};
        this.#previous = this.#previous.then(() => this.#loop(run));
    }

    stop() {
        if (this.#run) this.#run.active = false;
        this.#run = null;
    }

    async #loop(run) {
        while (run.active) {
            const startedAt = performance.now();
            try {
                const frame = await grab(WAIT_CHANGE);   // null - на экране ничего не изменилось
                if (!run.active) break;
                this.onError(null);
                if (frame) this.onFrame(frameGrid(frame), frame.width / frame.height);
            } catch (error) {
                // Модуль уже сбросил состояние и при следующем вызове подключится заново.
                if (run.active) this.onError(error);
                await sleep(RETRY_DELAY);
            }
            await sleep(Math.max(0, FRAME_INTERVAL - (performance.now() - startedAt)));
        }
        close();   // при новом запуске первый кадр придёт сразу, даже если экран неподвижен
    }
}
