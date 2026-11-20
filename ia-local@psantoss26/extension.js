import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Soup from 'gi://Soup?version=3.0';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import * as L from './lib.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const SAVE_EVERY_S = 60;

const STATE_TEXT = {loaded: 'cargado', loading: 'cargando…', unloaded: 'descargado', unloading: 'descargando…'};

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch {
        return null;
    }
}

function expandHome(path) {
    return path.startsWith('~/') ? GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]) : path;
}

async function run(argv) {
    try {
        const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        const [out, err] = await proc.communicate_utf8_async(null, null);
        return {ok: proc.get_successful(), out: out ?? '', err: err ?? ''};
    } catch (e) {
        return {ok: false, out: '', err: String(e)};
    }
}

/** Fila de modelo: punto de estado, nombre, detalle y botón Cargar/Descargar. */
const ModelItem = GObject.registerClass(
class ModelItem extends PopupMenu.PopupBaseMenuItem {
    _init(onToggle) {
        super._init({reactive: true, can_focus: true});
        this._dot = new St.Label({text: '●', style_class: 'ia-local-dot', y_align: Clutter.ActorAlign.CENTER});
        this._name = new St.Label({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._detail = new St.Label({style_class: 'ia-local-dim', y_align: Clutter.ActorAlign.CENTER});
        this._button = new St.Button({style_class: 'ia-local-model-button', can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._dot);
        this.add_child(this._name);
        this.add_child(this._detail);
        this.add_child(this._button);
        this._button.connect('clicked', () => onToggle(this._model));
        this.connect('activate', () => onToggle(this._model));
    }

    update(model) {
        this._model = model;
        this._dot.style_class = `ia-local-dot ${model.state}`;
        this._name.text = model.id;
        const extra = [STATE_TEXT[model.state] ?? model.state];
        if (model.ctx)
            extra.push(`${L.formatCount(model.ctx)} ctx`);
        if (model.vision)
            extra.push('visión');
        this._detail.text = `${extra.join(' · ')}  `;
        const busy = model.state === 'loading' || model.state === 'unloading';
        this._button.label = model.state === 'loaded' ? 'Descargar' : busy ? '…' : 'Cargar';
        this._button.reactive = !busy;
    }
});

/** Etiqueta de solo lectura, multilínea. */
function infoItem(menu, className = 'ia-local-stats') {
    const item = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
    item.label.style_class = className;
    item.label.clutter_text.line_wrap = false;
    menu.addMenuItem(item);
    return item;
}

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'IA local');
        this._ext = ext;
        this._settings = ext.getSettings();
        this._session = new Soup.Session({timeout: 4});
        this._actionSession = new Soup.Session({timeout: 15});
        this._cancellable = new Gio.Cancellable();
        this._history = this._loadHistory();
        this._dirty = false;
        this._lastSave = GLib.get_monotonic_time();
        this._lastTick = null;
        this._prevStates = null;
        this._prevCpu = null;
        this._prevSlot = new Map();
        this._busy = false;
        this._snapshot = {};

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._icon = new St.Icon({
            gicon: Gio.icon_new_for_string(`${ext.path}/icons/ia-local-symbolic.svg`),
            style_class: 'system-status-icon ia-local-icon ia-off',
        });
        this._label = new St.Label({style_class: 'ia-local-panel-label', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._buildMenu();
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._tick();
        });

        this._settings.connectObject(
            'changed::refresh-seconds', () => this._schedule(),
            'changed::show-label', () => this._render(),
            this);
        this._schedule();
        this._tick();
    }

    // ---------- Menú ----------

    _buildMenu() {
        const m = this.menu;
        this._header = infoItem(m, 'ia-local-header');

        this._serviceSwitch = new PopupMenu.PopupSwitchMenuItem('Servicio en marcha', false);
        this._serviceSwitch.connect('toggled', (_i, on) => this._systemctl(on ? 'start' : 'stop'));
        m.addMenuItem(this._serviceSwitch);

        this._bootSwitch = new PopupMenu.PopupSwitchMenuItem('Iniciar con el PC', false);
        this._bootSwitch.connect('toggled', (_i, on) => this._systemctl(on ? 'enable' : 'disable'));
        m.addMenuItem(this._bootSwitch);

        m.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Modelos'));
        this._modelsSection = new PopupMenu.PopupMenuSection();
        m.addMenuItem(this._modelsSection);
        this._modelItems = new Map();
        this._noModels = infoItem(this._modelsSection, 'ia-local-dim');

        m.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Ahora'));
        this._nowItem = infoItem(m);

        m.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Consumo'));
        this._usageItem = infoItem(m);

        m.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Estadísticas de uso'));
        this._periods = [
            ['Hoy', 0], ['Últimos 7 días', 6], ['Últimos 30 días', 29], ['Todo', null],
        ].map(([title, days]) => {
            const sub = new PopupMenu.PopupSubMenuMenuItem(title);
            const body = infoItem(sub.menu);
            m.addMenuItem(sub);
            return {sub, body, title, days};
        });
        this._metricsHint = infoItem(m, 'ia-local-dim');

        m.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        m.addAction('Abrir interfaz web', () => this._openUri(this._url('/')));
        m.addAction('Editar modelos (models.ini)', () => {
            const path = expandHome(this._settings.get_string('preset-path'));
            this._openUri(Gio.File.new_for_path(path).get_uri());
        });
        m.addAction('Ver registro del servicio', () => this._openLog());
        m.addAction('Ajustes', () => this._ext.openPreferences());
    }

    _openUri(uri) {
        try {
            Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context(0, -1));
        } catch (e) {
            Main.notifyError('IA local', `No se pudo abrir ${uri}: ${e.message}`);
        }
    }

    _openLog() {
        const unit = this._settings.get_string('service-name');
        const cmd = `journalctl --user -u ${GLib.shell_quote(unit)} -f -n 200`;
        for (const term of [['ptyxis', '--new-window', '--'], ['gnome-terminal', '--'], ['kgx', '-e']]) {
            if (GLib.find_program_in_path(term[0])) {
                try {
                    Gio.Subprocess.new([...term, 'bash', '-c', cmd], Gio.SubprocessFlags.NONE);
                    return;
                } catch {}
            }
        }
        Main.notify('IA local', `Ejecuta: ${cmd}`);
    }

    // ---------- Acciones ----------

    async _systemctl(verb) {
        const unit = this._settings.get_string('service-name');
        const r = await run(['systemctl', '--user', verb, unit]);
        if (!r.ok)
            Main.notifyError('IA local', `systemctl ${verb} falló: ${r.err.trim()}`);
        this._tick();
    }

    async _toggleModel(model) {
        if (!model || model.state === 'loading' || model.state === 'unloading')
            return;
        const load = model.state !== 'loaded';
        if (load && !this._snapshot.active) {
            Main.notify('IA local', 'Arranca primero el servicio.');
            return;
        }
        try {
            const {status, text} = await this._request('POST', `/models/${load ? 'load' : 'unload'}`, {model: model.id}, this._actionSession);
            if (status >= 400)
                Main.notifyError('IA local', `No se pudo ${load ? 'cargar' : 'descargar'} ${model.id}: ${text.slice(0, 200)}`);
        } catch (e) {
            // La carga puede tardar más que el timeout; el estado se ve en el siguiente refresco.
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT) && !String(e).includes('timed out'))
                Main.notifyError('IA local', String(e.message ?? e));
        }
        this._tick();
    }

    // ---------- Lectura ----------

    _url(path) {
        return this._settings.get_string('server-url').replace(/\/+$/, '') + path;
    }

    async _request(method, path, body = null, session = this._session) {
        const msg = Soup.Message.new(method, this._url(path));
        if (body)
            msg.set_request_body_from_bytes('application/json', new GLib.Bytes(encoder.encode(JSON.stringify(body))));
        const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable);
        return {status: msg.get_status(), text: decoder.decode(bytes.get_data() ?? new Uint8Array())};
    }

    async _getJson(path) {
        const {status, text} = await this._request('GET', path);
        if (status !== 200)
            throw new Error(`${path}: HTTP ${status}`);
        return JSON.parse(text);
    }

    _schedule() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._settings.get_uint('refresh-seconds'), () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _tick() {
        if (this._busy)
            return;
        this._busy = true;
        try {
            await this._collect();
            this._render();
        } catch (e) {
            if (!this._cancellable.is_cancelled())
                console.warn(`[ia-local] ${e}`);
        } finally {
            this._busy = false;
        }
    }

    async _collect() {
        const now = GLib.get_monotonic_time() / 1e6;
        const elapsed = this._lastTick ? now - this._lastTick : 0;
        this._lastTick = now;
        const day = L.dayKey();
        const unit = this._settings.get_string('service-name');
        const s = {models: [], loaded: [], error: null};

        const show = await run(['systemctl', '--user', 'show', unit, '-p', 'ActiveState,UnitFileState,MainPID,LoadState']);
        const props = Object.fromEntries(show.out.trim().split('\n').map(l => l.split('=')));
        s.unitFound = props.LoadState === 'loaded';
        s.activeState = props.ActiveState ?? 'unknown';
        s.active = s.activeState === 'active';
        s.enabled = props.UnitFileState === 'enabled';
        s.mainPid = Number(props.MainPID) || 0;

        // Los contadores guardados solo valen para el mismo proceso router.
        if (this._history.router !== s.mainPid) {
            this._history.last = {};
            this._history.router = s.mainPid;
        }

        if (s.active) {
            try {
                s.models = L.parseModels(await this._getJson('/models'));
            } catch (e) {
                s.error = 'El servidor no responde';
            }
            try {
                s.build = (await this._getJson('/props')).build_info;
            } catch {}
        }

        // Transiciones de estado: cargas y fin de instancia.
        const states = new Map(s.models.map(m => [m.id, m.state]));
        for (const m of s.models) {
            const before = this._prevStates?.get(m.id);
            if (m.state === 'loaded' && this._prevStates && before !== 'loaded') {
                L.addLoad(this._history, m.id, day);
                this._dirty = true;
            }
        }
        for (const [id, before] of this._prevStates ?? []) {
            if (before === 'loaded' && states.get(id) !== 'loaded') {
                L.forget(this._history, id);
                this._prevSlot.delete(id);
            }
        }
        this._prevStates = states;

        // Solo modelos cargados, y siempre con autoload=false: nunca provocamos una carga.
        for (const m of s.models.filter(x => x.state === 'loaded')) {
            const q = `?model=${encodeURIComponent(m.id)}&autoload=false`;
            const info = {id: m.id, metrics: null, slot: null, tps: null, phase: 'idle'};
            try {
                const {status, text} = await this._request('GET', `/metrics${q}`);
                info.metricsStatus = status;
                if (status === 200)
                    info.metrics = L.parsePrometheus(text);
            } catch {}
            try {
                info.slot = L.parseSlot(await this._getJson(`/slots${q}`));
            } catch {}

            const prev = this._prevSlot.get(m.id);
            if (info.slot?.processing) {
                const sameTask = prev && prev.tasks === info.slot.tasks;
                if (info.slot.decoded > 0) {
                    info.phase = 'generating';
                    if (sameTask && elapsed > 0 && info.slot.decoded >= prev.decoded)
                        info.tps = (info.slot.decoded - prev.decoded) / elapsed;
                } else {
                    info.phase = 'prompt';
                }
            }
            if (info.slot)
                this._prevSlot.set(m.id, info.slot);

            const counters = {...info.metrics ?? {}};
            if (info.slot?.tasks !== null && info.slot?.tasks !== undefined)
                counters.tasks_total = info.slot.tasks;
            L.accumulate(this._history, m.id, counters, day);
            if (elapsed > 0 && elapsed < 120)
                L.addLoadedTime(this._history, m.id, elapsed, day);
            this._dirty = true;
            s.loaded.push(info);
        }

        // Procesos: router + hijos (una instancia por modelo cargado).
        if (s.mainPid) {
            const pids = [s.mainPid];
            for (let i = 0; i < pids.length && i < 32; i++) {
                const kids = readText(`/proc/${pids[i]}/task/${pids[i]}/children`);
                for (const k of (kids ?? '').trim().split(/\s+/).filter(Boolean))
                    pids.push(Number(k));
            }
            let rss = 0, ticks = 0;
            for (const pid of pids) {
                rss += L.parseRssMiB(readText(`/proc/${pid}/status`) ?? '');
                ticks += L.parseProcStat(readText(`/proc/${pid}/stat`) ?? '')?.ticks ?? 0;
            }
            s.pids = pids;
            s.rss = rss;
            if (this._prevCpu && this._prevCpu.pid === s.mainPid)
                s.cpu = L.cpuPercent(this._prevCpu.ticks, ticks, now - this._prevCpu.t);
            this._prevCpu = {pid: s.mainPid, ticks, t: now};
        } else {
            this._prevCpu = null;
        }

        // GPU (NVIDIA)
        if (GLib.find_program_in_path('nvidia-smi')) {
            const g = await run(['nvidia-smi', '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw', '--format=csv,noheader,nounits']);
            s.gpu = g.ok ? L.parseNvidiaGpu(g.out.split('\n')[0]) : null;
            if (s.pids?.length) {
                const a = await run(['nvidia-smi', '--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']);
                const apps = L.parseNvidiaApps(a.out);
                s.vram = s.pids.reduce((sum, pid) => sum + (apps.get(pid) ?? 0), 0);
            }
        }

        this._snapshot = s;
        this._maybeSave();
    }

    // ---------- Pintado ----------

    _render() {
        const s = this._snapshot;
        if (!s.activeState)
            return;
        const loaded = s.loaded ?? [];
        const loading = (s.models ?? []).some(m => m.state === 'loading' || m.state === 'unloading');
        const generating = loaded.find(i => i.phase !== 'idle');

        let cls = 'ia-off';
        if (s.active && s.error)
            cls = 'ia-error';
        else if (loading)
            cls = 'ia-loading';
        else if (generating)
            cls = 'ia-busy';
        else if (s.active)
            cls = '';
        this._icon.style_class = `system-status-icon ia-local-icon ${cls}`;

        let label = '';
        if (generating?.phase === 'generating' && generating.tps)
            label = `${Math.round(generating.tps)} tok/s`;
        else if (generating?.phase === 'prompt')
            label = 'leyendo…';
        else if (loading)
            label = 'cargando…';
        else if (loaded.length)
            label = loaded.map(i => i.id.split(/[-.]/)[0]).join(' + ');
        this._label.text = label;
        this._label.visible = this._settings.get_boolean('show-label') && !!label;

        // Cabecera e interruptores
        const stateText = {active: 'activo', inactive: 'parado', activating: 'arrancando…', deactivating: 'parando…', failed: 'falló'};
        if (!s.unitFound) {
            this._header.label.text = `No existe ${this._settings.get_string('service-name')}`;
        } else {
            const parts = [`Servidor ${stateText[s.activeState] ?? s.activeState}`];
            if (s.active)
                parts.push(this._settings.get_string('server-url').replace(/^https?:\/\//, ''));
            if (s.build)
                parts.push(s.build.split('-')[0]);
            if (s.error)
                parts.push(s.error);
            this._header.label.text = parts.join(' · ');
        }
        this._serviceSwitch.setToggleState(s.active || s.activeState === 'activating');
        this._bootSwitch.setToggleState(s.enabled);
        this._serviceSwitch.reactive = this._bootSwitch.reactive = !!s.unitFound;

        // Modelos
        const seen = new Set();
        for (const model of s.models ?? []) {
            seen.add(model.id);
            let item = this._modelItems.get(model.id);
            if (!item) {
                item = new ModelItem(m => this._toggleModel(m));
                this._modelItems.set(model.id, item);
                this._modelsSection.addMenuItem(item);
            }
            item.update(model);
        }
        for (const [id, item] of this._modelItems) {
            if (!seen.has(id)) {
                item.destroy();
                this._modelItems.delete(id);
            }
        }
        this._noModels.visible = !(s.models ?? []).length;
        this._noModels.label.text = s.active ? 'Sin modelos (¿servidor arrancando?)' : 'Arranca el servicio para ver los modelos';

        // Ahora
        const now = [];
        for (const i of loaded) {
            const phase = i.phase === 'generating' ? `generando${i.tps ? ` · ${i.tps.toFixed(1)} tok/s` : ''}`
                : i.phase === 'prompt' ? 'procesando el prompt' : 'en espera';
            now.push(`${i.id}: ${phase}`);
            if (i.slot?.ctx) {
                const pct = Math.round((i.slot.used / i.slot.ctx) * 100);
                now.push(`   Contexto: ${L.formatCount(i.slot.used)} / ${L.formatCount(i.slot.ctx)} (${pct} %)`);
            }
            const mt = i.metrics;
            if (mt) {
                const parts = [];
                if (Number.isFinite(mt.predicted_tokens_seconds) && mt.predicted_tokens_seconds > 0)
                    parts.push(`gen ${mt.predicted_tokens_seconds.toFixed(1)} tok/s`);
                if (Number.isFinite(mt.prompt_tokens_seconds) && mt.prompt_tokens_seconds > 0)
                    parts.push(`prompt ${Math.round(mt.prompt_tokens_seconds)} tok/s`);
                if (parts.length)
                    now.push(`   Media de la sesión: ${parts.join(' · ')}`);
                now.push(`   Sesión: ${L.formatCount(mt.prompt_tokens_total)} entrada · ${L.formatCount(mt.tokens_predicted_total)} salida`);
                if (Number.isFinite(mt.requests_deferred) && mt.requests_deferred > 0)
                    now.push(`   En cola: ${mt.requests_deferred}`);
            }
            if (Number.isFinite(i.slot?.tasks))
                now.push(`   Peticiones desde que se cargó: ${L.formatCount(i.slot.tasks)}`);
        }
        this._nowItem.label.text = now.length ? now.join('\n') : s.active ? 'Ningún modelo cargado' : 'Servicio parado';

        // Consumo
        const use = [];
        if (s.gpu) {
            const g = s.gpu;
            const extra = [`${g.util} %`, `${g.temp} °C`];
            if (g.power !== null)
                extra.push(`${Math.round(g.power)} W`);
            use.push(`GPU: ${extra.join(' · ')}`);
            use.push(`VRAM: ${L.formatMiB(g.memUsed)} / ${L.formatMiB(g.memTotal)}${s.vram ? ` (IA local ${L.formatMiB(s.vram)})` : ''}`);
        }
        if (s.mainPid) {
            use.push(`RAM proceso: ${L.formatMiB(s.rss)}`);
            if (Number.isFinite(s.cpu))
                use.push(`CPU proceso: ${Math.round(s.cpu)} %`);
        }
        this._usageItem.label.text = use.length ? use.join('\n') : 'Sin datos';

        // Histórico
        for (const p of this._periods) {
            const totals = p.days === null ? L.summarize(this._history) : L.summarize(this._history, L.daysAgo(p.days));
            const lines = [];
            const all = {prompt: 0, predicted: 0, genSeconds: 0, requests: 0};
            for (const [model, t] of Object.entries(totals).sort()) {
                lines.push(model);
                lines.push(`   Tokens: ${L.formatCount(t.prompt)} entrada · ${L.formatCount(t.predicted)} salida`);
                const r = L.rate(t.predicted, t.genSeconds);
                const extra = [`${L.formatCount(t.requests)} peticiones`];
                if (r)
                    extra.push(`${r.toFixed(1)} tok/s medio`);
                lines.push(`   ${extra.join(' · ')}`);
                lines.push(`   ${t.loads} cargas · ${L.formatDuration(t.loadedSeconds)} cargado · ${L.formatDuration(t.genSeconds)} generando`);
                for (const k of Object.keys(all))
                    all[k] += t[k];
            }
            p.body.label.text = lines.length ? lines.join('\n') : 'Sin uso registrado';
            p.sub.label.text = `${p.title}: ${L.formatCount(all.prompt + all.predicted)} tokens`;
        }

        const noMetrics = loaded.some(i => i.metricsStatus === 501);
        this._metricsHint.visible = noMetrics;
        this._metricsHint.label.text = 'Tokens sin contar: reinicia el servicio para aplicar metrics = true';
    }

    // ---------- Histórico en disco ----------

    _historyPath() {
        return GLib.build_filenamev([GLib.get_user_data_dir(), 'ia-local', 'history.json']);
    }

    _loadHistory() {
        const text = readText(this._historyPath());
        try {
            const h = text ? JSON.parse(text) : null;
            if (h?.version === 1) {
                h.last ??= {};
                return h;
            }
        } catch {}
        return L.emptyHistory();
    }

    _maybeSave(force = false) {
        const now = GLib.get_monotonic_time();
        if (!this._dirty || (!force && now - this._lastSave < SAVE_EVERY_S * 1e6))
            return;
        L.prune(this._history, this._settings.get_uint('history-days'));
        const path = this._historyPath();
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
            GLib.file_set_contents(path, JSON.stringify(this._history));
            this._dirty = false;
            this._lastSave = now;
        } catch (e) {
            console.warn(`[ia-local] no se pudo guardar el histórico: ${e}`);
        }
    }

    destroy() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = null;
        }
        this._cancellable.cancel();
        this._settings.disconnectObject(this);
        this._maybeSave(true);
        this._session.abort();
        this._actionSession.abort();
        super.destroy();
    }
});

export default class IaLocalExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
