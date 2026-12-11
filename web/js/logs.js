/**
 * 日志诊断工作区。
 *
 * 当前只做离线日志：导入 syslog.tar.gz / 单文件，浏览、筛选、高亮、
 * 收藏、AT 解析、信号曲线、回放。实时接收后续接入，数据接口已经按
 * “批次 + 时间轴”设计，接实时时只需要多一个批次来源。
 */
(function (global) {
  'use strict';

  var API = '/api/v1/syslog';
  var ROW_H = 26;
  var MAX_RENDER = 50000;
  var METRIC_PRIORITY = {
    rsrp: { MONSC: 0, CERSSI: 1, CERSSI_LTE: 2, ANLEVEL: 3, HCSQ: 4 },
    rsrq: { MONSC: 0, CERSSI: 1, CERSSI_LTE: 2, ANLEVEL: 3, HCSQ: 4 },
    sinr: { MONSC: 0, CERSSI: 1 }
  };
  var LEVELS = ['err', 'warning', 'notice', 'info', 'debug', 'unknown'];
  var LEVEL_LABEL = {
    err: 'ERR', warning: 'WARN', notice: 'NOTICE',
    info: 'INFO', debug: 'DEBUG', unknown: '—'
  };
  var LEVEL_CN = {
    err: '错误', warning: '警告', notice: '通知',
    info: '信息', debug: '调试', unknown: '未标注'
  };
  var CHART_CFG = {
    rsrp: {
      title: 'RSRP 接收信号功率', unit: 'dBm', zero: false,
      series: [{ key: 'rsrp', label: 'RSRP', color: '#00a854' }]
    },
    sinr: {
      title: '信号质量', unit: 'dB', zero: false,
      series: [
        { key: 'sinr', label: 'SINR', color: '#2563eb' },
        { key: 'rsrq', label: 'RSRQ', color: '#d97706' }
      ]
    },
    rate: {
      title: 'WAN 速率估算', unit: 'Mbps', zero: true,
      series: [
        { key: 'wan_tx_mbps', label: 'TX', color: '#2563eb' },
        { key: 'wan_rx_mbps', label: 'RX', color: '#d97706' }
      ]
    },
    temp: {
      title: '芯片最高温度', unit: '℃', zero: false,
      series: [{ key: 'chip_temp_max', label: '温度', color: '#dc2626' }]
    }
  };
  var REG_TEXT = { 0: '未注册', 1: '已注册', 2: '搜网中', 3: '拒绝', 4: '未知', 5: '漫游' };
  var HL_PRESETS = ['error', 'fail', 'timeout', 'reset', 'cereg', 'ndis', 'monsc', 'chiptemp', '断链', '静默'];

  var state = {
    inited: false,
    loading: false,
    importing: false,
    pollTimer: null,
    batches: [],
    batch: null,
    events: [],
    filtered: [],
    display: [],
    stats: null,
    metrics: {},
    truncated: false,
    eventTotal: 0,
    at: [],
    bookmarks: [],
    bookmarkByEvent: {},
    levels: { err: true, warning: true, notice: true, info: true, debug: true, unknown: true },
    host: '',
    proc: '',
    q: '',
    searchRegex: false,
    issueMode: false,
    issueIndices: [],
    issueCursor: -1,
    from: null,
    to: null,
    hlActive: [],
    hlCustom: [],
    hlColorMap: {},
    hlRe: null,
    selectedId: null,
    detailType: 'event',
    selectedAt: null,
    focusTs: 0,
    context: {
      active: false, anchorId: null, items: [], savedScroll: 0
    },
    chart: 'rsrp',
    chartRange: 0,
    chartZoom: null,
    chartDrag: null,
    chartCollapsed: false,
    hoverX: null,
    chartGeom: null,
    liveBarOpen: null,
    scrollLock: 0,
    renderReq: false,
    live: {
      running: false, batchId: null, bindIp: '0.0.0.0', port: 5515,
      status: null, addresses: [], pollTimer: null, refreshTimer: null,
      atSeq: 0, eventIds: {}
    },
    backfill: { running: false, status: null, pollTimer: null },
    replay: {
      active: false, playing: false, cursor: 0,
      start: 0, end: 0, speed: 60, follow: true, timer: null
    }
  };

  /* ================================================================
     基础工具
     ================================================================ */
  function $(id) { return document.getElementById(id); }

  function esc(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escRe(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function parseTs(text) {
    if (!text) return 0;
    var t = Date.parse(String(text).replace(' ', 'T'));
    return isNaN(t) ? 0 : t;
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function fmtTime(ts, withDate) {
    if (!ts) return '—';
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    var s = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    return withDate ? (pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + s) : s;
  }

  function fmtLocalInput(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtNum(v, digits) {
    if (v == null || !isFinite(v)) return '—';
    return Number(v).toFixed(digits == null ? 1 : digits);
  }

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function api(path, opts) {
    return fetch(API + path, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        if (!r.ok) {
          throw new Error((d && d.detail) ? String(d.detail) : ('HTTP ' + r.status));
        }
        return d;
      });
    });
  }

  function toast(msg, kind) {
    var el = document.createElement('div');
    el.className = 'log-toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(function () { el.classList.add('out'); }, 2200);
    setTimeout(function () { el.remove(); }, 2600);
  }

  function debounce(fn, ms) {
    var t = null;
    return function () {
      var args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  /* ================================================================
     批次与加载
     ================================================================ */
  function loadBatches(selectId) {
    return api('/batches').then(function (data) {
      state.batches = (data && data.batches) || [];
      renderBatchOptions(selectId);
      if (!state.batches.length) {
        clearBatch();
        setImportStatus('离线模式 · 尚未导入', '');
        return;
      }
      var id = selectId;
      if (id == null && state.live.running && state.live.batchId) {
        id = state.live.batchId;
      }
      if (id == null && state.backfill.running && state.backfill.status &&
          state.backfill.status.batch_id) {
        id = state.backfill.status.batch_id;
      }
      if (id == null) {
        for (var i = 0; i < state.batches.length; i++) {
          if (state.batches[i].status === 'done' || state.batches[i].status === 'live') {
            id = state.batches[i].id;
            break;
          }
        }
      }
      if (id == null) id = state.batches[0].id;
      if (id != null) {
        $('logBatch').value = String(id);
        loadBatch(id);
      }
    }).catch(function (e) {
      setImportStatus('读取批次失败: ' + e.message, 'err');
    });
  }

  function renderBatchOptions(selectId) {
    var sel = $('logBatch');
    if (!state.batches.length) {
      sel.innerHTML = '<option value="">无批次</option>';
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    var html = '';
    for (var i = 0; i < state.batches.length; i++) {
      var b = state.batches[i];
      var tag;
      if (b.status === 'live') tag = '实时 · ' + (b.unique_count || 0).toLocaleString() + ' 条';
      else if (b.status === 'done') tag = (b.unique_count || 0).toLocaleString() + ' 条';
      else if (b.status === 'error') tag = '失败';
      else tag = '导入 ' + (b.progress || 0) + '%';
      html += '<option value="' + b.id + '">' + esc(b.name) + ' · ' + tag + '</option>';
    }
    sel.innerHTML = html;
    if (selectId != null) sel.value = String(selectId);
  }

  function clearBatch() {
    state.batch = null;
    state.events = [];
    state.filtered = [];
    state.display = [];
    state.stats = null;
    state.metrics = {};
    state.truncated = false;
    state.eventTotal = 0;
    state.at = [];
    state.bookmarks = [];
    state.bookmarkByEvent = {};
    state.live.eventIds = {};
    state.selectedId = null;
    state.selectedAt = null;
    state.focusTs = 0;
    state.chartZoom = null;
    state.chartDrag = null;
    state.context = { active: false, anchorId: null, items: [], savedScroll: 0 };
    $('logContextBar').hidden = true;
    state.replay.active = false;
    state.replay.cursor = 0;
    state.replay.start = 0;
    state.replay.end = 0;
    state.levels = { err: true, warning: true, notice: true, info: true, debug: true, unknown: true };
    state.host = '';
    state.proc = '';
    state.q = '';
    state.issueMode = false;
    state.issueIndices = [];
    state.issueCursor = -1;
    $('logLevels').innerHTML = '';
    $('logHost').innerHTML = '<option value="">全部</option>';
    if ($('logHostBlock')) $('logHostBlock').hidden = true;
    $('logProc').innerHTML = '<option value="">全部</option>';
    $('logSearch').value = '';
    $('btnSearchClear').hidden = true;
    $('logIssuePos').textContent = '0/0';
    $('btnChartZoomReset').hidden = true;
    $('logRows').innerHTML = '';
    $('btnLogDelete').disabled = true;
    $('logProgressWrap').hidden = true;
    $('logCount').textContent = '0 条';
    $('logHint').textContent = '导入 syslog.tar.gz 开始';
    renderBookmarks();
    renderAt();
    drawChart();
    updateEmpty();
    updateReplay();
  }

  function loadBatch(id) {
    id = Number(id);
    if (!id) return;
    var summary = null;
    for (var i = 0; i < state.batches.length; i++) {
      if (Number(state.batches[i].id) === id) { summary = state.batches[i]; break; }
    }
    if (summary && summary.status !== 'done' && summary.status !== 'live') {
      if (summary.status === 'error') {
        setImportStatus('导入失败: ' + (summary.message || '未知错误'), 'err');
      } else {
        setImportStatus('导入中 ' + (summary.progress || 0) + '% · ' + (summary.message || ''), '');
        pollImport(id);
      }
      return;
    }

    state.loading = true;
    $('logHint').textContent = '正在加载日志…';
    setImportStatus('正在加载…', '');
    api('/batches/' + id + '/snapshot?limit=' + MAX_RENDER).then(function (data) {
      state.batch = data.batch;
      state.events = data.events || [];
      state.stats = data.stats || { total: 0, levels: {}, procs: [], hosts: [] };
      state.metrics = prepareMetrics(data.metrics || {});
      state.truncated = !!data.truncated;
      state.eventTotal = Number(data.event_total || state.events.length);
      state.at = data.at || [];
      state.bookmarks = data.bookmarks || [];
      state.bookmarkByEvent = {};
      state.live.eventIds = {};
      for (var ei = 0; ei < state.events.length; ei++) {
        state.live.eventIds[state.events[ei].id] = 1;
      }
      for (var i = 0; i < state.bookmarks.length; i++) {
        state.bookmarkByEvent[state.bookmarks[i].event_id] = state.bookmarks[i];
      }
      state.selectedId = null;
      state.selectedAt = null;
      state.detailType = 'event';
      state.focusTs = 0;
      state.chartZoom = null;
      state.chartDrag = null;
      state.context = { active: false, anchorId: null, items: [], savedScroll: 0 };
      $('logContextBar').hidden = true;
      $('btnChartZoomReset').hidden = true;

      // 默认选事件最多的主机；曲线和日志同时过滤，避免两台设备混在一起
      var hosts = (state.stats.hosts || []).filter(function (x) { return x.name; });
      state.host = hosts.length ? hosts[0].name : '';
      state.proc = '';
      state.q = '';
      state.issueMode = false;
      state.from = null;
      state.to = null;
      state.levels = { err: true, warning: true, notice: true, info: true, debug: true, unknown: true };
      $('logSearch').value = '';
      $('btnSearchClear').hidden = true;
      $('logFrom').value = '';
      $('logTo').value = '';
      renderHostOptions();
      renderProcOptions();
      renderLevelChips();
      syncPreset('');

      var first = parseTs(state.batch.first_ts) || (state.events.length ? parseTs(state.events[0].ts) : 0);
      var last = parseTs(state.batch.last_ts) || (state.events.length ? parseTs(state.events[state.events.length - 1].ts) : 0);
      if (state.batch.status === 'live') {
        state.live.batchId = state.batch.id;
        if (!first || !last) {
          first = last = Date.now();
        }
      }
      state.replay.start = first;
      state.replay.end = last;
      state.replay.cursor = last;
      state.replay.active = false;
      state.replay.playing = false;
      stopReplayTimer();

      applyFilters(true);
      renderBookmarks();
      renderAt();
      updateReplay();
      drawChart();
      setImportStatus(
        (state.batch.status === 'live' ? '实时监听中' :
          (state.batch.status === 'done' ? '已加载' : '导入中')) + ' · ' +
        (state.batch.name || '') + ' · ' + (state.events.length).toLocaleString() + ' 条' +
        (state.truncated ? '（已截断）' : ''),
        'ok'
      );
      $('btnLogDelete').disabled = false;
      state.loading = false;
    }).catch(function (e) {
      state.loading = false;
      setImportStatus('加载失败: ' + e.message, 'err');
      toast('加载失败: ' + e.message, 'err');
    });
  }

  function setImportStatus(text, cls) {
    var el = $('logImportStatus');
    el.textContent = text || '';
    el.className = 'log-import' + (cls ? ' ' + cls : '');
  }

  function setImporting(on) {
    state.importing = on;
    $('btnLogImport').disabled = on;
    $('btnLogDelete').disabled = on;
    $('logBatch').disabled = on || !state.batches.length;
    $('btnLogEmptyImport').disabled = on;
  }

  /* ================================================================
     实时接收
     ================================================================ */
  function loadLiveInterfaces() {
    return api('/interfaces').then(function (d) {
      state.live.addresses = (d && d.addresses) || ['0.0.0.0'];
      var list = $('logLiveBindList');
      var html = '';
      for (var i = 0; i < state.live.addresses.length; i++) {
        var addr = state.live.addresses[i];
        html += '<option value="' + esc(addr) + '">' +
          (addr === '0.0.0.0' ? '0.0.0.0（全部网卡）' : esc(addr)) + '</option>';
      }
      list.innerHTML = html;
      var saved = '';
      var savedPort = '';
      try {
        saved = localStorage.getItem('cpe_live_bind') || '';
        savedPort = localStorage.getItem('cpe_live_port_v3') || '';
      } catch (e) {}
      var bind = saved || state.live.bindIp || '0.0.0.0';
      $('logLiveBind').value = bind;
      state.live.bindIp = bind;
      if (savedPort) $('logLivePort').value = savedPort;
    }).catch(function () {
      $('logLiveBindList').innerHTML =
        '<option value="0.0.0.0">0.0.0.0（全部网卡）</option>';
    });
  }

  function loadLiveStatus() {
    return api('/live/status').then(function (d) {
      applyLiveStatus(d || {});
    }).catch(function () {
      renderLiveStatus({ running: false, error: '' });
    });
  }

  function liveDisplayIp(st) {
    var ip = (st && st.bind_ip) || state.live.bindIp || '';
    if (ip && ip !== '0.0.0.0') return ip;
    for (var i = 0; i < state.live.addresses.length; i++) {
      var a = state.live.addresses[i];
      if (a && a !== '0.0.0.0' && a !== '127.0.0.1') return a;
    }
    return '本机 IP';
  }

  function syncLiveBarVisibility() {
    var active = !!(state.live.running || state.backfill.running);
    var err = !!((state.live.status && state.live.status.error) || (state.backfill.status && state.backfill.status.error));
    var dot = $('logLiveMiniDot');
    if (dot) {
      dot.className = 'log-live-mini-dot' + (active ? ' on' : (err ? ' err' : ''));
    }
    var show = state.liveBarOpen !== null ? state.liveBarOpen : active;
    $('logLiveBar').hidden = !show;
    $('btnToggleLiveBar').classList.toggle('active', show);
  }

  function renderLiveStatus(st) {
    st = st || {};
    var running = !!st.running;
    state.live.running = running;
    if (st.batch_id) state.live.batchId = st.batch_id;
    if (st.bind_ip) state.live.bindIp = st.bind_ip;
    if (st.port) state.live.port = st.port;

    $('logLiveDot').className = 'log-live-dot' +
      (running ? ' on' : (st.error ? ' err' : ''));
    $('btnLiveStart').disabled = running;
    $('btnLiveStop').disabled = !running;
    $('logLiveBind').disabled = running;
    $('logLivePort').disabled = running;
    $('logLiveStatus').className = 'log-live-status' +
      (running ? ' on' : (st.error ? ' err' : ''));
    if (running) {
      $('logLiveStatus').textContent =
        '监听中 · 收包 ' + (st.packets || 0) + ' · 日志 ' + (st.events || 0);
    } else if (st.error) {
      $('logLiveStatus').textContent = '失败：' + st.error;
    } else {
      $('logLiveStatus').textContent = '未启动';
    }
    var display = st;
    if (!running) {
      var bindVal = $('logLiveBind').value;
      var portVal = parseInt($('logLivePort').value, 10) || state.live.port;
      if (bindVal) display = { bind_ip: bindVal, port: portVal };
    }
    $('logLiveHint').textContent =
      '在 CPE 远程日志服务器填 ' + liveDisplayIp(display) + ':' +
      (display.port || state.live.port) + '（UDP/TCP）';
    syncLiveBarVisibility();
  }

  function applyLiveStatus(st) {
    var wasRunning = state.live.running;
    state.live.status = st || {};
    renderLiveStatus(st);
    if (state.live.running) {
      startLivePoll();
    } else {
      stopLivePoll();
      if (wasRunning && state.batch && state.batch.status === 'live') {
        loadBatches(state.batch.id);
      }
    }
  }

  function startLivePoll() {
    if (state.live.pollTimer) return;
    state.live.pollTimer = setInterval(function () {
      api('/live/status').then(function (d) {
        applyLiveStatus(d || {});
      }).catch(function () {});
    }, 1000);
  }

  function stopLivePoll() {
    if (state.live.pollTimer) {
      clearInterval(state.live.pollTimer);
      state.live.pollTimer = null;
    }
  }

  function startLive() {
    if (state.live.running) return;
    var bindIp = $('logLiveBind').value || '0.0.0.0';
    bindIp = String(bindIp).trim() || '0.0.0.0';
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(bindIp)) {
      toast('监听 IP 格式不正确，请填本机 IPv4 地址', 'err');
      return;
    }
    var port = parseInt($('logLivePort').value, 10) || 5515;
    if (port < 1 || port > 65535) {
      toast('端口必须在 1-65535 之间', 'err');
      return;
    }
    try {
      localStorage.setItem('cpe_live_bind', bindIp);
      localStorage.setItem('cpe_live_port_v3', String(port));
    } catch (e) {}
    $('btnLiveStart').disabled = true;
    $('btnLiveStop').disabled = true;
    $('logLiveStatus').textContent = '正在启动监听…';
    api('/live/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bind_ip: bindIp, port: port })
    }).then(function (d) {
      state.live.batchId = d.batch_id;
      applyLiveStatus(d.status || { running: true, batch_id: d.batch_id });
      loadBatches(d.batch_id);
      toast('实时监听已启动', 'ok');
    }).catch(function (e) {
      renderLiveStatus({ running: false, error: e.message });
      toast('启动监听失败: ' + e.message, 'err');
    });
  }

  function stopLive() {
    if (!state.live.running) return;
    $('btnLiveStop').disabled = true;
    $('logLiveStatus').textContent = '正在停止…';
    api('/live/stop', { method: 'POST' }).then(function (d) {
      applyLiveStatus(d.status || { running: false });
      toast('实时监听已停止', 'ok');
    }).catch(function (e) {
      toast('停止监听失败: ' + e.message, 'err');
      $('btnLiveStop').disabled = false;
    });
  }

  function metricRank(kind, sourceCmd) {
    var map = METRIC_PRIORITY[kind];
    if (!map) return 0;
    return map[sourceCmd] != null ? map[sourceCmd] : 99;
  }

  function appendMetricPoint(m) {
    if (!m || m.ts == null || !m.kind) return;
    var t = parseTs(m.ts);
    var v = Number(m.value);
    if (!t || !isFinite(v)) return;
    var host = m.host || '';
    if (!state.metrics[host]) state.metrics[host] = {};
    var item = state.metrics[host][m.kind];
    if (!item) item = state.metrics[host][m.kind] = { unit: m.unit || '', pts: [] };
    var pts = item.pts;
    var rank = metricRank(m.kind, m.source_cmd || '');
    var bucket = Math.floor(t / 5000) * 5000;
    var hasPri = !!METRIC_PRIORITY[m.kind];
    if (hasPri) {
      for (var i = pts.length - 1; i >= 0; i--) {
        var pb = Math.floor(pts[i].t / 5000) * 5000;
        if (pb === bucket) {
          if (rank <= (pts[i].r != null ? pts[i].r : 99)) {
            pts[i] = { t: t, v: v, r: rank };
          }
          return;
        }
        if (pb < bucket) break;
      }
    }
    var pt = { t: t, v: v, r: rank };
    if (!pts.length || pts[pts.length - 1].t <= t) {
      pts.push(pt);
    } else {
      var lo = 0, hi = pts.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (pts[mid].t <= t) lo = mid + 1; else hi = mid;
      }
      pts.splice(lo, 0, pt);
    }
    if (pts.length > 8000) pts.splice(0, pts.length - 8000);
  }

  function bumpLiveStats(e) {
    var stats = state.stats;
    if (!stats) return;
    var lv = e.level || '';
    stats.levels = stats.levels || {};
    stats.levels[lv] = (stats.levels[lv] || 0) + 1;
    var host = e.host || '';
    var proc = e.proc || '';
    stats.hosts = stats.hosts || [];
    stats.procs = stats.procs || [];
    var h = null, p = null, i;
    for (i = 0; i < stats.hosts.length; i++) {
      if (stats.hosts[i].name === host) { h = stats.hosts[i]; break; }
    }
    if (h) h.count++;
    else stats.hosts.push({ name: host, count: 1 });
    for (i = 0; i < stats.procs.length; i++) {
      if (stats.procs[i].name === proc) { p = stats.procs[i]; break; }
    }
    if (p) p.count++;
    else stats.procs.push({ name: proc, count: 1 });
    state.live.statsDirty = true;
  }

  function scheduleLiveRefresh() {
    if (state.live.refreshTimer) return;
    state.live.refreshTimer = setTimeout(function () {
      state.live.refreshTimer = null;
      var list = $('logList');
      var wasBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
      if (state.live.statsDirty) {
        state.live.statsDirty = false;
        var hostVal = $('logHost').value;
        var procVal = $('logProc').value;
        renderLevelChips();
        renderHostOptions();
        renderProcOptions();
        $('logHost').value = hostVal;
        $('logProc').value = procVal;
      }
      if (state.batch) {
        for (var bi = 0; bi < state.batches.length; bi++) {
          if (Number(state.batches[bi].id) === Number(state.batch.id)) {
            state.batches[bi].unique_count = state.batch.unique_count;
            state.batches[bi].metric_count = state.batch.metric_count;
            state.batches[bi].at_count = state.batch.at_count;
            state.batches[bi].status = state.batch.status;
            break;
          }
        }
        renderBatchOptions(state.batch.id);
      }
      applyFilters(false);
      renderAt();
      updateReplay();
      drawChart();
      if (state.replay.follow && (!state.replay.active || wasBottom)) {
        scrollToBottom();
      }
    }, 120);
  }

  function appendLiveData(d) {
    if (!state.batch || !d || Number(d.batch_id) !== Number(state.batch.id)) return;
    var events = d.events || [];
    var added = false;
    for (var i = 0; i < events.length; i++) {
      var e = events[i];
      if (state.live.eventIds[e.id]) continue;
      state.live.eventIds[e.id] = 1;
      state.events.push(e);
      bumpLiveStats(e);
      added = true;
    }
    if (added) {
      state.events.sort(function (a, b) {
        return (a.ts || '').localeCompare(b.ts || '') || (a.id - b.id);
      });
    }
    var metrics = d.metrics || [];
    for (var mi = 0; mi < metrics.length; mi++) appendMetricPoint(metrics[mi]);
    var ats = d.at || [];
    for (var ai = 0; ai < ats.length; ai++) {
      var a = ats[ai];
      a.id = 'live-' + (++state.live.atSeq);
      state.at.unshift(a);
    }
    if (state.at.length > 5000) state.at.length = 5000;

    var st = d.status || {};
    if (st.last_ts) {
      state.batch.last_ts = st.last_ts;
      var t = parseTs(st.last_ts);
      if (t && t > state.replay.end) {
        state.replay.end = t;
        if (!state.replay.active) state.replay.cursor = t;
      }
      if (t && (!state.replay.start || t < state.replay.start)) {
        state.replay.start = t;
      }
    }
    if (st.events != null) state.batch.unique_count = st.events;
    if (st.metrics != null) state.batch.metric_count = st.metrics;
    if (st.at != null) state.batch.at_count = st.at;
    if (st.packets != null) state.batch.total = st.packets;
    if (d.source !== 'backfill') {
      state.live.status = st;
      renderLiveStatus(st);
    }
    scheduleLiveRefresh();
  }

  function onSyslogEvent(ev) {
    var msg = ev && ev.detail;
    if (!msg) return;
    if (msg.type === 'syslog_status') {
      applyLiveStatus(msg.data || {});
      return;
    }
    if (msg.type === 'syslog_backfill') {
      renderBackfillStatus(msg.data || {});
      return;
    }
    if (msg.type === 'syslog') appendLiveData(msg.data || {});
  }

  /* ================================================================
     CPE 自动配置 + HTTP 补漏
     ================================================================ */
  function renderBackfillStatus(st) {
    st = st || {};
    state.backfill.status = st;
    state.backfill.running = !!st.running;
    var el = $('logBackfillStatus');
    $('btnBackfillStop').hidden = !state.backfill.running;
    el.className = 'log-live-status' + (st.running ? ' on' : (st.error ? ' err' : ''));
    if (st.running) {
      el.textContent = '补漏中 · 上次 +' + (st.last_new || 0) + ' 行' +
        (st.failures ? ' · 失败 ' + st.failures : '');
    } else if (st.error) {
      el.textContent = '补漏失败';
    } else {
      el.textContent = '补漏未启动';
    }
    syncLiveBarVisibility();
  }

  function loadBackfillStatus() {
    return api('/backfill/status').then(function (d) {
      renderBackfillStatus(d || {});
    }).catch(function () {
      renderBackfillStatus({ running: false });
    });
  }

  function stopBackfill() {
    api('/backfill/stop', { method: 'POST' }).then(function (d) {
      renderBackfillStatus(d.status || { running: false });
      toast('HTTP 补漏已停止');
    }).catch(function (e) {
      toast('停止补漏失败: ' + e.message, 'err');
    });
  }

  function openAutoModal() {
    $('logAutoModal').hidden = false;
    $('autoHint').textContent =
      '使用上方「日志服务器」IP/端口；同一个 IP 会写进 CPE 远程日志。';
    api('/cpe/config').then(function (d) {
      if (d) {
        if (!$('autoHost').value) $('autoHost').value = d.host || '';
        if (!$('autoUser').value) $('autoUser').value = d.username || 'admin';
        if (!d.has_password) {
          $('autoHint').textContent =
            '路测页还没有保存 CPE 密码，请在下面填一次设备登录密码。';
        }
      }
    }).catch(function () {});
  }

  function closeAutoModal() {
    $('logAutoModal').hidden = true;
    $('btnAutoRun').disabled = false;
  }

  function ensureLiveStarted() {
    if (state.live.running) {
      var existing = state.live.batchId ||
        ((state.batch && state.batch.status === 'live') ? state.batch.id : null);
      if (existing) {
        state.live.batchId = existing;
        return Promise.resolve({
          batch_id: existing,
          status: state.live.status || { running: true }
        });
      }
      return Promise.reject(new Error('实时监听已在运行，但当前批次未加载，请刷新后重试'));
    }
    var bindIp = $('logLiveBind').value || '0.0.0.0';
    var port = parseInt($('logLivePort').value, 10) || 5515;
    $('btnLiveStart').disabled = true;
    return api('/live/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bind_ip: bindIp, port: port, name: '自动配置 ' + (port) })
    }).then(function (d) {
      state.live.batchId = d.batch_id;
      applyLiveStatus(d.status || { running: true, batch_id: d.batch_id });
      return d;
    });
  }

  function runAutoConfig() {
    var host = ($('autoHost').value || '').trim();
    var user = ($('autoUser').value || '').trim() || 'admin';
    var pass = $('autoPass').value || '';
    if (!host) {
      toast('请填写 CPE IP', 'err');
      return;
    }
    var bindIp = $('logLiveBind').value || '0.0.0.0';
    var port = parseInt($('logLivePort').value, 10) || 5515;
    var wantBackfill = $('autoBackfill').checked;
    $('btnAutoRun').disabled = true;
    $('autoHint').textContent = '正在启动监听并登录 CPE…';

    var started = null;
    ensureLiveStarted().then(function (liveResult) {
      started = liveResult;
      $('autoHint').textContent = '正在写 CPE 远程日志配置…';
      return api('/live/autoconfig', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: host, username: user, password: pass,
          bind_ip: bindIp, server_ip: bindIp,
          port: port, protocol: 'UDP'
        })
      });
    }).then(function (cfg) {
      var msg = (cfg && cfg.message) || '自动配置完成';
      if (cfg && cfg.ok) {
        toast('已配置 CPE：' + (cfg.server || '') + ':' + (cfg.port || port), 'ok');
      } else {
        toast('CPE 配置未确认：' + msg, 'err');
      }
      if (wantBackfill) {
        $('autoHint').textContent = '正在启动 HTTP 补漏…';
        return api('/backfill/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            host: host, username: user, password: pass,
            interval: 30, batch_id: started ? started.batch_id : null
          })
        }).then(function (bf) {
          renderBackfillStatus(bf.status || { running: true });
          return cfg;
        }).catch(function (e) {
          toast('HTTP 补漏启动失败：' + e.message, 'err');
          return cfg;
        });
      }
      return cfg;
    }).then(function (cfg) {
      $('autoPass').value = '';
      closeAutoModal();
      if (started && started.batch_id) loadBatches(started.batch_id);
      if (cfg && cfg.ok) {
        setImportStatus('已自动配置 CPE · 等待日志', 'ok');
      } else if (cfg) {
        setImportStatus('已启动监听/补漏；CPE 配置需确认', '');
      }
    }).catch(function (e) {
      $('autoHint').textContent = '失败：' + e.message;
      toast('自动配置失败：' + e.message, 'err');
      $('btnAutoRun').disabled = false;
      // 即使自动配置失败，若监听已启动，也允许 HTTP 补漏单独工作
      if (wantBackfill) {
        api('/backfill/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            host: host, username: user, password: pass,
            interval: 30, batch_id: started ? started.batch_id : null
          })
        }).then(function (bf) {
          renderBackfillStatus(bf.status || { running: true });
          closeAutoModal();
          if (bf.batch_id) loadBatches(bf.batch_id);
        }).catch(function () {});
      }
    });
  }

  /* ================================================================
     导出日志批次
     ================================================================ */
  function currentBatchId() {
    if (state.batch && state.batch.id != null) return state.batch.id;
    var sel = $('logBatch');
    var v = parseInt(sel.value, 10);
    return isFinite(v) ? v : null;
  }

  function exportBatch(onlyFiltered) {
    var id = currentBatchId();
    if (id == null) { toast('还没有可导出的日志批次', 'err'); return; }
    var eventIds = null;
    if (onlyFiltered) {
      eventIds = (state.filtered || []).map(function (e) { return e.id; });
      if (!eventIds.length) {
        toast('当前筛选结果为空，没有可导出的日志', 'err');
        return;
      }
    }
    var desktopApi = window.pywebview && window.pywebview.api;
    var suffix = '.txt';
    var filename = 'syslog_batch_' + id + (onlyFiltered ? '_filtered' : '') + suffix;

    // 桌面窗口：弹系统「另存为」拿路径，后端直接落盘
    if (desktopApi && desktopApi.choose_save_path) {
      desktopApi.choose_save_path(filename).then(function (r) {
        if (!r || r.canceled) return;
        if (!r.ok) { toast('保存失败：' + (r.error || '未知错误'), 'err'); return; }
        var savePath = r.path || '';
        if (savePath && !savePath.toLowerCase().endsWith(suffix)) {
          savePath += suffix;
        }
        var payload = { path: savePath, format: 'txt' };
        if (eventIds) payload.event_ids = eventIds;
        api('/batches/' + id + '/export-path', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }).then(function (d) {
          toast('已导出 ' + (d.total || 0) + ' 条日志 → ' + (d.path || savePath), 'ok');
        }).catch(function (e) { toast('导出失败：' + e.message, 'err'); });
      }).catch(function () { toast('打开保存对话框失败', 'err'); });
      return;
    }

    // 浏览器：全量直接 GET，筛选走 POST 下载 Blob
    if (!onlyFiltered) {
      var url = API + '/batches/' + id + '/export?format=txt';
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      toast('已开始导出 ' + filename, 'ok');
      return;
    }
    fetch(API + '/batches/' + id + '/export-filtered', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_ids: eventIds })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.blob();
    }).then(function (blob) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      toast('已导出筛选结果 ' + eventIds.length + ' 条', 'ok');
    }).catch(function (e) {
      toast('导出失败：' + e.message, 'err');
    });
  }

  /* ================================================================
     导入
     ================================================================ */
  function triggerImport() {
    if (state.importing) return;
    var desktopApi = window.pywebview && window.pywebview.api;
    if (desktopApi && desktopApi.choose_open_path) {
      desktopApi.choose_open_path(['日志包 (*.gz;*.tgz;*.tar;*.log;*.txt)', '所有文件 (*.*)']).then(function (r) {
        if (!r || r.canceled) return;
        if (!r.ok) { toast('打开失败：' + (r.error || '未知错误'), 'err'); return; }
        startImportByPath(r.path);
      }).catch(function () { toast('打开失败', 'err'); });
      return;
    }
    $('logFile').click();
  }

  function startImportByPath(path) {
    if (!path || state.importing) return;
    setImporting(true);
    $('logProgressWrap').hidden = false;
    $('logProgress').style.width = '2%';
    var name = (path || '').split('/').pop().split('\\').pop() || path;
    setImportStatus('正在导入 ' + name + '…', '');

    api('/import-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path })
    })
      .then(function (d) {
        if (!d || !d.batch_id) throw new Error('服务端没有返回批次号');
        setImportStatus('已提交，正在解析…', '');
        pollImport(d.batch_id);
      })
      .catch(function (e) {
        setImporting(false);
        $('logProgressWrap').hidden = true;
        setImportStatus('导入失败: ' + e.message, 'err');
        toast('导入失败: ' + e.message, 'err');
      });
  }

  function uploadFile(file) {
    if (!file || state.importing) return;
    var fd = new FormData();
    fd.append('file', file, file.name);
    setImporting(true);
    $('logProgressWrap').hidden = false;
    $('logProgress').style.width = '2%';
    setImportStatus('正在上传 ' + file.name + '…', '');

    fetch(API + '/import', { method: 'POST', body: fd })
      .then(function (r) {
        return r.json().catch(function () { return null; }).then(function (d) {
          if (!r.ok) throw new Error((d && d.detail) || ('HTTP ' + r.status));
          return d;
        });
      })
      .then(function (d) {
        if (!d || !d.batch_id) throw new Error('服务端没有返回批次号');
        setImportStatus('已上传，正在解析…', '');
        pollImport(d.batch_id);
      })
      .catch(function (e) {
        setImporting(false);
        $('logProgressWrap').hidden = true;
        setImportStatus('导入失败: ' + e.message, 'err');
        toast('导入失败: ' + e.message, 'err');
      });
  }

  function pollImport(id) {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = null;
    setImporting(true);
    $('logProgressWrap').hidden = false;

    function step() {
      api('/batches/' + id).then(function (d) {
        var b = d.batch;
        if (!b) throw new Error('批次不存在');
        $('logProgress').style.width = Math.max(2, b.progress || 0) + '%';
        if (b.status === 'done') {
          setImporting(false);
          $('logProgressWrap').hidden = true;
          setImportStatus('导入完成 · ' + (b.name || '') + ' · ' + (b.unique_count || 0).toLocaleString() + ' 条', 'ok');
          toast('日志导入完成', 'ok');
          state.pollTimer = null;
          loadBatches(id);
          return;
        }
        if (b.status === 'error') {
          setImporting(false);
          $('logProgressWrap').hidden = true;
          setImportStatus('导入失败: ' + (b.message || '未知错误'), 'err');
          toast('导入失败: ' + (b.message || '未知错误'), 'err');
          state.pollTimer = null;
          loadBatches(id);
          return;
        }
        setImportStatus((b.message || '导入中') + ' · ' + (b.progress || 0) + '%', '');
        state.pollTimer = setTimeout(step, 500);
      }).catch(function (e) {
        state.pollTimer = setTimeout(step, 1000);
        setImportStatus('查询导入状态失败，重试中…', 'err');
      });
    }
    step();
  }

  function deleteBatch() {
    if (!state.batch || state.importing) return;
    if (!confirm('删除批次「' + (state.batch.name || '') + '」及其收藏？原始日志文件不会被删除。')) return;
    var id = state.batch.id;
    api('/batches/' + id, { method: 'DELETE' }).then(function (d) {
      toast('已删除批次', 'ok');
      state.batch = null;
      // 后端删除时若停了监听/补漏，同步前端状态，避免按钮仍显示“监听中”
      if (d && d.stopped_live) {
        applyLiveStatus({ running: false });
        toast('已停止该批次的实时监听', '');
      }
      if (d && d.stopped_backfill) {
        renderBackfillStatus({ running: false });
        toast('已停止该批次的 HTTP 补漏', '');
      }
      loadBatches();
    }).catch(function (e) {
      toast('删除失败: ' + e.message, 'err');
    });
  }

  /* ================================================================
     筛选与列表
     ================================================================ */
  function renderHostOptions() {
    var sel = $('logHost');
    var hosts = ((state.stats && state.stats.hosts) || []).filter(function (x) { return !!x.name; });
    if ($('logHostBlock')) $('logHostBlock').hidden = hosts.length <= 1;
    var html = '<option value="">全部</option>';
    for (var i = 0; i < hosts.length; i++) {
      html += '<option value="' + esc(hosts[i].name) + '">' + esc(hosts[i].name) +
        ' · ' + (hosts[i].count || 0).toLocaleString() + '</option>';
    }
    sel.innerHTML = html;
    sel.value = state.host || '';
  }

  function renderProcOptions() {
    var sel = $('logProc');
    var procs = (state.stats && state.stats.procs) || [];
    var html = '<option value="">全部</option>';
    for (var i = 0; i < procs.length; i++) {
      if (!procs[i].name) continue;
      html += '<option value="' + esc(procs[i].name) + '">' + esc(procs[i].name) +
        ' · ' + (procs[i].count || 0).toLocaleString() + '</option>';
    }
    sel.innerHTML = html;
    sel.value = state.proc || '';
  }

  function levelCount(level) {
    var levels = (state.stats && state.stats.levels) || {};
    return level === 'unknown' ? (levels[''] || 0) : (levels[level] || 0);
  }

  function renderLevelChips() {
    var box = $('logLevels');
    var html = '';
    for (var i = 0; i < LEVELS.length; i++) {
      var lv = LEVELS[i];
      html += '<button data-level="' + lv + '"' + (state.levels[lv] ? ' class="active"' : '') + '>' +
        (LEVEL_LABEL[lv]) + '<span class="n">' + levelCount(lv).toLocaleString() + '</span></button>';
    }
    box.innerHTML = html;
  }

  function syncPreset(name) {
    var btns = $('logPresets').querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].dataset.preset === name);
    }
  }

  function applyPreset(name) {
    state.context.active = false;
    state.context.anchorId = null;
    state.context.items = [];
    $('logContextBar').hidden = true;
    state.issueMode = false;
    state.levels = { err: true, warning: true, notice: true, info: true, debug: true, unknown: true };
    state.q = '';
    state.proc = '';
    $('logSearch').value = '';
    $('btnSearchClear').hidden = true;
    $('logProc').value = '';
    if (name === 'all') {
      state.host = '';
      $('logHost').value = '';
    } else if (name === 'issue') {
      state.issueMode = true;
      state.levels = { err: true, warning: true, notice: true, info: false, debug: false, unknown: false };
    } else if (name === 'net') {
      state.q = 'reg';
      $('logSearch').value = 'reg';
      $('btnSearchClear').hidden = false;
    } else if (name === 'signal') {
      state.q = 'monsc';
      $('logSearch').value = 'monsc';
      $('btnSearchClear').hidden = false;
    } else if (name === 'dial') {
      state.q = 'ndis';
      $('logSearch').value = 'ndis';
      $('btnSearchClear').hidden = false;
    } else if (name === 'temp') {
      state.q = 'chiptemp';
      $('logSearch').value = 'chiptemp';
      $('btnSearchClear').hidden = false;
    }
    renderLevelChips();
    syncPreset(name);
    applyFilters(true);
    renderAt();
  }

  function hasFilters() {
    if (state.host || state.proc || state.q || state.from || state.to || state.issueMode || state.searchRegex) return true;
    for (var i = 0; i < LEVELS.length; i++) {
      if (!state.levels[LEVELS[i]]) return true;
    }
    return false;
  }

  function applyFilters(resetScroll) {
    if (!state.events.length) {
      state.filtered = [];
      state.display = [];
      state.issueIndices = [];
      state.issueCursor = -1;
      $('logIssuePos').textContent = '0/0';
      renderList(resetScroll !== false);
      updateEmpty();
      updateChartHost();
      return;
    }
    var rawQ = state.q.trim();
    var qRe = null;
    var incTerms = [];
    var excTerms = [];
    if (rawQ) {
      if (state.searchRegex) {
        try {
          qRe = new RegExp(rawQ, 'i');
        } catch (err) {
          toast('正则表达式语法无效: ' + err.message, 'err');
          return;
        }
      } else {
        var parts = rawQ.toLowerCase().split(/\s+/).filter(Boolean);
        for (var p = 0; p < parts.length; p++) {
          if (parts[p].length > 1 && parts[p].charAt(0) === '-') {
            excTerms.push(parts[p].slice(1));
          } else {
            incTerms.push(parts[p]);
          }
        }
      }
    }

    var out = [];
    for (var i = 0; i < state.events.length; i++) {
      var e = state.events[i];
      var lv = e.level || 'unknown';
      if (state.issueMode) {
        if (!matchesIssue(e)) continue;
      } else if (!state.levels[lv]) {
        continue;
      }
      if (state.host && e.host !== state.host) continue;
      if (state.proc && e.proc !== state.proc) continue;
      if (state.from || state.to) {
        var t = parseTs(e.ts);
        if (state.from && t < state.from) continue;
        if (state.to && t > state.to) continue;
      }
      if (qRe) {
        var hayRe = (e.message || '') + ' ' + (e.proc || '') + ' ' + (e.at_cmd || '');
        if (!qRe.test(hayRe)) continue;
      } else if (incTerms.length || excTerms.length) {
        var hay = ((e.message || '') + ' ' + (e.proc || '') + ' ' + (e.at_cmd || '')).toLowerCase();
        var ok = true;
        for (var j = 0; j < incTerms.length; j++) {
          if (hay.indexOf(incTerms[j]) === -1) { ok = false; break; }
        }
        if (ok) {
          for (var k = 0; k < excTerms.length; k++) {
            if (hay.indexOf(excTerms[k]) !== -1) { ok = false; break; }
          }
        }
        if (!ok) continue;
      }
      out.push(e);
    }
    state.filtered = out;
    $('btnLogClearFilters').hidden = !hasFilters();
    renderList(resetScroll !== false);
    refreshIssueNav();
    updateEmpty();
    updateChartHost();
    drawChart();
  }

  function refreshIssueNav() {
    var display = state.display || [];
    var idxs = [];
    var curPos = -1;
    for (var i = 0; i < display.length; i++) {
      if (matchesIssue(display[i])) {
        if (display[i].id === state.selectedId) curPos = idxs.length;
        idxs.push(i);
      }
    }
    state.issueIndices = idxs;
    if (curPos !== -1) state.issueCursor = curPos;
    else if (state.issueCursor >= idxs.length) state.issueCursor = idxs.length - 1;
    $('logIssuePos').textContent = idxs.length
      ? ((state.issueCursor >= 0 ? (state.issueCursor + 1) : 0) + '/' + idxs.length)
      : '0/0';
  }

  function jumpIssue(delta) {
    if (!state.issueIndices.length) {
      toast('当前视图没有异常日志');
      return;
    }
    var n = state.issueIndices.length;
    var next = state.issueCursor;
    if (next < 0) next = delta > 0 ? 0 : n - 1;
    else next = (next + delta + n) % n;
    state.issueCursor = next;
    var rowIdx = state.issueIndices[next];
    var ev = state.display[rowIdx];
    if (!ev) return;
    scrollToIndex(rowIdx);
    selectEvent(ev.id, { noScroll: true });
    $('logIssuePos').textContent = (next + 1) + '/' + n;
  }

  function scrollToIndex(idx) {
    var list = $('logList');
    var target = Math.max(0, idx * ROW_H - Math.floor(list.clientHeight / 2) + Math.floor(ROW_H / 2));
    list.scrollTop = target;
    state.scrollLock = Date.now() + 120;
    renderVisible();
  }

  function scrollToEvent(eventId) {
    var display = state.display || [];
    for (var i = 0; i < display.length; i++) {
      if (Number(display[i].id) === Number(eventId)) {
        scrollToIndex(i);
        return true;
      }
    }
    return false;
  }

  function scrollToTimestamp(ts, opts) {
    var display = state.display || [];
    if (!display.length) return;
    var lo = 0, hi = display.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (parseTs(display[mid].ts) < ts) lo = mid + 1; else hi = mid;
    }
    var idx = lo >= display.length ? display.length - 1 : lo;
    if (idx > 0 && Math.abs(parseTs(display[idx - 1].ts) - ts) < Math.abs(parseTs(display[idx].ts) - ts)) {
      idx--;
    }
    scrollToIndex(idx);
    var ev = display[idx];
    if (ev && !(opts && opts.noSelect)) {
      selectEvent(ev.id, { noScroll: true, keepFocusTs: true });
    }
  }

  function enterContext(eventId) {
    var anchor = findEvent(eventId);
    if (!anchor) return;
    var pool = state.host
      ? state.events.filter(function (e) { return e.host === state.host; })
      : state.events;
    var idx = -1;
    for (var i = 0; i < pool.length; i++) {
      if (Number(pool[i].id) === Number(eventId)) { idx = i; break; }
    }
    if (idx === -1) return;
    var start = Math.max(0, idx - 50);
    var end = Math.min(pool.length, idx + 51);
    if (!state.context.active) {
      state.context.savedScroll = $('logList').scrollTop;
    }
    state.context.active = true;
    state.context.anchorId = Number(eventId);
    state.context.items = pool.slice(start, end);
    $('logContextTitle').textContent = '上下文视图（前后共 ' + state.context.items.length + ' 条 · 目标第 ' + (idx - start + 1) + ' 条）';
    $('logContextBar').hidden = false;
    renderList(false);
    refreshIssueNav();
    scrollToIndex(idx - start);
    selectEvent(eventId, { noScroll: true });
  }

  function exitContext() {
    if (!state.context.active) return;
    var saved = state.context.savedScroll || 0;
    state.context.active = false;
    state.context.anchorId = null;
    state.context.items = [];
    $('logContextBar').hidden = true;
    renderList(false);
    refreshIssueNav();
    $('logList').scrollTop = saved;
    renderVisible();
  }

  function matchesIssue(e) {
    var lv = e.level || 'unknown';
    if (lv === 'err' || lv === 'warning' || lv === 'notice') return true;
    var text = (e.message || '') + ' ' + (e.proc || '');
    return /(静默|恢复|断链|failed|failure|error|timeout|refused|reset|异常)/i.test(text);
  }

  function updateChartHost() {
    // 主机筛选变化时，曲线也跟着换；选“全部”时用事件最多的主机
    var host = state.host || mainHost();
    if (host && state.metrics[host]) drawChart();
  }

  function mainHost() {
    var hosts = (state.stats && state.stats.hosts) || [];
    for (var i = 0; i < hosts.length; i++) if (hosts[i].name) return hosts[i].name;
    return state.events.length ? state.events[0].host : '';
  }

  function getDisplayEvents() {
    if (state.context.active) return state.context.items;
    if (!state.replay.active) return state.filtered;
    var cutoff = state.replay.cursor;
    var arr = state.filtered;
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (parseTs(arr[mid].ts) <= cutoff) lo = mid + 1; else hi = mid;
    }
    return arr.slice(0, lo);
  }

  function renderList(force) {
    var list = $('logList');
    var rows = $('logRows');
    var display = getDisplayEvents();
    state.display = display;

    rows.style.height = Math.max(display.length * ROW_H, 1) + 'px';
    if (force) {
      list.scrollTop = 0;
    }
    if (!display.length) {
      rows.innerHTML = '';
      updateCount();
      updateEmpty();
      return;
    }
    if (state.replay.active && state.replay.follow) {
      list.scrollTop = list.scrollHeight;
      state.scrollLock = Date.now() + 120;
    }
    renderVisible();
    updateCount();
    updateEmpty();
  }

  function renderVisible() {
    var list = $('logList');
    var rows = $('logRows');
    var display = state.display || [];
    if (!display.length) {
      rows.innerHTML = '';
      return;
    }
    var start = Math.max(0, Math.floor(list.scrollTop / ROW_H) - 8);
    var end = Math.min(display.length, start + Math.ceil(list.clientHeight / ROW_H) + 16);
    var html = '';
    for (var i = start; i < end; i++) {
      html += rowHtml(display[i], i);
    }
    rows.innerHTML = html;
  }

  function rowHtml(e, index) {
    var lv = e.level || 'unknown';
    var selected = state.selectedId === e.id ? ' selected' : '';
    var anchor = (state.context.active && state.context.anchorId === e.id) ? ' context-anchor' : '';
    var star = state.bookmarkByEvent[e.id] ? '★' : '☆';
    var dir = (e.direction || '').toLowerCase();
    return '<div class="log-row lv-' + lv + selected + anchor + '" data-id="' + e.id +
      '" style="top:' + (index * ROW_H) + 'px">' +
      '<span class="log-time">' + fmtTime(parseTs(e.ts)) + '</span>' +
      '<span class="log-level lv-' + lv + '">' + (LEVEL_LABEL[lv] || lv) + '</span>' +
      '<span class="log-dir ' + dir + '">' + (e.direction || '') + '</span>' +
      '<span class="log-proc" title="' + esc(e.proc || '') + '">' + esc(e.proc || '') + '</span>' +
      '<span class="log-at" title="' + esc(e.at_cmd || '') + '">' + esc(e.at_cmd || '') + '</span>' +
      '<span class="log-msg" title="' + esc(e.message || '') + '">' + highlight(e.message || '') + '</span>' +
      '<button class="log-star' + (state.bookmarkByEvent[e.id] ? ' on' : '') +
      '" data-star="' + e.id + '" title="收藏">' + star + '</button>' +
      '</div>';
  }

  function highlight(text) {
    var s = String(text == null ? '' : text);
    if (!state.hlRe) return esc(s);
    var out = '', last = 0, m;
    state.hlRe.lastIndex = 0;
    while ((m = state.hlRe.exec(s)) !== null) {
      if (m[0].length === 0) { state.hlRe.lastIndex++; continue; }
      out += esc(s.slice(last, m.index));
      var idx = state.hlColorMap[m[0].toLowerCase()];
      var cls = idx != null ? ('hl-' + idx) : 'hl-1';
      out += '<mark class="' + cls + '">' + esc(m[0]) + '</mark>';
      last = m.index + m[0].length;
    }
    out += esc(s.slice(last));
    return out;
  }

  function updateCount() {
    var display = state.display || [];
    var total = state.filtered.length;
    var all = state.events.length;
    var text = total.toLocaleString() + ' 条';
    if (total !== all) text += ' / ' + all.toLocaleString();
    if (state.truncated) {
      text += '（显示最新 ' + all.toLocaleString() + ' / 共 ' +
        (state.eventTotal || all).toLocaleString() + ' 条）';
    }
    if (state.batch && state.batch.status === 'live') text += ' · 实时';
    if (state.replay.active) text += ' · 已播放 ' + display.length.toLocaleString();
    $('logCount').textContent = text;

    if (!state.batch) {
      $('logHint').textContent = '导入 syslog.tar.gz 开始';
      return;
    }
    var hint = (state.batch.name || '') + ' · ' + fmtTime(state.replay.start, true) +
      ' → ' + fmtTime(state.replay.end, true);
    if (state.batch.status === 'live') {
      var live = state.live.status || {};
      hint = '实时 · ' + (live.packets || 0) + ' 包 · ' +
        (live.events || all) + ' 条 · 最后 ' +
        (live.last_packet ? fmtTime(parseTs(live.last_packet), true) : '等待报文');
    } else if (state.batch.status !== 'done') {
      hint += ' · ' + (state.batch.message || '导入中');
    }
    $('logHint').textContent = hint;
  }

  function updateEmpty() {
    var empty = $('logEmpty');
    var title = $('logEmptyTitle');
    var text = $('logEmptyText');
    var btn = $('btnLogEmptyImport');
    if (!state.batch) {
      empty.hidden = false;
      title.textContent = '还没有日志';
      text.innerHTML = '导入 <b>syslog.tar.gz</b> 或单个日志文件，开始诊断';
      btn.hidden = false;
      return;
    }
    if (state.display.length) {
      empty.hidden = true;
      return;
    }
    empty.hidden = false;
    btn.hidden = true;
    if (!state.filtered.length && state.events.length) {
      title.textContent = '没有匹配的日志';
      text.textContent = '调整级别、主机、进程、关键字或时间范围';
    } else if (state.replay.active) {
      title.textContent = '回放还没有到达第一条日志';
      text.textContent = '拖动下方时间轴，或点击播放';
    } else if (state.batch.status === 'live') {
      title.textContent = '实时监听中，等待 CPE 日志…';
      text.textContent = '在设备远程日志服务器填 ' +
        liveDisplayIp(state.live.status || {}) + ':' +
        ((state.live.status && state.live.status.port) || state.live.port) +
        '（UDP/TCP）';
    } else {
      title.textContent = '当前批次没有日志';
      text.textContent = '导入其他日志包，或检查文件格式';
    }
  }

  function scrollToBottom() {
    var list = $('logList');
    list.scrollTop = list.scrollHeight;
    state.scrollLock = Date.now() + 120;
    renderVisible();
  }

  function scrollToCursor() {
    if (!state.filtered.length) return;
    var cutoff = state.replay.cursor;
    var lo = 0, hi = state.filtered.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (parseTs(state.filtered[mid].ts) <= cutoff) lo = mid + 1; else hi = mid;
    }
    var idx = Math.max(0, lo - 1);
    var list = $('logList');
    list.scrollTop = Math.max(0, idx * ROW_H - list.clientHeight + ROW_H * 5);
    state.scrollLock = Date.now() + 120;
    renderVisible();
  }

  /* ================================================================
     详情与收藏
     ================================================================ */
  function findEvent(id) {
    for (var i = 0; i < state.events.length; i++) {
      if (Number(state.events[i].id) === Number(id)) return state.events[i];
    }
    return null;
  }

  function selectEvent(id, opts) {
    var e = findEvent(id);
    if (!e) return;
    state.selectedId = e.id;
    state.selectedAt = null;
    state.detailType = 'event';
    if (!(opts && opts.keepFocusTs)) {
      state.focusTs = parseTs(e.ts) || 0;
    }
    switchTab('detail');
    renderList(false);
    renderDetail();
    renderAt();
    drawChart();
  }

  function selectAt(a) {
    state.selectedAt = a;
    state.selectedId = null;
    state.detailType = 'at';
    state.focusTs = parseTs(a.ts) || 0;
    switchTab('detail');
    renderList(false);
    renderDetail();
    renderAt();
    drawChart();
  }

  function switchTab(name) {
    var tabs = $('logTabs').querySelectorAll('button');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('active', tabs[i].dataset.tab === name);
    }
    $('logAtPane').hidden = name !== 'at';
    $('logDetailPane').hidden = name !== 'detail';
  }

  function renderDetail() {
    var detail = $('logDetail');
    var empty = $('logDetailEmpty');
    if (state.detailType === 'at' && state.selectedAt) {
      var a = state.selectedAt;
      empty.hidden = true;
      detail.hidden = false;
      $('logDetailMeta').innerHTML =
        '<span>' + fmtTime(parseTs(a.ts), true) + '</span>' +
        '<span>' + esc(a.host || '—') + '</span>' +
        '<span>' + esc(a.command || '—') + '</span>' +
        '<span>' + esc(a.status || '—') + '</span>';
      $('logDetailPre').textContent = a.response || '(空)';
      $('btnDetailContext').hidden = true;
      $('btnDetailFilterProc').hidden = true;
      $('btnDetailFilterAt').hidden = !a.command;
      $('btnDetailBookmark').hidden = true;
      $('logNoteWrap').hidden = true;
      $('btnDetailReplay').hidden = !a.ts;
      return;
    }

    var e = state.selectedId ? findEvent(state.selectedId) : null;
    if (!e) {
      detail.hidden = true;
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    detail.hidden = false;
    $('btnDetailContext').hidden = false;
    $('btnDetailFilterProc').hidden = !e.proc;
    $('btnDetailFilterAt').hidden = !e.at_cmd;
    $('btnDetailBookmark').hidden = false;
    $('btnDetailReplay').hidden = false;
    var bm = state.bookmarkByEvent[e.id];
    $('logDetailMeta').innerHTML =
      '<span>' + fmtTime(parseTs(e.ts), true) + '</span>' +
      '<span>' + esc(e.host || '—') + '</span>' +
      '<span>' + esc(e.level || '未标注') + '</span>' +
      '<span>' + esc(e.proc || '—') + '</span>' +
      (e.at_cmd ? '<span>' + esc(e.at_cmd) + '</span>' : '');
    $('logDetailPre').textContent = e.message || '';
    $('btnDetailBookmark').textContent = bm ? '★ 已收藏' : '☆ 收藏';
    $('logNoteWrap').hidden = !bm;
    $('logNote').value = bm ? (bm.note || '') : '';
  }

  function toggleBookmark(eventId) {
    var existing = state.bookmarkByEvent[eventId];
    if (existing) {
      return api('/bookmarks/' + existing.id, { method: 'DELETE' }).then(function () {
        delete state.bookmarkByEvent[eventId];
        state.bookmarks = state.bookmarks.filter(function (b) { return b.event_id !== eventId; });
        renderBookmarks();
        renderList(false);
        renderDetail();
        toast('已取消收藏');
      }).catch(function (e) { toast('操作失败: ' + e.message, 'err'); });
    }
    return api('/bookmarks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_id: eventId, note: '' })
    }).then(function (d) {
      if (d && d.bookmark) {
        state.bookmarkByEvent[eventId] = d.bookmark;
        state.bookmarks.unshift(d.bookmark);
        renderBookmarks();
        renderList(false);
        renderDetail();
        toast('已收藏', 'ok');
      }
    }).catch(function (e) { toast('收藏失败: ' + e.message, 'err'); });
  }

  function renderBookmarks() {
    state.bookmarks.sort(function (a, b) { return (b.ts || '').localeCompare(a.ts || ''); });
    $('logBookmarkCount').textContent = state.bookmarks.length;
    var box = $('logBookmarks');
    if (!state.bookmarks.length) {
      box.innerHTML = '<div class="log-bookmark-empty">还没有收藏</div>';
      return;
    }
    var html = '';
    for (var i = 0; i < state.bookmarks.length; i++) {
      var b = state.bookmarks[i];
      html += '<div class="log-bookmark-item" data-event="' + b.event_id + '">' +
        '<div class="bm-time">' + fmtTime(parseTs(b.ts), true) + ' · ' + esc(b.host || '') + '</div>' +
        '<div class="bm-msg">' + esc((b.message || '').slice(0, 120)) + '</div>' +
        (b.note ? '<div class="bm-note">' + esc(b.note) + '</div>' : '') +
        '</div>';
    }
    box.innerHTML = html;
  }

  /* ================================================================
     AT / 指标
     ================================================================ */
  function prepareMetrics(raw) {
    var out = {};
    Object.keys(raw).forEach(function (host) {
      out[host] = {};
      Object.keys(raw[host]).forEach(function (kind) {
        var src = raw[host][kind] || {};
        var rawPts = (src.points || []).map(function (p) {
          return { t: parseTs(p[0]), v: Number(p[1]) };
        }).filter(function (p) {
          return p.t && isFinite(p.v);
        }).sort(function (a, b) { return a.t - b.t; });
        var pts = [];
        for (var i = 0; i < rawPts.length; i++) {
          if (pts.length && pts[pts.length - 1].t === rawPts[i].t) {
            pts[pts.length - 1] = rawPts[i];
          } else {
            pts.push(rawPts[i]);
          }
        }
        out[host][kind] = { unit: src.unit || '', pts: pts };
      });
    });
    return out;
  }

  function metricLast(host, kind, cutoff) {
    var d = state.metrics[host] && state.metrics[host][kind];
    if (!d || !d.pts.length) return null;
    var pts = d.pts;
    if (!cutoff) return pts[pts.length - 1];
    var lo = 0, hi = pts.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (pts[mid].t <= cutoff) lo = mid + 1; else hi = mid;
    }
    return lo ? pts[lo - 1] : null;
  }

  function card(key, label, value, unit, cls) {
    return '<div class="log-at-card' + (cls ? ' ' + cls : '') + '">' +
      '<div class="k">' + esc(label) + '</div>' +
      '<div class="v">' + (value == null ? '—' : esc(value)) +
      (unit ? '<span class="u">' + esc(unit) + '</span>' : '') + '</div></div>';
  }

  function renderAt() {
    if (!state.batch) {
      $('logAtCards').innerHTML = '';
      $('logAtList').innerHTML = '<div class="log-at-more">加载日志后显示 AT 解析</div>';
      return;
    }
    var host = state.host || mainHost();
    var cutoff = state.replay.active
      ? state.replay.cursor
      : (state.focusTs || state.replay.end);
    var rsrp = metricLast(host, 'rsrp', cutoff);
    var sinr = metricLast(host, 'sinr', cutoff);
    var rsrq = metricLast(host, 'rsrq', cutoff);
    var temp = metricLast(host, 'chip_temp_max', cutoff);
    var rate = metricLast(host, 'wan_tx_mbps', cutoff);
    var reg = metricLast(host, 'reg_stat', cutoff);

    var rsrpCls = rsrp && rsrp.v <= -110 ? 'bad' : (rsrp && rsrp.v <= -100 ? 'warn' : '');
    var sinrCls = sinr && sinr.v < 0 ? 'bad' : (sinr && sinr.v < 10 ? 'warn' : '');
    var tempCls = temp && temp.v >= 75 ? 'bad' : (temp && temp.v >= 65 ? 'warn' : '');
    var regText = reg !== null ? (REG_TEXT[reg.v] || String(reg.v)) : null;

    $('logAtCards').innerHTML =
      card('RSRP', '接收功率', rsrp ? fmtNum(rsrp.v, 0) : null, 'dBm', rsrpCls) +
      card('SINR', '信噪比', sinr ? fmtNum(sinr.v, 1) : null, 'dB', sinrCls) +
      card('RSRQ', '信号质量', rsrq ? fmtNum(rsrq.v, 1) : null, 'dB', '') +
      card('温度', '芯片最高', temp ? fmtNum(temp.v, 1) : null, '℃', tempCls) +
      card('速率', 'TX 估算', rate !== null ? fmtNum(rate.v, 1) : null, 'Mbps', '') +
      card('注网', '注册状态', regText, '', '');

    var term = $('logAtSearch').value.trim().toLowerCase();
    var rows = state.at.filter(function (a) {
      if (state.host && a.host !== state.host) return false;
      if (state.replay.active && parseTs(a.ts) > state.replay.cursor) return false;
      if (!term) return true;
      return ((a.command || '') + ' ' + (a.response || '') + ' ' + (a.status || ''))
        .toLowerCase().indexOf(term) !== -1;
    });
    var html = '';
    var limit = Math.min(rows.length, 250);
    for (var i = 0; i < limit; i++) {
      var a = rows[i];
      var cls = a.status === 'OK' ? 'ok' : (a.status === 'ERROR' ? 'err' : (a.status === 'URC' ? 'urc' : 'timeout'));
      html += '<div class="log-at-row" data-at="' + a.id + '">' +
        '<span class="t">' + fmtTime(parseTs(a.ts)) + '</span>' +
        '<span class="c" title="' + esc(a.command) + '">' + esc(a.command || '—') + '</span>' +
        '<span class="s ' + cls + '">' + esc(a.status || '') + '</span>' +
        '</div>';
    }
    if (!rows.length) html = '<div class="log-at-more">没有匹配的 AT</div>';
    else if (rows.length > limit) html += '<div class="log-at-more">仅显示最近 ' + limit + ' 条 / 共 ' + rows.length + ' 条</div>';
    $('logAtList').innerHTML = html;
    state.atFiltered = rows;
  }

  function findAt(id) {
    var rows = state.atFiltered || state.at;
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i].id) === String(id)) return rows[i];
    }
    return null;
  }

  /* ================================================================
     曲线
     ================================================================ */
  function seriesFor(host, key) {
    return (state.metrics[host] && state.metrics[host][key] &&
      state.metrics[host][key].pts) || [];
  }

  function calcBreakThreshold(pts) {
    if (!pts || pts.length < 3) return Infinity;
    var diffs = [];
    for (var i = 1; i < pts.length; i++) {
      var d = pts[i].t - pts[i - 1].t;
      if (d > 0) diffs.push(d);
    }
    if (!diffs.length) return Infinity;
    diffs.sort(function (a, b) { return a - b; });
    var median = diffs[Math.floor(diffs.length / 2)];
    return Math.max(10 * 60 * 1000, median * 12);
  }

  function drawChart() {
    var canvas = $('logChart');
    var wrap = $('logChartWrap');
    if (!canvas || !wrap || state.chartCollapsed) return;
    var rect = wrap.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    var dpr = global.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    var cfg = CHART_CFG[state.chart];
    var host = state.host || mainHost();
    var data = state.metrics[host] || {};
    var allPts = [];
    var series = [];
    for (var i = 0; i < cfg.series.length; i++) {
      var s = cfg.series[i];
      var pts = (data[s.key] && data[s.key].pts) || [];
      series.push({ cfg: s, pts: pts });
      for (var j = 0; j < pts.length; j++) allPts.push(pts[j]);
    }
    if (!allPts.length) {
      $('logChartEmpty').hidden = false;
      $('logChartEmpty').textContent = state.batch ? '当前主机没有 ' + cfg.title + ' 数据' : '导入日志后显示曲线';
      $('logChartLegend').innerHTML = '';
      state.chartGeom = null;
      return;
    }
    $('logChartEmpty').hidden = true;

    var dataStart = Infinity, dataEnd = -Infinity;
    for (var di = 0; di < allPts.length; di++) {
      if (allPts[di].t < dataStart) dataStart = allPts[di].t;
      if (allPts[di].t > dataEnd) dataEnd = allPts[di].t;
    }
    var end, start;
    if (state.chartZoom) {
      start = state.chartZoom.start;
      end = state.chartZoom.end;
    } else {
      end = state.chartRange
        ? (state.replay.active ? state.replay.cursor : dataEnd)
        : dataEnd;
      start = state.chartRange ? end - state.chartRange * 1000 : dataStart;
    }
    if (!start || !end || start >= end) {
      start = dataStart;
      end = dataEnd;
    }
    if (start >= end) {
      end = start + 60000;
    }

    var visible = [];
    for (var k = 0; k < series.length; k++) {
      var arr = series[k].pts.filter(function (p) { return p.t >= start && p.t <= end; });
      series[k].visible = arr;
      for (var q = 0; q < arr.length; q++) visible.push(arr[q]);
    }
    if (!visible.length) {
      $('logChartEmpty').hidden = false;
      $('logChartEmpty').textContent = '当前时间范围没有数据';
      state.chartGeom = null;
      return;
    }
    $('logChartEmpty').hidden = true;

    var ymin = Infinity, ymax = -Infinity;
    for (var v = 0; v < visible.length; v++) {
      if (!isFinite(visible[v].v)) continue;
      if (visible[v].v < ymin) ymin = visible[v].v;
      if (visible[v].v > ymax) ymax = visible[v].v;
    }
    if (cfg.zero) ymin = Math.min(0, ymin);
    if (!isFinite(ymin) || !isFinite(ymax)) return;
    if (ymax - ymin < 0.5) { ymax += 0.5; ymin -= 0.5; }
    var pad = (ymax - ymin) * 0.12;
    ymin -= pad;
    ymax += pad;

    var M = { l: 48, r: 12, t: 14, b: 24 };
    var W = rect.width, H = rect.height;
    var x0 = M.l, x1 = W - M.r, y0 = M.t, y1 = H - M.b;
    var xSpan = end - start;
    var ySpan = ymax - ymin || 1;

    function px(t) { return x0 + (t - start) / xSpan * (x1 - x0); }
    function py(v) { return y1 - (v - ymin) / ySpan * (y1 - y0); }

    ctx.font = '10px ' + getComputedStyle(document.body).fontFamily;
    ctx.fillStyle = '#94a3b8';
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;

    // 横向网格 + y 轴
    for (var yi = 0; yi <= 4; yi++) {
      var val = ymin + ySpan * yi / 4;
      var yy = py(val);
      ctx.beginPath();
      ctx.moveTo(x0, yy);
      ctx.lineTo(x1, yy);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(fmtNum(val, Math.abs(ySpan) < 10 ? 1 : 0), x0 - 5, yy);
    }

    // 纵向时间刻度
    var showSec = xSpan <= 3600000;
    for (var xi = 0; xi <= 4; xi++) {
      var tt = start + xSpan * xi / 4;
      var xx = px(tt);
      ctx.beginPath();
      ctx.moveTo(xx, y0);
      ctx.lineTo(xx, y1);
      ctx.stroke();
      ctx.textAlign = xi === 0 ? 'left' : (xi === 4 ? 'right' : 'center');
      ctx.textBaseline = 'top';
      ctx.fillText(fmtTime(tt, false).slice(0, showSec ? 8 : 5), xx, y1 + 5);
    }

    // 顶部异常事件竖标（err / warning）
    var evs = state.events || [];
    for (var ei = 0; ei < evs.length; ei++) {
      var ev = evs[ei];
      if (host && ev.host && ev.host !== host) continue;
      if (ev.level !== 'err' && ev.level !== 'warning') continue;
      var et = parseTs(ev.ts);
      if (et < start || et > end) continue;
      var ex = px(et);
      ctx.strokeStyle = ev.level === 'err' ? 'rgba(220, 38, 38, .75)' : 'rgba(217, 119, 6, .55)';
      ctx.lineWidth = ev.level === 'err' ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(ex, y0);
      ctx.lineTo(ex, y0 + 7);
      ctx.stroke();
    }

    // 曲线（自适应断线 + 稀疏/孤立点圆点）
    for (var si = 0; si < series.length; si++) {
      var sr = series[si];
      if (!sr.visible.length) continue;
      var gapLimit = calcBreakThreshold(sr.visible);
      ctx.strokeStyle = sr.cfg.color;
      ctx.fillStyle = sr.cfg.color;
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      var started = false, prevT = 0;
      for (var pi = 0; pi < sr.visible.length; pi++) {
        var p = sr.visible[pi];
        if (!started || p.t - prevT > gapLimit) {
          ctx.moveTo(px(p.t), py(p.v));
          started = true;
        } else {
          ctx.lineTo(px(p.t), py(p.v));
        }
        prevT = p.t;
      }
      ctx.stroke();

      var drawDots = sr.visible.length <= 120;
      for (var di2 = 0; di2 < sr.visible.length; di2++) {
        var cur = sr.visible[di2];
        var isolated = (di2 === 0 || cur.t - sr.visible[di2 - 1].t > gapLimit) &&
          (di2 === sr.visible.length - 1 || sr.visible[di2 + 1].t - cur.t > gapLimit);
        if (drawDots || isolated) {
          ctx.beginPath();
          ctx.arc(px(cur.t), py(cur.v), isolated ? 3 : 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // 选中日志时间参考线
    if (!state.replay.active && state.focusTs && state.focusTs >= start && state.focusTs <= end) {
      var fx = px(state.focusTs);
      ctx.save();
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(fx, y0);
      ctx.lineTo(fx, y1);
      ctx.stroke();
      ctx.restore();
    }

    // 回放游标
    if (state.replay.active && state.replay.cursor >= start && state.replay.cursor <= end) {
      var cx = px(state.replay.cursor);
      ctx.save();
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, y0);
      ctx.lineTo(cx, y1);
      ctx.stroke();
      ctx.restore();
    }

    // 鼠标悬停线
    if (state.hoverX && state.hoverX >= start && state.hoverX <= end) {
      var hx = px(state.hoverX);
      ctx.save();
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, y0);
      ctx.lineTo(hx, y1);
      ctx.stroke();
      ctx.restore();
    }

    // 拖拽框选遮罩
    if (state.chartDrag && Math.abs(state.chartDrag.x1 - state.chartDrag.x0) > 4) {
      var sx0 = clamp(Math.min(state.chartDrag.x0, state.chartDrag.x1), x0, x1);
      var sx1 = clamp(Math.max(state.chartDrag.x0, state.chartDrag.x1), x0, x1);
      ctx.save();
      ctx.fillStyle = 'rgba(37, 99, 235, .14)';
      ctx.strokeStyle = 'rgba(37, 99, 235, .65)';
      ctx.lineWidth = 1;
      ctx.fillRect(sx0, y0, sx1 - sx0, y1 - y0);
      ctx.strokeRect(sx0, y0, sx1 - sx0, y1 - y0);
      ctx.restore();
    }

    state.chartGeom = {
      left: x0, right: x1, top: y0, bottom: y1,
      start: start, end: end, ymin: ymin, ymax: ymax,
      dataStart: dataStart, dataEnd: dataEnd,
      series: series, W: W, H: H
    };
    $('btnChartZoomReset').hidden = !state.chartZoom;

    var legend = '';
    for (var li = 0; li < cfg.series.length; li++) {
      legend += '<span class="lg"><span class="sw" style="background:' + cfg.series[li].color +
        '"></span>' + esc(cfg.series[li].label) + '</span>';
    }
    $('logChartLegend').innerHTML = legend;
  }

  function chartMouseDown(ev) {
    if (ev.button !== 0 || !state.chartGeom) return;
    var geom = state.chartGeom;
    var rect = $('logChartWrap').getBoundingClientRect();
    var x = ev.clientX - rect.left;
    var y = ev.clientY - rect.top;
    if (x < geom.left || x > geom.right || y < geom.top || y > geom.bottom) return;
    state.chartDrag = { x0: x, x1: x };
  }

  function chartMouseMove(ev) {
    var geom = state.chartGeom;
    if (!geom) return;
    var wrap = $('logChartWrap');
    var rect = wrap.getBoundingClientRect();
    var x = ev.clientX - rect.left;
    var y = ev.clientY - rect.top;
    if (state.chartDrag) {
      state.chartDrag.x1 = x;
      drawChart();
      return;
    }
    if (x < geom.left || x > geom.right || y < geom.top || y > geom.bottom) {
      $('logChartTip').hidden = true;
      if (state.hoverX) { state.hoverX = null; drawChart(); }
      return;
    }
    var t = geom.start + (x - geom.left) / (geom.right - geom.left) * (geom.end - geom.start);
    state.hoverX = t;
    var lines = ['<b>' + fmtTime(t, true) + '</b>'];
    for (var i = 0; i < geom.series.length; i++) {
      var sr = geom.series[i];
      var pts = sr.visible;
      if (!pts.length) continue;
      var lo = 0, hi = pts.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (pts[mid].t < t) lo = mid + 1; else hi = mid;
      }
      var idx = lo >= pts.length ? pts.length - 1 : lo;
      if (idx > 0 && Math.abs(pts[idx - 1].t - t) < Math.abs(pts[idx].t - t)) idx--;
      lines.push(sr.cfg.label + ': ' + fmtNum(pts[idx].v, 1) + ' ' + CHART_CFG[state.chart].unit);
    }
    var tip = $('logChartTip');
    tip.innerHTML = lines.join('<br>');
    tip.hidden = false;
    tip.style.left = clamp(x, 60, geom.W - 60) + 'px';
    tip.style.top = Math.max(14, y) + 'px';
    drawChart();
  }

  function chartMouseUp(ev) {
    var drag = state.chartDrag;
    state.chartDrag = null;
    var geom = state.chartGeom;
    if (!drag || !geom) return;
    var dx = Math.abs(drag.x1 - drag.x0);
    if (dx > 12) {
      var lx = clamp(Math.min(drag.x0, drag.x1), geom.left, geom.right);
      var rx = clamp(Math.max(drag.x0, drag.x1), geom.left, geom.right);
      var ns = geom.start + (lx - geom.left) / (geom.right - geom.left) * (geom.end - geom.start);
      var ne = geom.start + (rx - geom.left) / (geom.right - geom.left) * (geom.end - geom.start);
      if (ne - ns >= 5000) {
        state.chartZoom = { start: ns, end: ne };
        drawChart();
        return;
      }
    }
    var rect = $('logChartWrap').getBoundingClientRect();
    var x = ev.clientX - rect.left;
    if (x >= geom.left && x <= geom.right) {
      var t = geom.start + (x - geom.left) / (geom.right - geom.left) * (geom.end - geom.start);
      state.focusTs = t;
      scrollToTimestamp(t);
      renderAt();
      drawChart();
    }
  }

  function chartMouseLeave() {
    if (state.chartDrag) {
      state.chartDrag = null;
      drawChart();
    }
    $('logChartTip').hidden = true;
    if (state.hoverX) {
      state.hoverX = null;
      drawChart();
    }
  }

  function chartWheel(ev) {
    var geom = state.chartGeom;
    if (!geom) return;
    ev.preventDefault();
    var rect = $('logChartWrap').getBoundingClientRect();
    var x = ev.clientX - rect.left;
    var ratio = clamp((x - geom.left) / (geom.right - geom.left), 0, 1);
    var center = geom.start + ratio * (geom.end - geom.start);
    var span = geom.end - geom.start;
    var factor = ev.deltaY < 0 ? 0.72 : 1.38;
    var nextSpan = clamp(span * factor, 10000, Math.max(60000, geom.dataEnd - geom.dataStart));
    if (nextSpan >= (geom.dataEnd - geom.dataStart) * 0.98) {
      state.chartZoom = null;
    } else {
      var ns = clamp(center - ratio * nextSpan, geom.dataStart, geom.dataEnd - nextSpan);
      state.chartZoom = { start: ns, end: ns + nextSpan };
    }
    drawChart();
  }

  function toggleChartCollapse() {
    state.chartCollapsed = !state.chartCollapsed;
    $('logBottom').classList.toggle('collapsed', state.chartCollapsed);
    $('btnChartCollapse').textContent = state.chartCollapsed ? '展开' : '折叠';
    if (!state.chartCollapsed) {
      requestAnimationFrame(drawChart);
    }
  }

  function initBottomResizer() {
    var resizer = $('logBottomResizer');
    var bottom = $('logBottom');
    if (!resizer || !bottom) return;
    try {
      var savedH = parseInt(localStorage.getItem('cpe_log_bottom_h') || '', 10);
      if (savedH >= 140 && savedH <= 480) {
        bottom.style.flexBasis = savedH + 'px';
      }
    } catch (e) {}
    resizer.addEventListener('mousedown', function (e) {
      if (state.chartCollapsed) return;
      e.preventDefault();
      var startY = e.clientY;
      var startH = bottom.getBoundingClientRect().height;
      resizer.classList.add('dragging');
      function onMove(ev) {
        var nextH = clamp(startH + (startY - ev.clientY), 140, 480);
        bottom.style.flexBasis = nextH + 'px';
        drawChart();
      }
      function onUp() {
        resizer.classList.remove('dragging');
        global.removeEventListener('mousemove', onMove);
        global.removeEventListener('mouseup', onUp);
        try {
          localStorage.setItem('cpe_log_bottom_h', String(Math.round(bottom.getBoundingClientRect().height)));
        } catch (err) {}
      }
      global.addEventListener('mousemove', onMove);
      global.addEventListener('mouseup', onUp);
    });
  }

  /* ================================================================
     回放
     ================================================================ */
  function updateReplay() {
    var R = state.replay;
    $('btnReplayPlay').textContent = R.playing ? '❚❚' : '▶';
    $('logReplayTime').textContent = R.active ? fmtTime(R.cursor, true) : '最新';
    var span = R.end - R.start;
    var ratio = span > 0 ? clamp((R.cursor - R.start) / span, 0, 1) : 1;
    $('logReplayRange').value = String(Math.round(ratio * 1000));
    $('logReplayRangeLabel').textContent = fmtTime(R.start, true) + ' → ' + fmtTime(R.end, true);
    $('btnLogFollow').classList.toggle('active', R.follow);
  }

  function setCursor(ts, opts) {
    var R = state.replay;
    if (!R.end) return;
    R.cursor = clamp(ts, R.start, R.end);
    updateReplay();
    renderAt();
    drawChart();
    if (R.active) {
      renderList(false);
      if (R.follow && !opts) scrollToBottom();
    }
  }

  function stopReplayTimer() {
    if (state.replay.timer) {
      clearInterval(state.replay.timer);
      state.replay.timer = null;
    }
  }

  function startReplayTimer() {
    stopReplayTimer();
    state.replay.timer = setInterval(function () {
      if (!state.replay.playing) return;
      var next = state.replay.cursor + state.replay.speed * 100;
      if (next >= state.replay.end) {
        next = state.replay.end;
        state.replay.playing = false;
        stopReplayTimer();
      }
      setCursor(next);
    }, 100);
  }

  function toggleReplay() {
    var R = state.replay;
    if (!R.end) return;
    if (!R.active) {
      R.active = true;
      if (R.cursor >= R.end - 1000) R.cursor = R.start;
      R.playing = true;
      startReplayTimer();
      toast('回放开始 · ' + $('selReplaySpeed').value + '×');
    } else {
      if (!R.playing && R.cursor >= R.end - 1000) R.cursor = R.start;
      R.playing = !R.playing;
      if (R.playing) startReplayTimer(); else stopReplayTimer();
    }
    updateReplay();
    renderList(false);
    renderAt();
    drawChart();
  }

  function exitReplay() {
    var R = state.replay;
    R.active = false;
    R.playing = false;
    stopReplayTimer();
    R.cursor = R.end;
    updateReplay();
    renderList(false);
    renderAt();
    drawChart();
  }

  function replayFromRange(value) {
    var R = state.replay;
    if (!R.end) return;
    R.active = true;
    R.playing = false;
    stopReplayTimer();
    var ratio = Number(value) / 1000;
    setCursor(R.start + (R.end - R.start) * ratio, { noFollow: true });
    updateReplay();
  }

  /* ================================================================
     事件绑定
     ================================================================ */
  function bind() {
    $('btnLogImport').addEventListener('click', triggerImport);
    $('btnLogEmptyImport').addEventListener('click', triggerImport);
    $('logFile').addEventListener('change', function () {
      var f = this.files && this.files[0];
      this.value = '';
      if (f) uploadFile(f);
    });

    $('logBatch').addEventListener('change', function () {
      if (this.value) loadBatch(this.value);
    });
    $('btnLogRefresh').addEventListener('click', function () {
      if (state.batch) loadBatch(state.batch.id);
    });
    $('btnLogDelete').addEventListener('click', deleteBatch);

    // 实时监听与导出
    $('btnToggleLiveBar').addEventListener('click', function () {
      var curHidden = $('logLiveBar').hidden;
      state.liveBarOpen = curHidden;
      syncLiveBarVisibility();
    });
    $('btnLiveStart').addEventListener('click', startLive);
    $('btnLiveStop').addEventListener('click', stopLive);
    $('btnLiveAuto').addEventListener('click', openAutoModal);
    $('btnBackfillStop').addEventListener('click', stopBackfill);
    $('btnLogExportTxt').addEventListener('click', function () { exportBatch(false); });
    $('btnLogExportFiltered').addEventListener('click', function () { exportBatch(true); });
    $('btnAutoClose').addEventListener('click', closeAutoModal);
    $('btnAutoCancel').addEventListener('click', closeAutoModal);
    $('btnAutoRun').addEventListener('click', runAutoConfig);
    $('logLiveBind').addEventListener('change', function () {
      state.live.bindIp = this.value;
      try { localStorage.setItem('cpe_live_bind', this.value); } catch (e) {}
      renderLiveStatus(state.live.status || { running: false, bind_ip: this.value });
    });
    $('logLivePort').addEventListener('change', function () {
      var p = parseInt(this.value, 10) || 5515;
      state.live.port = p;
      try { localStorage.setItem('cpe_live_port_v3', String(p)); } catch (e) {}
      renderLiveStatus(state.live.status || { running: false, port: p });
    });
    window.addEventListener('cpe:syslog', onSyslogEvent);

    // 级别
    $('logLevels').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-level]');
      if (!b) return;
      var lv = b.dataset.level;
      state.issueMode = false;
      state.levels[lv] = !state.levels[lv];
      b.classList.toggle('active', state.levels[lv]);
      syncPreset('');
      applyFilters(true);
    });

    // 预设
    $('logPresets').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-preset]');
      if (!b) return;
      applyPreset(b.dataset.preset);
    });

    $('logHost').addEventListener('change', function () {
      state.host = this.value;
      applyFilters(true);
      renderAt();
    });
    $('logProc').addEventListener('change', function () {
      state.proc = this.value;
      applyFilters(true);
    });

    var doSearch = debounce(function () {
      state.q = $('logSearch').value.trim();
      $('btnSearchClear').hidden = !state.q;
      syncPreset('');
      applyFilters(true);
    }, 180);
    $('logSearch').addEventListener('input', doSearch);
    $('btnSearchRegex').addEventListener('click', function () {
      state.searchRegex = !state.searchRegex;
      this.classList.toggle('active', state.searchRegex);
      applyFilters(true);
    });
    $('btnSearchClear').addEventListener('click', function () {
      $('logSearch').value = '';
      state.q = '';
      this.hidden = true;
      syncPreset('');
      applyFilters(true);
    });
    $('btnPrevIssue').addEventListener('click', function () { jumpIssue(-1); });
    $('btnNextIssue').addEventListener('click', function () { jumpIssue(1); });
    $('btnExitContext').addEventListener('click', exitContext);

    $('logHlChips').addEventListener('click', function (e) {
      var del = e.target.closest('[data-hl-del]');
      if (del) {
        e.stopPropagation();
        removeCustomHl(del.dataset.hlDel);
        return;
      }
      var chip = e.target.closest('[data-hl]');
      if (chip) toggleHlTerm(chip.dataset.hl);
    });
    $('btnHlAdd').addEventListener('click', function () {
      addCustomHl($('logHighlight').value);
      $('logHighlight').value = '';
    });
    $('logHighlight').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        addCustomHl(this.value);
        this.value = '';
      }
    });
    $('btnHlClear').addEventListener('click', clearHlTerms);

    $('btnLogTimeApply').addEventListener('click', function () {
      var from = $('logFrom').value ? Date.parse($('logFrom').value) : 0;
      var to = $('logTo').value ? Date.parse($('logTo').value) : 0;
      if (from && to && from > to) { toast('开始时间不能晚于结束时间', 'err'); return; }
      state.from = from || null;
      state.to = to || null;
      applyFilters(true);
    });
    $('btnLogTimeReset').addEventListener('click', function () {
      $('logFrom').value = '';
      $('logTo').value = '';
      state.from = null;
      state.to = null;
      applyFilters(true);
    });
    $('btnLogClearFilters').addEventListener('click', function () {
      if (state.context.active) exitContext();
      state.host = '';
      state.proc = '';
      state.q = '';
      state.searchRegex = false;
      state.issueMode = false;
      state.from = null;
      state.to = null;
      $('logHost').value = '';
      $('logProc').value = '';
      $('logSearch').value = '';
      $('btnSearchClear').hidden = true;
      $('btnSearchRegex').classList.remove('active');
      $('logFrom').value = '';
      $('logTo').value = '';
      state.levels = { err: true, warning: true, notice: true, info: true, debug: true, unknown: true };
      renderLevelChips();
      syncPreset('all');
      applyFilters(true);
      renderAt();
    });

    // 列表
    $('logList').addEventListener('scroll', function () {
      if ((state.replay.active || (state.batch && state.batch.status === 'live')) &&
          state.replay.follow && Date.now() > state.scrollLock) {
        var list = $('logList');
        var atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
        if (!atBottom) {
          state.replay.follow = false;
          updateReplay();
        }
      }
      if (!state.renderReq) {
        state.renderReq = true;
        requestAnimationFrame(function () {
          state.renderReq = false;
          renderList(false);
        });
      }
    });
    $('logRows').addEventListener('click', function (e) {
      var star = e.target.closest('[data-star]');
      if (star) {
        e.stopPropagation();
        toggleBookmark(Number(star.dataset.star));
        return;
      }
      var row = e.target.closest('.log-row');
      if (row) selectEvent(Number(row.dataset.id));
    });

    $('logRows').addEventListener('dblclick', function (e) {
      var row = e.target.closest('.log-row');
      if (row) enterContext(Number(row.dataset.id));
    });

    // 收藏（定位滚动，不隐藏后续日志）
    $('logBookmarks').addEventListener('click', function (e) {
      var item = e.target.closest('[data-event]');
      if (!item) return;
      var id = Number(item.dataset.event);
      selectEvent(id);
      if (!scrollToEvent(id)) {
        enterContext(id);
      }
    });

    // 详情
    $('logTabs').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-tab]');
      if (!b) return;
      switchTab(b.dataset.tab);
      if (b.dataset.tab === 'detail') renderDetail();
    });
    $('btnDetailBookmark').addEventListener('click', function () {
      if (state.selectedId) toggleBookmark(state.selectedId);
    });
    $('btnDetailCopy').addEventListener('click', function () {
      var text = $('logDetailPre').textContent || '';
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(function () { toast('已复制', 'ok'); });
      } else {
        var ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); toast('已复制', 'ok'); } catch (e) {}
        ta.remove();
      }
    });
    $('btnDetailContext').addEventListener('click', function () {
      if (state.selectedId) enterContext(state.selectedId);
    });
    $('btnDetailFilterProc').addEventListener('click', function () {
      var e = state.selectedId ? findEvent(state.selectedId) : null;
      if (!e || !e.proc) return;
      if (state.context.active) exitContext();
      state.proc = e.proc;
      $('logProc').value = e.proc;
      syncPreset('');
      applyFilters(true);
    });
    $('btnDetailFilterAt').addEventListener('click', function () {
      var cmd = '';
      if (state.detailType === 'at' && state.selectedAt) cmd = state.selectedAt.command || '';
      else {
        var e = state.selectedId ? findEvent(state.selectedId) : null;
        if (e) cmd = e.at_cmd || '';
      }
      if (!cmd) return;
      if (state.context.active) exitContext();
      state.q = cmd;
      $('logSearch').value = cmd;
      $('btnSearchClear').hidden = false;
      syncPreset('');
      applyFilters(true);
    });
    $('btnDetailReplay').addEventListener('click', function () {
      var ts = 0;
      if (state.detailType === 'at' && state.selectedAt) ts = parseTs(state.selectedAt.ts);
      else {
        var e = state.selectedId ? findEvent(state.selectedId) : null;
        if (e) ts = parseTs(e.ts);
      }
      if (!ts) return;
      state.focusTs = ts;
      if (state.selectedId) scrollToEvent(state.selectedId);
      else scrollToTimestamp(ts, { noSelect: true });
      renderAt();
      drawChart();
      toast('已在图表与指标栏定位到该时刻');
    });
    $('btnNoteSave').addEventListener('click', function () {
      if (!state.selectedId) return;
      var bm = state.bookmarkByEvent[state.selectedId];
      if (!bm) return;
      api('/bookmarks/' + bm.id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: $('logNote').value })
      }).then(function (d) {
        if (d && d.bookmark) {
          state.bookmarkByEvent[state.selectedId] = d.bookmark;
          for (var i = 0; i < state.bookmarks.length; i++) {
            if (state.bookmarks[i].id === d.bookmark.id) state.bookmarks[i] = d.bookmark;
          }
          renderBookmarks();
          renderDetail();
          toast('备注已保存', 'ok');
        }
      }).catch(function (e) { toast('保存失败: ' + e.message, 'err'); });
    });

    // AT
    $('logAtSearch').addEventListener('input', debounce(renderAt, 150));
    $('logAtList').addEventListener('click', function (e) {
      var row = e.target.closest('[data-at]');
      if (!row) return;
      var a = findAt(Number(row.dataset.at));
      if (a) selectAt(a);
    });

    // 曲线
    $('logChartTabs').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-chart]');
      if (!b) return;
      state.chart = b.dataset.chart;
      var btns = $('logChartTabs').querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i] === b);
      drawChart();
    });
    $('logChartRange').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-range]');
      if (!b) return;
      state.chartRange = Number(b.dataset.range) || 0;
      state.chartZoom = null;
      var btns = $('logChartRange').querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i] === b);
      drawChart();
    });
    $('btnChartZoomReset').addEventListener('click', function () {
      state.chartZoom = null;
      drawChart();
    });
    $('btnChartCollapse').addEventListener('click', toggleChartCollapse);
    $('logChart').addEventListener('mousedown', chartMouseDown);
    $('logChart').addEventListener('mousemove', chartMouseMove);
    $('logChart').addEventListener('mouseup', chartMouseUp);
    $('logChart').addEventListener('mouseleave', chartMouseLeave);
    $('logChart').addEventListener('dblclick', function () {
      state.chartZoom = null;
      drawChart();
    });
    $('logChart').addEventListener('wheel', chartWheel, { passive: false });
    initBottomResizer();

    // 快捷键（仅日志工作区可见时生效）
    global.addEventListener('keydown', function (e) {
      if ($('logWorkspace').hidden) return;
      var tag = (e.target && e.target.tagName || '').toLowerCase();
      var inInput = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (e.key === 'Escape') {
        if (!$('logAutoModal').hidden) { closeAutoModal(); return; }
        if (state.context.active) { exitContext(); return; }
      }
      if (!inInput && e.key === '/') {
        e.preventDefault();
        $('logSearch').focus();
        $('logSearch').select();
        return;
      }
      if (!inInput && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        var display = state.display || [];
        if (!display.length) return;
        e.preventDefault();
        var cur = -1;
        for (var i = 0; i < display.length; i++) {
          if (display[i].id === state.selectedId) { cur = i; break; }
        }
        var next = cur === -1 ? 0 : clamp(cur + (e.key === 'ArrowDown' ? 1 : -1), 0, display.length - 1);
        scrollToIndex(next);
        selectEvent(display[next].id, { noScroll: true });
      }
    });

    // 回放
    $('btnReplayPlay').addEventListener('click', toggleReplay);
    $('btnReplayExit').addEventListener('click', exitReplay);
    $('selReplaySpeed').addEventListener('change', function () {
      state.replay.speed = Number(this.value) || 60;
    });
    $('logReplayRange').addEventListener('input', function () {
      replayFromRange(this.value);
    });
    $('btnLogFollow').addEventListener('click', function () {
      state.replay.follow = !state.replay.follow;
      updateReplay();
      if (state.replay.follow &&
          (state.replay.active || (state.batch && state.batch.status === 'live'))) {
        scrollToBottom();
      }
    });

    // 拖放导入
    var ws = $('logWorkspace');
    ws.addEventListener('dragover', function (e) {
      e.preventDefault();
      if (!state.importing) $('logDrop').hidden = false;
    });
    ws.addEventListener('dragleave', function (e) {
      if (e.target === ws || e.target === $('logDrop')) $('logDrop').hidden = true;
    });
    ws.addEventListener('drop', function (e) {
      e.preventDefault();
      $('logDrop').hidden = true;
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) uploadFile(f);
    });

    global.addEventListener('resize', function () {
      if (!$('logWorkspace').hidden) drawChart();
    });
    if (global.ResizeObserver) {
      new ResizeObserver(function () {
        if (!$('logWorkspace').hidden) drawChart();
      }).observe($('logChartWrap'));
    }
  }

  function isPresetHl(term) {
    var low = term.toLowerCase();
    for (var i = 0; i < HL_PRESETS.length; i++) {
      if (HL_PRESETS[i].toLowerCase() === low) return true;
    }
    return false;
  }

  function hasHlTerm(list, term) {
    var low = term.toLowerCase();
    for (var i = 0; i < list.length; i++) {
      if (list[i].toLowerCase() === low) return true;
    }
    return false;
  }

  function rebuildHighlight() {
    var map = {};
    var active = state.hlActive.slice();
    for (var i = 0; i < active.length; i++) {
      map[active[i].toLowerCase()] = i % 6;
    }
    state.hlColorMap = map;
    if (active.length) {
      var ordered = active.slice().sort(function (a, b) { return b.length - a.length; });
      try {
        state.hlRe = new RegExp('(' + ordered.map(escRe).join('|') + ')', 'gi');
      } catch (e) {
        state.hlRe = null;
      }
    } else {
      state.hlRe = null;
    }
    $('btnHlClear').hidden = !active.length;
    try {
      localStorage.setItem('cpe_log_hl_v2', JSON.stringify({
        active: state.hlActive,
        custom: state.hlCustom
      }));
    } catch (e) {}
  }

  function renderHlChips() {
    var box = $('logHlChips');
    if (!box) return;
    var all = HL_PRESETS.concat(state.hlCustom);
    var html = '';
    for (var i = 0; i < all.length; i++) {
      var term = all[i];
      var idx = state.hlColorMap[term.toLowerCase()];
      var isActive = idx != null;
      var cls = 'log-hl-chip' + (isActive ? (' active hl-' + idx) : '');
      var custom = !isPresetHl(term);
      html += '<button type="button" class="' + cls + '" data-hl="' + esc(term) + '">' +
        '<span>' + esc(term) + '</span>' +
        (custom ? '<span class="hl-del" data-hl-del="' + esc(term) + '" title="删除自定义词">×</span>' : '') +
        '</button>';
    }
    box.innerHTML = html;
  }

  function toggleHlTerm(term) {
    var low = term.toLowerCase();
    var next = [];
    var removed = false;
    for (var i = 0; i < state.hlActive.length; i++) {
      if (state.hlActive[i].toLowerCase() === low) {
        removed = true;
      } else {
        next.push(state.hlActive[i]);
      }
    }
    if (!removed) next.push(term);
    state.hlActive = next;
    rebuildHighlight();
    renderHlChips();
    renderList(false);
  }

  function addCustomHl(raw) {
    var terms = String(raw || '').split(/[,，\s]+/).map(function (x) {
      return x.trim();
    }).filter(Boolean);
    if (!terms.length) return;
    for (var i = 0; i < terms.length; i++) {
      var t = terms[i];
      if (!isPresetHl(t) && !hasHlTerm(state.hlCustom, t)) {
        state.hlCustom.push(t);
      }
      if (!hasHlTerm(state.hlActive, t)) {
        state.hlActive.push(t);
      }
    }
    rebuildHighlight();
    renderHlChips();
    renderList(false);
  }

  function removeCustomHl(term) {
    var low = term.toLowerCase();
    state.hlCustom = state.hlCustom.filter(function (x) { return x.toLowerCase() !== low; });
    state.hlActive = state.hlActive.filter(function (x) { return x.toLowerCase() !== low; });
    rebuildHighlight();
    renderHlChips();
    renderList(false);
  }

  function clearHlTerms() {
    state.hlActive = [];
    rebuildHighlight();
    renderHlChips();
    renderList(false);
  }

  function loadHighlightState() {
    var active = null;
    var custom = [];
    try {
      var rawV2 = localStorage.getItem('cpe_log_hl_v2');
      if (rawV2) {
        var parsed = JSON.parse(rawV2);
        if (parsed && Array.isArray(parsed.active)) active = parsed.active;
        if (parsed && Array.isArray(parsed.custom)) custom = parsed.custom;
      } else {
        var legacy = localStorage.getItem('cpe_log_highlight') || '';
        if (legacy) {
          active = legacy.split(/[,，\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
          for (var i = 0; i < active.length; i++) {
            if (!isPresetHl(active[i]) && !hasHlTerm(custom, active[i])) custom.push(active[i]);
          }
        }
      }
    } catch (e) {}
    if (!active) active = ['error', 'fail', 'timeout'];
    state.hlActive = active;
    state.hlCustom = custom.filter(function (t) { return t && !isPresetHl(t); });
    rebuildHighlight();
    renderHlChips();
  }

  function connectWs() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var ws;
    try {
      ws = new WebSocket(proto + location.host + '/ws');
    } catch (e) {
      setTimeout(connectWs, 3000);
      return;
    }
    var pingTimer = null;
    ws.onopen = function () {
      pingTimer = setInterval(function () {
        if (ws.readyState === 1) ws.send('ping');
      }, 20000);
    };
    ws.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (msg && (msg.type === 'syslog' || msg.type === 'syslog_status' || msg.type === 'syslog_backfill')) {
          onSyslogEvent({ detail: msg });
        }
      } catch (e) {}
    };
    ws.onclose = function () {
      if (pingTimer) clearInterval(pingTimer);
      setTimeout(connectWs, 2500);
    };
  }

  function loadAppHealth() {
    fetch('/api/v1/health').then(function (r) { return r.json(); }).then(function (d) {
      if (!d) return;
      var MODE_LABEL = { dev: '开发模式', source: '源码桌面', portable: '便携版', packaged: '发布版' };
      var badge = $('badgeMode');
      if (badge) {
        badge.classList.add('ok');
        badge.querySelector('.txt').textContent = (MODE_LABEL[d.runtime_mode] || d.runtime_mode || '运行中') +
          ' v' + (d.version || '');
        badge.title = '数据目录：' + (d.data_dir || '');
      }
      if (d.version) document.title = 'CPELog v' + d.version;
    }).catch(function () {});
  }

  var updateTimer = null;
  var lastUpdateProxy = '';
  var updateLastPhase = 'idle';
  var updatePollFails = 0;

  function setUpdateProgress(pct, msg) {
    $('upPercent').textContent = pct + '%';
    $('upBarFill').style.width = pct + '%';
    $('upMsg').textContent = msg || '';
  }

  function stopUpdateProgress() {
    if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
  }

  function setUpdateBtnBadge(latestVer) {
    var btn = $('btnCheckUpdate');
    if (!btn) return;
    var txt = btn.querySelector('.btn-update-txt');
    if (latestVer) {
      btn.classList.add('has-update');
      if (txt) txt.textContent = '发现新版本';
      btn.title = '发现新版本 v' + latestVer + '，点击立即更新';
    } else {
      btn.classList.remove('has-update');
      if (txt) txt.textContent = '检查更新';
      btn.title = '检查软件更新';
    }
  }

  function showUpdateConfirm(ver, source, currentVer) {
    var box = $('updateProgress');
    delete box.dataset.downloadUrl;
    $('upTitle').textContent = '发现新版本';
    $('upPercent').textContent = '';
    $('upBar').hidden = true;
    $('upProxyBox').hidden = true;
    $('upActions').hidden = false;
    $('btnUpConfirm').textContent = '立即更新';
    $('btnUpCancel').textContent = '暂不更新';
    var cur = currentVer ? ('当前版本 v' + currentVer + '，') : '';
    var via = source ? ('（通过 ' + source + '）') : '';
    $('upMsg').textContent = cur + '检测到新版本 v' + ver + via + '，是否立即下载并安装更新？';
    box.hidden = false;
  }

  function showUpdateFail(url, detail, proxy) {
    var box = $('updateProgress');
    box.dataset.downloadUrl = url || 'https://github.com/Kingnono1/cpe-log/releases/latest';
    $('upTitle').textContent = '检查更新失败';
    $('upPercent').textContent = '';
    $('upBar').hidden = true;
    $('upProxyBox').hidden = false;
    if ($('upProxyInput')) $('upProxyInput').value = proxy || '';
    $('upActions').hidden = false;
    $('btnUpConfirm').textContent = '前往下载页';
    $('btnUpCancel').textContent = '知道了';
    $('upMsg').textContent = detail || '无法连接更新源，可配置代理后重试或手动下载。';
    box.hidden = false;
  }

  function waitForRestartReload() {
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      fetch('/api/v1/health', { cache: 'no-store' })
        .then(function (r) {
          if (r && r.ok) {
            clearInterval(timer);
            window.location.reload();
          }
        })
        .catch(function () {});
      if (tries >= 30) clearInterval(timer);
    }, 1000);
  }

  function startUpdateProgress() {
    stopUpdateProgress();
    updateLastPhase = 'idle';
    updatePollFails = 0;
    updateTimer = setInterval(function () {
      fetch('/api/v1/update/progress').then(function (r) { return r.json(); }).then(function (p) {
        if (!p) return;
        updatePollFails = 0;
        updateLastPhase = p.phase || 'idle';
        setUpdateProgress(p.percent || 0, p.message || '');
        if (p.phase === 'done') {
          stopUpdateProgress();
          setTimeout(function () { $('updateProgress').hidden = true; }, 1200);
        } else if (p.phase === 'error') {
          stopUpdateProgress();
          showUpdateFail(null, p.message || '下载或安装失败', lastUpdateProxy);
        }
      }).catch(function () {
        updatePollFails += 1;
        if ((updateLastPhase === 'installing' || updateLastPhase === 'done') && updatePollFails >= 2) {
          stopUpdateProgress();
          setUpdateProgress(100, '旧版本已退出，正在等待新版本启动…');
          waitForRestartReload();
        }
      });
    }, 600);
  }

  function checkUpdateInteractive() {
    var btn = $('btnCheckUpdate');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    toast('正在检查更新…', '');
    Promise.race([
      fetch('/api/v1/update/check').then(function (r) { return r.json(); }),
      new Promise(function (_, reject) { setTimeout(function () { reject(new Error('timeout')); }, 30000); })
    ]).then(function (d) {
      if (d && typeof d.proxy === 'string') lastUpdateProxy = d.proxy;
      if (d && d.has_update) {
        setUpdateBtnBadge(d.latest);
        showUpdateConfirm(d.latest, d.source, d.current);
      } else if (d && d.error) {
        showUpdateFail(d.url, d.error_detail, lastUpdateProxy);
      } else {
        setUpdateBtnBadge(null);
        toast('已是最新版本 ' + (d && d.current ? d.current : ''), 'ok');
      }
    }).catch(function (err) {
      showUpdateFail(null, err && err.message === 'timeout' ? '检查更新超时' : '请求更新接口失败', lastUpdateProxy);
    }).finally(function () { btn.disabled = false; });
  }

  function bindUpdate() {
    if (!$('btnCheckUpdate')) return;
    $('btnCheckUpdate').addEventListener('click', checkUpdateInteractive);
    $('btnUpConfirm').addEventListener('click', function () {
      var box = $('updateProgress');
      var dlUrl = box.dataset.downloadUrl;
      if (dlUrl) {
        fetch('/api/v1/open-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: dlUrl })
        }).catch(function () { window.open(dlUrl, '_blank'); });
        delete box.dataset.downloadUrl;
        box.hidden = true;
        return;
      }
      $('upActions').hidden = true;
      $('upBar').hidden = false;
      $('upTitle').textContent = '软件更新';
      setUpdateProgress(0, '正在下载更新…');
      startUpdateProgress();
      fetch('/api/v1/update/apply', { method: 'POST' }).catch(function () {
        stopUpdateProgress();
        box.hidden = true;
        toast('启动自动更新失败', 'err');
      });
    });
    $('btnUpCancel').addEventListener('click', function () {
      stopUpdateProgress();
      delete $('updateProgress').dataset.downloadUrl;
      $('updateProgress').hidden = true;
    });
    if ($('btnUpSaveRetry')) {
      $('btnUpSaveRetry').addEventListener('click', function () {
        var btn = $('btnUpSaveRetry');
        var raw = ($('upProxyInput') ? $('upProxyInput').value : '').trim();
        btn.disabled = true;
        fetch('/api/v1/update/proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ proxy: raw })
        }).then(function (r) { return r.json(); }).then(function (res) {
          if (!res || res.ok === false) { toast((res && res.message) || '代理无效', 'err'); return; }
          lastUpdateProxy = raw;
          toast(res.message || '代理已保存', 'ok');
          $('updateProgress').hidden = true;
          checkUpdateInteractive();
        }).catch(function () { toast('保存代理失败', 'err'); })
          .finally(function () { btn.disabled = false; });
      });
    }
  }

  function init() {
    if (state.inited) return;
    state.inited = true;
    bind();
    bindUpdate();
    loadAppHealth();
    setTimeout(function () {
      Promise.race([
        fetch('/api/v1/update/check').then(function (r) { return r.json(); }),
        new Promise(function (_, reject) { setTimeout(function () { reject(new Error('timeout')); }, 25000); })
      ]).then(function (d) {
        if (d && typeof d.proxy === 'string') lastUpdateProxy = d.proxy;
        if (d && d.has_update) {
          setUpdateBtnBadge(d.latest);
          var box = $('updateProgress');
          var btn = $('btnCheckUpdate');
          if (box && box.hidden && !(btn && btn.disabled)) {
            showUpdateConfirm(d.latest, d.source, d.current);
          }
        }
      }).catch(function () {});
    }, 1500);
    connectWs();
    loadHighlightState();
    switchTab('at');
    loadLiveInterfaces()
      .then(loadLiveStatus)
      .then(loadBackfillStatus)
      .then(function () { loadBatches(); });
    setInterval(loadBackfillStatus, 3000);
  }

  global.LogWorkspace = {
    init: init,
    refresh: function () {
      if (!state.inited) return;
      renderList(false);
      renderAt();
      updateReplay();
      drawChart();
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})(window);
