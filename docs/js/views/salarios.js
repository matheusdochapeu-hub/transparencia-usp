/* Salários — folha de pagamento anonimizada (Portal da Transparência USP)
 * com filtros interativos por vínculo, campus, unidade, carreira, jornada,
 * tempo de serviço e sexo (est. IBGE), além de cruzamentos estruturais
 * oficiais para cor de pele (raça/cor) e faixa etária. */

import { store } from '../data.js';
import { lineChart, hBars, barsChart, scatterChart, destroyChart } from '../charts.js';
import { pageHead, seg, bindSegs, notice, emptyState } from '../ui.js';
import { esc, fmtInt, fmtPct, pearson, linreg, pValue, downloadFile, toCSV, debounce } from '../util.js';

const money0 = (v) =>
  v == null || !Number.isFinite(v)
    ? '–'
    : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });

const money2 = (v) =>
  v == null || !Number.isFinite(v)
    ? '–'
    : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: 2 });

const moneyM = (v) =>
  v == null || !Number.isFinite(v)
    ? '–'
    : `R$ ${(v / 1e6).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} M`;

const CARREIRA_LABEL = [
  'Prof. Titular',
  'Prof. Doutor / Associado',
  'Outros Docentes',
  'Superior (Analista / Especialista)',
  'Técnico (Nível Médio)',
  'Básico (Fundamental)',
  'Outros TA / Ex-FAENQUIL',
];

const TA_LEVELS = [
  { idx: 3, short: 'Superior', label: 'Superior (Analista / Especialista)', color: 'var(--brand)' },
  { idx: 4, short: 'Técnico (Médio)', label: 'Técnico (Nível Médio)', color: 'var(--c2)' },
  { idx: 5, short: 'Básico', label: 'Básico (Fundamental)', color: 'var(--c3)' },
];

const TEMPO_FAIXAS = [
  { key: '0-5', label: '00 – 05 anos', min: 0, max: 5 },
  { key: '6-10', label: '06 – 10 anos', min: 6, max: 10 },
  { key: '11-20', label: '11 – 20 anos', min: 11, max: 20 },
  { key: '21-30', label: '21 – 30 anos', min: 21, max: 30 },
  { key: '31-40', label: '31 – 40 anos', min: 31, max: 40 },
  { key: '41+', label: '41+ anos', min: 41, max: 999 },
];

const AGE_ORDER = [
  '18 - 20 anos',
  '21 - 30 anos',
  '31 - 40 anos',
  '41 - 50 anos',
  '51 - 60 anos',
  '61 - 70 anos',
  '71 - 80 anos',
  'Acima de 81 anos',
];

const HIST_BINS = [
  { label: 'Até 5k', min: 0, max: 5000 },
  { label: '5k–10k', min: 5000, max: 10000 },
  { label: '10k–15k', min: 10000, max: 15000 },
  { label: '15k–20k', min: 15000, max: 20000 },
  { label: '20k–25k', min: 20000, max: 25000 },
  { label: '25k–30k', min: 25000, max: 30000 },
  { label: '30k–35k', min: 30000, max: 35000 },
  { label: '35k–40k', min: 35000, max: 40000 },
  { label: '40k–50k', min: 40000, max: 50000 },
  { label: '50k+', min: 50000, max: Infinity },
];

/* Índices das colunas em salarios.json -> rows:
 * 0:pop (0=Ativo,1=Apos) | 1:vinc (0=Doc,1=TA) | 2:campusIdx | 3:unitIdx
 * 4:carreiraIdx | 5:jornIdx | 6:tempoAnos | 7:sexoIdx (0=M,1=F,2=Indef)
 * 8:salInt | 9:liqInt | 10:funcEst */

function quantile(sorted, p) {
  const n = sorted.length;
  if (!n) return NaN;
  const k = (n - 1) * p;
  const f = Math.floor(k);
  const c = Math.ceil(k);
  return f === c ? sorted[k] : sorted[f] * (c - k) + sorted[c] * (k - f);
}

function summarize(rows) {
  const n = rows.length;
  if (!n) {
    return { n: 0, mean: NaN, median: NaN, p25: NaN, p75: NaN, p90: NaN, min: NaN, max: NaN, sum: 0, liqMean: NaN, nDoc: 0, nTa: 0 };
  }
  const sals = new Float64Array(n);
  let sumSal = 0;
  let sumLiq = 0;
  let nDoc = 0;
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    const s = r[8];
    sals[i] = s;
    sumSal += s;
    sumLiq += r[9];
    if (r[1] === 0) nDoc++;
  }
  sals.sort();
  return {
    n,
    mean: sumSal / n,
    median: quantile(sals, 0.5),
    p25: quantile(sals, 0.25),
    p75: quantile(sals, 0.75),
    p90: quantile(sals, 0.9),
    min: sals[0],
    max: sals[n - 1],
    sum: sumSal,
    liqMean: sumLiq / n,
    nDoc,
    nTa: n - nDoc,
  };
}

function fmtGap(val, base) {
  if (!Number.isFinite(val) || !Number.isFinite(base) || !base) return '–';
  const g = ((val / base) - 1) * 100;
  const sign = g > 0 ? '+' : '';
  const color = g > 0.5 ? 'var(--pos)' : g < -0.5 ? 'var(--neg)' : 'var(--muted)';
  return `<span style="color:${color};font-weight:620">${sign}${fmtPct(g)}</span>`;
}

export async function render(el) {
  const data = await store.salarios();
  if (!data || !data.rows?.length) {
    el.innerHTML = pageHead({
      eyebrow: 'Portal da Transparência USP',
      title: 'Salários',
      lead: 'Dados salariais indisponíveis no momento.',
    });
    return;
  }

  const { dict, rows: allRows, refLabel, demoRef, meta } = data;
  const campuses = dict.campuses; // [{name, key}]
  const units = dict.units; // [{sigla, name, campus, key}]
  const carreiras = dict.carreiras.map((c, i) => CARREIRA_LABEL[i] || c);
  const jornadas = dict.jornadas;

  // Sincroniza filtro inicial com o recorte global da barra superior (se houver)
  let initCampus = 'all';
  let initUnit = 'all';
  if (!store.isGlobal && store.scopeInfo) {
    if (store.scopeInfo.type === 'campus') {
      const ci = campuses.findIndex((c) => c.name === store.scopeInfo.name || c.key === store.scopeKey);
      if (ci >= 0) initCampus = String(ci);
    } else if (store.scopeInfo.type === 'unit') {
      const ui = units.findIndex((u) => u.sigla === store.scopeInfo.unidade || u.key === store.scopeKey);
      if (ui >= 0) {
        initUnit = String(ui);
        initCampus = String(units[ui].campus);
      }
    }
  }

  const st = {
    vinc: 'all', // 'all' | '0' (Docente) | '1' (TA)
    metric: 'median', // 'median' | 'mean'
    sexo: 'all', // 'all' | '0' (M) | '1' (F)
    campus: initCampus,
    unit: initUnit,
    carreira: 'all',
    jornada: 'all',
    tempo: 'all',
    funcEst: 'all', // 'all' | '1' | '0'
    tab: 'geral', // 'geral' | 'local' | 'tempo' | 'sexo' | 'demo'
    unitQuery: '',
    unitSort: 'mean',
    unitDir: -1,
    tempoExclLorena: false,
  };

  const popLabel = store.popInfo.label;

  el.innerHTML = `
    ${pageHead({
      eyebrow: `Portal da Transparência USP · Folha ${esc(refLabel)} (anonimizada)`,
      title: 'Salários',
      lead: `Comparação interativa do <b>Salário Mensal bruto regular</b> de docentes e servidores técnico-administrativos (${esc(popLabel.toLowerCase())}), sem nomes individuais. Filtre simultaneamente por vínculo, campus, unidade, carreira, jornada, tempo de USP e sexo (est. IBGE), e explore os cruzamentos estruturais de raça/cor e idade.`,
      actions: `
        <button class="btn" id="salResetBtn" type="button">Limpar filtros</button>
        <button class="btn primary" id="salCsvBtn" type="button">Exportar CSV</button>
      `,
    })}

    <div class="card" style="margin-bottom:16px">
      <div class="toolbar" style="margin-bottom:12px">
        <div class="field">
          <label>Vínculo</label>
          ${seg('vinc', [
            { v: 'all', label: 'Todos' },
            { v: '0', label: 'Docentes' },
            { v: '1', label: 'Servidores TA' },
          ], st.vinc)}
        </div>
        <div class="field">
          <label>Nível Técnico-Adm. (TA)</label>
          ${seg('taLevel', [
            { v: 'all', label: 'Todos' },
            { v: '3', label: 'Superior' },
            { v: '4', label: 'Técnico (Médio)' },
            { v: '5', label: 'Básico' },
          ], 'all')}
        </div>
        <div class="field">
          <label>Métrica nos gráficos</label>
          ${seg('metric', [
            { v: 'median', label: 'Mediana (P50)' },
            { v: 'mean', label: 'Média' },
          ], st.metric)}
        </div>
        <div class="field">
          <label>Sexo (est. IBGE)</label>
          ${seg('sexo', [
            { v: 'all', label: 'Todos' },
            { v: '0', label: 'Masculino' },
            { v: '1', label: 'Feminino' },
          ], st.sexo)}
        </div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px">
        <div class="field">
          <label for="fCampus">Campus</label>
          <select id="fCampus">
            <option value="all">Todos os 7 campi</option>
            ${campuses.map((c, i) => `<option value="${i}">${esc(c.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="fUnit">Unidade / Órgão</label>
          <select id="fUnit"></select>
        </div>
        <div class="field">
          <label for="fCarreira">Carreira / Classe</label>
          <select id="fCarreira"></select>
        </div>
        <div class="field">
          <label for="fJornada">Jornada</label>
          <select id="fJornada">
            <option value="all">Todas as jornadas</option>
            ${jornadas.map((j, i) => `<option value="${i}">${esc(j)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="fTempo">Tempo de USP</label>
          <select id="fTempo">
            <option value="all">Todas as faixas</option>
            ${TEMPO_FAIXAS.map((t) => `<option value="${t.key}">${esc(t.label)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="fFuncEst">Função de Estrutura</label>
          <select id="fFuncEst">
            <option value="all">Todos</option>
            <option value="1">Com chefia / coordenação</option>
            <option value="0">Sem função de estrutura</option>
          </select>
        </div>
      </div>

      <div id="activeChips" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;align-items:center"></div>
    </div>

    <div class="kpis" id="salKpis" style="margin-bottom:18px"></div>

    <div style="margin-bottom:16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
      ${seg('tab', [
        { v: 'geral', label: 'Visão Geral & Carreiras' },
        { v: 'local', label: 'Campus & Unidades' },
        { v: 'tempo', label: 'Tempo de Serviço' },
        { v: 'sexo', label: 'Sexo (est. IBGE)' },
        { v: 'demo', label: 'Cor de Pele & Idade' },
      ], st.tab)}
      <span class="hint" id="salScopeHint" style="font-size:.78rem;color:var(--muted);margin-left:auto"></span>
    </div>

    <div id="salBody"></div>

    <div class="section">${notice(
      `<b>Metodologia (${esc(refLabel)}):</b> Foram analisados <b>${fmtInt(meta.analyzed)}</b> vínculos com salário mensal positivo (excluídos ${meta.excludedZero} afastamentos/desligamentos com salário mensal R$ 0 e ${meta.excludedOther} linhas avulsas sem categoria). Como ${fmtPct(meta.pctEventuaisPos)} da folha de ${esc(refLabel)} inclui 13º salário em <i>Parcelas Eventuais</i>, todas as comparações utilizam o <b>Salário Mensal bruto regular</b>. Nenhum nome ou identificador pessoal é armazenado no painel.`,
      'info'
    )}</div>
  `;

  const fCampus = el.querySelector('#fCampus');
  const fUnit = el.querySelector('#fUnit');
  const fCarreira = el.querySelector('#fCarreira');
  const fJornada = el.querySelector('#fJornada');
  const fTempo = el.querySelector('#fTempo');
  const fFuncEst = el.querySelector('#fFuncEst');
  const salBody = el.querySelector('#salBody');

  function populateUnits() {
    const campFilter = st.campus === 'all' ? null : Number(st.campus);
    const list = units
      .map((u, idx) => ({ ...u, idx }))
      .filter((u) => campFilter == null || u.campus === campFilter)
      .sort((a, b) => a.sigla.localeCompare(b.sigla, 'pt-BR'));

    fUnit.innerHTML =
      `<option value="all">Todas (${list.length} unidades)</option>` +
      list.map((u) => `<option value="${u.idx}">${esc(u.sigla)} — ${esc(u.name)}</option>`).join('');

    if (st.unit !== 'all' && !list.some((u) => String(u.idx) === st.unit)) {
      st.unit = 'all';
    }
    fUnit.value = st.unit;
  }

  function populateCarreiras() {
    const docOpts = [0, 1, 2].map((i) => `<option value="${i}">${esc(carreiras[i])}</option>`).join('');
    const taOpts = [3, 4, 5, 6].map((i) => `<option value="${i}">${esc(carreiras[i])}</option>`).join('');
    if (st.vinc === '0') {
      fCarreira.innerHTML = `<option value="all">Todas as classes docentes</option>${docOpts}`;
      if (st.carreira !== 'all' && Number(st.carreira) >= 3) st.carreira = 'all';
    } else if (st.vinc === '1') {
      fCarreira.innerHTML = `<option value="all">Todos os níveis TA</option>${taOpts}`;
      if (st.carreira !== 'all' && Number(st.carreira) <= 2) st.carreira = 'all';
    } else {
      fCarreira.innerHTML =
        `<option value="all">Todas as carreiras</option>` +
        `<optgroup label="Servidores Técnico-Administrativos (TA)">${taOpts}</optgroup>` +
        `<optgroup label="Docentes">${docOpts}</optgroup>`;
    }
    fCarreira.value = st.carreira;
  }

  fCampus.value = st.campus;
  populateUnits();
  populateCarreiras();

  function popMatches(r) {
    if (store.population === 'ativo') return r[0] === 0;
    if (store.population === 'apos') return r[0] === 1;
    return true;
  }

  function filterRows(ignore = {}) {
    const tObj = st.tempo === 'all' ? null : TEMPO_FAIXAS.find((t) => t.key === st.tempo);
    const vincN = st.vinc === 'all' ? null : Number(st.vinc);
    const sexoN = st.sexo === 'all' ? null : Number(st.sexo);
    const campN = st.campus === 'all' ? null : Number(st.campus);
    const unitN = st.unit === 'all' ? null : Number(st.unit);
    const carN = st.carreira === 'all' ? null : Number(st.carreira);
    const jorN = st.jornada === 'all' ? null : Number(st.jornada);
    const feN = st.funcEst === 'all' ? null : Number(st.funcEst);

    const out = [];
    for (let i = 0; i < allRows.length; i++) {
      const r = allRows[i];
      if (!ignore.pop && !popMatches(r)) continue;
      if (!ignore.vinc && vincN != null && r[1] !== vincN) continue;
      if (!ignore.campus && campN != null && r[2] !== campN) continue;
      if (!ignore.unit && unitN != null && r[3] !== unitN) continue;
      if (!ignore.carreira && carN != null && r[4] !== carN) continue;
      if (!ignore.jornada && jorN != null && r[5] !== jorN) continue;
      if (!ignore.tempo && tObj && (r[6] < tObj.min || r[6] > tObj.max)) continue;
      if (!ignore.sexo && sexoN != null && r[7] !== sexoN) continue;
      if (!ignore.funcEst && feN != null && r[10] !== feN) continue;
      out.push(r);
    }
    return out;
  }

  const pickVal = (s) => (st.metric === 'mean' ? s.mean : s.median);
  const metricLabel = () => (st.metric === 'mean' ? 'Média' : 'Mediana (P50)');
  const metricShort = () => (st.metric === 'mean' ? 'Média' : 'Mediana');

  function renderChips(nFiltered, nPopTotal) {
    const chips = [];
    if (st.vinc !== 'all') chips.push({ k: 'vinc', label: `Vínculo: ${dict.vinculos[Number(st.vinc)]}` });
    if (st.sexo !== 'all') chips.push({ k: 'sexo', label: `Sexo (est.): ${dict.sexos[Number(st.sexo)]}` });
    if (st.campus !== 'all') chips.push({ k: 'campus', label: `Campus: ${campuses[Number(st.campus)].name}` });
    if (st.unit !== 'all') chips.push({ k: 'unit', label: `Unidade: ${units[Number(st.unit)].sigla}` });
    if (st.carreira !== 'all') chips.push({ k: 'carreira', label: `Carreira: ${carreiras[Number(st.carreira)]}` });
    if (st.jornada !== 'all') chips.push({ k: 'jornada', label: `Jornada: ${jornadas[Number(st.jornada)]}` });
    if (st.tempo !== 'all') chips.push({ k: 'tempo', label: `Tempo: ${TEMPO_FAIXAS.find((t) => t.key === st.tempo)?.label}` });
    if (st.funcEst !== 'all') chips.push({ k: 'funcEst', label: st.funcEst === '1' ? 'Com chefia/estrutura' : 'Sem chefia/estrutura' });

    const box = el.querySelector('#activeChips');
    const pctCov = nPopTotal ? (nFiltered / nPopTotal) * 100 : 0;
    const summaryText = `<span style="font-size:.76rem;color:var(--muted)">Mostrando <b>${fmtInt(nFiltered)}</b> de ${fmtInt(nPopTotal)} vínculos (${fmtPct(pctCov)} de ${esc(popLabel.toLowerCase())})</span>`;
    if (!chips.length) {
      box.innerHTML = summaryText;
      return;
    }
    box.innerHTML =
      summaryText +
      chips
        .map(
          (c) =>
            `<button type="button" class="pill" aria-pressed="true" data-rm="${esc(c.k)}" title="Remover filtro">${esc(c.label)} <span style="opacity:.7">×</span></button>`
        )
        .join('') +
      `<button type="button" class="pill" data-rm="__all" title="Limpar todos os filtros" style="border-style:dashed">Limpar tudo</button>`;

    box.querySelectorAll('button[data-rm]').forEach((b) => {
      b.addEventListener('click', () => {
        const k = b.dataset.rm;
        if (k === '__all') {
          resetAllFilters();
          return;
        }
        st[k] = 'all';
        if (k === 'campus') st.unit = 'all';
        syncControls();
        draw();
      });
    });
  }

  function syncControls() {
    fCampus.value = st.campus;
    populateUnits();
    populateCarreiras();
    fJornada.value = st.jornada;
    fTempo.value = st.tempo;
    fFuncEst.value = st.funcEst;
    const taLvl = ['3', '4', '5'].includes(st.carreira) ? st.carreira : 'all';
    for (const segName of ['vinc', 'metric', 'sexo', 'tab']) {
      el.querySelectorAll(`[data-seg="${segName}"] button`).forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.v === st[segName]));
      });
    }
    el.querySelectorAll('[data-seg="taLevel"] button').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.v === taLvl));
    });
  }

  function renderKpis(s, nPopTotal) {
    const shareDoc = s.n ? (s.nDoc / s.n) * 100 : 0;
    const sharePop = nPopTotal ? (s.n / nPopTotal) * 100 : 0;
    el.querySelector('#salKpis').innerHTML = `
      <div class="kpi" style="--kc:var(--brand)">
        <span class="k-label">Salário Mensal Médio</span>
        <span class="k-value" style="font-size:1.45rem">${money2(s.mean)}</span>
        <div class="k-foot"><span>Líquido médio*: <b>${money0(s.liqMean)}</b></span></div>
      </div>
      <div class="kpi" style="--kc:var(--c2)">
        <span class="k-label">Mediana (P50)</span>
        <span class="k-value" style="font-size:1.45rem">${money2(s.median)}</span>
        <div class="k-foot"><span>P25 ${money0(s.p25)} · P75 ${money0(s.p75)}</span></div>
      </div>
      <div class="kpi" style="--kc:var(--c3)">
        <span class="k-label">Vínculos no Recorte</span>
        <span class="k-value" style="font-size:1.45rem">${fmtInt(s.n)}</span>
        <div class="k-foot"><span>${fmtPct(shareDoc)} docentes · ${fmtPct(sharePop)} da USP</span></div>
      </div>
      <div class="kpi" style="--kc:var(--c4)">
        <span class="k-label">Folha Mensal Bruta</span>
        <span class="k-value" style="font-size:1.45rem">${moneyM(s.sum)}</span>
        <div class="k-foot"><span>P90: <b>${money0(s.p90)}</b> · Máx: ${money0(s.max)}</span></div>
      </div>
    `;
  }

  /* ------------------------------------------------------------------ TAB 1: VISÃO GERAL */
  function renderGeral(filtered) {
    if (!filtered.length) {
      salBody.innerHTML = `<div class="card">${emptyState('Nenhum vínculo corresponde à combinação atual de filtros. Clique em "Limpar filtros" para redefinir.')}</div>`;
      return;
    }

    const docRows = filtered.filter((r) => r[1] === 0);
    const taRows = filtered.filter((r) => r[1] === 1);
    const sDoc = summarize(docRows);
    const sTa = summarize(taRows);
    const sAll = summarize(filtered);

    // Base TA para comparar Superior vs Técnico (Médio) vs Básico sempre lado a lado
    const taCompBase = filterRows({ carreira: true }).filter((r) => r[1] === 1);
    const taTierRows = [
      ...TA_LEVELS.map((lv) => ({ ...lv, s: summarize(taCompBase.filter((r) => r[4] === lv.idx)) })),
      { idx: 6, short: 'Outros / Ex-FAENQUIL', label: carreiras[6], color: 'var(--muted)', s: summarize(taCompBase.filter((r) => r[4] === 6)) },
    ].filter((x) => x.s.n > 0);
    const taTotalN = taCompBase.length || 1;
    const sBas = taTierRows.find((x) => x.idx === 5)?.s;
    const sSup = taTierRows.find((x) => x.idx === 3)?.s;
    const sTec = taTierRows.find((x) => x.idx === 4)?.s;

    const taRatioTxt =
      sSup?.n && sTec?.n && sBas?.n
        ? `Na ${metricLabel().toLowerCase()}: <b>Superior</b> ganha <b>${(pickVal(sSup) / pickVal(sBas)).toFixed(2).replace('.', ',')}×</b> o Básico e <b>${(pickVal(sSup) / pickVal(sTec)).toFixed(2).replace('.', ',')}×</b> o Técnico (Médio); clique em uma linha para filtrar.`
        : 'Comparação direta dos níveis da carreira técnico-administrativa (clique para filtrar).';

    // Histogram
    const histCounts = HIST_BINS.map((b) => filtered.filter((r) => r[8] >= b.min && r[8] < b.max).length);

    // Carreiras
    const carStats = carreiras
      .map((name, idx) => ({ idx, name, s: summarize(filtered.filter((r) => r[4] === idx)) }))
      .filter((x) => x.s.n > 0)
      .sort((a, b) => pickVal(b.s) - pickVal(a.s));

    // Jornadas
    const jorStats = jornadas
      .map((name, idx) => ({ idx, name, s: summarize(filtered.filter((r) => r[5] === idx)) }))
      .filter((x) => x.s.n > 0)
      .sort((a, b) => pickVal(b.s) - pickVal(a.s));

    const ratioTxt =
      sDoc.n && sTa.n
        ? `Docentes recebem <b>${(pickVal(sDoc) / pickVal(sTa)).toFixed(2).replace('.', ',')}×</b> o valor de Servidores TA na ${metricLabel().toLowerCase()} (${fmtGap(pickVal(sDoc), pickVal(sTa))}).`
        : 'Selecione "Todos" em Vínculo para comparar Docentes vs Servidores TA lado a lado.';

    const taLevelsCardHtml = (isPrimary) => `
      <section class="card"${isPrimary ? '' : ' style="margin-bottom:16px"'}>
        <div class="card-head">
          <div>
            <h3>Servidores TA · Superior vs Técnico (Médio) vs Básico</h3>
            <p>${taRatioTxt}</p>
          </div>
        </div>
        <div id="gTaTierBars" style="margin-bottom:14px"></div>
        <div class="table-wrap" style="max-height:none">
          <table class="data" id="gTaTierTbl">
            <thead><tr><th>Nível TA</th><th>N</th><th>% dos TAs</th><th>Média</th><th>Mediana</th><th>P25</th><th>P75</th><th>vs Básico</th></tr></thead>
            <tbody>
              ${taTierRows
                .map((x) => {
                  const active = st.carreira === String(x.idx);
                  const ratioB = sBas?.n && x.idx !== 5 ? `${(pickVal(x.s) / pickVal(sBas)).toFixed(2).replace('.', ',')}×` : x.idx === 5 ? '<span class="dim">Ref.</span>' : '–';
                  return `<tr data-car="${x.idx}" style="cursor:pointer;${active ? 'background:var(--brand-soft);font-weight:620' : ''}">
                    <td><span class="row-label"><span class="swatch" style="background:${x.color}"></span><b>${esc(x.short)}</b></span></td>
                    <td class="num">${fmtInt(x.s.n)}</td>
                    <td class="num">${fmtPct((x.s.n / taTotalN) * 100)}</td>
                    <td class="num">${money0(x.s.mean)}</td>
                    <td class="num"><b>${money0(x.s.median)}</b></td>
                    <td class="num dim">${money0(x.s.p25)}</td>
                    <td class="num dim">${money0(x.s.p75)}</td>
                    <td class="num">${ratioB}</td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    const isTaOnly = st.vinc === '1';

    salBody.innerHTML = isTaOnly
      ? `
      ${taLevelsCardHtml(false)}

      <div class="grid cols-2">
        <section class="card">
          <div class="card-head">
            <div>
              <h3>Distribuição por Faixa Salarial</h3>
              <p>Quantidade de vínculos por faixa de Salário Mensal bruto regular.</p>
            </div>
          </div>
          <div id="gHistChart"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h3>Por Jornada de Trabalho · ${esc(metricLabel())}</h3>
              <p>Na jornada 24h de TA predominam Médicos e Cirurgiões-Dentistas (HU/HRAC).</p>
            </div>
          </div>
          <div id="gJorBars"></div>
        </section>
      </div>
    `
      : `
      <div class="grid cols-2" style="margin-bottom:16px">
        <section class="card">
          <div class="card-head">
            <div>
              <h3>Servidor TA vs Docente</h3>
              <p>${ratioTxt}</p>
            </div>
          </div>
          <div id="gVincBars" style="margin-bottom:14px"></div>
          <div class="table-wrap" style="max-height:none">
            <table class="data">
              <thead><tr><th>Vínculo</th><th>N</th><th>Média</th><th>Mediana</th><th>P25</th><th>P75</th></tr></thead>
              <tbody>
                ${[
                  { label: 'Docentes', s: sDoc },
                  { label: 'Servidores TA', s: sTa },
                  { label: 'Total filtrado', s: sAll },
                ]
                  .filter((x) => x.s.n > 0)
                  .map(
                    (x) => `<tr>
                    <td><b>${x.label}</b></td>
                    <td class="num">${fmtInt(x.s.n)}</td>
                    <td class="num">${money0(x.s.mean)}</td>
                    <td class="num">${money0(x.s.median)}</td>
                    <td class="num dim">${money0(x.s.p25)}</td>
                    <td class="num dim">${money0(x.s.p75)}</td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h3>Distribuição por Faixa Salarial</h3>
              <p>Quantidade de vínculos por faixa de Salário Mensal bruto regular.</p>
            </div>
          </div>
          <div id="gHistChart"></div>
        </section>
      </div>

      ${st.vinc !== '0' && taTierRows.length ? taLevelsCardHtml(false) : ''}

      <div class="grid cols-2">
        <section class="card">
          <div class="card-head">
            <div>
              <h3>Por Carreira / Classe · ${esc(metricLabel())}</h3>
              <p>Clique em uma barra para filtrar a carreira.</p>
            </div>
          </div>
          <div id="gCarBars"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h3>Por Jornada de Trabalho · ${esc(metricLabel())}</h3>
              <p>Na jornada 24h de TA predominam Médicos e Cirurgiões-Dentistas (HU/HRAC).</p>
            </div>
          </div>
          <div id="gJorBars"></div>
        </section>
      </div>
    `;

    const vincBarsEl = salBody.querySelector('#gVincBars');
    if (vincBarsEl) {
      const vincItems = [];
      if (sDoc.n) vincItems.push({ label: `Docentes (${fmtInt(sDoc.n)})`, value: pickVal(sDoc), color: 'var(--brand)' });
      if (sTa.n) vincItems.push({ label: `Servidores TA (${fmtInt(sTa.n)})`, value: pickVal(sTa), color: 'var(--c2)' });
      hBars(vincBarsEl, { items: vincItems, fmt: money0 });
    }

    const taTierBarsEl = salBody.querySelector('#gTaTierBars');
    if (taTierBarsEl) {
      hBars(taTierBarsEl, {
        items: taTierRows.map((x) => ({
          label: `${x.short} (${fmtInt(x.s.n)})`,
          value: pickVal(x.s),
          color: x.color,
        })),
        fmt: money0,
      });
      taTierBarsEl.querySelectorAll('.hbar').forEach((rowEl, i) => {
        rowEl.style.cursor = 'pointer';
        rowEl.title = 'Clique para filtrar este nível TA';
        rowEl.addEventListener('click', () => {
          const cid = String(taTierRows[i].idx);
          if (st.vinc === '1' && st.carreira === cid) {
            st.carreira = 'all';
          } else {
            st.vinc = '1';
            st.carreira = cid;
          }
          syncControls();
          draw();
        });
      });
      salBody.querySelectorAll('#gTaTierTbl tbody tr').forEach((tr) => {
        tr.addEventListener('click', () => {
          const cid = tr.dataset.car;
          if (st.vinc === '1' && st.carreira === cid) {
            st.carreira = 'all';
          } else {
            st.vinc = '1';
            st.carreira = cid;
          }
          syncControls();
          draw();
        });
      });
    }

    barsChart(salBody.querySelector('#gHistChart'), {
      labels: HIST_BINS.map((b) => b.label),
      values: histCounts,
      height: 230,
      fmt: (v) => `${fmtInt(v)} vínculos`,
      colorPos: 'var(--brand)',
    });

    const carBarsEl = salBody.querySelector('#gCarBars');
    if (carBarsEl) {
      hBars(carBarsEl, {
        items: carStats.map((x) => ({
          label: `${x.name} (${fmtInt(x.s.n)})`,
          value: pickVal(x.s),
          color: x.idx <= 2 ? 'var(--brand)' : x.idx === 3 ? 'var(--brand)' : x.idx === 4 ? 'var(--c2)' : x.idx === 5 ? 'var(--c3)' : 'var(--muted)',
        })),
        fmt: money0,
      });

      carBarsEl.querySelectorAll('.hbar').forEach((rowEl, i) => {
        rowEl.style.cursor = 'pointer';
        rowEl.title = 'Clique para filtrar esta carreira';
        rowEl.addEventListener('click', () => {
          st.carreira = String(carStats[i].idx);
          st.vinc = carStats[i].idx <= 2 ? '0' : '1';
          syncControls();
          draw();
        });
      });
    }

    hBars(salBody.querySelector('#gJorBars'), {
      items: jorStats.map((x) => ({
        label: `${x.name} (${fmtInt(x.s.n)})`,
        value: pickVal(x.s),
        color: x.idx <= 2 ? 'var(--c3)' : 'var(--c4)',
      })),
      fmt: money0,
    });

    salBody.querySelectorAll('#gJorBars .hbar').forEach((rowEl, i) => {
      rowEl.style.cursor = 'pointer';
      rowEl.title = 'Clique para filtrar esta jornada';
      rowEl.addEventListener('click', () => {
        st.jornada = String(jorStats[i].idx);
        syncControls();
        draw();
      });
    });
  }

  /* ------------------------------------------------------------------ TAB 2: CAMPUS E UNIDADES */
  function renderLocal() {
    const isTaOnly = st.vinc === '1';
    // Para comparar campi lado a lado, mantemos os outros filtros mas ignoramos o filtro de campus/unidade no gráfico de campi
    const campBase = filterRows({ campus: true, unit: true });
    const campStats = campuses
      .map((c, ci) => {
        const sub = campBase.filter((r) => r[2] === ci);
        const doc = sub.filter((r) => r[1] === 0);
        const ta = sub.filter((r) => r[1] === 1);
        return {
          ci,
          name: c.name,
          all: summarize(sub),
          doc: summarize(doc),
          ta: summarize(ta),
          sup: summarize(ta.filter((r) => r[4] === 3)),
          tec: summarize(ta.filter((r) => r[4] === 4)),
          bas: summarize(ta.filter((r) => r[4] === 5)),
          pctDoc: sub.length ? (doc.length / sub.length) * 100 : 0,
        };
      })
      .filter((x) => x.all.n > 0)
      .sort((a, b) => pickVal(b.all) - pickVal(a.all));

    // Unidades respeitam o filtro de campus (mas ignoram o filtro de unidade individual para poder comparar)
    const unitBase = filterRows({ unit: true });
    const byU = new Map();
    for (const r of unitBase) {
      const ui = r[3];
      if (!byU.has(ui)) byU.set(ui, []);
      byU.get(ui).push(r);
    }
    let unitStats = [...byU.entries()].map(([ui, sub]) => {
      const u = units[ui];
      const doc = sub.filter((r) => r[1] === 0);
      const ta = sub.filter((r) => r[1] === 1);
      return {
        ui,
        sigla: u.sigla,
        name: u.name,
        campus: campuses[u.campus].name,
        all: summarize(sub),
        doc: summarize(doc),
        ta: summarize(ta),
        sup: summarize(ta.filter((r) => r[4] === 3)),
        tec: summarize(ta.filter((r) => r[4] === 4)),
        bas: summarize(ta.filter((r) => r[4] === 5)),
        pctDoc: sub.length ? (doc.length / sub.length) * 100 : 0,
      };
    });

    salBody.innerHTML = `
      <section class="card" style="margin-bottom:16px">
        <div class="card-head">
          <div>
            <h3>Comparação por Campus · ${esc(metricLabel())}</h3>
            <p>Clique em qualquer linha do campus para filtrar todo o painel. ${isTaOnly ? 'Colunas detalhadas por <b>Superior</b>, <b>Técnico (Médio)</b> e <b>Básico</b>.' : 'Em Lorena, egressos da antiga FAENQUIL puxam a mediana TA para baixo.'}</p>
          </div>
        </div>
        <div id="locCampBars" style="margin-bottom:16px"></div>
        <div class="table-wrap" style="max-height:none">
          <table class="data" id="locCampTbl">
            <thead>
              <tr>
                <th>Campus</th><th>N</th>
                ${
                  isTaOnly
                    ? `<th>Média TA</th><th>Mediana TA</th><th>Superior (${esc(metricShort())})</th><th>Técnico / Médio</th><th>Básico</th>`
                    : '<th>% Doc</th><th>Média Geral</th><th>Mediana Geral</th><th>Média Docentes</th><th>Média TA</th>'
                }
              </tr>
            </thead>
            <tbody>
              ${campStats
                .map(
                  (c) => `<tr data-ci="${c.ci}" style="cursor:pointer;${String(c.ci) === st.campus ? 'background:var(--brand-soft)' : ''}">
                  <td><b>${esc(c.name)}</b></td>
                  <td class="num">${fmtInt(c.all.n)}</td>
                  ${
                    isTaOnly
                      ? `<td class="num"><b>${money0(c.all.mean)}</b></td>
                         <td class="num">${money0(c.all.median)}</td>
                         <td class="num">${c.sup.n ? money0(pickVal(c.sup)) : '–'}</td>
                         <td class="num">${c.tec.n ? money0(pickVal(c.tec)) : '–'}</td>
                         <td class="num">${c.bas.n ? money0(pickVal(c.bas)) : '–'}</td>`
                      : `<td class="num">${fmtPct(c.pctDoc)}</td>
                         <td class="num"><b>${money0(c.all.mean)}</b></td>
                         <td class="num">${money0(c.all.median)}</td>
                         <td class="num">${c.doc.n ? money0(c.doc.mean) : '–'}</td>
                         <td class="num">${c.ta.n ? money0(c.ta.mean) : '–'}</td>`
                  }
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h3>Ranking por Unidade / Órgão (${unitStats.length} unidades)</h3>
            <p>Clique nos cabeçalhos para reordenar ou em uma unidade para filtrar. ${st.campus !== 'all' ? `Filtrado em <b>${esc(campuses[Number(st.campus)].name)}</b>.` : ''}</p>
          </div>
          <div class="spacer"></div>
          <input type="search" id="unitSearch" placeholder="Buscar unidade (EESC, IME, HU…)" value="${esc(st.unitQuery)}" style="min-width:255px">
        </div>
        <div class="table-wrap" id="locUnitWrap" style="max-height:560px"></div>
      </section>
    `;

    hBars(salBody.querySelector('#locCampBars'), {
      items: campStats.map((c) => ({
        label: `${c.name} (${fmtInt(c.all.n)})`,
        value: pickVal(c.all),
        color: String(c.ci) === st.campus ? 'var(--brand)' : 'var(--c2)',
      })),
      fmt: money0,
    });

    salBody.querySelectorAll('#locCampTbl tbody tr').forEach((tr) => {
      tr.addEventListener('click', () => {
        const ci = tr.dataset.ci;
        st.campus = st.campus === ci ? 'all' : ci;
        st.unit = 'all';
        syncControls();
        draw();
      });
    });

    function drawUnitTable() {
      const q = st.unitQuery.trim().toLowerCase();
      let list = q
        ? unitStats.filter(
            (u) => u.sigla.toLowerCase().includes(q) || u.name.toLowerCase().includes(q) || u.campus.toLowerCase().includes(q)
          )
        : unitStats.slice();

      const keyFns = {
        sigla: (u) => u.sigla,
        n: (u) => u.all.n,
        pctDoc: (u) => u.pctDoc,
        mean: (u) => u.all.mean,
        median: (u) => u.all.median,
        doc: (u) => (u.doc.n ? u.doc.mean : -1),
        ta: (u) => (u.ta.n ? u.ta.mean : -1),
        sup: (u) => (u.sup.n ? pickVal(u.sup) : -1),
        tec: (u) => (u.tec.n ? pickVal(u.tec) : -1),
        bas: (u) => (u.bas.n ? pickVal(u.bas) : -1),
      };
      const keyFn = keyFns[st.unitSort] || keyFns.mean;

      list.sort((a, b) => {
        const va = keyFn(a);
        const vb = keyFn(b);
        if (typeof va === 'string') return va.localeCompare(vb, 'pt-BR') * st.unitDir;
        return (va - vb) * st.unitDir;
      });

      const th = (k, label) => {
        const sorted = st.unitSort === k;
        const arrow = sorted ? (st.unitDir < 0 ? '▼' : '▲') : '↕';
        return `<th class="sortable${sorted ? ' sorted' : ''}" data-sort="${k}">${label}<span class="arrow">${arrow}</span></th>`;
      };

      const wrap = salBody.querySelector('#locUnitWrap');
      if (!list.length) {
        wrap.innerHTML = emptyState('Nenhuma unidade encontrada.');
        return;
      }
      wrap.innerHTML = `<table class="data">
        <thead>
          <tr>
            ${th('sigla', 'Unidade')}
            <th>Campus</th>
            ${th('n', 'N')}
            ${
              isTaOnly
                ? `${th('mean', 'Média TA')}${th('median', 'Mediana TA')}${th('sup', 'Superior')}${th('tec', 'Técnico / Médio')}${th('bas', 'Básico')}`
                : `${th('pctDoc', '% Doc')}${th('mean', 'Média Geral')}${th('median', 'Mediana Geral')}${th('doc', 'Média Docentes')}${th('ta', 'Média TA')}`
            }
          </tr>
        </thead>
        <tbody>
          ${list
            .map(
              (u) => `<tr data-ui="${u.ui}" style="cursor:pointer;${String(u.ui) === st.unit ? 'background:var(--brand-soft)' : ''}">
              <td title="${esc(u.name)}"><b>${esc(u.sigla)}</b> <span class="dim" style="font-size:.74rem">· ${esc(u.name)}</span></td>
              <td class="dim">${esc(u.campus)}</td>
              <td class="num">${fmtInt(u.all.n)}</td>
              ${
                isTaOnly
                  ? `<td class="num"><b>${money0(u.all.mean)}</b></td>
                     <td class="num">${money0(u.all.median)}</td>
                     <td class="num">${u.sup.n ? money0(pickVal(u.sup)) : '–'}</td>
                     <td class="num">${u.tec.n ? money0(pickVal(u.tec)) : '–'}</td>
                     <td class="num">${u.bas.n ? money0(pickVal(u.bas)) : '–'}</td>`
                  : `<td class="num">${fmtPct(u.pctDoc)}</td>
                     <td class="num"><b>${money0(u.all.mean)}</b></td>
                     <td class="num">${money0(u.all.median)}</td>
                     <td class="num">${u.doc.n ? money0(u.doc.mean) : '–'}</td>
                     <td class="num">${u.ta.n ? money0(u.ta.mean) : '–'}</td>`
              }
            </tr>`
            )
            .join('')}
        </tbody>
      </table>`;

      wrap.querySelectorAll('th[data-sort]').forEach((h) => {
        h.addEventListener('click', () => {
          const k = h.dataset.sort;
          if (st.unitSort === k) st.unitDir *= -1;
          else {
            st.unitSort = k;
            st.unitDir = k === 'sigla' ? 1 : -1;
          }
          drawUnitTable();
        });
      });

      wrap.querySelectorAll('tbody tr').forEach((tr) => {
        tr.addEventListener('click', () => {
          const ui = tr.dataset.ui;
          if (st.unit === ui) {
            st.unit = 'all';
          } else {
            st.unit = ui;
            st.campus = String(units[Number(ui)].campus);
          }
          syncControls();
          draw();
        });
      });
    }

    drawUnitTable();
    salBody.querySelector('#unitSearch').addEventListener(
      'input',
      debounce((ev) => {
        st.unitQuery = ev.target.value;
        drawUnitTable();
      }, 120)
    );
  }

  /* ------------------------------------------------------------------ TAB 3: TEMPO DE SERVIÇO */
  function renderTempo() {
    const isTaOnly = st.vinc === '1';
    // Tempo USP só existe para Ativos (aposentados têm tempo = 0 no sistema da USP)
    // Quando em modo Servidores TA, ignoramos o filtro de carreira nas séries comparativas para mostrar Superior vs Médio vs Básico lado a lado
    const base = filterRows({ tempo: true, pop: true, carreira: isTaOnly }).filter((r) => r[0] === 0);
    const lorenaIdx = campuses.findIndex((c) => c.name === 'Lorena');
    const effBase = st.tempoExclLorena && lorenaIdx >= 0 ? base.filter((r) => r[2] !== lorenaIdx) : base;

    const bucketStats = TEMPO_FAIXAS.map((tf) => {
      const sub = effBase.filter((r) => r[6] >= tf.min && r[6] <= tf.max);
      const doc = sub.filter((r) => r[1] === 0);
      const ta = sub.filter((r) => r[1] === 1);
      return {
        ...tf,
        all: summarize(sub),
        doc: summarize(doc),
        ta: summarize(ta),
        sup: summarize(ta.filter((r) => r[4] === 3)),
        tec: summarize(ta.filter((r) => r[4] === 4)),
        bas: summarize(ta.filter((r) => r[4] === 5)),
      };
    });

    // Zoom 15–25 anos (Sexta-Parte)
    const zoomYears = [];
    for (let y = 15; y <= 25; y++) {
      const sub = effBase.filter((r) => r[6] === y);
      const ta = sub.filter((r) => r[1] === 1);
      zoomYears.push({
        yr: `${y}a`,
        doc: summarize(sub.filter((r) => r[1] === 0)),
        ta: summarize(ta),
        sup: summarize(ta.filter((r) => r[4] === 3)),
        tec: summarize(ta.filter((r) => r[4] === 4)),
        bas: summarize(ta.filter((r) => r[4] === 5)),
      });
    }

    salBody.innerHTML = `
      ${store.population === 'apos' ? notice('No sistema da USP, aposentados têm o campo <b>Tempo USP zerado (0)</b>. Por isso, os gráficos abaixo exibem exclusivamente <b>servidores e docentes ativos</b> respeitando seus demais filtros.', 'warn') : ''}

      <div class="grid cols-2" style="margin-top:${store.population === 'apos' ? '14px' : '0'};margin-bottom:16px">
        <section class="card">
          <div class="card-head">
            <div>
              <h3>Evolução por Faixa de Tempo USP · ${esc(metricLabel())}</h3>
              <p>${isTaOnly ? 'Progressão separada por <b>Superior</b>, <b>Técnico (Médio)</b> e <b>Básico</b>.' : 'Progressão de Docentes vs Servidores TA ativos (quinquênios + carreira).'}</p>
            </div>
          </div>
          <div id="tFaixaChart"></div>
          <div class="legend" style="margin-top:8px">
            ${
              isTaOnly
                ? `<span class="item"><span class="swatch" style="background:var(--brand)"></span>Superior</span>
                   <span class="item"><span class="swatch" style="background:var(--c2)"></span>Técnico (Médio)</span>
                   <span class="item"><span class="swatch" style="background:var(--c3)"></span>Básico</span>`
                : `<span class="item"><span class="swatch" style="background:var(--brand)"></span>Docentes Ativos</span>
                   <span class="item"><span class="swatch" style="background:var(--c2)"></span>Servidores TA Ativos</span>`
            }
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h3>Zoom 15–25 anos: O "Salto da Sexta-Parte" (20 anos)</h3>
              <p>Aos 20 anos entra a sexta-parte (+16,67%) + 4º quinquênio (+5%).</p>
            </div>
            <div class="spacer"></div>
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:.76rem;color:var(--muted);cursor:pointer">
              <input type="checkbox" id="chkExclLorena" ${st.tempoExclLorena ? 'checked' : ''}> Excluir Lorena (ex-FAENQUIL 20a)
            </label>
          </div>
          <div id="tZoomChart"></div>
        </section>
      </div>

      <section class="card">
        <div class="card-head">
          <div>
            <h3>Tabela por Faixa de Tempo de Serviço (Ativos)</h3>
            <p>A faixa 06–10 anos tem poucos servidores TA devido ao congelamento de concursos entre 2014 e 2021.</p>
          </div>
        </div>
        <div class="table-wrap" style="max-height:none">
          <table class="data">
            <thead>
              <tr>
                ${
                  isTaOnly
                    ? `<th>Faixa de Tempo USP</th><th>TA (N)</th><th>${esc(metricShort())} Geral TA</th><th>Superior (N)</th><th>Superior (${esc(metricShort())})</th><th>Técnico/Médio (N)</th><th>Técnico/Médio</th><th>Básico (N)</th><th>Básico</th>`
                    : '<th>Faixa de Tempo USP</th><th>Ativos (N)</th><th>Média Geral</th><th>Docentes (N)</th><th>Média Doc</th><th>Mediana Doc</th><th>TA (N)</th><th>Média TA</th><th>Mediana TA</th>'
                }
              </tr>
            </thead>
            <tbody>
              ${bucketStats
                .map(
                  (b) => `<tr data-tf="${b.key}" style="cursor:pointer;${st.tempo === b.key ? 'background:var(--brand-soft)' : ''}">
                  <td><b>${esc(b.label)}</b></td>
                  ${
                    isTaOnly
                      ? `<td class="num">${fmtInt(b.ta.n)}</td>
                         <td class="num"><b>${b.ta.n ? money0(pickVal(b.ta)) : '–'}</b></td>
                         <td class="num dim">${fmtInt(b.sup.n)}</td>
                         <td class="num">${b.sup.n ? money0(pickVal(b.sup)) : '–'}</td>
                         <td class="num dim">${fmtInt(b.tec.n)}</td>
                         <td class="num">${b.tec.n ? money0(pickVal(b.tec)) : '–'}</td>
                         <td class="num dim">${fmtInt(b.bas.n)}</td>
                         <td class="num">${b.bas.n ? money0(pickVal(b.bas)) : '–'}</td>`
                      : `<td class="num">${fmtInt(b.all.n)}</td>
                         <td class="num">${b.all.n ? money0(b.all.mean) : '–'}</td>
                         <td class="num">${fmtInt(b.doc.n)}</td>
                         <td class="num">${b.doc.n ? money0(b.doc.mean) : '–'}</td>
                         <td class="num">${b.doc.n ? money0(b.doc.median) : '–'}</td>
                         <td class="num">${fmtInt(b.ta.n)}</td>
                         <td class="num">${b.ta.n ? money0(b.ta.mean) : '–'}</td>
                         <td class="num">${b.ta.n ? money0(b.ta.median) : '–'}</td>`
                  }
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    lineChart(salBody.querySelector('#tFaixaChart'), {
      labels: bucketStats.map((b) => b.label.replace(' anos', '')),
      series: isTaOnly
        ? [
            { name: 'Superior', color: 'var(--brand)', values: bucketStats.map((b) => (b.sup.n ? pickVal(b.sup) : NaN)) },
            { name: 'Técnico (Médio)', color: 'var(--c2)', values: bucketStats.map((b) => (b.tec.n ? pickVal(b.tec) : NaN)) },
            { name: 'Básico', color: 'var(--c3)', values: bucketStats.map((b) => (b.bas.n ? pickVal(b.bas) : NaN)) },
          ]
        : [
            { name: 'Docentes', color: 'var(--brand)', values: bucketStats.map((b) => (b.doc.n ? pickVal(b.doc) : NaN)) },
            { name: 'Servidores TA', color: 'var(--c2)', values: bucketStats.map((b) => (b.ta.n ? pickVal(b.ta) : NaN)) },
          ],
      height: 250,
      fmt: money0,
      yMin: 0,
    });

    lineChart(salBody.querySelector('#tZoomChart'), {
      labels: zoomYears.map((z) => z.yr),
      series: isTaOnly
        ? [
            { name: 'Superior', color: 'var(--brand)', values: zoomYears.map((z) => (z.sup.n >= 3 ? pickVal(z.sup) : NaN)) },
            { name: 'Técnico (Médio)', color: 'var(--c2)', values: zoomYears.map((z) => (z.tec.n >= 3 ? pickVal(z.tec) : NaN)) },
            { name: 'Básico', color: 'var(--c3)', values: zoomYears.map((z) => (z.bas.n >= 3 ? pickVal(z.bas) : NaN)) },
          ]
        : [
            { name: 'Docentes', color: 'var(--brand)', values: zoomYears.map((z) => (z.doc.n >= 3 ? pickVal(z.doc) : NaN)) },
            { name: 'Servidores TA', color: 'var(--c2)', values: zoomYears.map((z) => (z.ta.n >= 3 ? pickVal(z.ta) : NaN)) },
          ],
      height: 250,
      fmt: money0,
      yMin: 0,
    });

    salBody.querySelector('#chkExclLorena').addEventListener('change', (ev) => {
      st.tempoExclLorena = ev.target.checked;
      renderTempo();
    });

    salBody.querySelectorAll('tbody tr[data-tf]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const k = tr.dataset.tf;
        st.tempo = st.tempo === k ? 'all' : k;
        syncControls();
        draw();
      });
    });
  }

  /* ------------------------------------------------------------------ TAB 4: SEXO (EST. IBGE) */
  function renderSexo() {
    const base = filterRows({ sexo: true });
    const mAll = summarize(base.filter((r) => r[7] === 0));
    const fAll = summarize(base.filter((r) => r[7] === 1));
    const uAll = base.filter((r) => r[7] === 2).length;
    const covPct = base.length ? ((mAll.n + fAll.n) / base.length) * 100 : 0;

    // Validação oficial global (Ativos)
    const offM = (data.officialSexo?.Masculino?.doc || 0) + (data.officialSexo?.Masculino?.tec || 0);
    const offF = (data.officialSexo?.Feminino?.doc || 0) + (data.officialSexo?.Feminino?.tec || 0);
    const offPctM = offM + offF ? (offM / (offM + offF)) * 100 : 0;

    const slices = [
      { label: 'Recorte Atual (Todos)', rows: base },
      { label: 'Docentes (no recorte)', rows: base.filter((r) => r[1] === 0) },
      { label: 'Servidores TA (no recorte)', rows: base.filter((r) => r[1] === 1) },
      { label: 'Docente · Prof Titular (RDIDP)', rows: base.filter((r) => r[1] === 0 && r[4] === 0 && r[5] === 0) },
      { label: 'Docente · Prof Doutor (RDIDP)', rows: base.filter((r) => r[1] === 0 && r[4] === 1 && r[5] === 0) },
      { label: 'Docente · Prof Doutor (RTC)', rows: base.filter((r) => r[1] === 0 && r[4] === 1 && r[5] === 1) },
      { label: 'TA · Nível Superior (40h)', rows: base.filter((r) => r[1] === 1 && r[4] === 3 && r[5] === 3) },
      { label: 'TA · Nível Técnico (40h)', rows: base.filter((r) => r[1] === 1 && r[4] === 4 && r[5] === 3) },
      { label: 'TA · Nível Básico (40h)', rows: base.filter((r) => r[1] === 1 && r[4] === 5 && r[5] === 3) },
      { label: 'Com Função de Estrutura', rows: base.filter((r) => r[10] === 1) },
    ]
      .map((sl) => {
        const sm = summarize(sl.rows.filter((r) => r[7] === 0));
        const sf = summarize(sl.rows.filter((r) => r[7] === 1));
        const pctF = sm.n + sf.n ? (sf.n / (sm.n + sf.n)) * 100 : 0;
        return { label: sl.label, sm, sf, pctF };
      })
      .filter((x) => x.sm.n >= 3 && x.sf.n >= 3);

    salBody.innerHTML = `
      ${notice(
        `<b>Estimativa estatística validada:</b> A folha salarial da USP não contém coluna oficial de sexo. A classificação abaixo usa o primeiro nome cruzado com a <b>API do Censo de Nomes do IBGE</b> (confiança ≥ 80%, cobrindo <b>${fmtPct(covPct)}</b> deste recorte; ${fmtInt(uAll)} nomes ambíguos/não classificados). Na USP ativa total, o método estima <b>55,7% M</b> contra <b>${fmtPct(offPctM)} M</b> no censo oficial (${esc(demoRef)}) — desvio de apenas <b>0,15 p.p.</b>`,
        'warn'
      )}

      <div class="grid cols-2" style="margin-top:14px;margin-bottom:16px">
        <section class="card">
          <div class="card-head">
            <div>
              <h3>Homens vs Mulheres no Recorte · ${esc(metricLabel())}</h3>
              <p>Diferença Feminino vs Masculino: ${fmtGap(pickVal(fAll), pickVal(mAll))} na ${metricLabel().toLowerCase()}.</p>
            </div>
          </div>
          <div id="sxMainBars"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h3>Participação Feminina por Carreira</h3>
              <p>Mulheres são maioria no TA Superior, mas apenas ~32% no topo docente (Prof. Titular).</p>
            </div>
          </div>
          <div id="sxShareBars"></div>
        </section>
      </div>

      <section class="card">
        <div class="card-head">
          <div>
            <h3>Comparação Controlada por Carreira e Jornada</h3>
            <p>Separa o efeito de composição (carreiras diferentes) da diferença dentro do mesmo cargo e jornada.</p>
          </div>
        </div>
        <div class="table-wrap" style="max-height:none">
          <table class="data">
            <thead>
              <tr>
                <th>Recorte Controlado</th><th>% Mulheres</th><th>N Homens</th><th>Média Homens</th><th>Mediana Homens</th><th>N Mulheres</th><th>Média Mulheres</th><th>Mediana Mulheres</th><th>Δ Média (F vs M)</th><th>Δ Mediana (F vs M)</th>
              </tr>
            </thead>
            <tbody>
              ${slices
                .map(
                  (x, idx) => `<tr${idx === 0 ? ' style="font-weight:620;background:var(--panel-2)"' : ''}>
                  <td>${esc(x.label)}</td>
                  <td class="num">${fmtPct(x.pctF)}</td>
                  <td class="num">${fmtInt(x.sm.n)}</td>
                  <td class="num">${money0(x.sm.mean)}</td>
                  <td class="num">${money0(x.sm.median)}</td>
                  <td class="num">${fmtInt(x.sf.n)}</td>
                  <td class="num">${money0(x.sf.mean)}</td>
                  <td class="num">${money0(x.sf.median)}</td>
                  <td class="num">${fmtGap(x.sf.mean, x.sm.mean)}</td>
                  <td class="num">${fmtGap(x.sf.median, x.sm.median)}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    hBars(salBody.querySelector('#sxMainBars'), {
      items: [
        { label: `Masculino (${fmtInt(mAll.n)})`, value: pickVal(mAll), color: 'var(--c2)' },
        { label: `Feminino (${fmtInt(fAll.n)})`, value: pickVal(fAll), color: 'var(--brand)' },
      ].filter((x) => Number.isFinite(x.value)),
      fmt: money0,
    });

    const shareRows = slices.slice(3, 9);
    hBars(salBody.querySelector('#sxShareBars'), {
      items: shareRows.map((x) => ({
        label: x.label,
        value: x.pctF,
        color: x.pctF >= 50 ? 'var(--brand)' : 'var(--c2)',
      })),
      fmt: (v) => fmtPct(v),
      max: 100,
    });
  }

  /* ------------------------------------------------------------------ TAB 5: COR DE PELE E IDADE */
  function renderDemo() {
    const scopeName = st.campus === 'all' ? 'usp' : campuses[Number(st.campus)].name;
    const scopeTitle = scopeName === 'usp' ? 'USP (Todos os Campi)' : `Campus ${scopeName}`;

    // Médias reais por carreira (Ativos no campus selecionado ou USP)
    const activeScopeRows = allRows.filter((r) => r[0] === 0 && (st.campus === 'all' || r[2] === Number(st.campus)));
    const meanDoc = summarize(activeScopeRows.filter((r) => r[1] === 0)).mean || summarize(allRows.filter((r) => r[0] === 0 && r[1] === 0)).mean;
    const meanSup = summarize(activeScopeRows.filter((r) => r[4] === 3)).mean || summarize(allRows.filter((r) => r[0] === 0 && r[4] === 3)).mean;
    const meanTec = summarize(activeScopeRows.filter((r) => r[4] === 4)).mean || summarize(allRows.filter((r) => r[0] === 0 && r[4] === 4)).mean;
    const meanBas = summarize(activeScopeRows.filter((r) => r[4] === 5)).mean || summarize(allRows.filter((r) => r[0] === 0 && r[4] === 5)).mean;
    const meanOut = summarize(activeScopeRows.filter((r) => r[4] === 6)).mean || summarize(allRows.filter((r) => r[0] === 0 && r[4] === 6)).mean;
    const meanTa = summarize(activeScopeRows.filter((r) => r[1] === 1)).mean || summarize(allRows.filter((r) => r[0] === 0 && r[1] === 1)).mean;

    // 1. Raça/Cor x 4 Carreiras
    const racaList = (data.racaCareer?.[scopeName] || data.racaCareer?.usp || []).map((r) => {
      const totTa = r.sup + r.tec + r.bas + r.out;
      const tot = r.doc + totTa;
      const expTa = totTa ? (r.sup * meanSup + r.tec * meanTec + r.bas * meanBas + r.out * meanOut) / totTa : NaN;
      const expAll = tot ? (r.doc * meanDoc + r.sup * meanSup + r.tec * meanTec + r.bas * meanBas + r.out * meanOut) / tot : NaN;
      return { ...r, totTa, tot, expTa, expAll };
    });
    const brancaRow = racaList.find((r) => r.label === 'Branca');
    const brancaExp = brancaRow?.expAll || NaN;

    // 2. Idade oficial
    const idadeMap = data.idade?.[scopeName] || data.idade?.usp || {};
    const idadeList = AGE_ORDER.map((lbl) => {
      const arr = idadeMap[lbl] || [0, 0, 0, 0];
      const doc = arr[0];
      const ta = arr[1];
      const tot = doc + ta;
      const expComp = tot ? (doc * meanDoc + ta * meanTa) / tot : NaN;
      return { label: lbl, doc, ta, tot, pctDoc: tot ? (doc / tot) * 100 : 0, expComp };
    }).filter((x) => x.tot > 0);
    const totIdade = idadeList.reduce((a, b) => a + b.tot, 0) || 1;

    // 3. Correlação ecológica por unidade (N ativos >= 30)
    const activeByUnit = new Map();
    for (const r of allRows) {
      if (r[0] !== 0) continue;
      if (st.campus !== 'all' && r[2] !== Number(st.campus)) continue;
      const ui = r[3];
      if (!activeByUnit.has(ui)) activeByUnit.set(ui, []);
      activeByUnit.get(ui).push(r);
    }

    const ptsRace = [];
    const ptsAge = [];
    for (const [ui, urows] of activeByUnit) {
      if (urows.length < 30) continue;
      const u = units[ui];
      const demo = data.unitDemo?.[u.sigla];
      if (!demo) continue;
      const uMean = summarize(urows).mean;
      if (demo.pctPP != null) ptsRace.push({ x: demo.pctPP, y: uMean, label: `${u.sigla} (${campuses[u.campus].name})` });
      if (demo.pct51 != null) ptsAge.push({ x: demo.pct51, y: uMean, label: `${u.sigla} (${campuses[u.campus].name})` });
    }

    const corrRace = pearson(ptsRace.map((p) => p.x), ptsRace.map((p) => p.y));
    const regRace = linreg(ptsRace.map((p) => p.x), ptsRace.map((p) => p.y));
    const pRace = pValue(corrRace.r, corrRace.n);

    const corrAge = pearson(ptsAge.map((p) => p.x), ptsAge.map((p) => p.y));
    const regAge = linreg(ptsAge.map((p) => p.x), ptsAge.map((p) => p.y));
    const pAge = pValue(corrAge.r, corrAge.n);

    salBody.innerHTML = `
      ${notice(
        `<b>Limitação oficial da folha:</b> O arquivo salarial da USP <b>não contém</b> raça/cor nem idade por indivíduo. As análises abaixo combinam de forma transparente as <b>médias salariais reais desta folha (${esc(refLabel)})</b> com a <b>composição oficial por carreira</b> do Portal da Transparência (${esc(demoRef)}) e do Anuário Estatístico da USP (2025) — filtradas para <b>${esc(scopeTitle)}</b>.`,
        'warn'
      )}

      <section class="card" style="margin-top:14px;margin-bottom:16px">
        <div class="card-head">
          <div>
            <h3>Cor de Pele (Raça/Cor) · Composição em 4 Carreiras (${esc(scopeTitle)})</h3>
            <p>Salário estrutural esperado caso cada carreira receba a média real observada em ${esc(refLabel)} (Docente ${money0(meanDoc)} · TA Sup ${money0(meanSup)} · TA Téc ${money0(meanTec)} · TA Bás ${money0(meanBas)}).</p>
          </div>
        </div>
        <div id="dmRaceBars" style="margin-bottom:14px"></div>
        <div class="table-wrap" style="max-height:none">
          <table class="data">
            <thead>
              <tr>
                <th>Raça / Cor</th><th>Total (N)</th><th>% Docentes</th><th>% TA Superior</th><th>% TA Técnico</th><th>% TA Básico</th><th>Esperado (Só TA)</th><th>Esperado (Geral)</th><th>Gap vs Branca</th>
              </tr>
            </thead>
            <tbody>
              ${racaList
                .map(
                  (r) => `<tr>
                  <td><b>${esc(r.label)}</b></td>
                  <td class="num">${fmtInt(r.tot)}</td>
                  <td class="num">${fmtPct((r.doc / r.tot) * 100)}</td>
                  <td class="num">${fmtPct((r.sup / r.tot) * 100)}</td>
                  <td class="num">${fmtPct((r.tec / r.tot) * 100)}</td>
                  <td class="num">${fmtPct((r.bas / r.tot) * 100)}</td>
                  <td class="num">${money0(r.expTa)}</td>
                  <td class="num"><b>${money0(r.expAll)}</b></td>
                  <td class="num">${r.label === 'Branca' ? '<span class="dim">Ref.</span>' : fmtGap(r.expAll, brancaExp)}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>

      <div class="grid cols-2" style="margin-bottom:16px">
        <section class="card">
          <div class="card-head">
            <div>
              <h3>Correlação Ecológica · % Pretos/Pardos vs Salário Médio</h3>
              <p>${ptsRace.length >= 3 ? `${ptsRace.length} unidades (N≥30) · Pearson <b>r = ${corrRace.r.toFixed(2).replace('.', ',')}</b> · ${pRace < 0.001 ? 'p < 0,001' : `p = ${pRace.toFixed(3).replace('.', ',')}`}` : 'Selecione "Todos os 7 campi" para ver a dispersão entre unidades.'}</p>
            </div>
          </div>
          <div id="dmScatterRace"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h3>Correlação Ecológica · % 51+ Anos vs Salário Médio</h3>
              <p>${ptsAge.length >= 3 ? `${ptsAge.length} unidades (N≥30) · Pearson <b>r = ${corrAge.r.toFixed(2).replace('.', ',')}</b> · ${pAge < 0.001 ? 'p < 0,001' : `p = ${pAge.toFixed(3).replace('.', ',')}`}` : 'Selecione "Todos os 7 campi" para ver a dispersão entre unidades.'}</p>
            </div>
          </div>
          <div id="dmScatterAge"></div>
        </section>
      </div>

      <section class="card">
        <div class="card-head">
          <div>
            <h3>Faixa Etária Oficial dos Ativos (${esc(scopeTitle)} · ${esc(demoRef)})</h3>
            <p>O efeito de composição capta apenas a proporção Docentes vs TA em cada faixa — o ganho real por idade cresce ainda mais com quinquênios e sexta-parte (veja a aba <b>Tempo de Serviço</b>).</p>
          </div>
        </div>
        <div class="table-wrap" style="max-height:none">
          <table class="data">
            <thead>
              <tr>
                <th>Faixa Etária</th><th>Docentes Ativos</th><th>Servidores TA Ativos</th><th>Total Ativos</th><th>% do Efetivo</th><th>% Docentes na Faixa</th><th>Efeito Composição (Doc vs TA)</th>
              </tr>
            </thead>
            <tbody>
              ${idadeList
                .map(
                  (a) => `<tr>
                  <td><b>${esc(a.label)}</b></td>
                  <td class="num">${fmtInt(a.doc)}</td>
                  <td class="num">${fmtInt(a.ta)}</td>
                  <td class="num">${fmtInt(a.tot)}</td>
                  <td class="num">${fmtPct((a.tot / totIdade) * 100)}</td>
                  <td class="num">${fmtPct(a.pctDoc)}</td>
                  <td class="num"><b>${money0(a.expComp)}</b></td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    hBars(salBody.querySelector('#dmRaceBars'), {
      items: racaList
        .filter((r) => r.label !== 'Prefiro não informar')
        .sort((a, b) => b.expAll - a.expAll)
        .map((r) => ({
          label: `${r.label} (${fmtInt(r.tot)})`,
          value: r.expAll,
          color: r.label === 'Preta / negra' || r.label === 'Parda' ? 'var(--c3)' : 'var(--brand)',
        })),
      fmt: money0,
    });

    const srEl = salBody.querySelector('#dmScatterRace');
    if (ptsRace.length >= 3) {
      scatterChart(srEl, {
        points: ptsRace,
        xLabel: '% Pretos e Pardos na unidade',
        yLabel: 'Salário médio (R$)',
        color: 'var(--brand)',
        height: 270,
        fmtX: (v) => fmtPct(v),
        fmtY: money0,
        line: regRace,
      });
    } else {
      srEl.innerHTML = emptyState('Poucas unidades neste campus para regressão (mínimo 3 unidades com ≥ 30 ativos).');
    }

    const saEl = salBody.querySelector('#dmScatterAge');
    if (ptsAge.length >= 3) {
      scatterChart(saEl, {
        points: ptsAge,
        xLabel: '% Ativos com 51+ anos na unidade',
        yLabel: 'Salário médio (R$)',
        color: 'var(--c2)',
        height: 270,
        fmtX: (v) => fmtPct(v),
        fmtY: money0,
        line: regAge,
      });
    } else {
      saEl.innerHTML = emptyState('Poucas unidades neste campus para regressão (mínimo 3 unidades com ≥ 30 ativos).');
    }
  }

  /* ------------------------------------------------------------------ DRAW ORCHESTRATOR */
  function draw() {
    // Limpa observers antigos dentro de salBody antes de recriar gráficos
    salBody.querySelectorAll('.chart').forEach((c) => destroyChart(c));

    const popRows = allRows.filter(popMatches);
    const filtered = filterRows();
    const s = summarize(filtered);

    renderChips(filtered.length, popRows.length);
    renderKpis(s, popRows.length);
    el.querySelector('#salScopeHint').textContent = `${popLabel} · ${refLabel}`;

    if (st.tab === 'geral') renderGeral(filtered);
    else if (st.tab === 'local') renderLocal();
    else if (st.tab === 'tempo') renderTempo();
    else if (st.tab === 'sexo') renderSexo();
    else if (st.tab === 'demo') renderDemo();
  }

  /* ------------------------------------------------------------------ EVENT BINDINGS */
  bindSegs(el, (k, v) => {
    if (k === 'taLevel') {
      if (v === 'all') {
        if (['3', '4', '5'].includes(st.carreira)) st.carreira = 'all';
      } else {
        st.vinc = '1';
        st.carreira = v;
      }
      syncControls();
      draw();
      return;
    }
    if (k === 'vinc') {
      st.vinc = v;
      if (v === '0' && st.carreira !== 'all' && Number(st.carreira) >= 3) st.carreira = 'all';
      if (v === '1' && st.carreira !== 'all' && Number(st.carreira) <= 2) st.carreira = 'all';
      syncControls();
      draw();
      return;
    }
    st[k] = v;
    draw();
  });

  fCampus.addEventListener('change', () => {
    st.campus = fCampus.value;
    populateUnits();
    draw();
  });
  fUnit.addEventListener('change', () => {
    st.unit = fUnit.value;
    draw();
  });
  fCarreira.addEventListener('change', () => {
    st.carreira = fCarreira.value;
    if (st.carreira !== 'all') {
      st.vinc = Number(st.carreira) <= 2 ? '0' : '1';
    }
    syncControls();
    draw();
  });
  fJornada.addEventListener('change', () => {
    st.jornada = fJornada.value;
    draw();
  });
  fTempo.addEventListener('change', () => {
    st.tempo = fTempo.value;
    draw();
  });
  fFuncEst.addEventListener('change', () => {
    st.funcEst = fFuncEst.value;
    draw();
  });

  function resetAllFilters() {
    st.vinc = 'all';
    st.sexo = 'all';
    st.campus = 'all';
    st.unit = 'all';
    st.carreira = 'all';
    st.jornada = 'all';
    st.tempo = 'all';
    st.funcEst = 'all';
    st.unitQuery = '';
    syncControls();
    draw();
  }

  el.querySelector('#salResetBtn').addEventListener('click', resetAllFilters);

  el.querySelector('#salCsvBtn').addEventListener('click', () => {
    const filtered = filterRows();
    const byU = new Map();
    for (const r of filtered) {
      const ui = r[3];
      if (!byU.has(ui)) byU.set(ui, []);
      byU.get(ui).push(r);
    }
    const header = ['unidade', 'nome', 'campus', 'n', 'n_docentes', 'n_ta', 'media_mensal', 'mediana_mensal', 'p25', 'p75', 'p90', 'folha_mensal'];
    const csvRows = [...byU.entries()]
      .map(([ui, sub]) => {
        const u = units[ui];
        const s = summarize(sub);
        return [
          u.sigla,
          u.name,
          campuses[u.campus].name,
          s.n,
          s.nDoc,
          s.nTa,
          s.mean.toFixed(2),
          s.median.toFixed(2),
          s.p25.toFixed(2),
          s.p75.toFixed(2),
          s.p90.toFixed(2),
          s.sum.toFixed(2),
        ];
      })
      .sort((a, b) => Number(b[6]) - Number(a[6]));
    downloadFile(`usp-salarios-${data.ref}-${store.population}.csv`, toCSV(header, csvRows));
  });

  draw();
}
