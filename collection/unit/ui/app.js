const $ = (id) => document.getElementById(id);
const state = {
  token: '',
  session: null,
  page: 'overview',
  entities: [],
  sources: [],
  classifications: [],
  jobs: [],
  schedules: [],
  plan: [],
  overview: null,
  profiles: [],
  diagnostics: null,
  evaluation: null,
  graph: null,
  interviews: [],
  interview: null,
  selectedEntity: '',
  knowledge: null,
  questions: null,
  conversation: [],
  sourceSearch: '',
  factFilter: 'current',
  loading: false,
  entityLoading: false,
  generation: 0,
  entityGeneration: 0,
  interviewGeneration: 0,
  loaded: new Set(),
  updatedAt: null,
};

const pages = {
  overview: {
    label: '工作概览',
    icon: 'overview',
    title: '让资料成为可用的知识',
    description: '查看资料采集、知识确认与待补充事项，接着完成下一步。',
    index: '01 / OVERVIEW',
  },
  materials: {
    label: '资料库',
    icon: 'file',
    title: '资料与来源',
    description: '上传原始资料，核对所属企业或产品，并查看处理进度。',
    index: '02 / MATERIALS',
  },
  entities: {
    label: '企业与产品',
    icon: 'entity',
    title: '企业与产品知识',
    description: '逐条核对提取结果。确认与纠正将作为后续学习的依据。',
    index: '03 / KNOWLEDGE',
  },
  questions: {
    label: '待补充',
    icon: 'question',
    title: '把不确定的地方说清楚',
    description: '处理缺失、冲突或不明确的信息，也可以上传补充材料。',
    index: '04 / QUESTIONS',
  },
  interview: {
    label: '学习访谈',
    icon: 'question',
    title: '一次说清一个问题',
    description: '根据缺失和冲突继续访谈，回答提取后进入待确认知识。',
    index: '05 / INTERVIEW',
  },
  graph: {
    label: '知识关系',
    icon: 'entity',
    title: '查看知识之间的联系',
    description: '围绕企业与产品查看有证据支持的关系，并保留适用条件。',
    index: '06 / RELATIONS',
  },
  jobs: {
    label: '任务记录',
    icon: 'jobs',
    title: '采集与学习任务',
    description: '查看持久化任务的执行状态，处理失败或取消排队任务。',
    index: '07 / JOBS',
  },
  settings: {
    label: '运行设置',
    icon: 'settings',
    title: '连接与自动同步',
    description: '查看当前服务能力，设置资料库的定期同步。',
    index: '08 / SETTINGS',
  },
};

const paths = {
  overview: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
  file: ['M14 2H5v20h14V7z', 'M14 2v6h5', 'M8 12h8', 'M8 16h8'],
  entity: ['M3 21V7l9-4v18', 'M12 10h9v11', 'M7 8v2', 'M7 13v2', 'M7 18v3', 'M16 14h1', 'M16 18h1'],
  question: [
    'M21 11a9 9 0 0 1-9 9H3l1.7-4.5A9 9 0 1 1 21 11Z',
    'M9.5 8a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4',
    'M12 15h.01',
  ],
  jobs: ['M9 3H4v18h16V3h-5', 'M9 2h6v4H9z', 'M8 11h8', 'M8 15h5'],
  settings: ['M4 6h16', 'M4 12h16', 'M4 18h16', 'M8 3v6', 'M16 9v6', 'M10 15v6'],
  arrow: ['M5 12h14', 'm13 6 6 6-6 6'],
  plus: ['M12 5v14', 'M5 12h14'],
  check: ['m5 12 4 4L19 6'],
  upload: ['M12 16V3', 'm7 8 5-5 5 5', 'M4 15v6h16v-6'],
};

function icon(name, size = 18) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.5',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }))
    svg.setAttribute(key, value);
  for (const d of paths[name] ?? paths.file) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

// Every server-controlled value is inserted as text, including evidence and errors.
function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'text') node.textContent = String(value ?? '');
    else if (key === 'value') node.value = value;
    else if (key === 'checked') node.checked = Boolean(value);
    else if (key.startsWith('aria-') && value !== undefined && value !== null)
      node.setAttribute(key, String(value));
    else if (value !== undefined && value !== null && value !== false)
      node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== undefined && child !== null && child !== false)
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function button(label, action, kind = '', iconName) {
  return el(
    'button',
    { type: 'button', class: `button ${kind}`, onclick: action },
    iconName ? icon(iconName, 16) : null,
    label,
  );
}
function badge(label, kind = '') {
  return el('span', { class: `status ${kind}`, text: label });
}
function valueText(value) {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '—');
}
function entityKey(entity) {
  return entity ? `${entity.type}:${entity.id}` : '';
}
function entityLabel(entity) {
  return entity?.label || entity?.id || '未归属';
}
function sourceTitle(source) {
  if (source.document_origin) {
    const original = source.document_origin;
    return `${original.filename} · PDF 第 ${original.start_page}–${original.end_page} 页`;
  }
  return source.source_kind === 'user-answer' || source.source_id?.startsWith('answer:')
    ? '人工回答记录'
    : source.filename || source.source_id;
}
function currentEntity() {
  return state.entities.find((entity) => entityKey(entity) === state.selectedEntity) ?? null;
}
function clearEntityView() {
  state.knowledge = null;
  state.questions = null;
  state.conversation = [];
  state.graph = null;
  state.interviews = [];
  state.interview = null;
  state.entityGeneration++;
  state.interviewGeneration++;
}
function captureEntityView() {
  return {
    session: state.session,
    generation: state.generation,
    entityGeneration: state.entityGeneration,
    interviewGeneration: state.interviewGeneration,
    entity: state.selectedEntity,
  };
}
function currentView(view) {
  return (
    Boolean(state.session) &&
    state.session === view.session &&
    state.generation === view.generation &&
    state.entityGeneration === view.entityGeneration &&
    state.interviewGeneration === view.interviewGeneration &&
    state.selectedEntity === view.entity
  );
}
function beginInterviewOperation() {
  state.interviewGeneration++;
  return captureEntityView();
}
function acceptInterview(view, result) {
  if (currentView(view) && (result.entity_key ?? entityKey(result.entity)) === view.entity)
    state.interview = result;
}
function entityPayload(entity) {
  return { type: entity.type, id: entity.id, label: entity.label };
}
function canOperate() {
  return ['operator', 'reviewer'].includes(state.session?.role);
}
function canReview() {
  return state.session?.role === 'reviewer';
}
function timeText(value) {
  if (value === undefined || value === null || value === '') return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(date);
}
function count(value) {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—';
}
function revisionText(value) {
  const text = String(value ?? '—');
  return text.length > 20 ? `${text.slice(0, 12)}…` : text;
}
function query(values) {
  return `?${new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined && value !== null))}`;
}
function requestId() {
  return crypto.randomUUID();
}

const errorLabels = {
  UNAUTHORIZED: '访问令牌无效或已失效，请重新连接。',
  UNAUTHENTICATED: '访问令牌无效或已失效，请重新连接。',
  FORBIDDEN: '当前访问角色没有执行此操作的权限。',
  PAYLOAD_TOO_LARGE: '文件超过服务允许的大小，请选择较小文件。',
  SOURCE_NOT_FOUND: '找不到这份资料，请刷新后再试。',
  FACT_NOT_FOUND: '这条知识已变化，请刷新后再试。',
  QUESTION_NOT_FOUND: '问题可能已解决，请刷新查看最新状态。',
};
function errorText(error) {
  return errorLabels[error.code] || error.message || '操作未完成，请稍后重试。';
}

async function api(path, { method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(`/v1${path}`, {
      method,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${state.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`服务返回了无法识别的响应（HTTP ${response.status}）。`);
    }
    if (!response.ok || result.ok !== true) {
      const error = new Error(result.error?.message || `请求失败（HTTP ${response.status}）。`);
      error.code =
        result.error?.code ||
        (response.status === 401
          ? 'UNAUTHORIZED'
          : response.status === 403
            ? 'FORBIDDEN'
            : 'REQUEST_FAILED');
      if (response.status === 401 && state.session) endSession('访问令牌已失效，请重新连接。');
      throw error;
    }
    return result.data;
  } catch (error) {
    if (error.name === 'AbortError')
      throw new Error('请求超时。请刷新检查任务状态，避免重复提交。');
    if (error instanceof TypeError) throw new Error('无法连接到服务，请检查网络和服务运行状态。');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// Keep the HTTP contract in one place so the UI remains independent of host apps.
const service = {
  session: () => api('/session'),
  overview: () => api('/overview'),
  entities: () => api('/entities'),
  sources: () => api('/sources'),
  classifications: () => api('/classifications'),
  jobs: () => api('/jobs'),
  schedules: () => api('/schedules'),
  plan: () => api('/plan'),
  profiles: () => api('/profiles'),
  diagnostics: () => api('/diagnostics'),
  evaluation: () => api('/evaluation'),
  graph: (entity) =>
    api(`/graph${query({ entity, includeCandidates: true, includeHistory: true })}`),
  interviews: (entity) => api(`/interviews${query({ entity })}`),
  knowledge: (entity) => api(`/knowledge${query({ entity })}`),
  questions: (entity) => api(`/questions${query({ entity })}`),
  conversation: (entity) => api(`/conversation${query({ entity })}`),
  source: (source) =>
    api(
      `/source${query({ entity: entityKey(source.entity) || undefined, source_id: source.source_id, revision: source.revision })}`,
    ),
  createEntity: (body) => api('/entities', { method: 'POST', body }),
  upload: (body) => api('/uploads', { method: 'POST', body }),
  retire: (body) => api('/source/retire', { method: 'POST', body }),
  assign: (body) => api('/source/assign', { method: 'POST', body }),
  classify: (body) => api('/classifications/resolve', { method: 'POST', body }),
  review: (body) => api('/review', { method: 'POST', body }),
  answer: (body) => api('/answer', { method: 'POST', body }),
  defer: (body) => api('/defer', { method: 'POST', body }),
  resume: (body) => api('/resume', { method: 'POST', body }),
  enqueue: (body) => api('/jobs', { method: 'POST', body }),
  cancelJob: (id) => api('/jobs/cancel', { method: 'POST', body: { id } }),
  retryJob: (id) => api('/jobs/retry', { method: 'POST', body: { id } }),
  saveSchedule: (body) => api('/schedules', { method: 'POST', body }),
};

function notify(message, isError = false) {
  $('notice').className = `notice${isError ? ' error' : ''}`;
  $('notice').replaceChildren(
    el('span', { text: message }),
    el(
      'button',
      {
        class: 'icon-button',
        type: 'button',
        'aria-label': '关闭通知',
        onclick: () => {
          $('notice').hidden = true;
        },
      },
      '×',
    ),
  );
  $('notice').hidden = false;
}

function endSession(message = '') {
  state.profiles = [];
  state.diagnostics = null;
  state.evaluation = null;
  state.graph = null;
  state.interviews = [];
  state.interview = null;
  state.token = '';
  state.session = null;
  state.generation++;
  state.entityGeneration++;
  state.entities = [];
  state.sources = [];
  state.classifications = [];
  state.jobs = [];
  state.schedules = [];
  state.plan = [];
  state.overview = null;
  state.knowledge = null;
  state.questions = null;
  state.conversation = [];
  state.selectedEntity = '';
  state.loaded.clear();
  state.loading = false;
  state.entityLoading = false;
  $('workspace').hidden = true;
  $('login').hidden = false;
  $('access-token').value = '';
  $('content').replaceChildren();
  $('notice').hidden = true;
  $('login-error').textContent = message;
  $('login-error').hidden = !message;
  if ($('action-dialog').open) $('action-dialog').close();
  $('dialog-body').replaceChildren();
  $('access-token').focus();
}

async function loadEntity() {
  const entity = state.selectedEntity;
  const generation = ++state.entityGeneration;
  if (!entity) {
    clearEntityView();
    return [];
  }
  state.entityLoading = true;
  const results = await Promise.allSettled([
    service.knowledge(entity),
    service.questions(entity),
    service.conversation(entity),
    service.graph(entity),
    canOperate() ? service.interviews(entity) : Promise.resolve({ items: [] }),
  ]);
  if (generation !== state.entityGeneration || entity !== state.selectedEntity || !state.session)
    return [];
  const keys = ['knowledge', 'questions', 'conversation', 'graph', 'interviews'];
  const errors = [];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled')
      state[keys[index]] = [2, 4].includes(index) ? (result.value.items ?? []) : result.value;
    else errors.push(errorText(result.reason));
  });
  state.interview =
    state.interviews.find((row) => row.id === state.interview?.id) ?? state.interviews[0] ?? null;
  if (state.interview) {
    try {
      const view = beginInterviewOperation();
      const full = await api(`/interview${query({ session_id: state.interview.id })}`);
      acceptInterview(view, full);
    } catch (error) {
      errors.push(errorText(error));
    }
  }
  if (generation === state.entityGeneration) state.entityLoading = false;
  return generation === state.entityGeneration ? errors : [];
}

async function refresh({ quiet = false } = {}) {
  if (!state.session || state.loading) return;
  const generation = state.generation;
  state.loading = true;
  $('refresh').disabled = true;
  if (!state.loaded.size) render();
  const tasks = [
    ['overview', service.overview],
    ['entities', service.entities],
    ['sources', service.sources],
    ['classifications', service.classifications],
    ['jobs', service.jobs],
    ['schedules', service.schedules],
    ['plan', service.plan],
    ['profiles', service.profiles],
    ['diagnostics', service.diagnostics],
    ['evaluation', service.evaluation],
  ];
  const results = await Promise.allSettled(tasks.map(([, call]) => call()));
  if (generation !== state.generation || !state.session) return;
  const errors = [];
  results.forEach((result, index) => {
    const key = tasks[index][0];
    if (result.status === 'fulfilled') {
      state[key] = ['overview', 'diagnostics', 'evaluation'].includes(key)
        ? result.value
        : (result.value.items ?? []);
      state.loaded.add(key);
    } else
      errors.push(
        `${{ overview: '概览', entities: '企业与产品', sources: '资料', classifications: '归属建议', jobs: '任务', schedules: '同步设置', plan: '下一步建议' }[key]}：${errorText(result.reason)}`,
      );
  });
  if (!state.entities.some((entity) => entityKey(entity) === state.selectedEntity)) {
    state.selectedEntity = entityKey(state.entities[0]);
    clearEntityView();
  }
  if (['entities', 'questions', 'interview', 'graph'].includes(state.page))
    errors.push(...(await loadEntity()));
  if (generation !== state.generation || !state.session) return;
  state.loading = false;
  $('refresh').disabled = false;
  if (!errors.length) state.updatedAt = Date.now();
  render();
  if (errors.length)
    notify(`部分信息未能更新；已保留上次结果。${[...new Set(errors)].join('；')}`, true);
  else if (!quiet) notify('已读取服务中的最新状态。');
  return errors;
}

function navigate(page, entity) {
  if (!pages[page]) page = 'overview';
  const changed = entity && entityKey(entity) !== state.selectedEntity;
  if (entity) state.selectedEntity = entityKey(entity);
  if (changed) {
    clearEntityView();
  }
  state.page = page;
  if (location.hash !== `#${page}`) history.replaceState(null, '', `#${page}`);
  render();
  $('main').focus({ preventScroll: true });
  if (['entities', 'questions', 'interview', 'graph'].includes(page)) {
    loadEntity().then((errors) => {
      if (!state.session) return;
      render();
      if (errors.length) notify([...new Set(errors)].join('；'), true);
    });
    render();
  }
}

function renderNavigation() {
  $('navigation').replaceChildren(
    ...Object.entries(pages).map(([key, page]) => {
      const amount =
        key === 'questions'
          ? state.overview?.open_questions
          : key === 'materials'
            ? state.overview?.unassigned_count
            : null;
      return el(
        'a',
        {
          href: `#${key}`,
          class: 'nav-item',
          'aria-current': state.page === key ? 'page' : undefined,
          onclick: (event) => {
            event.preventDefault();
            navigate(key);
          },
        },
        icon(page.icon),
        page.label,
        amount > 0 ? el('span', { class: 'count', text: amount }) : null,
      );
    }),
  );
}

function render() {
  if (!state.session) return;
  renderNavigation();
  const page = pages[state.page];
  $('page-label').textContent = page.label;
  $('identity').textContent =
    `${{ viewer: '只读', operator: '操作员', reviewer: '审核员' }[state.session.role] || state.session.role} · ${state.session.actorId}`;
  $('identity').title = $('identity').textContent;
  $('enterprise-label').textContent = state.session.enterpriseId;
  $('updated-at').textContent = state.updatedAt
    ? `最近更新 ${timeText(state.updatedAt)}`
    : '等待读取服务状态';
  const actions = [];
  if (canOperate() && ['overview', 'materials'].includes(state.page)) {
    if (state.page === 'overview')
      actions.push(button('同步资料库', () => startJob('sync'), '', 'jobs'));
    actions.push(button('上传资料', () => uploadDialog(), 'primary', 'upload'));
  }
  if (canOperate() && state.page === 'entities')
    actions.push(button('添加企业 / 产品', createEntityDialog, 'primary', 'plus'));
  if (canOperate() && state.page === 'jobs')
    actions.push(button('运行一轮学习', () => startJob('learn'), 'primary', 'jobs'));
  $('page-heading').replaceChildren(
    el(
      'div',
      {},
      el('p', { class: 'eyebrow', text: page.index }),
      el('h1', { text: page.title }),
      el('p', { text: page.description }),
    ),
    el('div', { class: 'heading-actions' }, actions),
  );
  const renderer = {
    overview: renderOverview,
    materials: renderMaterials,
    entities: renderEntities,
    questions: renderQuestions,
    interview: renderInterview,
    graph: renderGraph,
    jobs: renderJobs,
    settings: renderSettings,
  }[state.page];
  if (state.loading && !state.loaded.size)
    $('content').replaceChildren(el('div', { class: 'loading', text: '正在读取工作台…' }));
  else $('content').replaceChildren(renderer());
}

function panel(title, subtitle, body, action) {
  return el(
    'section',
    { class: 'panel' },
    el(
      'div',
      { class: 'panel-heading' },
      el('div', {}, el('h2', { text: title }), subtitle ? el('p', { text: subtitle }) : null),
      action,
    ),
    body,
  );
}
function empty(title, description, action, iconName = 'file') {
  return el(
    'div',
    { class: 'empty' },
    icon(iconName, 30),
    el('h3', { text: title }),
    el('p', { text: description }),
    action,
  );
}
function table(headers, rows) {
  return el(
    'div',
    { class: 'table-wrap' },
    el(
      'table',
      {},
      el(
        'thead',
        {},
        el(
          'tr',
          {},
          headers.map((heading) => el('th', { scope: 'col', text: heading })),
        ),
      ),
      el(
        'tbody',
        {},
        rows.map((row) =>
          Array.isArray(row)
            ? el(
                'tr',
                {},
                row.map((cell) => el('td', {}, cell)),
              )
            : row,
        ),
      ),
    ),
  );
}
function metric(label, value, note) {
  return el(
    'div',
    { class: 'metric' },
    el('span', { class: 'metric-label', text: label }),
    el('strong', { class: 'metric-value', text: count(value) }),
    el('span', { class: 'metric-note', text: note }),
  );
}

function renderOverview() {
  const overview = state.overview;
  const pending = state.jobs.filter((job) =>
    ['queued', 'running', 'retrying', 'retry_wait'].includes(job.status),
  ).length;
  const metrics = el(
    'div',
    { class: 'metrics' },
    metric('已接收资料', overview?.source_count, `${count(overview?.entity_count)} 个企业 / 产品`),
    metric(
      '已确认知识',
      overview?.confirmed_count,
      `${count(overview?.candidate_count)} 条候选待核对`,
    ),
    metric('待补充事项', overview?.open_questions, '确认信息，解决缺失与冲突'),
    metric('待确认归属', overview?.unassigned_count, `${pending} 个任务排队或运行中`),
  );
  const plan = state.plan.slice(0, 6);
  const planPanel = panel(
    '建议先做这些',
    '根据当前资料和知识缺口生成',
    plan.length
      ? el(
          'ol',
          { class: 'compact-list' },
          plan.map((item, index) =>
            el(
              'li',
              { class: 'compact-row' },
              el('span', { class: 'step-number', text: String(index + 1).padStart(2, '0') }),
              el(
                'div',
                { class: 'grow' },
                el('h3', { text: item.title || '查看待办事项' }),
                el('p', { text: item.reason || '' }),
              ),
              button('查看', () => openPlan(item), 'small'),
            ),
          ),
        )
      : empty(
          '当前没有下一步建议',
          state.entities.length
            ? '可以同步新资料，或进入企业与产品核对已有知识。'
            : '添加企业或产品，再上传资料；也可以先上传，由系统提出归属建议。',
          canOperate() ? button('添加企业 / 产品', createEntityDialog, 'small') : null,
          'check',
        ),
  );
  const sourcePanel = panel(
    '最近接收的资料',
    `${state.sources.length} 份资料记录`,
    state.sources.length
      ? sourceTable(state.sources.slice(-5).reverse(), true)
      : empty(
          '资料库还没有材料',
          '支持文本、图片、语音、PDF 和办公文档。上传后会创建处理任务。',
          canOperate() ? button('上传第一份资料', () => uploadDialog(), 'small') : null,
        ),
    button('全部资料', () => navigate('materials'), 'quiet small'),
  );
  const libraryStatus = overview?.library?.status;
  const library = panel(
    '资料库连接',
    '',
    el(
      'div',
      { class: 'panel-body' },
      badge(
        connectionLabel(libraryStatus),
        ['connected', 'ready', 'configured', 'ok'].includes(libraryStatus) ? 'active' : 'outline',
      ),
      el('p', {
        class: 'field-help',
        text: overview?.library?.last_sync_at
          ? `最近同步 ${timeText(overview.library.last_sync_at)}`
          : '尚无成功同步记录',
      }),
      el('p', { class: 'field-help', text: '上传资料与同步任务使用同一套知识和审阅流程。' }),
      button('查看连接设置', () => navigate('settings'), 'quiet small'),
    ),
  );
  const recentJobs = panel(
    '最近任务',
    '',
    state.jobs.length
      ? el(
          'ul',
          { class: 'compact-list' },
          state.jobs
            .slice(0, 4)
            .map((job) =>
              el(
                'li',
                { class: 'compact-row' },
                el(
                  'div',
                  { class: 'grow' },
                  el('h3', { text: jobLabel(job.kind) }),
                  el('p', { text: timeText(job.created_at) }),
                ),
                jobBadge(job),
              ),
            ),
        )
      : empty('尚无任务', '上传、同步和学习操作会记录在这里。', null, 'jobs'),
    button('全部记录', () => navigate('jobs'), 'quiet small'),
  );
  return el(
    'div',
    {},
    metrics,
    el(
      'div',
      { class: 'split-layout' },
      el('div', {}, planPanel, sourcePanel),
      el('div', {}, library, recentJobs),
    ),
  );
}

function openPlan(item) {
  if (item.question_id || /question|answer|clarif|gap/.test(item.kind))
    navigate('questions', item.entity);
  else if (/review|fact|learn/.test(item.kind) && item.entity) navigate('entities', item.entity);
  else if (/sync|provider|config|connect/.test(item.kind)) navigate('settings');
  else navigate('materials', item.entity);
}
function connectionLabel(status) {
  return (
    {
      connected: '已连接',
      ready: '最近同步正常',
      configured: '已配置',
      ok: '已连接',
      disconnected: '未连接',
      not_configured: '未配置',
      unavailable: '暂不可用',
      error: '连接异常',
      degraded: '部分可用',
      disabled: '未启用',
      local: '本地资料库',
      never_synced: '已配置，等待首次同步',
      expired: '同步状态已过期',
    }[status] ||
    status ||
    '等待服务状态'
  );
}

function sourceState(source) {
  if (source.active === false || ['retired', 'deleted', 'withdrawn'].includes(source.lifecycle))
    return badge('已撤回', 'outline');
  const labels = {
    analyzed: '已分析',
    processed: '已处理',
    queued: '待处理',
    pending: '待处理',
    processing: '处理中',
    running: '处理中',
    failed: '处理失败',
    error: '处理失败',
    needs_semantic_provider: '等待模型配置',
    needs_processor: '等待解析服务',
    partial: '部分解析',
    needs_attention: '需要补充',
    unassigned: '待确认归属',
    active: '有效来源',
  };
  return badge(
    labels[source.status] || (source.entity ? '已接收' : '待确认归属'),
    ['failed', 'error'].includes(source.status)
      ? 'error'
      : ['analyzed', 'processed'].includes(source.status)
        ? 'active'
        : '',
  );
}
function sourceTable(sources, compact = false) {
  return table(
    compact ? ['资料', '状态', '操作'] : ['资料', '所属对象', '状态', '操作'],
    sources.map((source) =>
      el(
        'tr',
        {},
        el(
          'td',
          {},
          el('strong', { text: sourceTitle(source) }),
          el('small', {
            text: `${source.media_type || '未知格式'} · 版本 ${revisionText(source.revision)}`,
          }),
        ),
        compact ? null : el('td', {}, entityLabel(source.entity)),
        el('td', {}, sourceState(source)),
        el(
          'td',
          {},
          el(
            'div',
            { class: 'actions' },
            button('查看', () => sourceDialog(source), 'small'),
            !compact && canOperate() && !source.entity && source.active !== false
              ? button('指定归属', () => assignDialog(source), 'small')
              : null,
            !compact && canOperate() && source.active !== false && source.lifecycle !== 'retired'
              ? button('撤回', () => retireDialog(source), 'quiet small danger')
              : null,
          ),
        ),
      ),
    ),
  );
}

function renderMaterials() {
  const search = el('input', {
    class: 'search',
    type: 'search',
    value: state.sourceSearch,
    placeholder: '搜索文件名或所属对象',
    'aria-label': '搜索资料',
  });
  const list = el('div');
  function updateList() {
    const term = state.sourceSearch.toLocaleLowerCase();
    const sources = state.sources
      .filter((source) =>
        `${sourceTitle(source)} ${source.filename} ${entityLabel(source.entity)} ${source.source_id}`
          .toLocaleLowerCase()
          .includes(term),
      )
      .slice()
      .reverse();
    list.replaceChildren(
      sources.length
        ? sourceTable(sources)
        : empty(
            state.sources.length ? '没有匹配的资料' : '开始收集企业资料',
            state.sources.length
              ? '换一个文件名或企业、产品名称试试。'
              : '原始资料会保留版本与出处，提取内容经确认后进入知识库。',
            !state.sources.length && canOperate()
              ? button('上传资料', () => uploadDialog(), 'primary')
              : null,
          ),
    );
  }
  search.addEventListener('input', () => {
    state.sourceSearch = search.value;
    updateList();
  });
  updateList();
  const classifications = state.classifications.filter(
    (item) =>
      !['resolved', 'confirmed', 'dismissed', 'superseded', 'obsolete'].includes(item.status),
  );
  return el(
    'div',
    {},
    classifications.length
      ? panel(
          '需要确认资料归属',
          '未确认归属的材料不会进入某个企业或产品的知识',
          el(
            'ul',
            { class: 'compact-list' },
            classifications.map((item) =>
              el(
                'li',
                { class: 'compact-row' },
                icon('file'),
                el(
                  'div',
                  { class: 'grow' },
                  el('h3', { text: item.filename || item.source_id }),
                  el('p', { text: item.reason || '请根据资料内容确认所属对象。' }),
                ),
                canOperate()
                  ? button('确认归属', () => classificationDialog(item), 'small')
                  : badge('等待操作员处理'),
              ),
            ),
          ),
        )
      : null,
    el(
      'div',
      { class: 'toolbar' },
      el('p', { class: 'muted', text: `全部资料 · ${state.sources.length} 份` }),
      search,
    ),
    el('section', { class: 'panel', 'aria-label': '资料列表' }, list),
  );
}

function entityPicker() {
  const select = el(
    'select',
    { id: 'entity-picker', 'aria-label': '选择企业或产品' },
    state.entities.map((entity) =>
      el('option', {
        value: entityKey(entity),
        text: `${entity.type === 'company' ? '企业' : '产品'} · ${entityLabel(entity)}`,
      }),
    ),
  );
  select.value = state.selectedEntity;
  select.addEventListener('change', () => selectEntity(select.value));
  return el(
    'div',
    { class: 'toolbar' },
    el(
      'div',
      { class: 'select-group' },
      el('label', { for: 'entity-picker', text: '当前对象' }),
      select,
    ),
  );
}

async function selectEntity(key) {
  state.selectedEntity = key;
  clearEntityView();
  const loading = loadEntity();
  render();
  const errors = await loading;
  if (!state.session) return;
  render();
  if (errors.length) notify([...new Set(errors)].join('；'), true);
}

const fieldNames = {
  'company.name': '企业名称',
  'company.display_name': '企业名称',
  'company.business_scope': '主营业务',
  'company.description': '企业简介',
  'company.address': '企业地址',
  'company.website': '企业网站',
  'company.contact': '联系信息',
  'company.capabilities': '生产能力',
  'product.name': '产品名称',
  'product.model': '型号',
  'product.material': '材质',
  'product.materials': '材质',
  'product.moq': '起订量',
  'product.price': '价格',
  'product.lead_time': '交期',
  'product.specifications': '规格',
  'product.certifications': '认证',
  'product.packaging': '包装',
};
function fieldLabel(field) {
  if (field?.startsWith('$source:')) return '资料处理';
  return fieldNames[field] || field || '补充信息';
}
function factStatus(fact) {
  if (fact.stale) return badge('来源已失效', 'error');
  return badge(
    { candidate: '待确认', confirmed: '已确认', rejected: '已拒绝', superseded: '历史版本' }[
      fact.status
    ] || fact.status,
    fact.status === 'confirmed' ? 'active' : fact.status === 'rejected' ? 'outline' : '',
  );
}

function renderEntities() {
  if (!state.entities.length)
    return panel(
      '企业与产品',
      '',
      empty(
        '先添加一个企业或产品',
        '每个对象拥有独立的资料、知识和纠正记忆。',
        canOperate() ? button('添加企业 / 产品', createEntityDialog, 'primary', 'plus') : null,
        'entity',
      ),
    );
  const list = el(
    'section',
    { class: 'panel entity-list', 'aria-label': '企业与产品列表' },
    state.entities.map((entity) =>
      el(
        'button',
        {
          type: 'button',
          class: 'entity-option',
          'aria-pressed': entityKey(entity) === state.selectedEntity,
          onclick: () => selectEntity(entityKey(entity)),
        },
        el('strong', { text: entityLabel(entity) }),
        el('small', { text: `${entity.type === 'company' ? '企业' : '产品'} · ${entity.id}` }),
        el('small', {
          text: `${count(entity.fact_count)} 条知识 · ${count(entity.question_count)} 项待补充`,
        }),
      ),
    ),
  );
  let detail;
  if (state.entityLoading && !state.knowledge)
    detail = el('div', { class: 'loading', text: '正在读取知识与证据…' });
  else if (!state.knowledge)
    detail = panel(
      '知识详情',
      '',
      empty(
        '暂时无法读取知识',
        '点击页面右上角刷新以重试。',
        button('重新读取', () => selectEntity(state.selectedEntity), 'small'),
      ),
    );
  else {
    const entity = currentEntity();
    const facts = state.knowledge.facts ?? [];
    const confirmed = facts.filter((fact) => fact.status === 'confirmed' && !fact.stale).length;
    const candidates = facts.filter((fact) => fact.status === 'candidate' && !fact.stale).length;
    const selector = el(
      'select',
      { 'aria-label': '筛选知识状态' },
      el('option', { value: 'current', text: '当前知识' }),
      el('option', { value: 'candidate', text: '待确认' }),
      el('option', { value: 'confirmed', text: '已确认' }),
      el('option', { value: 'stale', text: '来源失效' }),
      el('option', { value: 'all', text: '全部（含历史）' }),
    );
    selector.value = state.factFilter;
    const factList = el('div');
    function updateFacts() {
      const selected = facts.filter(
        (fact) =>
          state.factFilter === 'all' ||
          (state.factFilter === 'stale'
            ? fact.stale
            : !fact.stale &&
              (state.factFilter === 'current'
                ? ['confirmed', 'candidate'].includes(fact.status)
                : fact.status === state.factFilter)),
      );
      factList.replaceChildren(
        selected.length
          ? el('section', { class: 'panel', 'aria-label': '知识列表' }, selected.map(factRow))
          : panel(
              '知识列表',
              '',
              empty(
                facts.length ? '没有符合筛选条件的知识' : '等待第一份资料',
                facts.length
                  ? '请选择其他状态查看。'
                  : '上传资料后，系统会提取候选信息并保留证据。',
                !facts.length && canOperate()
                  ? button('为此对象上传资料', () => uploadDialog(entity), 'small')
                  : null,
              ),
            ),
      );
    }
    selector.addEventListener('change', () => {
      state.factFilter = selector.value;
      updateFacts();
    });
    updateFacts();
    const learning = state.knowledge.learning;
    const learningCount = Array.isArray(learning)
      ? learning.length
      : Array.isArray(learning?.correction_examples)
        ? learning.correction_examples.length
        : null;
    detail = el(
      'div',
      {},
      el(
        'div',
        { class: 'entity-heading' },
        el(
          'div',
          {},
          el('h2', { text: entityLabel(entity) }),
          el('p', { text: `${entity?.type === 'company' ? '企业' : '产品'} / ${entity?.id}` }),
          entity?.aliases?.length ? el('p', { text: `别名：${entity.aliases.join('、')}` }) : null,
        ),
        canOperate() ? button('补充资料', () => uploadDialog(entity), 'small', 'upload') : null,
      ),
      el(
        'div',
        { class: 'facts-summary' },
        el('span', {}, el('b', { text: confirmed }), '已确认'),
        el('span', {}, el('b', { text: candidates }), '待确认'),
        el('span', {}, el('b', { text: state.knowledge.sources?.length ?? 0 }), '来源'),
        learningCount !== null
          ? el('span', {}, el('b', { text: learningCount }), '可复用纠正')
          : null,
      ),
      el(
        'div',
        { class: 'readiness' },
        el('span', {
          text: state.knowledge.ready
            ? '当前要求的信息已齐全'
            : `${state.knowledge.total_open ?? 0} 项信息待补充或确认`,
        }),
        button('查看问题', () => navigate('questions'), 'quiet small', 'arrow'),
      ),
      el(
        'div',
        { class: 'toolbar' },
        el('p', { class: 'muted', text: '原始证据始终与知识一起保留' }),
        el('div', { class: 'select-group' }, selector),
      ),
      factList,
      !canReview()
        ? el('p', {
            class: 'subtle-note',
            text: '当前角色可以查看知识与证据。确认、纠正和回答需要审核员角色。',
          })
        : null,
    );
  }
  return el('div', { class: 'entity-layout' }, list, detail);
}

function factRow(fact) {
  const disputed = (state.knowledge?.facts ?? []).some(
    (other) =>
      other.id !== fact.id &&
      other.field === fact.field &&
      ['candidate', 'confirmed'].includes(other.status) &&
      !other.stale &&
      valueText(other.value) !== valueText(fact.value),
  );
  return el(
    'article',
    { class: 'fact' },
    el(
      'div',
      { class: 'fact-top' },
      el('span', { class: 'fact-field', text: fieldLabel(fact.field) }),
      factStatus(fact),
    ),
    el('p', { class: 'fact-value', text: valueText(fact.value) }),
    el(
      'div',
      { class: 'fact-bottom' },
      button(`查看证据 · ${fact.evidence?.length ?? 0}`, () => evidenceDialog(fact), 'quiet small'),
      el(
        'div',
        { class: 'actions' },
        canReview() && !fact.stale && fact.status === 'candidate'
          ? button('确认', () => reviewDialog(fact, 'confirm'), 'small')
          : null,
        canReview() && !fact.stale && fact.status === 'confirmed' && disputed
          ? button('保留此值', () => reviewDialog(fact, 'confirm'), 'small')
          : null,
        canReview() && !fact.stale && ['candidate', 'confirmed'].includes(fact.status)
          ? button('纠正', () => reviewDialog(fact, 'correct'), 'small')
          : null,
        canReview() && !fact.stale && fact.status === 'candidate'
          ? button('拒绝', () => reviewDialog(fact, 'reject'), 'quiet small')
          : null,
      ),
    ),
  );
}

const questionReasons = {
  missing: '信息缺失',
  conflict: '资料冲突',
  unconfirmed: '等待确认',
  evidence_missing: '缺少证据',
  processor_or_material: '需要材料 / 解析服务',
  uncertain: '表达不明确',
};
function renderQuestions() {
  if (!state.entities.length)
    return empty(
      '还没有企业或产品',
      '添加对象并上传资料后，系统会整理需要补充的问题。',
      canOperate() ? button('添加企业 / 产品', createEntityDialog, 'primary') : null,
      'question',
    );
  if (state.entityLoading && !state.questions)
    return el(
      'div',
      {},
      entityPicker(),
      el('div', { class: 'loading', text: '正在整理待补充事项…' }),
    );
  if (!state.questions)
    return el(
      'div',
      {},
      entityPicker(),
      empty(
        '暂时无法读取问题',
        '点击刷新，重新获取最新问题。',
        button('重新读取', () => selectEntity(state.selectedEntity), 'small'),
        'question',
      ),
    );
  const questions = state.questions.questions ?? [];
  const deferred = Array.isArray(state.questions.deferred) ? state.questions.deferred : [];
  const summary = el('div', {
    class: 'subtle-note',
    text: `当前显示 ${questions.length} 项，待处理共 ${state.questions.total_open ?? questions.length} 项；另有 ${deferred.length} 项暂缓。回答会保留记录并重新检查缺口。`,
  });
  const activePanel = panel(
    '需要你的补充',
    entityLabel(currentEntity()),
    questions.length
      ? el(
          'div',
          {},
          questions.map((question) =>
            el(
              'article',
              { class: 'question' },
              el(
                'div',
                { class: 'question-top' },
                badge(
                  questionReasons[question.reason] || '待补充',
                  question.reason === 'conflict' ? 'error' : '',
                ),
                el('small', { class: 'muted', text: fieldLabel(question.field) }),
              ),
              el('h3', { text: question.question || question.text }),
              question.why ? el('p', { class: 'why', text: question.why }) : null,
              question.requested_materials?.length
                ? el(
                    'ul',
                    { class: 'material-hints' },
                    question.requested_materials.map((material) =>
                      el('li', {
                        text: typeof material === 'string' ? material : valueText(material),
                      }),
                    ),
                  )
                : null,
              el(
                'div',
                { class: 'actions' },
                canReview()
                  ? button('补充回答', () => answerDialog(question), 'small primary')
                  : null,
                canOperate()
                  ? button('上传补充资料', () => uploadDialog(currentEntity(), question), 'small')
                  : null,
                canOperate() && question.reason === 'processor_or_material' && question.source_id
                  ? button(
                      '重试解析',
                      () =>
                        retrySourceDialog({
                          source_id: question.source_id,
                          revision: question.source_revision,
                          entity: currentEntity(),
                        }),
                      'small',
                    )
                  : null,
                question.supporting_evidence?.length
                  ? button(
                      '查看相关证据',
                      () =>
                        evidenceDialog({
                          field: question.field,
                          evidence: question.supporting_evidence,
                        }),
                      'small',
                    )
                  : null,
                canReview()
                  ? button('暂时无法回答', () => deferDialog(question), 'quiet small')
                  : null,
              ),
            ),
          ),
        )
      : empty(
          state.questions.ready ? '当前信息已齐全' : '当前没有可立即处理的问题',
          deferred.length
            ? '下方保留了暂缓事项，可以随时恢复。'
            : '新资料或版本变化可能带来新的问题。',
          canOperate()
            ? button('继续补充资料', () => uploadDialog(currentEntity()), 'small')
            : null,
          'check',
        ),
  );
  const deferredPanel = deferred.length
    ? panel(
        '暂缓事项',
        '暂缓不会被视为信息齐全',
        el(
          'ul',
          { class: 'compact-list' },
          deferred.map((item) =>
            el(
              'li',
              { class: 'compact-row' },
              el(
                'div',
                { class: 'grow' },
                el('h3', { text: fieldLabel(item.field) }),
                el('p', { text: item.reason || '暂时无法提供' }),
              ),
              canReview()
                ? button(
                    '恢复处理',
                    () =>
                      mutate(
                        () =>
                          service.resume({
                            entity: entityPayload(currentEntity()),
                            field: item.field,
                          }),
                        '已恢复该事项。',
                      ),
                    'small',
                  )
                : badge('已暂缓'),
            ),
          ),
        ),
      )
    : null;
  const history = state.conversation.length
    ? panel(
        '问答记录',
        '保留已发生的补充和确认上下文',
        el(
          'div',
          { class: 'conversation' },
          state.conversation.slice(-20).map((message) =>
            el(
              'article',
              { class: `conversation-message ${message.role === 'user' ? 'user' : ''}` },
              el(
                'div',
                { class: 'conversation-meta' },
                el('strong', { text: message.role === 'user' ? '人工补充' : '采集 Agent' }),
                el('small', { text: timeText(message.created_at) }),
              ),
              el('p', {
                text:
                  message.kind === 'pause' && message.text === 'user_paused'
                    ? '暂停访谈，稍后继续。'
                    : message.text,
              }),
            ),
          ),
        ),
      )
    : null;
  return el('div', {}, entityPicker(), summary, activePanel, deferredPanel, history);
}

function jobLabel(kind) {
  return (
    {
      sync: '同步资料库',
      learn: '采集与学习',
      analyze: '分析资料',
      diagnose: '连接诊断',
      evaluate: '质量评估',
    }[kind] ||
    kind ||
    '后台任务'
  );
}
function jobBadge(job) {
  const status = job.status;
  return badge(
    {
      queued: '排队中',
      running: '运行中',
      succeeded: '已完成',
      completed: '已完成',
      failed: '失败',
      canceled: '已取消',
      cancelled: '已取消',
      cancel_requested: '正在取消',
      retrying: '等待重试',
      retry_wait: '等待重试',
    }[status] || status,
    ['running', 'succeeded', 'completed'].includes(status)
      ? 'active'
      : status === 'failed'
        ? 'error'
        : '',
  );
}
function renderJobs() {
  if (!state.jobs.length)
    return panel(
      '任务记录',
      '',
      empty(
        '尚无执行记录',
        '同步资料库、上传资料或运行学习后，任务会出现在这里。',
        canOperate() ? button('同步资料库', () => startJob('sync'), 'primary') : null,
        'jobs',
      ),
    );
  return panel(
    '全部任务',
    '运行中的任务会定时刷新；关闭页面不会取消后台任务',
    table(
      ['任务', '状态', '尝试', '创建时间', '操作'],
      state.jobs.map((job) =>
        el(
          'tr',
          {},
          el(
            'td',
            {},
            el('strong', { text: jobLabel(job.kind) }),
            el('small', { class: 'mono', text: job.id }),
          ),
          el(
            'td',
            {},
            jobBadge(job),
            job.error_code ? el('small', { text: job.error_code }) : null,
            typeof job.progress === 'number'
              ? el('small', {
                  text: `进度 ${Math.round(job.progress <= 1 ? job.progress * 100 : job.progress)}%`,
                })
              : null,
          ),
          el('td', { text: job.attempts ?? 0 }),
          el('td', { text: timeText(job.created_at) }),
          el(
            'td',
            {},
            el(
              'div',
              { class: 'actions' },
              button('详情', () => jobDialog(job), 'small'),
              canOperate() && ['queued', 'running', 'retrying', 'retry_wait'].includes(job.status)
                ? button('取消', () => jobActionDialog(job, 'cancel'), 'quiet small')
                : null,
              canOperate() && ['failed', 'canceled', 'cancelled'].includes(job.status)
                ? button('重试', () => jobActionDialog(job, 'retry'), 'small')
                : null,
            ),
          ),
        ),
      ),
    ),
  );
}

function capabilityRow(label, capability) {
  const enabled =
    capability === true || capability?.configured === true || capability?.available === true;
  return el(
    'div',
    { class: 'settings-row' },
    el(
      'div',
      {},
      el('strong', { text: label }),
      el('p', {
        text: enabled
          ? '服务端已配置；实际可用性以任务结果为准。'
          : '未配置或当前不可用，需要在服务端完成设置。',
      }),
    ),
    badge(enabled ? '已配置' : '未配置', enabled ? 'active' : 'outline'),
  );
}
function renderSettings() {
  const capabilities = state.session.capabilities ?? {};
  const schedule = state.schedules.find((item) => item.id === 'library-sync');
  const settings = panel(
    '服务连接',
    '连接状态由服务端提供',
    el(
      'div',
      { class: 'panel-body' },
      capabilityRow('企业资料库', capabilities.library),
      capabilityRow('语义提取', capabilities.extract),
      capabilityRow('语音转写', capabilities.transcribe),
      capabilityRow('图片理解', capabilities.vision),
      capabilityRow('画册页面理解', capabilities.page_vision),
    ),
  );
  const automatic = panel(
    '定期同步',
    '自动读取资料库的变化，并加入后台任务',
    el(
      'div',
      { class: 'panel-body' },
      el(
        'div',
        { class: 'settings-row' },
        el(
          'div',
          {},
          el('strong', { text: '资料库自动同步' }),
          el('p', {
            text: schedule?.enabled
              ? `每 ${Math.round(schedule.intervalMs / 60000)} 分钟执行一次`
              : '当前未开启定期同步',
          }),
          schedule?.enabled
            ? el('p', { text: `下一次计划 ${timeText(schedule.next_run_at)}` })
            : null,
        ),
        badge(schedule?.enabled ? '已启用' : '已停用', schedule?.enabled ? 'active' : 'outline'),
      ),
      canOperate()
        ? el(
            'div',
            { class: 'actions settings-actions' },
            button(
              schedule?.enabled ? '调整同步周期' : '启用自动同步',
              () => scheduleDialog(schedule),
              'primary small',
            ),
            schedule?.enabled
              ? button('停用', () => scheduleDisableDialog(schedule), 'small')
              : null,
            button('立即同步一次', () => startJob('sync'), 'small'),
          )
        : el('p', { class: 'field-help', text: '同步计划需要操作员或审核员角色修改。' }),
    ),
  );
  const account = panel(
    '当前访问',
    '访问令牌只保存在本页内存中',
    el(
      'div',
      { class: 'panel-body' },
      el(
        'div',
        { class: 'settings-row' },
        el('strong', { text: '企业空间' }),
        el('code', { text: state.session.enterpriseId }),
      ),
      el(
        'div',
        { class: 'settings-row' },
        el('strong', { text: '操作身份' }),
        el('code', { text: state.session.actorId }),
      ),
      el(
        'div',
        { class: 'settings-row' },
        el('strong', { text: '访问角色' }),
        el('span', {
          text:
            { viewer: '只读查看', operator: '资料与任务操作', reviewer: '资料、任务与知识审核' }[
              state.session.role
            ] || state.session.role,
        }),
      ),
      el('p', {
        class: 'field-help',
        text: '关闭、刷新或退出页面会清除访问令牌。服务配置与密钥由服务端管理。',
      }),
    ),
  );
  return el(
    'div',
    { class: 'settings-block' },
    settings,
    renderDiagnostics(),
    renderEvaluation(),
    automatic,
    account,
  );
}

function regionFields(form, regions) {
  if (regions.length <= 1) return () => null;
  form.append(
    el('p', {
      class: 'subtle-note',
      text: '选择属于本对象的页面或片段。不同型号应分别关联；归属保存后，学习范围会固定在这些片段。',
    }),
  );
  const choices = regions.map((region) => ({
    region,
    input: checkField(
      form,
      `${region.id} · ${(region.identities ?? []).join(' / ') || region.preview?.slice(0, 120) || '资料片段'}`,
    ),
  }));
  return () => {
    const selected = choices
      .filter((row) => row.input.checked)
      .flatMap((row) => row.region.segment_ids);
    if (!selected.length) throw new Error('请选择至少一个属于本对象的页面或片段。');
    return [...new Set(selected)];
  };
}

function goalDialog() {
  const entity = currentEntity();
  if (!entity) return;
  formDialog(
    '调整学习目标',
    '选择本次需要补全的资料范围，已确认的知识会保留。',
    (form) => {
      const profile = field(form, '学习目标', { tag: 'select', required: true });
      profile.append(
        ...state.profiles
          .filter((row) => row.entity_type === entity.type)
          .map((row) => el('option', { value: row.id, text: row.label })),
      );
      profile.value =
        entity.profile_id ?? (entity.type === 'product' ? 'product.core' : 'company.overview');
      const aliases = field(form, '已确认的别名', {
        tag: 'textarea',
        rows: 3,
        value: (entity.aliases ?? []).join('\n'),
        help: '每行一个别名；后续资料归属识别会使用这些称呼。',
      });
      return { profile, aliases };
    },
    async ({ profile, aliases }) => {
      await service.createEntity({
        entity: entityPayload(entity),
        profile_id: profile.value,
        aliases: aliases.value
          .split('\n')
          .map((x) => x.trim())
          .filter(Boolean),
      });
      return '学习目标与别名已保存。';
    },
  );
}

const interviewStatuses = {
  waiting_answer: '等待回答',
  processing: '正在提取回答',
  waiting_review: '等待知识确认',
  paused: '已暂停',
  completed: '当前目标已完成',
};
function renderInterview() {
  if (!canOperate())
    return empty('学习访谈需要操作权限', '只读角色可以在企业与产品页查看已确认知识。');
  if (!currentEntity())
    return empty(
      '先选择一个企业或产品',
      '添加对象后即可开始访谈。',
      button('添加企业 / 产品', createEntityDialog, 'primary'),
    );
  const selected =
    (state.interview?.entity_key ?? entityKey(state.interview?.entity)) === state.selectedEntity
      ? state.interview
      : null;
  const toolbar = el(
    'div',
    { class: 'actions' },
    entityPicker(),
    button('学习目标与别名', goalDialog, 'small'),
    button(
      '开始新访谈',
      () =>
        mutate(async () => {
          const view = beginInterviewOperation();
          const created = await api('/interviews', {
            method: 'POST',
            body: { entity: entityPayload(currentEntity()), request_id: requestId() },
          });
          acceptInterview(view, created);
        }, '访谈已开始。'),
      'primary small',
    ),
  );
  if (state.entityLoading)
    return el(
      'div',
      { class: 'settings-block' },
      toolbar,
      el('p', { class: 'loading', text: '正在读取所选对象的访谈…' }),
    );
  if (!selected)
    return el(
      'div',
      { class: 'settings-block' },
      toolbar,
      empty('从当前缺口开始', '系统会先处理冲突、身份和关键缺失，再根据回答决定下一步。'),
    );
  const history = el(
    'div',
    { class: 'panel-body' },
    (selected.messages ?? []).map((message) =>
      el(
        'div',
        { class: 'evidence' },
        el('strong', {
          text: `${message.role === 'assistant' ? '学习助手' : '你的回答'} · ${timeText(message.created_at)}`,
        }),
        el('p', {
          text:
            message.kind === 'pause' && message.text === 'user_paused'
              ? '暂停访谈，稍后继续。'
              : message.text,
        }),
      ),
    ),
  );
  const question = selected.current_question;
  const controls = el(
    'div',
    { class: 'actions' },
    button('更新进度 / 下一问', () => interviewAction('advance'), 'small'),
    button(
      '查看学习记忆',
      async () => {
        try {
          const view = captureEntityView();
          const memory = await api(`/interview/memory${query({ session_id: selected.id })}`);
          if (!currentView(view)) return;
          openDialog(
            '学习记忆与依据',
            el(
              'div',
              {},
              el('p', {
                text: '已确认知识、纠正、别名、访谈原文与提问偏好分别保存。访谈原文不会自动成为事实。',
              }),
              el('pre', { class: 'raw-data', text: valueText(memory) }),
            ),
          );
        } catch (error) {
          notify(errorText(error), true);
        }
      },
      'small',
    ),
    selected.status === 'paused'
      ? button('继续访谈', () => interviewAction('resume'), 'primary small')
      : button('暂停访谈', () => interviewAction('pause'), 'small'),
  );
  if (selected.status === 'waiting_review')
    controls.append(button('核对候选知识', () => navigate('entities'), 'primary small'));
  if (question && selected.status === 'waiting_answer')
    controls.prepend(
      button('回答这个问题', interviewReplyDialog, 'primary'),
      button('暂时不知道', interviewUnknown, 'small'),
      button('换一种问法', () => interviewFeedback('not_helpful'), 'small'),
    );
  const chooser = el(
    'select',
    {
      'aria-label': '选择访谈记录',
      onchange: async (event) => {
        try {
          const view = beginInterviewOperation();
          const result = await api(`/interview${query({ session_id: event.target.value })}`);
          acceptInterview(view, result);
          if (currentView(view)) render();
        } catch (error) {
          notify(errorText(error), true);
        }
      },
    },
    state.interviews.map((row) =>
      el('option', {
        value: row.id,
        text: `${timeText(row.created_at)} · ${interviewStatuses[row.status] ?? row.status}`,
      }),
    ),
  );
  chooser.value = selected.id;
  return el(
    'div',
    { class: 'settings-block' },
    toolbar,
    chooser,
    panel(
      interviewStatuses[selected.status] ?? selected.status,
      '进度依据最近一次评估；完成审核后点击更新进度。',
      el(
        'div',
        { class: 'panel-body' },
        question
          ? el('h2', { text: question.question })
          : el('p', {
              text:
                selected.status === 'processing'
                  ? '回答已保存，正在等待后台分析。'
                  : selected.status === 'completed'
                    ? '当前目标所需信息已经满足。'
                    : selected.status === 'waiting_review'
                      ? '请先确认、纠正或拒绝提取出的候选知识。'
                      : '访谈与未完成事项均已保存。',
            }),
        el('p', {
          class: 'field-help',
          text: `仍有 ${selected.readiness?.open_questions ?? '—'} 项待处理。回答会先作为资料学习，确认后才进入可复用知识。`,
        }),
        controls,
      ),
    ),
    panel('访谈记录', '重启服务后可以继续；历史回答保留原始内容。', history),
  );
}
function interviewReplyDialog() {
  const session = state.interview;
  const request_id = requestId();
  formDialog(
    '回答访谈问题',
    session.current_question.question,
    (form) =>
      field(form, '你的回答', {
        tag: 'textarea',
        rows: 6,
        required: true,
        maxlength: 20000,
        help: '请保留单位、适用型号和条件；不确定的部分可以直接说明。',
      }),
    async (input) => {
      const view = beginInterviewOperation();
      const result = await api('/interview/reply', {
        method: 'POST',
        body: {
          session_id: session.id,
          expected_version: session.version,
          question_id: session.current_question.id,
          text: input.value,
          request_id,
        },
      });
      acceptInterview(view, result);
      return '回答已保存并进入分析队列。';
    },
    '提交回答',
  );
}
function interviewAction(action) {
  const session = state.interview;
  return mutate(async () => {
    const view = beginInterviewOperation();
    const result = await api(`/interview/${action}`, {
      method: 'POST',
      body: { session_id: session.id, expected_version: session.version },
    });
    acceptInterview(view, result);
  }, '访谈进度已更新。');
}
function interviewUnknown() {
  const session = state.interview;
  return mutate(async () => {
    const view = beginInterviewOperation();
    const result = await api('/interview/reply', {
      method: 'POST',
      body: {
        session_id: session.id,
        expected_version: session.version,
        question_id: session.current_question.id,
        text: '暂时不知道',
        request_id: `defer:${session.id}:${session.version}`,
      },
    });
    acceptInterview(view, result);
  }, '已保留未完成问题，可继续访谈后补充。');
}
function interviewFeedback(outcome) {
  const session = state.interview;
  return mutate(async () => {
    const view = beginInterviewOperation();
    const result = await api('/interview/feedback', {
      method: 'POST',
      body: { session_id: session.id, expected_version: session.version, outcome },
    });
    acceptInterview(view, result);
  }, '提问偏好已保存，未完成事项仍会保留。');
}

function renderDiagnostics() {
  const report = state.diagnostics?.report;
  const rows = report?.processors ?? [];
  const body = el(
    'div',
    { class: 'panel-body' },
    el('p', {
      text: report
        ? `最近检查 ${timeText(report.checked_at)}`
        : '尚未运行连接诊断。配置存在、网络可达和能力验证会分别显示。',
    }),
    rows.map((row) =>
      el(
        'div',
        { class: 'settings-row' },
        el(
          'div',
          {},
          el('strong', {
            text:
              {
                python: 'Python 解析进程',
                pdf: 'PDF 解析依赖',
                docx: 'Word 解析依赖',
                xlsx: 'Excel 解析依赖',
                image: '图片解析依赖',
                ocr: 'OCR 语言包',
                extraction: '语义提取',
                vision: '图片与画册理解',
                transcription: '语音转写',
                library: '企业资料库',
              }[row.capability] ?? row.capability,
          }),
          el('p', { text: `${row.model ?? ''}${row.error_code ? ` · ${row.error_code}` : ''}` }),
          row.verification_scope
            ? el('p', {
                class: 'field-help',
                text:
                  {
                    local_process_probe: '本地解析进程已成功启动。',
                    model_metadata: '模型信息可读取；尚未验证推理或模态支持。',
                    structured_output_probe:
                      '合成内容的结构化输出请求成功；企业资料提取准确率尚未评估。',
                    image_input_probe: '已识别合成纯色图片；画册、文字和图表识别质量尚未评估。',
                    audio_input_probe:
                      '接口接受了 1 秒静音录音；语音识别与说话人区分准确率尚未评估。',
                    library_list_probe: '已列出本企业目录；尚未验证文件下载与逐份文件权限。',
                  }[row.verification] ??
                  (['pdf', 'docx', 'xlsx', 'image', 'ocr'].includes(row.capability)
                    ? '仅检查依赖或语言包是否可用，识别质量需要使用真实资料验收。'
                    : row.verification_scope),
              })
            : null,
          row.requested_languages
            ? el('p', {
                class: 'field-help',
                text: `请求语言：${row.requested_languages.join('、')}；已安装：${row.installed_languages?.join('、') || '无'}；缺少：${row.missing_languages?.join('、') || '无'}`,
              })
            : null,
        ),
        badge(
          row.capability_verified
            ? ['audio_input_probe', 'image_input_probe', 'structured_output_probe'].includes(
                row.verification,
              )
              ? '最小接口探测通过'
              : '检查通过'
            : row.reachable
              ? '可达，能力待验证'
              : row.configured
                ? '已配置，尚未验证可用'
                : '未配置',
          row.capability_verified ? 'active' : 'outline',
        ),
      ),
    ),
  );
  if (report)
    body.append(
      el(
        'details',
        {},
        el('summary', { text: '完整诊断记录与验证范围' }),
        el('pre', { class: 'raw-data', text: valueText(report) }),
      ),
    );
  if (state.diagnostics?.metrics)
    body.append(
      el(
        'details',
        {},
        el('summary', { text: '已记录的调用用量与费用估算' }),
        el('pre', { class: 'raw-data', text: valueText(state.diagnostics.metrics) }),
      ),
    );
  if (canOperate())
    body.append(
      el(
        'div',
        { class: 'actions' },
        button(
          '检查配置与连接',
          () => queueAdvanced('diagnose', { verifyCapabilities: false }),
          'small',
        ),
        button(
          '执行最小能力验证',
          () => queueAdvanced('diagnose', { verifyCapabilities: true }),
          'small',
        ),
      ),
    );
  return panel(
    '连接诊断',
    '能力验证会向已配置服务发送少量合成测试内容，并可能产生服务费用。',
    body,
  );
}
function renderEvaluation() {
  const report = state.evaluation;
  const percentage = (value) =>
    value == null ? '无可计数样本' : `${Math.round(value * 10000) / 100}%`;
  const body = el(
    'div',
    { class: 'panel-body' },
    report
      ? el(
          'div',
          {},
          el('p', {
            text: `${report.mode === 'fixture' ? '合成流程验证' : '已配置模型评估'} · ${timeText(report.generated_at)} · ${report.passed}/${report.fixture_count} 样例完全匹配`,
          }),
          el('p', {
            text: `精确率 ${percentage(report.precision)} · 召回率 ${percentage(report.recall)} · 引用有效率 ${percentage(report.evidence_validity)}`,
          }),
          el('p', {
            class: 'field-help',
            text: '这些结果只覆盖已标注的合成文本样例。语音、图片与实际企业资料仍需单独验收。',
          }),
        )
      : el('p', { text: '运行带标准答案的样例，检查遗漏、错误事实和无效引用。' }),
  );
  if (canOperate())
    body.append(
      el(
        'div',
        { class: 'actions' },
        button('运行合成流程验证', () => queueAdvanced('evaluate', { mode: 'fixture' }), 'small'),
        state.session.capabilities?.extract
          ? button(
              '评估已配置模型',
              () => queueAdvanced('evaluate', { mode: 'configured_provider' }),
              'small',
            )
          : null,
      ),
    );
  return panel('质量评估', '流程验证使用确定性样例；模型评估会实际调用服务。', body);
}
function queueAdvanced(kind, args) {
  return mutate(
    () => service.enqueue({ kind, args, request_id: requestId() }),
    '任务已加入队列，请在任务完成后刷新结果。',
  );
}

function renderGraph() {
  if (!currentEntity()) return empty('先选择企业或产品', '确认知识后即可查看有来源的关系。');
  const graph = state.graph;
  const rows = graph?.edges ?? graph?.items ?? [];
  return el(
    'div',
    { class: 'settings-block' },
    el(
      'div',
      { class: 'actions' },
      entityPicker(),
      canOperate() ? button('添加有依据的关系', graphProposeDialog, 'small') : null,
    ),
    panel(
      '知识关系',
      '关系保留证据与适用条件；来源失效或出现冲突后，消费者读取会排除相关关系。',
      rows.length
        ? table(
            ['关系', '对象或描述', '状态', '证据'],
            rows.map((edge) => [
              {
                describes_material: '材质说明',
                describes_process: '工艺说明',
                describes_facility: '设施说明',
                reports_certification: '认证声明',
                describes_application: '应用说明',
                describes_capability: '能力与条件',
                manufactures: '制造关系',
                supplies_product: '供应关系',
              }[edge.predicate] ?? edge.predicate,
              edge.object?.label ?? edge.object?.id ?? '—',
              edge.blocked_reasons?.length
                ? '证据待处理'
                : edge.origin === 'derived'
                  ? '来自已确认知识'
                  : ({
                      candidate: '待确认',
                      confirmed: '已确认',
                      rejected: '已拒绝',
                      withdrawn: '已撤回',
                    }[edge.status] ?? edge.status),
              button(
                '查看依据',
                () =>
                  openDialog(
                    '关系与依据',
                    el(
                      'div',
                      {},
                      el('pre', { class: 'raw-data', text: valueText(edge) }),
                      canReview() && edge.status === 'candidate'
                        ? button('确认关系', () => graphReview(edge, 'confirm'), 'primary small')
                        : null,
                      canReview() && edge.status === 'candidate'
                        ? button('拒绝关系', () => graphReview(edge, 'reject'), 'small')
                        : null,
                      canReview() && edge.status === 'confirmed' && edge.origin !== 'derived'
                        ? button('撤回关系', () => graphReview(edge, 'withdraw'), 'small')
                        : null,
                    ),
                  ),
                'small',
              ),
            ]),
          )
        : empty('还没有可用关系', '先确认材质、工艺、应用、制造能力等带来源的知识。'),
    ),
    graph?.has_more
      ? button(
          `继续读取关系（已显示 ${rows.length} 条）`,
          async () => {
            const entity = state.selectedEntity;
            try {
              const next = await api(
                `/graph${query({ entity, includeCandidates: true, includeHistory: true, offset: graph.next_offset })}`,
              );
              if (entity !== state.selectedEntity) return;
              state.graph = {
                ...next,
                edges: [...new Map([...rows, ...next.edges].map((row) => [row.id, row])).values()],
              };
              render();
            } catch (error) {
              notify(errorText(error), true);
            }
          },
          'small',
        )
      : null,
    graph?.truncated
      ? el('p', {
          class: 'subtle-note',
          text: '当前关系视图已达到分页或扫描上限，仍有内容未显示。请按企业或产品继续查询。',
        })
      : null,
  );
}
async function graphProposeDialog() {
  let definitions;
  try {
    definitions = (await api('/graph/predicates')).items;
  } catch (error) {
    notify(errorText(error), true);
    return;
  }
  const entity = currentEntity();
  const eligible = definitions.filter((row) =>
    row.subject_type
      ? row.subject_type === entity.type
      : row.fields?.some((field) => field.startsWith(entity.type + '.')),
  );
  const request_id = requestId();
  formDialog(
    '添加知识关系',
    '选取支持关系的原始事实。描述类关系保留完整表述；企业与产品关系需要资料明确说明制造或供应关系。',
    (form) => {
      const predicate = field(form, '关系类型', { tag: 'select', required: true });
      predicate.append(
        ...eligible.map((row) => el('option', { value: row.predicate, text: row.label })),
      );
      const evidence = field(form, '支持这条关系的事实', { tag: 'select', required: true });
      const products = field(form, '关联产品（制造 / 供应关系）', { tag: 'select' });
      products.append(
        ...state.entities
          .filter((row) => row.type === 'product')
          .map((row) => el('option', { value: entityKey(row), text: entityLabel(row) })),
      );
      const fillFacts = () => {
        const selected = eligible.find((row) => row.predicate === predicate.value);
        evidence.replaceChildren(
          ...(state.knowledge?.facts ?? [])
            .filter(
              (fact) =>
                !fact.stale &&
                ['candidate', 'confirmed'].includes(fact.status) &&
                (selected.fields ?? [selected.subject_field]).includes(fact.field),
            )
            .map((fact) =>
              el('option', { value: fact.id, text: `${fieldLabel(fact.field)} · ${fact.value}` }),
            ),
        );
        products.disabled = selected.object_type !== 'product';
        products.required = selected.object_type === 'product';
      };
      predicate.addEventListener('change', fillFacts);
      fillFacts();
      const reason = field(form, '依据与适用条件', {
        tag: 'textarea',
        rows: 3,
        required: true,
        maxlength: 2000,
      });
      return { predicate, evidence, products, reason };
    },
    async ({ predicate, evidence, products, reason }) => {
      const definition = eligible.find((row) => row.predicate === predicate.value);
      const fact = state.knowledge.facts.find((row) => row.id === evidence.value);
      if (!fact) throw new Error('请先提取并核对相应资料字段，再建立关系。');
      const object =
        definition.object_type === 'product'
          ? entityPayload(state.entities.find((row) => entityKey(row) === products.value))
          : { type: definition.object_type, label: fact.value };
      await api('/graph/propose', {
        method: 'POST',
        body: {
          subject: entityPayload(entity),
          predicate: predicate.value,
          object,
          evidence: [{ entity: entityPayload(entity), fact_id: fact.id }],
          reason: reason.value,
          request_id,
        },
      });
      return '关系已保存为候选，请核对后确认。';
    },
    '保存候选关系',
  );
}

function graphReview(edge, action) {
  const request_id = requestId();
  return mutate(async () => {
    await api('/graph/review', {
      method: 'POST',
      body: { id: edge.id, action, reason: '在管理界面核对关系与来源后操作。', request_id },
    });
    $('action-dialog').close();
  }, '关系审核已保存。');
}

function openDialog(title, content) {
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren(content);
  if (!$('action-dialog').open) $('action-dialog').showModal();
}

function formDialog(title, lead, build, submit, submitLabel = '保存') {
  const form = el('form');
  if (lead) form.append(el('p', { class: 'dialog-lead', text: lead }));
  const controls = build(form);
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const cancel = button('取消', () => $('action-dialog').close());
  const save = el('button', { type: 'submit', class: 'button primary', text: submitLabel });
  form.append(error, el('div', { class: 'form-actions' }, cancel, save));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity() || save.disabled) return;
    error.hidden = true;
    save.disabled = true;
    cancel.disabled = true;
    $('dialog-close').disabled = true;
    const text = save.textContent;
    save.textContent = '正在提交…';
    form.setAttribute('aria-busy', 'true');
    try {
      const message = await submit(controls);
      if (!state.session) return;
      $('action-dialog').close();
      const refreshErrors = await refresh({ quiet: true });
      if (state.session)
        notify(
          `${message || '操作已保存。'}${refreshErrors?.length ? ' 部分列表未能更新，请点击刷新获取最新状态。' : ''}`,
          Boolean(refreshErrors?.length),
        );
    } catch (failure) {
      error.textContent = errorText(failure);
      error.hidden = false;
      error.scrollIntoView({ block: 'nearest' });
    } finally {
      save.disabled = false;
      cancel.disabled = false;
      $('dialog-close').disabled = false;
      save.textContent = text;
      form.removeAttribute('aria-busy');
    }
  });
  openDialog(title, form);
}

let inputSequence = 0;
function field(form, label, { tag = 'input', help, ...attributes } = {}) {
  const id = `form-field-${++inputSequence}`;
  const input = el(tag, { id, name: id, ...attributes });
  form.append(el('label', { for: id, text: label }), input);
  if (help) {
    const helpId = `${id}-help`;
    input.setAttribute('aria-describedby', helpId);
    form.append(el('p', { id: helpId, class: 'field-help', text: help }));
  }
  return input;
}
function checkField(form, label, checked = false) {
  const input = el('input', { type: 'checkbox', checked });
  form.append(el('label', { class: 'checkbox-label' }, input, el('span', { text: label })));
  return input;
}
function entitySelect(
  form,
  label,
  { allowAuto = false, selected = state.selectedEntity, extra = [] } = {},
) {
  const select = field(form, label, { tag: 'select', required: true });
  if (allowAuto) select.append(el('option', { value: '', text: '自动识别，稍后确认归属' }));
  const options = new Map(
    [...state.entities, ...extra].map((entity) => [entityKey(entity), entity]),
  );
  for (const [key, entity] of options)
    select.append(
      el('option', {
        value: key,
        text: `${entity.type === 'company' ? '企业' : '产品'} · ${entityLabel(entity)}`,
      }),
    );
  select.value = options.has(selected)
    ? selected
    : allowAuto
      ? ''
      : options.keys().next().value || '';
  if (allowAuto) select.required = false;
  return { select, get: () => options.get(select.value) };
}

function createEntityDialog() {
  formDialog(
    '添加企业或产品',
    '为对象建立独立的资料与学习记录。标识建立后用于关联资料，请使用稳定的业务编号。',
    (form) => {
      const type = field(form, '对象类型', { tag: 'select' });
      type.append(
        el('option', { value: 'company', text: '企业' }),
        el('option', { value: 'product', text: '产品' }),
      );
      const label = field(form, '显示名称', {
        required: true,
        maxlength: 200,
        placeholder: '例如：示例制造 / A100 保温杯',
      });
      const id = field(form, '稳定标识', {
        required: true,
        maxlength: 160,
        placeholder: '例如：example-company / a100',
        help: '同类对象的标识需唯一。',
      });
      const aliases = field(form, '别名（可选）', {
        tag: 'textarea',
        rows: 2,
        placeholder: '每行一个别名或型号，用于识别资料归属。',
      });
      const profile = field(form, '学习目标', { tag: 'select', required: true });
      const fillProfiles = () =>
        profile.replaceChildren(
          ...state.profiles
            .filter((row) => row.entity_type === type.value)
            .map((row) => el('option', { value: row.id, text: row.label })),
        );
      type.addEventListener('change', fillProfiles);
      fillProfiles();
      return { type, label, id, aliases, profile };
    },
    async ({ type, label, id, aliases, profile }) => {
      const entity = { type: type.value, id: id.value.trim(), label: label.value.trim() };
      await service.createEntity({
        entity,
        ...(profile.value ? { profile_id: profile.value } : {}),
        aliases: aliases.value
          .split(/[\n，,]/)
          .map((value) => value.trim())
          .filter(Boolean),
      });
      state.selectedEntity = entityKey(entity);
      state.knowledge = null;
      return '对象已添加，可以为它上传资料。';
    },
    '添加对象',
  );
}

async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 32768)
    binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
  return btoa(binary);
}

function uploadDialog(entity = null, question = null) {
  const id = requestId();
  formDialog(
    question ? '上传补充资料' : '上传原始资料',
    question
      ? `补充「${fieldLabel(question.field)}」所需的资料。新提取的事实仍需审核确认。`
      : '文件会保留原始版本和来源，并创建后台处理任务。自动识别的归属需要人工确认。',
    (form) => {
      const file = field(form, '选择文件', {
        type: 'file',
        required: true,
        help: '支持文本、图片、语音、PDF、Word、Excel 等。单个文件上限 20 MB；实际限制由服务决定。',
      });
      const target = entitySelect(form, '所属企业 / 产品', {
        allowAuto: !question,
        selected: entityKey(entity),
      });
      if (question) target.select.disabled = true;
      return { file, target };
    },
    async ({ file, target }) => {
      const selected = file.files[0];
      if (!selected) throw new Error('请选择一份文件。');
      if (selected.size > 20 * 1024 * 1024) throw new Error('文件超过 20 MB，请拆分后再上传。');
      if (!selected.size) throw new Error('文件为空，请选择包含内容的文件。');
      const selectedEntity = target.get();
      const result = await service.upload({
        filename: selected.name,
        media_type: selected.type || 'application/octet-stream',
        base64: await fileBase64(selected),
        ...(selectedEntity ? { entity: entityPayload(selectedEntity) } : {}),
        request_id: id,
        ...(question ? { question_id: question.id } : {}),
      });
      return result.job
        ? '资料已接收，处理任务已加入队列。可在任务记录中查看进度。'
        : '资料已接收，请查看资料状态与归属建议。';
    },
    '上传并处理',
  );
}

async function assignDialog(source) {
  if (!state.entities.length) {
    createEntityDialog();
    return;
  }
  let details;
  try {
    details = await service.source(source);
  } catch (error) {
    notify(errorText(error), true);
    return;
  }
  const grouped = new Map();
  for (const segment of details.parsed?.segments ?? []) {
    const key =
      segment.structure?.region_id ??
      (segment.locator?.page ? `page:${segment.locator.page}` : segment.id);
    if (!grouped.has(key)) grouped.set(key, { id: key, segment_ids: [], preview: '' });
    grouped.get(key).segment_ids.push(segment.id);
    grouped.get(key).preview = `${grouped.get(key).preview} ${segment.text}`.slice(0, 300);
  }
  formDialog(
    '指定资料归属',
    `将「${source.filename || source.source_id}」关联到企业或产品。系统会对该对象创建分析任务。`,
    (form) => ({
      ...entitySelect(form, '所属对象'),
      regions: regionFields(form, [...grouped.values()]),
    }),
    async (target) => {
      await service.assign({
        source_id: source.source_id,
        revision: source.revision,
        entity: entityPayload(target.get()),
        segment_ids: target.regions(),
      });
      return '资料归属已保存，分析任务已加入队列。';
    },
    '确认归属',
  );
}

function classificationDialog(item) {
  const extras = [...(item.candidates ?? []), ...(item.suggested_entities ?? [])]
    .map((candidate) => candidate.entity)
    .filter(Boolean);
  formDialog(
    '确认资料归属',
    item.filename || item.source_id,
    (form) => {
      if (item.reason) form.append(el('p', { class: 'subtle-note', text: item.reason }));
      for (const candidate of item.candidates ?? []) {
        const confidence = Number.isFinite(candidate.confidence)
          ? ` · ${Math.round(candidate.confidence * 100)}%`
          : '';
        form.append(
          el(
            'div',
            { class: 'evidence' },
            el('strong', { text: `建议：${entityLabel(candidate.entity)}${confidence}` }),
            el('p', {
              text:
                typeof candidate.evidence === 'string'
                  ? candidate.evidence
                  : valueText(candidate.evidence || '请根据原资料核对。'),
            }),
          ),
        );
      }
      if (!state.entities.length && !extras.length) {
        form.append(
          el('p', {
            class: 'form-error',
            text: '目前没有可用对象。请先关闭此窗口，到企业与产品添加对象。',
          }),
        );
      }
      const target = entitySelect(form, '确认所属对象', {
        extra: extras,
        selected: entityKey(extras[0]),
      });
      const regions = regionFields(form, item.regions ?? []);
      return { ...target, regions };
    },
    async (target) => {
      const entity = target.get();
      if (!entity) throw new Error('请选择企业或产品；没有可用对象时请先添加。');
      await service.classify({
        id: item.id,
        entity: entityPayload(entity),
        segment_ids: target.regions(),
      });
      return '资料归属已确认，后续分析请查看任务记录。';
    },
    '确认并处理',
  );
}

function retireDialog(source) {
  formDialog(
    '撤回资料来源',
    `撤回「${source.filename || source.source_id}」后，它将不再作为有效知识来源。相关知识和缺口会重新检查，历史记录保留。`,
    (form) =>
      field(form, '撤回原因', {
        tag: 'textarea',
        required: true,
        maxlength: 2000,
        placeholder: '例如：旧规格表已被新版本替代。',
      }),
    async (reason) => {
      await service.retire({
        source_id: source.source_id,
        revision: source.revision,
        reason: reason.value.trim(),
      });
      return '资料已撤回，相关知识与待补充事项已重新检查。';
    },
    '确认撤回',
  );
}

function locatorText(locator) {
  if (!locator) return '位置未提供';
  if (typeof locator === 'string') return locator;
  const entries = Object.entries(locator).filter(
    ([, value]) => value !== undefined && value !== null,
  );
  const labels = {
    page: '页',
    excerpt_page: '分段页',
    page_number: '页',
    line_start: '起始行',
    line_end: '结束行',
    start_line: '起始行',
    end_line: '结束行',
    sheet: '工作表',
    cell: '单元格',
    start: '起点',
    end: '终点',
    start_seconds: '起始秒',
    end_seconds: '结束秒',
    paragraph: '段落',
    kind: '类型',
    type: '类型',
  };
  return (
    entries
      .map(
        ([key, value]) =>
          `${labels[key] || key} ${typeof value === 'object' ? valueText(value) : value}`,
      )
      .join(' · ') || '位置未提供'
  );
}
function evidenceBlock(evidence) {
  return el(
    'section',
    { class: 'evidence' },
    el('strong', {
      text: `${evidence.document_origin?.filename || evidence.filename || evidence.source_id || '原始来源'} · 版本 ${evidence.source_revision ?? evidence.revision ?? '—'}`,
    }),
    el('p', { text: locatorText(evidence.locator) }),
    el('blockquote', { text: evidence.quote || '此证据未提供引用文字。' }),
    evidence.method ? el('p', { text: `解析方式：${evidence.method}` }) : null,
    evidence.sha256 ? el('p', { class: 'mono', text: `SHA-256 ${evidence.sha256}` }) : null,
  );
}
function evidenceDialog(fact) {
  const evidence = fact.evidence ?? [];
  openDialog(
    `${fieldLabel(fact.field)} · 来源证据`,
    el(
      'div',
      {},
      fact.value !== undefined
        ? el('p', { class: 'dialog-lead', text: valueText(fact.value) })
        : null,
      evidence.length
        ? evidence.map(evidenceBlock)
        : empty('没有附带原文证据', '人工回答或历史记录可能没有文件引用，请结合操作记录核对。'),
      fact.reason ? el('p', { class: 'subtle-note', text: `审核原因：${fact.reason}` }) : null,
      el(
        'div',
        { class: 'form-actions' },
        button('关闭', () => $('action-dialog').close()),
      ),
    ),
  );
}

async function sourceDialog(source) {
  const shell = el('div', { class: 'loading', text: '正在读取原始来源…' });
  openDialog('资料来源', shell);
  try {
    const data = await service.source(source);
    if (!$('action-dialog').open || !$('dialog-body').contains(shell)) return;
    const actual = data.source ?? source;
    const segments = data.parsed?.segments ?? [];
    $('dialog-body').replaceChildren(
      el(
        'div',
        {},
        el('p', { class: 'dialog-lead', text: actual.filename || actual.source_id }),
        el(
          'div',
          { class: 'facts-summary' },
          sourceState({ ...source, ...actual }),
          el('span', { text: `版本 ${revisionText(actual.revision)}` }),
          el('span', { text: entityLabel(source.entity) }),
        ),
        el('p', { class: 'mono', text: `来源 ${actual.source_id}` }),
        actual.sha256 ? el('p', { class: 'mono', text: `SHA-256 ${actual.sha256}` }) : null,
        data.analysis?.status
          ? el('p', { class: 'field-help', text: `分析状态：${data.analysis.status}` })
          : null,
        data.analysis?.missing_processors?.length
          ? el('p', {
              class: 'form-error',
              text: `尚缺解析能力：${data.analysis.missing_processors.join('、')}。服务配置完成后，可重新解析此文件。`,
            })
          : null,
        segments.length
          ? segments
              .slice(0, 100)
              .map((segment) =>
                el(
                  'section',
                  { class: 'evidence' },
                  el('p', { text: locatorText(segment.locator) }),
                  el('blockquote', { text: segment.text || segment.content || '' }),
                ),
              )
          : empty(
              '尚无可显示的解析内容',
              '请查看任务状态；扫描件、语音等资料可能需要相应解析服务。',
            ),
        segments.length > 100
          ? el('p', {
              class: 'field-help',
              text: `此处显示前 100 个片段，来源共 ${segments.length} 个片段。`,
            })
          : null,
        el(
          'div',
          { class: 'form-actions' },
          canOperate() && actual.active !== false
            ? button(
                '重新解析',
                () => retrySourceDialog({ ...actual, entity: source.entity }),
                'primary',
              )
            : null,
          button('关闭', () => $('action-dialog').close()),
        ),
      ),
    );
  } catch (error) {
    if ($('dialog-body').contains(shell))
      $('dialog-body').replaceChildren(
        el('p', { class: 'form-error', role: 'alert', text: errorText(error) }),
        el(
          'div',
          { class: 'form-actions' },
          button('关闭', () => $('action-dialog').close()),
        ),
      );
  }
}

function retrySourceDialog(source) {
  const id = requestId();
  formDialog(
    '重新解析资料',
    '使用当前已配置的服务重新读取原文件并提取信息。新结果仍需人工确认；任务会保留执行记录。',
    (form) => {
      form.append(
        el('p', { class: 'dialog-lead', text: source.filename || '当前问题对应的原始资料' }),
      );
    },
    async () => {
      await service.enqueue({
        kind: 'analyze',
        args: {
          source_id: source.source_id,
          revision: source.revision,
          ...(source.entity ? { entity: entityPayload(source.entity) } : {}),
          reparse: true,
        },
        request_id: id,
      });
      return '重新解析任务已加入队列，请在任务记录中查看结果。';
    },
    '重新解析',
  );
}

function reviewDialog(fact, action) {
  const labels = { confirm: '确认知识', reject: '拒绝候选知识', correct: '纠正知识' };
  const entity = currentEntity();
  const conflicting = (state.knowledge?.facts ?? []).some(
    (other) =>
      other.id !== fact.id &&
      other.field === fact.field &&
      ['candidate', 'confirmed'].includes(other.status) &&
      !other.stale &&
      valueText(other.value) !== valueText(fact.value),
  );
  const id = requestId();
  formDialog(
    labels[action],
    `${entityLabel(entity)} · ${fieldLabel(fact.field)}`,
    (form) => {
      form.append(
        el(
          'div',
          { class: 'evidence' },
          el('strong', { text: '当前提取内容' }),
          el('blockquote', { text: valueText(fact.value) }),
        ),
      );
      if (fact.evidence?.[0]) form.append(evidenceBlock(fact.evidence[0]));
      const value =
        action === 'correct'
          ? field(form, '正确内容', {
              tag: 'textarea',
              value: valueText(fact.value),
              required: true,
              help:
                typeof fact.value === 'object'
                  ? '此项为结构化内容，请保留有效的 JSON 格式。'
                  : '请写明单位、条件或适用版本。',
            })
          : null;
      const reason = field(form, action === 'confirm' ? '确认说明（可选）' : '原因', {
        tag: 'textarea',
        required: action !== 'confirm',
        maxlength: 4000,
        placeholder:
          action === 'correct'
            ? '说明原内容哪里不准确，以及正确依据。'
            : '补充核对依据，便于后续学习。',
      });
      const replace =
        action !== 'reject' &&
        (conflicting || (action === 'correct' && fact.status === 'confirmed'))
          ? checkField(form, '用此次确认结果替换该字段的其他已确认值，并保留历史。')
          : null;
      if (replace)
        replace.addEventListener('change', () => {
          reason.required = action !== 'confirm' || replace.checked;
        });
      return { value, reason, replace };
    },
    async ({ value, reason, replace }) => {
      let corrected;
      if (value) {
        corrected = value.value.trim();
        if (typeof fact.value === 'number') {
          corrected = Number(corrected);
          if (!Number.isFinite(corrected)) throw new Error('正确内容必须是有效数字。');
        }
        if (typeof fact.value === 'object') {
          try {
            corrected = JSON.parse(corrected);
          } catch {
            throw new Error('请输入有效的 JSON 内容。');
          }
        }
      }
      if (replace?.checked && !reason.value.trim()) throw new Error('替换已确认值需要填写原因。');
      await service.review({
        entity: entityPayload(entity),
        fact_id: fact.id,
        action,
        ...(value ? { value: corrected } : {}),
        reason: reason.value.trim(),
        request_id: id,
        ...(replace ? { replace: replace.checked } : {}),
      });
      return action === 'correct'
        ? '纠正已保存，并记录为后续学习的依据。'
        : action === 'confirm'
          ? '知识已确认。'
          : '候选知识已拒绝，审核原因已保留。';
    },
    labels[action],
  );
}

function answerDialog(question) {
  const entity = currentEntity();
  const id = requestId();
  formDialog(
    '补充回答',
    question.question || question.text,
    (form) => {
      if (question.why) form.append(el('p', { class: 'subtle-note', text: question.why }));
      const answer = field(form, '你的回答', {
        tag: 'textarea',
        required: true,
        rows: 5,
        maxlength: 16000,
        placeholder: '请尽量说明准确值、单位、适用条件与依据。',
      });
      const reason = field(form, '依据或说明（可选）', {
        tag: 'textarea',
        rows: 2,
        maxlength: 4000,
      });
      const replace =
        question.reason === 'conflict'
          ? checkField(form, '以此回答替换该字段已有确认值，并保留历史。')
          : null;
      if (replace)
        replace.addEventListener('change', () => {
          reason.required = replace.checked;
        });
      return { answer, reason, replace };
    },
    async ({ answer, reason, replace }) => {
      if (replace?.checked && !reason.value.trim())
        throw new Error('替换已确认值需要填写依据或说明。');
      await service.answer({
        entity: entityPayload(entity),
        question_id: question.id,
        answer: answer.value.trim(),
        reason: reason.value.trim(),
        request_id: id,
        ...(replace ? { replace: replace.checked } : {}),
      });
      return '回答已记录，待补充事项已重新检查。';
    },
    '提交回答',
  );
}

function deferDialog(question) {
  const entity = currentEntity();
  formDialog(
    '暂缓这个问题',
    '问题会保留在暂缓事项中，不会被视为已完成。获得信息后可以恢复处理。',
    (form) =>
      field(form, '暂缓原因', {
        tag: 'textarea',
        required: true,
        maxlength: 2000,
        placeholder: '例如：需要等待工厂确认，预计下周补充。',
      }),
    async (reason) => {
      await service.defer({
        entity: entityPayload(entity),
        question_id: question.id,
        reason: reason.value.trim(),
      });
      return '问题已暂缓，仍保留在未完成事项中。';
    },
    '暂缓处理',
  );
}

async function mutate(action, message) {
  const generation = state.generation;
  try {
    await action();
    if (generation !== state.generation || !state.session) return;
    const errors = await refresh({ quiet: true });
    if (state.session)
      notify(
        `${message}${errors?.length ? ' 部分列表未能更新，请点击刷新获取最新状态。' : ''}`,
        Boolean(errors?.length),
      );
  } catch (error) {
    if (state.session && generation === state.generation) notify(errorText(error), true);
  }
}
function startJob(kind) {
  return mutate(
    () => service.enqueue({ kind, args: {}, request_id: requestId() }),
    `${jobLabel(kind)}任务已加入队列。请在任务记录中查看实际结果。`,
  );
}
function jobActionDialog(job, action) {
  const cancel = action === 'cancel';
  formDialog(
    cancel ? '取消任务' : '重试任务',
    cancel
      ? '排队任务会停止执行。运行中的任务会在下一个安全检查点响应取消；已完成的步骤会保留。'
      : '服务会再次执行这个任务，执行结果会记录在任务详情中。',
    (form) => {
      form.append(el('p', { class: 'mono', text: job.id }));
    },
    async () => {
      if (cancel) await service.cancelJob(job.id);
      else await service.retryJob(job.id);
      return cancel
        ? '取消请求已提交，请查看最新任务状态。'
        : '重试请求已提交，请查看最新任务状态。';
    },
    cancel ? '确认取消' : '开始重试',
  );
}
function jobDialog(job) {
  openDialog(
    '任务详情',
    el(
      'div',
      {},
      el('p', { class: 'dialog-lead', text: jobLabel(job.kind) }),
      el(
        'div',
        { class: 'facts-summary' },
        jobBadge(job),
        el('span', { text: `尝试 ${job.attempts ?? 0} 次` }),
      ),
      el('p', { class: 'mono', text: job.id }),
      el('p', {
        class: 'field-help',
        text: `创建 ${timeText(job.created_at)} · 更新 ${timeText(job.updated_at)}`,
      }),
      job.error_code ? el('p', { class: 'form-error', text: `错误代码：${job.error_code}` }) : null,
      job.result
        ? el(
            'details',
            { class: 'inline-details', open: true },
            el('summary', { text: '执行结果' }),
            el('pre', { class: 'raw-data', text: valueText(job.result) }),
          )
        : el('p', { class: 'field-help', text: '任务尚未返回执行结果。' }),
      el(
        'div',
        { class: 'form-actions' },
        button('关闭', () => $('action-dialog').close()),
      ),
    ),
  );
}

function scheduleDialog(schedule) {
  formDialog(
    '设置定期同步',
    '服务运行期间会按计划同步资料库。后台计划独立于本页面运行。',
    (form) =>
      field(form, '同步间隔（分钟）', {
        type: 'number',
        min: 1,
        max: 10080,
        step: 1,
        value: Math.max(1, Math.round((schedule?.intervalMs || 3600000) / 60000)),
        required: true,
        help: '可设置 1 分钟至 7 天。建议根据资料更新频率选择。',
      }),
    async (interval) => {
      const minutes = Number(interval.value);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080)
        throw new Error('同步间隔应为 1 至 10080 之间的整数。');
      await service.saveSchedule({
        id: 'library-sync',
        kind: 'sync',
        args: {},
        intervalMs: minutes * 60000,
        enabled: true,
      });
      return `自动同步已启用，每 ${minutes} 分钟执行一次。`;
    },
    '保存并启用',
  );
}
function scheduleDisableDialog(schedule) {
  formDialog(
    '停用定期同步',
    '停用后不再自动创建同步任务，已有任务与知识记录保留。你仍可以手动同步。',
    () => null,
    async () => {
      await service.saveSchedule({
        id: 'library-sync',
        kind: 'sync',
        args: {},
        intervalMs: schedule.intervalMs,
        enabled: false,
      });
      return '定期同步已停用。';
    },
    '确认停用',
  );
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('login-submit').disabled) return;
  const token = $('access-token').value.trim();
  if (!token) return;
  state.token = token;
  $('login-submit').disabled = true;
  $('login-error').hidden = true;
  try {
    state.session = await service.session();
    $('access-token').value = '';
    $('login').hidden = true;
    $('workspace').hidden = false;
    const initial = location.hash.slice(1);
    state.page = pages[initial] ? initial : 'overview';
    await refresh({ quiet: true });
    $('main').focus();
  } catch (error) {
    state.token = '';
    state.session = null;
    $('login-error').textContent = errorText(error);
    $('login-error').hidden = false;
  } finally {
    $('login-submit').disabled = false;
  }
});
$('refresh').addEventListener('click', () => refresh());
$('logout').addEventListener('click', () => endSession());
$('dialog-close').addEventListener('click', () => $('action-dialog').close());
$('action-dialog').addEventListener('cancel', (event) => {
  if ($('dialog-close').disabled) event.preventDefault();
});
$('action-dialog').addEventListener('close', () => {
  $('dialog-body').replaceChildren();
});
window.addEventListener('hashchange', () => {
  if (state.session) navigate(location.hash.slice(1));
});
window.addEventListener('pagehide', () => endSession());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.session && !state.loading && !$('action-dialog').open)
    refresh({ quiet: true });
});
setInterval(() => {
  if (
    !state.session ||
    state.loading ||
    document.hidden ||
    $('action-dialog').open ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
  )
    return;
  if (
    state.jobs.some((job) =>
      ['queued', 'running', 'retrying', 'retry_wait', 'cancel_requested'].includes(job.status),
    )
  )
    refresh({ quiet: true });
}, 5000);
