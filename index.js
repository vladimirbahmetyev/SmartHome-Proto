// Запуск без окна: npm run cli
import {Engine} from './engine.js';
import {readSecrets} from './ledStripAdapter/index.js';

const engine = new Engine({}, readSecrets());
engine.on('change', ({devices, captureError}) => {
    console.log('Лампы на связи:', `${devices.filter(d => d.connected).length}/${devices.length}`,
        captureError ? `| захват экрана: ${captureError}` : '');
});
engine.start();

process.on('SIGINT', () => {
    engine.stop();
    process.exit(0);
});
