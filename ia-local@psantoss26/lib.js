// Lógica pura, sin GI: se prueba con `gjs -m tests/run.js`.

/** Parsea el formato de texto de Prometheus a { nombre: valor } (sin el prefijo "llamacpp:"). */
export function parsePrometheus(text) {
    const out = {};
    for (const raw of String(text ?? '').split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#'))
            continue;
        const m = line.match(/^([A-Za-z_:][\w:]*)(\{[^}]*\})?\s+(\S+)/);
        if (!m)
            continue;
        const value = Number(m[3]);
        if (Number.isFinite(value))
            out[m[1].replace(/^llamacpp:/, '')] = value;
    }
    return out;
}

/** Resume la respuesta de GET /models del router: [{ id, state, ctx }]. */
export function parseModels(json) {
    const data = json?.data ?? [];
    return data.map(m => {
        const args = m.status?.args ?? [];
        const i = args.indexOf('--ctx-size');
        return {
            id: m.id,
            state: m.status?.value ?? 'unknown',
            ctx: i >= 0 ? Number(args[i + 1]) : null,
            vision: (m.architecture?.input_modalities ?? []).includes('image'),
        };
    });
}

/**
 * Primer slot de GET /slots?model=X. `tasks` (id_task) crece con cada petición de la instancia.
 * `used` = tokens de contexto ocupados por la petición actual o la última.
 */
export function parseSlot(json) {
    const s = Array.isArray(json) ? json[0] : null;
    if (!s)
        return null;
    const nt = Array.isArray(s.next_token) ? s.next_token[0] : s.next_token;
    const decoded = nt?.n_decoded ?? 0;
    return {
        ctx: s.n_ctx ?? null,
        used: (s.n_prompt_tokens ?? 0) + decoded,
        processing: !!s.is_processing,
        tasks: Number.isFinite(s.id_task) && s.id_task >= 0 ? s.id_task : null,
        decoded,
        promptProcessed: s.n_prompt_tokens_processed ?? 0,
    };
}

/** Una línea CSV de nvidia-smi (noheader,nounits) a números. */
export function parseNvidiaGpu(line) {
    const [util, memUsed, memTotal, temp, power] = String(line ?? '').split(',').map(s => Number(s.trim()));
    if (!Number.isFinite(memTotal))
        return null;
    return {util, memUsed, memTotal, temp, power: Number.isFinite(power) ? power : null};
}

/** Salida de --query-compute-apps=pid,used_memory a Map(pid -> MiB). */
export function parseNvidiaApps(text) {
    const map = new Map();
    for (const line of String(text ?? '').split('\n')) {
        const [pid, mem] = line.split(',').map(s => Number(s.trim()));
        if (Number.isFinite(pid) && Number.isFinite(mem))
            map.set(pid, (map.get(pid) ?? 0) + mem);
    }
    return map;
}

/** Fecha local YYYY-MM-DD. */
export function dayKey(date = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

// `tasks_total` no es de Prometheus: lo rellena la extensión con id_task de /slots.
const COUNTERS = ['prompt_tokens_total', 'tokens_predicted_total', 'prompt_seconds_total', 'tokens_predicted_seconds_total', 'tasks_total'];
const FIELDS = {
    prompt_tokens_total: 'prompt',
    tokens_predicted_total: 'predicted',
    prompt_seconds_total: 'promptSeconds',
    tokens_predicted_seconds_total: 'genSeconds',
    tasks_total: 'requests',
};
const EMPTY = () => ({prompt: 0, predicted: 0, promptSeconds: 0, genSeconds: 0, requests: 0, loads: 0, loadedSeconds: 0});

export function emptyHistory() {
    return {version: 1, days: {}, last: {}};
}

function bucket(history, day, model) {
    history.days[day] ??= {};
    history.days[day][model] ??= EMPTY();
    return history.days[day][model];
}

/**
 * Suma al histórico lo que han crecido los contadores desde la última lectura.
 * Si un contador baja, el modelo se ha recargado: se cuenta el valor nuevo entero.
 * Muta y devuelve `history`.
 */
export function accumulate(history, model, metrics, day) {
    const prev = history.last[model];
    const b = bucket(history, day, model);
    const next = {};
    for (const key of COUNTERS) {
        const now = metrics[key];
        if (!Number.isFinite(now))
            continue;
        next[key] = now;
        const before = prev?.[key];
        const delta = before === undefined ? 0 : now >= before ? now - before : now;
        b[FIELDS[key]] += delta;
    }
    // Primera lectura de una instancia: si ya traía uso, cuéntalo (p. ej. la extensión arrancó tarde).
    if (prev === undefined) {
        for (const key of COUNTERS) {
            if (Number.isFinite(next[key]))
                b[FIELDS[key]] += next[key];
        }
    }
    history.last[model] = next;
    return history;
}

/** El modelo dejó de estar cargado: la próxima instancia empieza de cero. */
export function forget(history, model) {
    delete history.last[model];
    return history;
}

export function addLoad(history, model, day) {
    bucket(history, day, model).loads += 1;
    return history;
}

export function addLoadedTime(history, model, seconds, day) {
    bucket(history, day, model).loadedSeconds += seconds;
    return history;
}

/** Suma por modelo de los días [desde, hasta] (claves YYYY-MM-DD, inclusive). Sin límites = todo. */
export function summarize(history, fromDay = '0000-00-00', toDay = '9999-99-99') {
    const totals = {};
    for (const [day, models] of Object.entries(history.days)) {
        if (day < fromDay || day > toDay)
            continue;
        for (const [model, v] of Object.entries(models)) {
            const t = totals[model] ??= EMPTY();
            for (const k of Object.keys(t))
                t[k] += v[k] ?? 0;
        }
    }
    return totals;
}

/** Borra días anteriores a `keepDays` días atrás. */
export function prune(history, keepDays, today = new Date()) {
    const limit = new Date(today);
    limit.setDate(limit.getDate() - keepDays);
    const cut = dayKey(limit);
    for (const day of Object.keys(history.days)) {
        if (day < cut)
            delete history.days[day];
    }
    return history;
}

export function daysAgo(n, today = new Date()) {
    const d = new Date(today);
    d.setDate(d.getDate() - n);
    return dayKey(d);
}

export function formatCount(n) {
    if (!Number.isFinite(n))
        return '—';
    if (n >= 1e9)
        return `${(n / 1e9).toFixed(2)} G`;
    if (n >= 1e6)
        return `${(n / 1e6).toFixed(2)} M`;
    if (n >= 1e4)
        return `${(n / 1e3).toFixed(1)} k`;
    return String(Math.round(n));
}

export function formatMiB(mib) {
    if (!Number.isFinite(mib))
        return '—';
    return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.round(mib)} MiB`;
}

export function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0)
        return '—';
    const s = Math.round(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0)
        return `${h} h ${m} min`;
    if (m > 0)
        return `${m} min ${s % 60} s`;
    return `${s} s`;
}

/** tok/s medio de un periodo (tokens / segundos), o null. */
export function rate(tokens, seconds) {
    return seconds > 0 ? tokens / seconds : null;
}

/** CPU % entre dos lecturas de ticks (utime+stime) separadas `elapsed` segundos. */
export function cpuPercent(ticksBefore, ticksNow, elapsed, hz = 100) {
    if (!(elapsed > 0) || ticksNow < ticksBefore)
        return null;
    return ((ticksNow - ticksBefore) / hz / elapsed) * 100;
}

/** De /proc/<pid>/stat: { ppid, ticks } (utime+stime). El nombre puede tener espacios y paréntesis. */
export function parseProcStat(text) {
    const close = text.lastIndexOf(')');
    if (close < 0)
        return null;
    const f = text.slice(close + 2).split(' ');
    // f[0] = state (campo 3), ppid = campo 4, utime = 14, stime = 15
    return {ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12])};
}

/** VmRSS de /proc/<pid>/status en MiB. */
export function parseRssMiB(text) {
    const m = String(text).match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) / 1024 : 0;
}
