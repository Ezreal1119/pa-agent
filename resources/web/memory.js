(() => {
  const $ = id => document.getElementById(id);
  let csrfToken = '';
  let stateData = null;
  let pollTimer = null;

  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '—';
    return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
  }

  function showNote(msg, isError = false) {
    const err = $('mem-error');
    const toast = $('mem-toast');
    if (isError) {
      err.textContent = msg;
      err.hidden = false;
    } else {
      err.hidden = true;
      toast.textContent = msg;
      if (msg) setTimeout(() => { if (toast.textContent === msg) toast.textContent = ''; }, 5000);
    }
  }

  async function ensureToken() {
    if (csrfToken) return csrfToken;
    const res = await fetch('/api/auth/status');
    const data = await res.json();
    if (!data.authenticated) {
      location.href = '/login';
      throw new Error('Authentication required');
    }
    csrfToken = data.token;
    return csrfToken;
  }

  async function api(path, method = 'GET', body) {
    await ensureToken();
    const headers = { 'X-Local-Token': csrfToken };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      location.href = '/login';
      throw new Error('Please sign in.');
    }
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
    return payload;
  }

  function switchTab(tabName) {
    for (const btn of document.querySelectorAll('.mem-tabs [role="tab"]')) {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const name of ['active', 'evolution', 'archive', 'policy']) {
      $(`tab-${name}`).hidden = name !== tabName;
    }
    if (tabName === 'evolution') void loadLedger();
  }

  for (const btn of document.querySelectorAll('.mem-tabs [role="tab"]')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  }

  function renderBanner(overview) {
    const banner = $('mem-banner');
    const title = $('mem-banner-title');
    const desc = $('mem-banner-desc');
    const actionBtn = $('mem-banner-action');

    const pausedRun = (overview.recentRuns || []).find(r => r.status === 'circuit_breaker_paused' || r.status === 'ready_to_confirm');
    if (pausedRun) {
      banner.hidden = false;
      banner.classList.toggle('warning', pausedRun.status === 'circuit_breaker_paused');
      title.textContent = pausedRun.status === 'circuit_breaker_paused'
        ? '⚠ Nightly Circuit Breaker Paused — Waiting for Confirmation'
        : '✨ Optimization Preview Ready to Confirm';
      desc.textContent = pausedRun.summary;
      actionBtn.textContent = 'Review & Confirm Run →';
      actionBtn.onclick = () => {
        switchTab('evolution');
        void inspectRun(pausedRun.id);
      };
      return;
    }

    if (!overview.state.initialOptimizationConfirmed) {
      banner.hidden = false;
      banner.classList.remove('warning');
      title.textContent = 'Initial Deep Optimization Pending';
      desc.textContent = 'Currently serving imported legacy memories. Generate the initial optimization preview to strip generic textbook fluff, merge overlapping clusters, and move oversized tables to _shared/memory-archives/. Confirming activates the nightly 00:00 silent schedule.';
      actionBtn.textContent = 'Generate Initial Preview';
      actionBtn.onclick = () => {
        switchTab('evolution');
        void triggerOptimization('bootstrap');
      };
      return;
    }

    banner.hidden = true;
  }

  function renderMetrics(overview) {
    const { prompt, counts, policy, schedule, state } = overview;
    $('stat-prompt-bytes').textContent = `${fmtBytes(prompt.bytes)} (~${prompt.approxTokens.toLocaleString()} tok)`;
    $('stat-prompt-budget').textContent = `Budget ${fmtBytes(policy.promptBudgetBytes)} · rev ${state.revision.slice(0, 8)}`;
    $('stat-facts').textContent = `${counts.activeFacts + counts.activeErrata} (${counts.activeErrata} errata)`;
    $('stat-locked').textContent = `${counts.lockedCount} pinned · ${counts.promotedFacts || 0} promoted · ${counts.candidateCount} cand`;
    $('stat-indexes').textContent = `${counts.activeIndexes} (${counts.coldIndexes} cold)`;
    $('stat-hits').textContent = `${counts.totalHits} cumulative hits`;
    $('stat-archives').textContent = `${counts.archiveDocCount} docs (${fmtBytes(counts.archiveTotalBytes || 0)})`;
    $('stat-archive-cap').textContent = `Cap ${fmtBytes(policy.maxArchiveTotalBytes || 1073741824)}`;
    $('stat-schedule').textContent = !policy.nightlyEnabled
      ? 'Paused'
      : !state.initialOptimizationConfirmed
        ? `Pending 1st confirm (${policy.nightlyTime})`
        : `Daily ${policy.nightlyTime}`;
    $('stat-last-opt').textContent = state.lastOptimizedAt
      ? `Last: ${state.lastOptimizedAt.slice(0, 16).replace('T', ' ')}`
      : schedule.nextScheduledAt
        ? `Next: ${schedule.nextScheduledAt.slice(0, 16).replace('T', ' ')}`
        : 'Awaiting initial run';

    const badge = $('tab-badge-candidates');
    badge.textContent = String(counts.candidateCount);
    badge.hidden = counts.candidateCount === 0;
  }

  function buildEntryCard(entry, mode = 'active') {
    const card = document.createElement('article');
    card.className = `mem-card kind-${entry.kind}${entry.locked ? ' locked' : ''}`;

    const top = document.createElement('div');
    top.className = 'mem-card-top';

    const kindBadge = document.createElement('span');
    kindBadge.className = `mem-badge ${entry.kind}`;
    kindBadge.textContent = entry.kind === 'errata' ? 'ERRATA' : entry.kind === 'index' ? 'INDEX' : 'FACT';
    top.append(kindBadge);

    const trustBadge = document.createElement('span');
    trustBadge.className = `mem-badge trust-${entry.trust}`;
    trustBadge.textContent = entry.trust;
    top.append(trustBadge);

    const idCode = document.createElement('code');
    idCode.style.fontSize = '11px';
    idCode.textContent = entry.id;
    top.append(idCode);

    for (const s of entry.scope || []) {
      const tag = document.createElement('span');
      tag.className = 'mem-scope-tag';
      tag.textContent = s;
      top.append(tag);
    }

    const meta = document.createElement('span');
    meta.className = 'mem-card-meta';
    meta.textContent = `${entry.locked ? '📌 Locked · ' : ''}${entry.promotedFromIndex ? '⚡ Hot-Promoted · ' : ''}asOf ${entry.asOf || '—'} · ${entry.text.length}c · ${entry.meta?.hits ?? 0} hits`;
    top.append(meta);
    card.append(top);

    const body = document.createElement('div');
    body.className = 'mem-card-body';
    body.textContent = entry.text;
    card.append(body);

    if (mode === 'archived' && entry.archivedReason) {
      const reason = document.createElement('small');
      reason.style.display = 'block';
      reason.style.color = '#9a6349';
      reason.style.marginBottom = '8px';
      reason.textContent = `Archived (${(entry.archivedAt || '').slice(0, 16)}): ${entry.archivedReason}${entry.supersededBy ? ` → ${entry.supersededBy}` : ''}`;
      card.append(reason);
    }

    const foot = document.createElement('div');
    foot.className = 'mem-card-foot';

    const refsBox = document.createElement('div');
    refsBox.style.display = 'flex';
    refsBox.style.gap = '6px';
    refsBox.style.flexWrap = 'wrap';
    for (const ref of entry.refs || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mem-ref-link';
      btn.textContent = `@${ref.path}${ref.anchor ? `#${ref.anchor}` : ''}`;
      if (ref.type !== 'ones') {
        btn.onclick = () => void openDocPreview(ref.path);
      }
      refsBox.append(btn);
    }
    foot.append(refsBox);

    const actions = document.createElement('div');
    actions.className = 'mem-card-actions';

    if (mode === 'active') {
      const lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      lockBtn.className = 'mem-mini-btn';
      lockBtn.textContent = entry.locked ? 'Unlock' : '📌 Lock';
      lockBtn.onclick = async () => {
        try {
          await api(`/api/memory/entries/${encodeURIComponent(entry.id)}/lock`, 'POST', { locked: !entry.locked });
          await refreshOverview();
        } catch (e) { showNote(e.message, true); }
      };
      actions.append(lockBtn);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'mem-mini-btn';
      editBtn.textContent = 'Edit';
      editBtn.onclick = () => openEntryModal(entry);
      actions.append(editBtn);

      if (entry.kind !== 'index' && entry.text.length >= 400) {
        const overflowBtn = document.createElement('button');
        overflowBtn.type = 'button';
        overflowBtn.className = 'mem-mini-btn';
        overflowBtn.textContent = '↘ Archive Doc + Index';
        overflowBtn.onclick = async () => {
          if (!confirm(`Move this oversized entry (${entry.text.length} chars) into _shared/memory-archives/ and keep a compact navigation index?`)) return;
          try {
            await api(`/api/memory/entries/${encodeURIComponent(entry.id)}/overflow`, 'POST', {});
            showNote('Archived to _shared/memory-archives/ and linked index.');
            await refreshOverview();
          } catch (e) { showNote(e.message, true); }
        };
        actions.append(overflowBtn);
      }

      const archBtn = document.createElement('button');
      archBtn.type = 'button';
      archBtn.className = 'mem-mini-btn danger';
      archBtn.textContent = 'Archive';
      archBtn.onclick = async () => {
        if (!confirm(`Move entry ${entry.id} to the tombstone archive? You can restore it anytime.`)) return;
        try {
          await api(`/api/memory/entries/${encodeURIComponent(entry.id)}/archive`, 'POST', { reason: 'Archived via Memory Observatory' });
          await refreshOverview();
        } catch (e) { showNote(e.message, true); }
      };
      actions.append(archBtn);
    } else {
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'mem-mini-btn';
      restoreBtn.textContent = mode === 'candidate' ? '✓ Approve & Activate' : '↺ Restore & Lock';
      restoreBtn.onclick = async () => {
        try {
          await api(`/api/memory/entries/${encodeURIComponent(entry.id)}/restore`, 'POST', { lockOnRestore: mode !== 'candidate' });
          showNote(`${entry.id} restored to active memory.`);
          await refreshOverview();
        } catch (e) { showNote(e.message, true); }
      };
      actions.append(restoreBtn);

      if (mode === 'candidate') {
        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.className = 'mem-mini-btn danger';
        rejectBtn.textContent = 'Reject';
        rejectBtn.onclick = async () => {
          try {
            await api(`/api/memory/entries/${encodeURIComponent(entry.id)}/archive`, 'POST', { reason: 'Rejected WeCom candidate' });
            await refreshOverview();
          } catch (e) { showNote(e.message, true); }
        };
        actions.append(rejectBtn);
      }
    }

    foot.append(actions);
    card.append(foot);
    return card;
  }

  function renderLists() {
    if (!stateData) return;
    const q = $('filter-search').value.trim().toLowerCase();
    const kind = $('filter-kind').value;
    const sort = $('filter-sort').value;

    let active = stateData.entries.filter(e => e.status === 'active');
    if (kind === 'locked') active = active.filter(e => e.locked);
    else if (kind !== 'all') active = active.filter(e => e.kind === kind);

    if (q) {
      active = active.filter(e =>
        e.id.toLowerCase().includes(q) ||
        e.text.toLowerCase().includes(q) ||
        (e.scope || []).some(s => s.toLowerCase().includes(q)) ||
        (e.refs || []).some(r => r.path.toLowerCase().includes(q))
      );
    }

    if (sort === 'hits') active.sort((a, b) => (b.meta?.hits ?? 0) - (a.meta?.hits ?? 0));
    else if (sort === 'size') active.sort((a, b) => b.text.length - a.text.length);
    else if (sort === 'recent') active.sort((a, b) => (b.meta?.updatedAt || '').localeCompare(a.meta?.updatedAt || ''));

    const activeContainer = $('active-list');
    activeContainer.replaceChildren(...(active.length ? active.map(e => buildEntryCard(e, 'active')) : [emptyMsg('No matching active memory entries.')]));

    const candidates = stateData.entries.filter(e => e.status === 'candidate');
    $('candidates-list').replaceChildren(...(candidates.length ? candidates.map(e => buildEntryCard(e, 'candidate')) : [emptyMsg('No pending WeCom candidates.')]));

    const archived = stateData.entries
      .filter(e => e.status === 'archived')
      .sort((a, b) => (b.archivedAt || '').localeCompare(a.archivedAt || ''));
    $('archived-list').replaceChildren(...(archived.length ? archived.map(e => buildEntryCard(e, 'archived')) : [emptyMsg('Tombstone archive is empty.')]));
  }

  function emptyMsg(text) {
    const p = document.createElement('p');
    p.style.color = '#8a9985';
    p.style.fontSize = '12px';
    p.textContent = text;
    return p;
  }

  function renderPolicyForm(policy) {
    $('pol-nightly-enabled').checked = Boolean(policy.nightlyEnabled);
    $('pol-nightly-time').value = policy.nightlyTime || '00:00';
    $('pol-prompt-budget').value = String(policy.promptBudgetBytes);
    $('pol-index-budget').value = String(policy.indexBudgetBytes);
    $('pol-cold-days').value = String(policy.coldIndexDays);
    $('pol-hot-promote').value = String(policy.hotIndexPromoteHits ?? 5);
    $('pol-cold-fact-days').value = String(policy.coldFactDemoteDays ?? 45);
    $('pol-archive-cap-mb').value = String(Math.round((policy.maxArchiveTotalBytes || 1073741824) / (1024 * 1024)));
    $('pol-breaker-ratio').value = String(policy.circuitBreakerRatio);
    $('pol-day-reconcile').checked = Boolean(policy.daytimeReconcileEnabled);
    $('pol-day-index').checked = Boolean(policy.daytimeIndexEnabled);
    $('pol-day-archive').checked = Boolean(policy.daytimeArchiveEnabled);
    $('pol-archive-quota').value = String(policy.dailyArchiveQuota);
    $('pol-wecom-mode').value = policy.wecomWriteMode || 'candidate';
    $('pol-trusted-users').value = (policy.trustedWecomUsers || []).join(', ');
    $('pol-custom-prompt').value = policy.customOptimizerPrompt || '';
  }

  function renderRunsAndSnapshots(overview) {
    const runsBox = $('opt-runs-list');
    const runs = overview.recentRuns || [];
    runsBox.replaceChildren(...(runs.length ? runs.map(r => {
      const row = document.createElement('div');
      row.className = 'mem-row-item';
      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = `[${r.mode}] ${r.status} · ${r.startedAt.slice(0, 19).replace('T', ' ')}`;
      const sub = document.createElement('small');
      sub.textContent = r.summary;
      info.append(title, sub);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mem-mini-btn';
      btn.textContent = ['ready_to_confirm', 'circuit_breaker_paused'].includes(r.status) ? 'Review & Confirm' : 'Inspect Diff';
      btn.onclick = () => void inspectRun(r.id);
      row.append(info, btn);
      return row;
    }) : [emptyMsg('No optimization runs yet.')]));

    const snapBox = $('snapshots-list');
    const snaps = overview.snapshots || [];
    snapBox.replaceChildren(...(snaps.length ? snaps.map(s => {
      const row = document.createElement('div');
      row.className = 'mem-row-item';
      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = `${s.createdAt.slice(0, 19).replace('T', ' ')} · ${s.entryCount} active`;
      const sub = document.createElement('small');
      sub.textContent = s.id;
      info.append(title, sub);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mem-mini-btn danger';
      btn.textContent = 'Rollback';
      btn.onclick = async () => {
        if (!confirm(`Roll back the entire memory store to snapshot ${s.id}? Current state will also be backed up.`)) return;
        try {
          await api(`/api/memory/snapshots/${encodeURIComponent(s.id)}/rollback`, 'POST', {});
          showNote(`Rolled back to snapshot ${s.id}.`);
          await refreshOverview();
          await loadLedger();
        } catch (e) { showNote(e.message, true); }
      };
      row.append(info, btn);
      return row;
    }) : [emptyMsg('No snapshots recorded yet.')]));
  }

  async function loadLedger() {
    try {
      const { ledger } = await api('/api/memory/ledger?limit=80');
      const box = $('ledger-list');
      box.replaceChildren(...(ledger.length ? ledger.map(item => {
        const row = document.createElement('div');
        row.className = 'mem-row-item';
        const info = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = `[${item.action}] ${item.summary}`;
        const sub = document.createElement('small');
        sub.textContent = `${item.timestamp.slice(0, 19).replace('T', ' ')} · by ${item.actor}${item.evidence ? ` · ref: ${item.evidence}` : ''}`;
        info.append(title, sub);
        row.append(info);
        if ((item.beforeEntries?.length || item.afterEntries?.length) && item.action !== 'undo') {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'mem-mini-btn';
          btn.textContent = 'Undo';
          btn.onclick = async () => {
            if (!confirm(`Undo mutation "${item.summary}"?`)) return;
            try {
              await api(`/api/memory/ledger/${encodeURIComponent(item.id)}/undo`, 'POST', {});
              showNote('Mutation undone.');
              await refreshOverview();
              await loadLedger();
            } catch (e) { showNote(e.message, true); }
          };
          row.append(btn);
        }
        return row;
      }) : [emptyMsg('No mutations recorded yet.')]));
    } catch (e) {
      showNote(e.message, true);
    }
  }

  async function inspectRun(runId) {
    try {
      const { run } = await api(`/api/memory/optimize/runs/${encodeURIComponent(runId)}`);
      const report = $('opt-active-report');
      report.hidden = false;
      report.replaceChildren();

      const head = document.createElement('div');
      head.style.display = 'flex';
      head.style.justifyContent = 'space-between';
      head.style.alignItems = 'center';
      head.style.gap = '12px';
      head.style.flexWrap = 'wrap';

      const title = document.createElement('strong');
      title.textContent = `Run ${run.id} (${run.mode} · ${run.status})`;
      head.append(title);

      if (['ready_to_confirm', 'circuit_breaker_paused'].includes(run.status)) {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'primary-button';
        confirmBtn.textContent = '✓ Confirm & Apply Optimization';
        confirmBtn.onclick = async () => {
          confirmBtn.disabled = true;
          try {
            await api(`/api/memory/optimize/runs/${encodeURIComponent(run.id)}/confirm`, 'POST', {});
            showNote('Optimization confirmed and applied! Nightly 00:00 silent schedule is now active.');
            await refreshOverview();
            await inspectRun(run.id);
          } catch (e) {
            confirmBtn.disabled = false;
            showNote(e.message, true);
          }
        };
        head.append(confirmBtn);
      }
      report.append(head);

      const summary = document.createElement('p');
      summary.style.fontSize = '12px';
      summary.style.margin = '8px 0';
      const m = run.metrics;
      summary.textContent = `${run.summary} | Generic/Superseded removed: ${m.deletedGenericCount}, Merged clusters: ${m.mergedClusterCount}, Archived to docs: ${m.overflowArchivedCount}, Reconciled docs: ${m.reconciledDocCount}, Hot promoted: ${m.promotedHotCount || 0}, Cold demoted: ${m.demotedColdCount || 0}, Mined indexes: ${m.addedIndexCount}, Evicted cold indexes: ${m.evictedIndexCount}, Verifier blocked: ${m.verifierBlockedCount} | LLM calls: ${m.modelRequests} (${(m.inputTokens + m.outputTokens).toLocaleString()} tok)`;
      report.append(summary);

      const allChanges = run.changes || [];
      const groups = [
        { id: 'structural', label: 'Key Structural Changes', match: c => c.kind !== 'compress_entry' },
        { id: 'deleted', label: 'Deleted / Superseded', match: c => c.kind === 'delete_generic' || c.kind === 'retire_superseded' },
        { id: 'merged', label: 'Merged Clusters', match: c => c.kind === 'merge_compress' && !c.verifierRejected },
        { id: 'archived', label: 'Archived to Docs', match: c => c.kind === 'overflow_archive' || c.kind === 'demote_cold_fact' },
        { id: 'indexes', label: 'Indexes & Promotions', match: c => ['add_trajectory_index', 'promote_hot_index', 'evict_cold_index', 'reconcile_doc'].includes(c.kind) },
        { id: 'compressed', label: '1-to-1 Compressed', match: c => c.kind === 'compress_entry' },
        { id: 'all', label: 'All Items', match: () => true },
      ];

      let activeFilter = 'structural';
      const filterBar = document.createElement('div');
      filterBar.className = 'mem-change-filter-bar';
      const listWrap = document.createElement('div');
      listWrap.className = 'mem-change-scroll';

      const renderFilteredChanges = () => {
        filterBar.replaceChildren(...groups.map(g => {
          const count = allChanges.filter(g.match).length;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `mem-filter-pill${activeFilter === g.id ? ' active' : ''}`;
          btn.textContent = `${g.label} (${count})`;
          btn.onclick = () => {
            activeFilter = g.id;
            renderFilteredChanges();
          };
          return btn;
        }));

        const chosen = groups.find(g => g.id === activeFilter) || groups[0];
        const visible = allChanges.filter(chosen.match);
        listWrap.replaceChildren(...(visible.length ? visible.map(ch => {
          const card = document.createElement('div');
          card.className = `mem-change-row${ch.verifierRejected ? ' rejected' : ''}`;
          const label = document.createElement('strong');
          label.textContent = ch.verifierRejected
            ? `[VERIFIER BLOCKED · ${ch.kind}] ${ch.verifierRejected}`
            : `[${ch.kind}] (${ch.beforeIds.join(', ') || 'trajectory'})`;
          card.append(label);
          if (ch.beforePreview) {
            const bef = document.createElement('div');
            bef.className = 'mem-change-before';
            bef.textContent = `Before: ${ch.beforePreview}`;
            card.append(bef);
          }
          const reason = document.createElement('div');
          reason.style.color = '#60725c';
          reason.textContent = `Reason: ${ch.reason}`;
          card.append(reason);
          for (const after of ch.afterEntries || []) {
            const out = document.createElement('div');
            out.style.marginTop = '4px';
            out.textContent = `→ [${after.id} | ${(after.scope || []).join(',')}] ${after.text}`;
            card.append(out);
          }
          return card;
        }) : [emptyMsg('No items in this category.')]));
      };

      renderFilteredChanges();
      report.append(filterBar, listWrap);

      $('opt-cancel-btn').hidden = run.status !== 'running';
      if (run.status === 'running') {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(() => void inspectRun(runId), 2000);
      } else {
        await refreshOverview();
      }
    } catch (e) {
      showNote(e.message, true);
    }
  }

  async function triggerOptimization(mode) {
    try {
      $('opt-run-preview-btn').disabled = true;
      const { run } = await api('/api/memory/optimize/runs', 'POST', mode ? { mode } : {});
      showNote(`Started optimization run ${run.id} (${run.mode})…`);
      await inspectRun(run.id);
    } catch (e) {
      showNote(e.message, true);
    } finally {
      $('opt-run-preview-btn').disabled = false;
    }
  }

  async function openDocPreview(relPath) {
    try {
      const data = await api(`/api/memory/doc-preview?path=${encodeURIComponent(relPath)}`);
      $('preview-eyebrow').textContent = `BOUND KNOWLEDGE SOURCE · ${fmtBytes(data.bytes)}`;
      $('preview-title').textContent = data.path;
      $('preview-content').textContent = data.text;
      $('preview-dialog').showModal();
    } catch (e) {
      showNote(e.message, true);
    }
  }

  function openEntryModal(entry = null) {
    $('entry-id').value = entry ? entry.id : '';
    $('entry-dialog-title').textContent = entry ? `Edit ${entry.id}` : 'New Memory / Index Entry';
    $('entry-kind').value = entry ? entry.kind : 'fact';
    $('entry-domain').value = entry ? entry.domain : 'product';
    $('entry-scope').value = entry ? (entry.scope || []).join(', ') : '';
    $('entry-asof').value = entry?.asOf?.slice(0, 10) || new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    $('entry-path').value = entry?.refs?.[0]?.path || '';
    $('entry-text').value = entry ? entry.text : '';
    $('entry-locked').checked = Boolean(entry?.locked);
    $('entry-dialog').showModal();
  }

  $('mem-add-btn').onclick = () => openEntryModal(null);
  $('entry-dialog-close').onclick = () => $('entry-dialog').close();
  $('entry-cancel').onclick = () => $('entry-dialog').close();
  $('preview-close').onclick = () => $('preview-dialog').close();

  $('mem-preview-prompt-btn').onclick = () => {
    if (!stateData) return;
    $('preview-eyebrow').textContent = `COMPILED AI SYSTEM CONTEXT · ${fmtBytes(stateData.prompt.bytes)}`;
    $('preview-title').textContent = 'Live Injected Enterprise Memory View';
    $('preview-content').textContent = stateData.prompt.previewText;
    $('preview-dialog').showModal();
  };

  $('mem-export-btn').onclick = () => {
    location.href = '/api/memory/export-markdown';
  };

  $('entry-form').onsubmit = async ev => {
    ev.preventDefault();
    const id = $('entry-id').value.trim();
    const payload = {
      kind: $('entry-kind').value,
      domain: $('entry-domain').value,
      scope: $('entry-scope').value.split(',').map(s => s.trim()).filter(Boolean),
      asOf: $('entry-asof').value,
      targetPath: $('entry-path').value.trim(),
      text: $('entry-text').value.trim(),
      locked: $('entry-locked').checked,
    };
    try {
      if (id) await api(`/api/memory/entries/${encodeURIComponent(id)}`, 'PUT', payload);
      else await api('/api/memory/entries', 'POST', payload);
      $('entry-dialog').close();
      showNote(id ? `Updated ${id}.` : 'Created memory entry.');
      await refreshOverview();
    } catch (e) {
      showNote(e.message, true);
    }
  };

  $('policy-form').onsubmit = async ev => {
    ev.preventDefault();
    const payload = {
      nightlyEnabled: $('pol-nightly-enabled').checked,
      nightlyTime: $('pol-nightly-time').value,
      timeZone: 'Asia/Shanghai',
      promptBudgetBytes: Number($('pol-prompt-budget').value),
      indexBudgetBytes: Number($('pol-index-budget').value),
      coldIndexDays: Number($('pol-cold-days').value),
      hotIndexPromoteHits: Number($('pol-hot-promote').value),
      coldFactDemoteDays: Number($('pol-cold-fact-days').value),
      maxArchiveTotalBytes: Math.round(Number($('pol-archive-cap-mb').value) * 1024 * 1024),
      circuitBreakerRatio: Number($('pol-breaker-ratio').value),
      daytimeReconcileEnabled: $('pol-day-reconcile').checked,
      daytimeIndexEnabled: $('pol-day-index').checked,
      daytimeArchiveEnabled: $('pol-day-archive').checked,
      dailyArchiveQuota: Number($('pol-archive-quota').value),
      wecomWriteMode: $('pol-wecom-mode').value,
      trustedWecomUsers: $('pol-trusted-users').value.split(',').map(s => s.trim()).filter(Boolean),
      customOptimizerPrompt: $('pol-custom-prompt').value,
    };
    try {
      await api('/api/memory/policy', 'PUT', payload);
      showNote('Memory policy & guardrails saved.');
      await refreshOverview();
    } catch (e) {
      showNote(e.message, true);
    }
  };

  $('opt-run-preview-btn').onclick = () => void triggerOptimization();
  $('opt-cancel-btn').onclick = async () => {
    await api('/api/memory/optimize/cancel', 'POST', {});
    showNote('Cancellation requested.');
  };
  $('refresh-ledger-btn').onclick = () => void loadLedger();

  for (const id of ['filter-search', 'filter-kind', 'filter-sort']) {
    $(id).addEventListener('input', renderLists);
    $(id).addEventListener('change', renderLists);
  }

  async function refreshOverview() {
    try {
      const overview = await api('/api/memory/overview');
      stateData = overview;
      renderBanner(overview);
      renderMetrics(overview);
      renderLists();
      renderPolicyForm(overview.policy);
      renderRunsAndSnapshots(overview);
      $('opt-run-preview-btn').textContent = overview.state.initialOptimizationConfirmed
        ? 'Run Dry-Run Preview'
        : 'Generate Initial Optimization Preview';
    } catch (e) {
      showNote(e.message, true);
    }
  }

  void refreshOverview();
})();
