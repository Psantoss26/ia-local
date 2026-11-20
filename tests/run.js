// Ejecutar: gjs -m tests/run.js
import System from 'system';
import * as L from '../ia-local@psantoss26/lib.js';

let failed = 0, passed = 0;
function eq(actual, expected, name) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a === e) {
        passed++;
    } else {
        failed++;
        print(`✗ ${name}\n    esperado: ${e}\n    obtenido: ${a}`);
    }
}

// parsePrometheus
eq(L.parsePrometheus(`# HELP llamacpp:prompt_tokens_total x
# TYPE llamacpp:prompt_tokens_total counter
llamacpp:prompt_tokens_total 120
llamacpp:tokens_predicted_total 3.4e2
llamacpp:kv_cache_usage_ratio{slot="0"} 0.25
basura
`), {prompt_tokens_total: 120, tokens_predicted_total: 340, kv_cache_usage_ratio: 0.25}, 'parsePrometheus');
eq(L.parsePrometheus(null), {}, 'parsePrometheus vacío');

// parseModels
eq(L.parseModels({data: [{id: 'g', status: {value: 'loaded', args: ['--ctx-size', '65536']}, architecture: {input_modalities: ['text', 'image']}}, {id: 'q', status: {value: 'unloaded'}}]}),
    [{id: 'g', state: 'loaded', ctx: 65536, vision: true}, {id: 'q', state: 'unloaded', ctx: null, vision: false}], 'parseModels');

// nvidia
eq(L.parseNvidiaGpu('37, 3972, 16303, 45, 61.2'), {util: 37, memUsed: 3972, memTotal: 16303, temp: 45, power: 61.2}, 'parseNvidiaGpu');
eq(L.parseNvidiaGpu('37, 3972, 16303, 45, [N/A]').power, null, 'parseNvidiaGpu sin potencia');
eq([...L.parseNvidiaApps('10, 268\n145003, 13000\n145003, 100\n')], [[10, 268], [145003, 13100]], 'parseNvidiaApps');

// accumulate
const day = '2026-11-20';
let h = L.emptyHistory();
L.accumulate(h, 'q', {prompt_tokens_total: 100, tokens_predicted_total: 50}, day);
eq(h.days[day].q.prompt, 100, 'primera lectura cuenta lo existente');
L.accumulate(h, 'q', {prompt_tokens_total: 130, tokens_predicted_total: 80}, day);
eq([h.days[day].q.prompt, h.days[day].q.predicted], [130, 80], 'delta creciente');
L.accumulate(h, 'q', {prompt_tokens_total: 10, tokens_predicted_total: 5}, day);
eq([h.days[day].q.prompt, h.days[day].q.predicted], [140, 85], 'reinicio de contador');
L.forget(h, 'q');
L.accumulate(h, 'q', {prompt_tokens_total: 7}, '2026-11-21');
eq(h.days['2026-11-21'].q.prompt, 7, 'tras forget, instancia nueva');
L.addLoad(h, 'q', day);
L.addLoadedTime(h, 'q', 30, day);
eq([h.days[day].q.loads, h.days[day].q.loadedSeconds], [1, 30], 'cargas y tiempo cargado');

// summarize / prune
eq(L.summarize(h).q.prompt, 147, 'summarize total');
eq(L.summarize(h, '2026-11-21').q.prompt, 7, 'summarize desde');
const today = new Date(2026, 10, 21);
eq(L.daysAgo(1, today), '2026-11-20', 'daysAgo');
L.prune(h, 0, today);
eq(Object.keys(h.days), ['2026-11-21'], 'prune');

// formato
eq(L.formatCount(1234), '1234', 'formatCount pequeño');
eq(L.formatCount(15300), '15.3 k', 'formatCount k');
eq(L.formatCount(2500000), '2.50 M', 'formatCount M');
eq(L.formatMiB(13100), '12.8 GiB', 'formatMiB');
eq(L.formatDuration(3725), '1 h 2 min', 'formatDuration');
eq(L.rate(100, 0), null, 'rate sin tiempo');

// parseSlot
eq(L.parseSlot([{n_ctx: 131072, is_processing: true, id_task: 1218, n_prompt_tokens: 33880, n_prompt_tokens_processed: 10, next_token: [{n_decoded: 120}]}]),
    {ctx: 131072, used: 34000, processing: true, tasks: 1218, decoded: 120, promptProcessed: 10}, 'parseSlot');
eq(L.parseSlot([{n_ctx: 8, id_task: -1}]).tasks, null, 'parseSlot sin tarea');
eq(L.parseSlot({error: 1}), null, 'parseSlot error');
const h2 = L.emptyHistory();
L.accumulate(h2, 'g', {tasks_total: 5}, day);
L.accumulate(h2, 'g', {tasks_total: 9}, day);
eq(h2.days[day].g.requests, 9, 'peticiones por id_task');

// /proc
eq(L.parseProcStat('145003 (llama server) S 1 2 3 4 5 6 7 8 9 10 200 50 0 0'), {ppid: 1, ticks: 250}, 'parseProcStat');
eq(L.parseRssMiB('Name: x\nVmRSS:\t  2048 kB\n'), 2, 'parseRssMiB');
eq(L.cpuPercent(100, 300, 2), 100, 'cpuPercent');
eq(L.dayKey(new Date(2026, 0, 5)), '2026-01-05', 'dayKey');

print(`${passed} bien, ${failed} mal`);
if (failed)
    System.exit(1);
