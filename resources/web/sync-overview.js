(() => {
  const get = id => document.getElementById(id);
  const list = get('sync-overview-list');
  const note = get('sync-overview-status');
  const refreshButton = get('sync-overview-refresh');
  const toggle = get('sync-overview-toggle');
  const close = get('sync-overview-close');
  const wide = window.matchMedia('(min-width: 1120px)');
  const date = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const labels = { sync: 'Knowledge Auto-sync', wecom: 'WeCom imports', sftp: 'SFTP imports', library: 'Library imports', ucrm: 'UCRM Sync', 'ucrm-catalog': 'UCRM Catalog Sync' };
  const resultLabels = {
    running: ['Running', 'running'], stopping: ['Stopping', 'running'],
    failed: ['Failed', 'error'], interrupted: ['Interrupted', 'error'], stopped: ['Stopped', 'neutral'],
    completed_with_errors: ['Completed with issues', 'warning'],
    skipped_handled: ['No new inputs', 'neutral'], skipped_empty: ['No incoming files', 'neutral'],
    skipped_busy: ['Skipped · busy', 'warning'],
  };
  const counters = {
    added: 'added', updated: 'updated', inactive: 'inactive', removed: 'removed', published: 'published', delivered: 'imported', downloaded: 'downloaded', unchanged: 'unchanged',
    failed: 'failed', needs_review: 'for review', awaiting_confirmation: 'awaiting confirmation',
    not_attempted: 'not attempted', interrupted: 'interrupted', stopped: 'stopped', duplicate: 'duplicates', skipped: 'skipped',
  };
  let loading = false;
  let rendered = '';

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function timeRow(details, label, value) {
    const timestamp = new Date(value);
    if (!Number.isFinite(timestamp.getTime())) return;
    const time = element('time', date.format(timestamp));
    time.dateTime = value;
    details.append(element('dt', label), element('dd'));
    details.lastElementChild.append(time);
  }
  function renderTask(task) {
    const card = element('article', undefined, 'sync-overview-card');
    const intro = element('div', undefined, 'sync-overview-card-header');
    const title = element('h3', labels[task.source]);
    const link = element('a', 'Reports ↗');
    link.setAttribute('aria-label', `Open ${labels[task.source]} reports`);
    if (task.source === 'sync') {
      link.href = '/synchronize?tab=reports';
      if (/^[a-f0-9-]{36}$/.test(task.reportId ?? '')) link.hash = task.reportId;
    } else link.href = `/synchronize?tab=imports&source=${task.source}`;
    intro.append(title);
    if (!['ucrm', 'ucrm-catalog'].includes(task.source)) intro.append(link);
    card.append(intro);

    const run = task.lastRun;
    const counts = run?.counts ?? {};
    const hasIssues = counts.failed || counts.needs_review || counts.awaiting_confirmation || counts.not_attempted;
    const [label, tone] = !run ? task.reportAvailable ? ['No run recorded', 'neutral'] : ['Report unavailable', 'warning']
      : run.status === 'completed' ? hasIssues ? ['Completed with issues', 'warning'] : ['Completed', 'success']
      : resultLabels[run.status] ?? [run.status.replaceAll('_', ' '), 'neutral'];
    const badge = element('p', label, 'sync-overview-result');
    badge.dataset.tone = tone;
    card.append(badge);

    const numbers = Object.entries(counters).flatMap(([key, text]) => counts[key] > 0 ? [`${counts[key]} ${text}`] : []);
    if (task.held > 0) numbers.push(`${task.held} already handled`);
    if (task.invalid > 0) numbers.push(`${task.invalid} ineligible`);
    if (numbers.length) card.append(element('p', numbers.join(' · '), 'sync-overview-counts'));

    const times = element('dl', undefined, 'sync-overview-times');
    if (run) {
      const label = !run.finished ? 'Started' : task.source === 'ucrm' && task.lastFinished === run.finished
        ? 'Last Sync' : ['sync', 'ucrm', 'ucrm-catalog'].includes(task.source) ? 'Last scheduled run' : 'Last import';
      timeRow(times, label, run.finished || run.started);
    }
    if (task.lastFinished && task.lastFinished !== run?.finished) timeRow(times, 'Last Sync', task.lastFinished);
    if (task.timer?.active && task.timer.next) timeRow(times, 'Next run', task.timer.next);
    if (times.children.length) card.append(times);
    if (task.source === 'ucrm' && run?.error) card.append(element('p', run.error, 'sync-overview-status'));
    if (task.source === 'ucrm-catalog') for (const module of task.modules ?? []) {
      const name = module.name === 'parts' ? 'Accessories' : 'Software';
      const details = elCatalogDetails(module, name);
      card.append(details);
    }

    const schedule = !task.timer ? 'Schedule status unavailable'
      : task.timer.active ? task.triggerAvailable === false ? 'Auto-sync trigger unavailable'
        : !task.timer.next ? 'No next run scheduled' : ''
      : task.timer.enabled ? 'Timer inactive' : 'Schedule off';
    if (schedule) card.append(element('p', schedule, 'sync-overview-schedule'));
    return card;
  }

  function elCatalogDetails(module, name) {
    const block = element('div', undefined, 'sync-overview-counts');
    const state = module.status === 'completed' ? 'Completed' : resultLabels[module.status]?.[0];
    const changed = Object.entries(module.counts ?? {}).flatMap(([key, n]) => key !== 'unchanged' && n > 0 ? [`${n} ${counters[key] ?? key}`] : []);
    block.append(element('p', [name, `${module.count} records`, state, ...changed].filter(Boolean).join(' · ')));
    const times = element('dl', undefined, 'sync-overview-times');
    if (module.lastSuccess) timeRow(times, 'Last Sync', module.lastSuccess);
    else if (module.snapshotAt) timeRow(times, 'Snapshot', module.snapshotAt);
    if (times.children.length) block.append(times);
    if (module.error) block.append(element('p', module.error));
    return block;
  }

  async function refresh() {
    if (loading || document.hidden) return;
    loading = true;
    refreshButton.disabled = true;
    try {
      const response = await fetch('/api/sync/overview', { cache: 'no-store', signal: AbortSignal.timeout(50000) });
      if (!response.ok) throw new Error('Scheduled tasks could not be loaded.');
      const { tasks } = await response.json();
      const snapshot = JSON.stringify(tasks);
      if (snapshot !== rendered) {
        list.replaceChildren(...tasks.map(renderTask));
        rendered = snapshot;
      }
      note.hidden = true;
    } catch {
      note.textContent = rendered ? 'Refresh failed. Showing the previous results.' : 'Scheduled tasks could not be loaded.';
      note.hidden = false;
    } finally {
      refreshButton.disabled = false;
      loading = false;
    }
  }
  function closePanel() {
    setSyncOverview(false);
    toggle.focus();
  }
  toggle.addEventListener('click', () => {
    if (toggle.getAttribute('aria-expanded') === 'true') return closePanel();
    setSyncOverview(true);
    close.focus();
    void refresh();
  });
  close.addEventListener('click', closePanel);
  refreshButton.addEventListener('click', refresh);
  wide.addEventListener('change', () => {
    setSyncOverview(false);
    if (wide.matches) void refresh();
  });
  const refreshWhenVisible = () => {
    if (wide.matches || toggle.getAttribute('aria-expanded') === 'true') void refresh();
  };
  document.addEventListener('visibilitychange', refreshWhenVisible);
  setInterval(refreshWhenVisible, 60000);
  refreshWhenVisible();
})();
