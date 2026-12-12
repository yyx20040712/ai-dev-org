const sourceNames = { host: 'ZCode 宿主', catalog: '指定目录', snapshot: '本地快照', injected: '本地目录' };
const profileNames = { synced: '已同步', missing: '待生成', changed: '待更新', unowned: '同名冲突', conflict: '档位冲突' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const usedBy = (state, id) => state.roles.filter((role) => role.routes.some((route) => route.slot === id));
const levelText = (levels) => levels == null ? '档位未核实' : levels.join(' · ') || '无档位';
const routeCount = (state) => state.roles.reduce((n, role) => n + role.routes.length, 0);

export function profileLabel(route) {
  return route.levelStatus === 'conflict' ? '档位冲突' : profileNames[route.profileStatus] || '未核实';
}

function roleStatus(role) {
  if (!role.routes.length) return '停用';
  if (role.routes[0].profileStatus === 'unavailable') return '未核实';
  const issue = role.routes.find((route) => route.levelStatus === 'conflict' || route.profileStatus === 'unowned');
  if (issue) return profileLabel(issue);
  if (role.routes.some((route) => route.profileStatus !== 'synced')) return '待同步';
  return role.routes.some((route) => route.levels === null) ? '档位未核实' : '已同步';
}

function overview(state) {
  const roles = state.roles.filter((role) => role.routes.length);
  const synced = state.capability.status === 'ready' ? state.preview.unchanged : '—';
  return `<div class="dt-board-heading"><h2>六岗总览</h2><span>用户配置</span></div>
    <div class="dt-board-metrics">
      <div><strong>${roles.length}<small> / 6</small></strong>启用岗位</div>
      <div><strong>${state.slots.length}</strong>模型</div>
      <div><strong>${synced}<small> / ${routeCount(state)}</small></strong>已同步档案</div>
    </div>
    <div class="dt-board-line dt-board-labels"><span>岗位</span><span>首选模型</span><span>档位</span><span>备选</span><span>档案</span></div>
    ${state.roles.map((role) => {
      const first = role.routes[0];
      const status = roleStatus(role);
      const level = first?.levelStatus === 'conflict' ? first.requestedLevel : first?.level;
      return `<button type="button" class="dt-board-line" data-board-role="${esc(role.role)}" data-bench="role">
        <strong>${esc(role.title)}</strong>
        <span>${esc(first?.label || first?.slot || '—')}${first ? `<code>${esc(first.model)}</code>` : ''}</span>
        <span>${esc(level || '—')}</span><span>${Math.max(0, role.routes.length - 1)}</span>
        <span class="dt-indicator" data-tone="${status.includes('冲突') ? 'error' : status === '已同步' ? 'ok' : 'muted'}">${status}</span>
      </button>`;
    }).join('')}`;
}

export function modelsView(state) {
  return `<section class="dt-slots-view" data-role-module="slots" aria-labelledby="dt-slots-heading">
    <div class="dt-model-head"><div class="dt-model-ident"><h2 id="dt-slots-heading">模型配置</h2>
      <span class="dt-route-total">${state.slots.length} 个模型 · ${routeCount(state)} 条路由</span></div>
      <button type="button" data-bench="new" data-write class="dt-primary">添加模型</button></div>
    <div class="dt-slot-list">${state.slots.map((slot) => {
      const users = usedBy(state, slot.id);
      return `<article class="dt-slot" data-model-card="${esc(slot.id)}">
        <div class="dt-slot-top"><strong>${esc(slot.label || slot.id)}</strong><code class="dt-slot-id">${esc(slot.id)}</code></div>
        <code class="dt-slot-model">${esc(slot.model)}</code>
        <p class="dt-slot-capability">${slot.multimodal ? '多模态' : '文本'} · ${esc(levelText(slot.levels))}</p>
        <div class="dt-model-actions"><span>${users.map((r) => esc(r.title)).join('、') || '未分配'}</span>
          <button type="button" data-bench="edit" data-id="${esc(slot.id)}" data-write>编辑</button>
          <button type="button" data-bench="remove" data-id="${esc(slot.id)}" data-write>移除</button></div></article>`;
    }).join('') || '<div class="dt-empty">暂无模型</div>'}</div></section>`;
}

function modelFields(state, slot) {
  const roles = slot ? usedBy(state, slot.id) : [];
  return `<form data-model-form>
    <label>模型 ID<input required type="text" name="model" list="dt-catalog" autocomplete="off" placeholder="provider/model" value="${esc(slot?.model)}"></label>
    <datalist id="dt-catalog">${state.catalog.map(({ model }) => `<option value="${esc(model)}"></option>`).join('')}</datalist>
    <output data-model-levels>${esc(levelText(slot?.levels))}</output>
    <div class="dt-field-pair"><label>模型别名<input name="id" required maxlength="128" pattern="[a-z0-9][a-z0-9\\-]*" value="${esc(slot?.id)}" ${slot ? 'readonly' : ''}></label>
      <label>显示名<input name="label" value="${esc(slot?.label)}"></label></div>
    <label class="dt-check"><input type="checkbox" name="multimodal" ${slot?.multimodal ? 'checked' : ''}>已确认支持图片输入</label>
    <fieldset><legend>分配岗位</legend><div class="dt-assignments">${state.roles.map((role) => `<label class="dt-check"><input type="checkbox" name="roles" value="${esc(role.role)}" ${roles.includes(role) ? 'checked' : ''}>${esc(role.title)}</label>`).join('')}</div></fieldset>
    <div class="dt-modal-actions"><button type="button" data-bench="cancel">取消</button><button type="submit" class="dt-primary" data-write>保存模型</button></div>
  </form>`;
}

function wireModelForm(form, state, slot) {
  const fields = form.elements;
  const vision = form.querySelector('input[name="roles"][value="vision"]');
  let generated = '';
  function inputMode() {
    vision.disabled = !fields.multimodal.checked;
    if (vision.disabled) vision.checked = false;
  }
  function modelChanged() {
    const id = fields.model.value.trim();
    const entry = state.catalog.find((item) => item.model === id);
    form.querySelector('output').textContent = levelText(entry?.levels);
    fields.multimodal.checked = false;
    inputMode();
    if (slot || (fields.id.value && fields.id.value !== generated)) return;
    const base = id.split('/').pop().toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 120).replace(/^-|-$/g, '') || 'model';
    generated = base;
    for (let n = 2; state.slots.some((item) => item.id === generated); n += 1) generated = `${base}-${n}`;
    fields.id.value = id ? generated : '';
  }
  fields.multimodal.addEventListener('change', inputMode);
  fields.model.addEventListener('input', modelChanged);
  inputMode();
}

function presetsView(state) {
  return `<form data-preset-form><label>组合名称<input name="name" required maxlength="64" autocomplete="off"></label>
    <button type="submit" data-write>保存当前顺序</button></form>
    <div class="dt-preset-list">${Object.entries(state.presets).map(([name, roles]) => {
      // Applying a preset only moves its saved bindings to the front.
      const active = state.roles.every(({ role, routes }) =>
        (roles[role] ?? []).every((id, index) => routes[index]?.slot === id));
      return `<div class="dt-preset-row"><strong>${esc(name)}</strong>
        <button type="button" data-write data-bench="use-preset" data-name="${esc(name)}" ${active ? 'disabled' : ''}>${active ? '使用中' : '应用'}</button>
        <button type="button" data-write data-bench="remove-preset" data-name="${esc(name)}">移除</button></div>`;
    }).join('') || '<p>暂无组合</p>'}</div>`;
}

function previewView(state) {
  const { written, removed, unchanged, issues, manifestChanged } = state.preview;
  const bindings = new Map(state.roles.flatMap((role) => role.routes.map((route) => [
    `${route.agent}.md`, `${role.title} · ${route.model} · ${route.level || '无指定档位'}`,
  ])));
  const group = (title, values) => values.length ? `<h3>${title} · ${values.length}</h3><ul>${values.map((v) => {
    const binding = bindings.get(v);
    return `<li>${binding ? `<strong>${esc(binding)}</strong><br>` : ''}<code>${esc(v)}</code></li>`;
  }).join('')}</ul>` : '';
  return `<div class="dt-counts">写入 ${written.length}　移除 ${removed.length}　不变 ${unchanged}</div>
    ${issues.length ? `<div class="dt-problems">${group('阻断项', issues)}</div>` : ''}
    ${group('写入', written)}${group('移除', removed)}
    ${manifestChanged ? '<p>生成清单 · 待更新</p>' : ''}
    <div class="dt-modal-actions"><button type="button" data-bench="cancel">取消</button>
      <button type="button" data-action="confirm-sync" data-bench="confirm-sync" data-write class="dt-primary" ${issues.length ? 'disabled' : ''}>确认同步</button></div>`;
}

// This view owns only draft form values. The client owns the bound instance,
// revision and write permission, including when another tab has made changes.
export function createWorkbench({ root, client, select, render, reportFailure, announce }) {
  const q = (selector) => root.querySelector(selector);
  const dialog = q('[data-dialog]');
  const board = q('[data-board]');
  let draftRevision;
  const getState = () => client.getView().state;

  function open(kind, title, body) {
    draftRevision = getState().revision;
    dialog.dataset.dialog = kind;
    dialog.innerHTML = `<div class="dt-dialog-header"><h2 id="dt-dialog-title">${esc(title)}</h2><button type="button" data-bench="cancel" aria-label="关闭对话框">×</button></div>
      <div class="dt-dialog-body">${body}</div><p role="alert" data-dialog-error hidden></p>`;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('input:not([readonly])')?.focus();
  }

  function failure(message) {
    const error = q('[data-dialog-error]');
    error.textContent = message;
    error.hidden = false;
  }

  async function submit(operation, text) {
    if (!dialog.open || client.getView().busy) return;
    if (draftRevision !== getState().revision) {
      dialog.close();
      announce('配置已变更，操作未提交。', true);
      return;
    }
    const result = await operation();
    if (result.kind === 'failed') {
      if (result.status === 400 && getState()?.revision === draftRevision && !result.lost) {
        failure(result.reason);
        return;
      }
      dialog.close();
      reportFailure(result);
      return;
    }
    if (result.kind !== 'saved' && result.kind !== 'synced') return;
    dialog.close();
    render();
    announce(typeof text === 'function' ? text(result) : text);
  }

  function showModel(slot) {
    const state = getState();
    open('model', slot ? `编辑模型 · ${slot.id}` : '添加模型', modelFields(state, slot));
    const form = q('[data-model-form]');
    wireModelForm(form, state, slot);
    form.onsubmit = (event) => {
      event.preventDefault();
      const fields = new FormData(form);
      const payload = {
        action: slot ? 'update' : 'add', id: fields.get('id').trim(), model: fields.get('model').trim(),
        label: fields.get('label').trim(), multimodal: fields.has('multimodal'), roles: fields.getAll('roles'),
      };
      void submit(() => client.editModel(payload), `模型 ${payload.id} 已保存 · ${payload.roles.length} 个岗位`);
    };
  }

  function showPresets() {
    open('presets', '路由组合', presetsView(getState()));
    q('[data-preset-form]').onsubmit = (event) => {
      event.preventDefault();
      const name = new FormData(event.currentTarget).get('name').trim();
      if (!name) return failure('组合名称为空');
      if (Object.hasOwn(getState().presets, name)) return failure('组合已存在');
      void submit(() => client.editPreset({ action: 'save', name }), `组合「${name}」已保存`);
    };
  }

  function paint() {
    const state = getState();
    const { capability, migration, preview } = state;
    const available = capability.status === 'ready';
    q('[data-model-count]').textContent = `${state.slots.length} 个模型`;
    q('[data-route-count]').textContent = `${routeCount(state)} 条路由`;
    q('[data-source]').textContent = available ? sourceNames[capability.source] || '本地目录' : '来源不可用';
    q('[data-diagnostic]').textContent = capability.message || '';
    q('[data-sync-status]').textContent = migration ? '待迁移' : !available ? '只读' : !state.hasUser ? '未配置' : preview.issues.length ? `${preview.issues.length} 项冲突`
      : preview.written.length || preview.removed.length ? `待写入 ${preview.written.length} · 移除 ${preview.removed.length}`
      : preview.manifestChanged ? '清单待更新' : '档案已同步';
    q('[data-session-status]').textContent = available && !migration && routeCount(state) ? '会话加载未核实' : '';
    q('[data-bench="migrate"]').hidden = !migration;
    q('[data-action="sync"]').hidden = Boolean(migration);
    board.innerHTML = overview(state);
    selectBoardRole();
  }

  function selectBoardRole() {
    for (const button of board.querySelectorAll('[data-board-role]')) {
      button.setAttribute('aria-pressed', String(button.dataset.boardRole === root.dataset.activeStop));
    }
  }

  function handle(button) {
    const state = getState();
    if (!state || button.disabled || client.getView().busy) return;
    const { bench, id, name } = button.dataset;
    const slot = state.slots.find((s) => s.id === id);
    switch (bench) {
      case 'stage': case 'overview': {
        const stage = bench === 'stage';
        q('.dt-scene-panel').hidden = !stage;
        board.hidden = stage;
        q('[data-bench="stage"]').setAttribute('aria-pressed', String(stage));
        q('[data-bench="overview"]').setAttribute('aria-pressed', String(!stage));
        break;
      }
      case 'role': select(button.dataset.boardRole); break;
      case 'models': select('slots'); break;
      case 'new': showModel(); break;
      case 'edit': if (slot) showModel(slot); break;
      case 'remove': {
        if (!slot) break;
        const users = usedBy(state, id);
        open('remove', `移除模型 · ${id}`, `<code>${esc(slot.model)}</code><h3>同时移除 ${users.length} 条路由</h3>
          <p>${users.map((role) => esc(role.title)).join('、')}</p><div class="dt-modal-actions"><button type="button" data-bench="cancel">取消</button>
          <button type="button" data-bench="confirm-remove" data-id="${esc(id)}" data-write>确认移除</button></div>`);
        break;
      }
      case 'confirm-remove': void submit(() => client.editModel({ action: 'remove', id }), `模型 ${id} 已移除`); break;
      case 'presets': showPresets(); break;
      case 'use-preset': void submit(() => client.editPreset({ action: 'apply', name }), `组合「${name}」已应用`); break;
      case 'remove-preset': void submit(() => client.editPreset({ action: 'remove', name }), `组合「${name}」已移除`); break;
      case 'sync': open('sync', '同步预览', previewView(state)); break;
      case 'confirm-sync': void submit(() => client.sync(), ({ result }) => `已生成 ${result.generated} 份代理；写入 ${result.written.length}，移除 ${result.removed.length}。`); break;
      case 'migrate': open('migrate', '配置升级 · v1 → v2', `<p>${state.slots.length} 个模型 · ${routeCount(state)} 条路由</p>
        <p>备份位置</p><code>${esc(state.configPath)}.bak</code>${state.migration.warnings.map((w) => `<p>${esc(w)}</p>`).join('')}
        <div class="dt-modal-actions"><button type="button" data-bench="cancel">取消</button><button type="button" class="dt-primary" data-bench="confirm-migrate">备份并迁移</button></div>`); break;
      case 'confirm-migrate': void submit(() => client.migrate(), '已备份原配置 · v2 迁移完成'); break;
      case 'cancel': dialog.close(); break;
    }
  }

  dialog.addEventListener('cancel', (event) => { if (client.getView().busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open) dialog.replaceChildren(); });
  return { paint, selectBoardRole, handle };
}
