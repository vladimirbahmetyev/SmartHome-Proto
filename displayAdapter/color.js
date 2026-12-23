// Чистые функции: кадр -> цвет. Без зависимостей от экрана и ламп.

const SAMPLES_PER_ROW = 240;
const BLACK_LEVEL = 16;       // всё, что темнее, считаем чёрной полосой
const MAX_BAR_SHARE = 0.25;   // полоса не может занимать больше четверти кадра
const CHROMA_WEIGHT = 6;      // насколько насыщенные пиксели важнее серых

function isBlackLine(data, start, stride, count) {
    for (let k = 0, i = start; k < count; k++, i += stride) {
        if (data[i] > BLACK_LEVEL || data[i + 1] > BLACK_LEVEL || data[i + 2] > BLACK_LEVEL) return false;
    }
    return true;
}

// Границы картинки без чёрных полос (кино 21:9, видео 4:3).
export function findContent({data, width, height}, step) {
    const cols = Math.floor(width / step);
    const rows = Math.floor(height / step);
    const rowBlack = y => isBlackLine(data, y * width * 4, step * 4, cols);
    const colBlack = x => isBlackLine(data, x * 4, step * width * 4, rows);
    const maxY = Math.floor(height * MAX_BAR_SHARE);
    const maxX = Math.floor(width * MAX_BAR_SHARE);

    let top = 0, bottom = height, left = 0, right = width;
    while (top < maxY && rowBlack(top)) top += step;
    while (height - bottom < maxY && rowBlack(bottom - 1)) bottom -= step;
    while (left < maxX && colBlack(left)) left += step;
    while (width - right < maxX && colBlack(right - 1)) right -= step;
    return {top, bottom, left, right};
}

export const GRID = {cols: 16, rows: 9};
const LAMP_DEPTH = 0.12;   // м, лампа чуть за плоскостью экрана: сглаживает вес ближних клеток

// Сворачивает кадр RGBA в сетку 16x9: в каждой клетке суммы r, g, b и вес.
// Насыщенные пиксели весят больше, чтобы не получать серость.
export function frameGrid(frame) {
    const {data, width} = frame;
    const step = Math.max(1, Math.round(width / SAMPLES_PER_ROW));
    const {top, bottom, left, right} = findContent(frame, step);
    const cells = new Float64Array(GRID.cols * GRID.rows * 4);
    const toCol = GRID.cols / (right - left);
    const toRow = GRID.rows / (bottom - top);

    for (let y = top; y < bottom; y += step) {
        const rowStart = Math.floor((y - top) * toRow) * GRID.cols;
        for (let x = left; x < right; x += step) {
            const i = (y * width + x) * 4;
            const r = data[i], g = data[i + 1], b = data[i + 2];
            const weight = 1 + CHROMA_WEIGHT * (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
            const c = (rowStart + Math.floor((x - left) * toCol)) * 4;
            cells[c] += r * weight;
            cells[c + 1] += g * weight;
            cells[c + 2] += b * weight;
            cells[c + 3] += weight;
        }
    }
    return cells;
}

// Размер экрана в метрах по диагонали в дюймах.
export function screenSize(inches, aspect) {
    const diagonal = inches * 0.0254;
    const height = diagonal / Math.hypot(1, aspect);
    return {width: height * aspect, height};
}

// Насколько каждая клетка экрана влияет на лампу в точке (x, y): метры от центра, y вниз.
// Вес падает как у настоящего света, с квадратом расстояния: рядом с краем лампа
// повторяет этот край, а издалека видит почти весь экран одинаково.
export function lampWeights({x, y}, {width, height}) {
    const weights = new Float64Array(GRID.cols * GRID.rows);
    for (let row = 0, i = 0; row < GRID.rows; row++) {
        const dy = ((row + 0.5) / GRID.rows - 0.5) * height - y;
        for (let col = 0; col < GRID.cols; col++, i++) {
            const dx = ((col + 0.5) / GRID.cols - 0.5) * width - x;
            weights[i] = 1 / (dx * dx + dy * dy + LAMP_DEPTH * LAMP_DEPTH);
        }
    }
    return weights;
}

// Секторы вокруг экрана, как у Ambilight: лампа повторяет только свой край картинки.
// Клетки сетки: [первый столбец, последний, первая строка, последняя].
const SECTOR_CELLS = {
    'top-left': [0, 3, 0, 2], top: [4, 11, 0, 1], 'top-right': [12, 15, 0, 2],
    left: [0, 2, 2, 6], right: [13, 15, 2, 6],
    'bottom-left': [0, 3, 6, 8], bottom: [4, 11, 7, 8], 'bottom-right': [12, 15, 6, 8],
};
export const SECTORS = Object.keys(SECTOR_CELLS);

export function sectorWeights(sector) {
    const [left, right, top, bottom] = SECTOR_CELLS[sector];
    return Float64Array.from({length: GRID.cols * GRID.rows}, (_, i) => {
        const col = i % GRID.cols, row = Math.floor(i / GRID.cols);
        return col >= left && col <= right && row >= top && row <= bottom ? 1 : 0;
    });
}

// Клавиатура лежит под монитором: её зоны слева направо повторяют нижний край экрана.
export const KEYBOARD_ZONES = 8;
export const keyboardWeights = Array.from({length: KEYBOARD_ZONES}, (_, zone) =>
    Float64Array.from({length: GRID.cols * GRID.rows}, (_, i) => {
        const col = i % GRID.cols, row = Math.floor(i / GRID.cols);
        return Math.floor(col * KEYBOARD_ZONES / GRID.cols) === zone && row >= GRID.rows - 3 ? 1 : 0;
    }));

export function zoneColor(cells, weights) {
    let r = 0, g = 0, b = 0, total = 0;
    for (let i = 0, c = 0; c < cells.length; i++, c += 4) {
        const w = weights ? weights[i] : 1;
        r += cells[c] * w;
        g += cells[c + 1] * w;
        b += cells[c + 2] * w;
        total += cells[c + 3] * w;
    }
    return total ? [r / total, g / total, b / total] : [0, 0, 0];
}

export const averageColor = frame => zoneColor(frameGrid(frame));

// Плоский массив r, g, b по клеткам - миниатюра экрана для окна.
export function gridPreview(cells) {
    const out = [];
    for (let c = 0; c < cells.length; c += 4) {
        for (let k = 0; k < 3; k++) out.push(Math.round(cells[c + k] / (cells[c + 3] || 1)));
    }
    return out;
}

// h: 0-360, s и v: 0-1
export function rgbToHsv([r, g, b]) {
    const max = Math.max(r, g, b);
    const delta = max - Math.min(r, g, b);
    let h = 0;
    if (delta > 0) {
        if (max === r) h = ((g - b) / delta + 6) % 6;
        else if (max === g) h = (b - r) / delta + 2;
        else h = (r - g) / delta + 4;
    }
    return {h: h * 60, s: max === 0 ? 0 : delta / max, v: max / 255};
}

export function hsvToRgb({h, s, v}) {
    const channel = n => {
        const k = (n + h / 60) % 6;
        return 255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)));
    };
    return [channel(5), channel(3), channel(1)];
}

export function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [n >> 16, (n >> 8) & 255, n & 255];
}

// Экспоненциальное сглаживание, не зависящее от частоты вызовов.
export function smooth(current, target, dtMs, timeMs) {
    if (!current || timeMs <= 0) return target;
    const k = 1 - Math.exp(-dtMs / timeMs);
    return current.map((c, i) => c + (target[i] - c) * k);
}
