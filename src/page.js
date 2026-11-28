export const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>传感器检定台</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, "Noto Sans CJK SC", sans-serif; }
  body { margin: 0 auto; padding: 1.25rem; max-width: 1180px; line-height: 1.55; }
  h1 { font-size: 1.35rem; margin: 0 0 .25rem; }
  h2 { font-size: 1.05rem; margin: 2rem 0 .5rem; border-bottom: 1px solid #8886; padding-bottom: .25rem; }
  table { border-collapse: collapse; width: 100%; font-size: .85rem; }
  th, td { border: 1px solid #8885; padding: .3rem .45rem; text-align: left; vertical-align: top; }
  th { background: #8881; }
  pre { background: #8881; padding: .6rem; overflow: auto; font-size: .78rem; border-radius: .35rem; max-height: 22rem; }
  .ok { color: #18794e; font-weight: 600; }
  .bad { color: #b42318; font-weight: 600; }
  .warn { color: #b54708; font-weight: 600; }
  form { display: flex; flex-wrap: wrap; gap: .55rem; align-items: end; margin: .4rem 0; }
  label { display: flex; flex-direction: column; font-size: .78rem; gap: .15rem; }
  input, select, button, textarea { font: inherit; padding: .3rem .4rem; }
  button { cursor: pointer; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1rem; }
  .card { border: 1px solid #8885; border-radius: .5rem; padding: .75rem; }
  .muted { color: #888; font-size: .85rem; }
  textarea { min-height: 6rem; font-family: ui-monospace, monospace; font-size: .75rem; }
</style>
</head>
<body>
<h1>传感器检定台</h1>
<p id="status" class="muted">正在加载…</p>

<h2>1. 审批并装载工件</h2>
<form id="approve-form">
  <label>代次 <select id="approve-generation"></select></label>
  <label>审批人 <input id="approve-by" value="主管" autocomplete="off"></label>
  <button type="submit">审批</button>
</form>
<form id="load-form">
  <label>代次 <select id="load-generation"></select></label>
  <label>装载到终端（可多选） <select id="load-hosts" multiple size="2"></select></label>
  <button type="submit">装载已审批工件</button>
</form>
<pre id="load-output">—</pre>

<h2>2. 解析设备组合</h2>
<form id="dispatch-form">
  <label>终端 <select id="dispatch-host"></select></label>
  <label>读数设备 <select id="dispatch-first"></select></label>
  <label>参考设备 <select id="dispatch-second"></select></label>
  <button type="submit">解析</button>
</form>
<pre id="dispatch-output">—</pre>

<h2>3. 提交检定（初读数 / 终读数）</h2>
<div class="grid">
  <form id="start-form" class="card">
    <label>终端 <select id="start-host"></select></label>
    <label>读数设备 <select id="start-first"></select></label>
    <label>参考设备 <select id="start-second"></select></label>
    <label>作业编号 <input id="start-check" value="run-1"></label>
    <label>初读数 <input id="start-reading" type="number" step="0.1" value="20.0"></label>
    <button type="submit">开始检定</button>
  </form>
  <form id="finish-form" class="card">
    <label>终端 <select id="finish-host"></select></label>
    <label>作业编号 <input id="finish-check" value="run-1"></label>
    <label>终读数 <input id="finish-reading" type="number" step="0.1" value="20.5"></label>
    <button type="submit">提交终读数</button>
  </form>
</div>
<pre id="check-output">—</pre>

<h2>4. 替换复核（失保 / 平滑）</h2>
<div id="review"></div>

<h2>5. 台账</h2>
<form id="ledger-form">
  <label>终端 <select id="ledger-host"></select></label>
  <button type="submit">刷新台账</button>
</form>
<pre id="ledger-output">—</pre>

<script>
const $ = id => document.getElementById(id);
const api = async (path, body) => {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error((data.error || 'error') + ': ' + data.message);
  return data;
};
const show = (target, value) => {
  $(target).textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
};
const option = (value, label) => {
  const element = document.createElement('option');
  element.value = value;
  element.textContent = label ?? value;
  return element;
};
const fill = (select, items, { multiple = false, keep = [] } = {}) => {
  select.innerHTML = '';
  for (const item of items) {
    const element = option(item.value, item.label);
    if (keep.includes(item.value)) element.selected = true;
    select.append(element);
  }
  if (!multiple && items.length && !keep.includes(select.value)) select.value = items[0].value;
};

let state;
async function refresh() {
  state = await api('/api/state');
  const generationNames = Object.keys(state.generations);
  $('status').textContent =
    '终端：' + Object.keys(state.hosts).join('、') +
    '；代次：' + generationNames.map(name => name + '（' + state.generations[name].digest.slice(0, 12) + '…' +
      (state.generations[name].approvedBy ? '，已审批：' + state.generations[name].approvedBy : '') + '）').join('、');
  const generationItems = generationNames.map(name => ({ value: name, label: name + ' · ' + state.generations[name].digest.slice(0, 12) }));
  fill($('approve-generation'), generationItems);
  fill($('load-generation'), generationItems);
  fill($('load-hosts'), Object.keys(state.hosts).map(host => ({
    value: host, label: host + '（' + state.hosts[host].capabilities.join(', ') + '）'
  })), { multiple: true });
  for (const id of ['dispatch-host', 'start-host', 'finish-host', 'ledger-host']) {
    fill($(id), Object.keys(state.hosts).map(host => ({
      value: host,
      label: host + (state.hosts[host].generation ? '［' + state.hosts[host].generation + '］' : '［未装载］')
    })));
  }
  refreshTraits();
  renderReview();
}
function refreshTraits() {
  const generation = $('approve-generation').value;
  const entry = state.generations[generation];
  if (!entry) return;
  for (const id of ['dispatch-first', 'dispatch-second', 'start-first', 'start-second']) {
    fill($(id), entry.traits.map(trait => ({ value: trait })));
  }
}
function renderReview() {
  const container = $('review');
  container.innerHTML = '';
  for (const [key, transition] of Object.entries(state.transitions)) {
    const heading = document.createElement('h3');
    heading.textContent = key + '：失保 ' + transition.lost.length + ' 组，平滑引入 ' + transition.smooth.length + ' 组';
    heading.style.fontSize = '0.95rem';
    container.append(heading);
    const table = document.createElement('table');
    table.innerHTML = '<thead><tr><th>终端</th><th>设备组合</th><th>判定</th><th>说明</th></tr></thead><tbody></tbody>';
    const body = table.querySelector('tbody');
    const rows = [...transition.lost, ...transition.smooth].slice(0, 24);
    if (!rows.length) {
      const row = document.createElement('tr');
      const cell = document.createElement('td');
      cell.colSpan = 4;
      cell.textContent = '无失保，也无新引入';
      row.append(cell);
      body.append(row);
    }
    for (const row of rows) {
      const tr = document.createElement('tr');
      const cells = [row.host, row.pair.join(' + ')];
      for (const text of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.append(td);
      }
      const status = document.createElement('td');
      status.className = row.status === 'lost' || row.status === 'changed' ? 'bad' : 'ok';
      status.textContent = row.status;
      tr.append(status);
      const reason = document.createElement('td');
      reason.textContent = row.reason;
      tr.append(reason);
      body.append(tr);
    }
    container.append(table);
    const inflight = state.inFlight[key] ?? [];
    if (inflight.length) {
      const list = document.createElement('pre');
      list.textContent = inflight.map(item =>
        item.check + '：' + item.status + ' — ' + item.detail +
        (item.evidence ? '\\n  依据：作业初值反推 ' + item.evidence.impliedInitialReading +
          '（' + item.evidence.implementation + ' offset ' + item.evidence.offset + '）' : '')).join('\\n');
      container.append(list);
    }
  }
}

$('approve-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const result = await api('/api/approve', { generation: $('approve-generation').value, by: $('approve-by').value });
    show('load-output', '已审批代次 ' + result.approval.artifactDigest.slice(0, 12) + '…，审批人 ' + result.approval.approvedBy);
    await refresh();
  } catch (error) { show('load-output', error.message); }
});

$('load-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const hosts = [...$('load-hosts').selectedOptions].map(item => item.value);
    const result = await api('/api/load', {
      generation: $('load-generation').value,
      hosts: hosts.length ? hosts : undefined
    });
    show('load-output', result);
    await refresh();
  } catch (error) { show('load-output', error.message); }
});

$('dispatch-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const resolution = await api('/api/dispatch', {
      host: $('dispatch-host').value,
      pair: [$('dispatch-first').value, $('dispatch-second').value]
    });
    show('dispatch-output', resolution);
  } catch (error) { show('dispatch-output', error.message); }
});

$('start-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const entry = await api('/api/check/start', {
      host: $('start-host').value,
      checkId: $('start-check').value,
      reading: Number($('start-reading').value),
      pair: [$('start-first').value, $('start-second').value]
    });
    show('check-output', entry);
    await refresh();
  } catch (error) { show('check-output', error.message); }
});

$('finish-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const entry = await api('/api/check/finish', {
      host: $('finish-host').value,
      checkId: $('finish-check').value,
      reading: Number($('finish-reading').value)
    });
    show('check-output', entry);
    await refresh();
  } catch (error) { show('check-output', error.message); }
});

$('ledger-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const host = $('ledger-host').value;
    const data = await api('/api/ledger?host=' + encodeURIComponent(host));
    show('ledger-output', data.entries);
  } catch (error) { show('ledger-output', error.message); }
});

$('approve-generation').addEventListener('change', refreshTraits);

refresh().catch(error => { $('status').textContent = error.message; });
</script>
</body>
</html>`;
