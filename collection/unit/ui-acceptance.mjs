// End-to-end UI acceptance with real HTTP, SQLite, and queue boundaries.
// Only extraction is deterministic; no production services or data are used.
import { chromium, expect } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { prepareBrochure } from '../agent/brochure.mjs';
import { importBrochure } from './brochure.mjs';
import { createUnitServer } from './server.mjs';
import { createUnitWorker } from './worker.mjs';
const directory = await mkdtemp(join(tmpdir(), 'buyersite-ui-fixture-'));
const screenshotDir =
  process.env.KNOWLEDGE_UI_ARTIFACT_DIR ||
  (await mkdtemp(join(tmpdir(), 'buyersite-ui-artifacts-')));
await mkdir(screenshotDir, { recursive: true });
const token = randomUUID() + randomUUID();
const viewer = randomUUID() + randomUUID();
const operator = randomUUID() + randomUUID();
const requirements = [
  {
    field: 'product.material',
    label: '材质',
    priority: 100,
    question: '这个型号使用什么材质？',
    why: '材质应与当前规格一致。',
    requested_materials: ['产品规格说明'],
  },
  {
    field: 'product.moq',
    label: '起订量',
    priority: 90,
    question: '这个型号的起订量是多少？',
    why: '需要注明数量与单位。',
    requested_materials: ['起订量说明'],
  },
  {
    field: 'product.lead_time',
    label: '交期',
    priority: 80,
    question: '标准订单的交期是多少？',
    why: '需要说明适用条件。',
    requested_materials: ['交付周期说明'],
  },
];
const provider = {
  extract: async ({ segments }) => {
    const facts = [];
    for (const [field, pattern] of [
      ['product.material', /材质[:：]\s*([^\n]+)/],
      ['product.moq', /起订量[:：]\s*([^\n]+)/],
    ]) {
      const segment = segments.find((item) => pattern.test(item.text));
      if (segment)
        facts.push({
          field,
          value: segment.text.match(pattern)[1].trim(),
          confidence: 0.92,
          evidence: [{ segment_id: segment.id, quote: segment.text }],
        });
    }
    return { facts, questions: [] };
  },
};
const server = createUnitServer({
  databasePath: join(directory, 'test.sqlite'),
  enterpriseId: 'ui-acceptance-fixture',
  tokens: [
    { token, actorId: '测试审核员', role: 'reviewer' },
    { token: viewer, actorId: '测试观察员', role: 'viewer' },
    { token: operator, actorId: '测试操作员', role: 'operator' },
  ],
  provider,
  requirements,
});
const worker = createUnitWorker({
  jobs: server.jobs,
  createUnit: server.createWorkerUnit,
  workerId: 'ui-test-worker',
});
const url = await server.listen({ port: 0 });
const browser = await chromium.launch({
  ...(process.env.KNOWLEDGE_UI_CHROMIUM_PATH
    ? { executablePath: process.env.KNOWLEDGE_UI_CHROMIUM_PATH }
    : {}),
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
context.setDefaultTimeout(15_000);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const report = [];
const layouts = [];
function checked(name) {
  report.push(name);
  console.log('PASS ' + name);
}
async function runQueuedKind(kind) {
  const job = server.jobs.listJobs().find((row) => row.kind === kind);
  assert.ok(job, `Expected a queued ${kind} job`);
  for (
    let attempt = 0;
    attempt < 10 && server.jobs.getJob(job.id).status !== 'succeeded';
    attempt++
  )
    await worker.runOnce();
  assert.equal(server.jobs.getJob(job.id).status, 'succeeded');
}
async function nav(name) {
  const keys = {
    工作概览: 'overview',
    资料库: 'materials',
    企业与产品: 'entities',
    待补充: 'questions',
    学习访谈: 'interview',
    知识关系: 'graph',
    任务记录: 'jobs',
    运行设置: 'settings',
  };
  await page.locator(`#navigation a[href="#${keys[name]}"]`).click();
}
async function refresh() {
  await page.locator('#refresh').click();
  await expect(page.locator('#refresh')).toBeEnabled();
}
async function login(value) {
  await page.locator('#access-token').fill(value);
  await page.locator('#login-submit').click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#refresh')).toBeEnabled();
}
async function upload(name, content, { auto = false } = {}) {
  await page
    .getByRole('button', { name: /^(补充资料|上传资料)$/ })
    .first()
    .click();
  await page
    .getByLabel('选择文件')
    .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  if (auto) await page.getByLabel('所属企业 / 产品').selectOption('');
  await page.getByRole('button', { name: '上传并处理', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await worker.runOnce();
  await refresh();
}
try {
  await page.goto(url);
  await page.screenshot({ path: join(screenshotDir, 'login-desktop.png'), fullPage: true });
  await page.locator('#access-token').fill('invalid-token');
  await page.locator('#login-submit').click();
  await expect(page.locator('#login-error')).toContainText('访问令牌无效');
  checked('invalid token produces an explicit Chinese authentication error');
  await login(token);
  await expect(page.getByText('尚无任务', { exact: true })).toBeVisible();
  checked('reviewer login and real empty-state API load');
  await nav('企业与产品');
  await page.getByRole('button', { name: '添加企业 / 产品', exact: true }).first().click();
  await page.getByLabel('对象类型').selectOption('product');
  await page.getByLabel('显示名称').fill('A100 真空保温杯');
  await page.getByLabel('稳定标识').fill('A100');
  await page.getByLabel('别名（可选）').fill('轻量旅行杯\nA100 Cup');
  await page.getByRole('button', { name: '添加对象', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.locator('.entity-heading h2')).toHaveText('A100 真空保温杯');
  checked('create entity with stable ID and aliases through real API');
  await upload(
    'A100-specification.txt',
    '型号：A100\n材质：304 不锈钢\n起订量：500 件\n备注：<img src=x onerror="window.uiInjection=true">',
  );
  await expect(page.locator('.fact')).toHaveCount(2);
  await expect(page.locator('.entity-option[aria-pressed="true"]')).toHaveCount(1);
  checked('upload text, durable worker extraction, selected entity preserved');
  await nav('资料库');
  await page
    .locator('tr')
    .filter({ hasText: 'A100-specification.txt' })
    .getByRole('button', { name: '查看', exact: true })
    .click();
  await expect(page.locator('#dialog-body')).toContainText(
    '<img src=x onerror="window.uiInjection=true">',
  );
  await expect(page.locator('#dialog-body img')).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.uiInjection), undefined);
  await page.getByRole('button', { name: '重新解析', exact: true }).click();
  await page.getByRole('button', { name: '重新解析', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  const reparseJob = server.jobs.listJobs().find((job) => job.args.reparse === true);
  assert.ok(reparseJob, 'Recovery must bypass the cached parse');
  await worker.runOnce();
  await refresh();
  checked('literal HTML source text is inert and retry requests reparse:true');
  await nav('企业与产品');
  const material = page
    .locator('.fact')
    .filter({ has: page.locator('.fact-field', { hasText: '材质' }) });
  await material.getByRole('button', { name: '查看证据 · 1' }).click();
  await expect(page.locator('#dialog-body')).toContainText('304 不锈钢');
  await expect(page.locator('#dialog-body img')).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.uiInjection), undefined);
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  checked('source evidence is rendered safely as text, no DOM execution');
  await material.getByRole('button', { name: '确认', exact: true }).click();
  await page.getByRole('button', { name: '确认知识', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(material.getByText('已确认', { exact: true })).toBeVisible();
  checked('candidate fact confirmation persisted');
  const moq = page
    .locator('.fact')
    .filter({ has: page.locator('.fact-field', { hasText: '起订量' }) });
  await moq.getByRole('button', { name: '纠正', exact: true }).click();
  await page.getByLabel('正确内容', { exact: true }).fill('600 件');
  await page.getByLabel('原因', { exact: true }).fill('此包装版本按每箱 100 件、至少 6 箱起订。');
  await page.getByRole('button', { name: '纠正知识', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.locator('.fact-value', { hasText: '600 件' })).toBeVisible();
  checked('correction saves new value and reason');
  await nav('待补充');
  const lead = page.locator('.question').filter({ hasText: '标准订单的交期是多少' });
  await lead.getByRole('button', { name: '补充回答' }).click();
  await page.getByLabel('你的回答').fill('标准订单在确认包装后 15 天交付。');
  await page.getByRole('button', { name: '提交回答' }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.locator('.conversation-message.user')).toContainText(['补充资料', '15 天']);
  checked('question answer updates gaps and persistent conversation');
  await page.screenshot({ path: join(screenshotDir, 'questions-desktop.png'), fullPage: true });
  await nav('企业与产品');
  await upload('A100-older-specification.txt', '型号：A100\n材质：201 不锈钢\n起订量：600 件');
  await nav('待补充');
  await expect(page.locator('.question').getByText('资料冲突', { exact: true })).toBeVisible();
  await nav('资料库');
  const oldRow = page.locator('tr').filter({ hasText: 'A100-older-specification.txt' });
  await oldRow.getByRole('button', { name: '撤回', exact: true }).click();
  await page.getByLabel('撤回原因').fill('此旧规格已停用，保留当前 304 不锈钢版本。');
  await page.getByRole('button', { name: '确认撤回' }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(oldRow.getByText('已撤回', { exact: true })).toBeVisible();
  checked('cross-source conflict is visible and source retirement updates lifecycle');
  await nav('待补充');
  await expect(page.locator('.question').getByText('资料冲突', { exact: true })).toHaveCount(0);
  await nav('资料库');
  checked('retired conflicting source no longer blocks the current knowledge');
  await upload('Unassigned-notes.txt', '材质：陶瓷\n起订量：200 件', { auto: true });
  await expect(page.getByText('需要确认资料归属', { exact: true })).toBeVisible();
  const unassigned = page.locator('tr').filter({ hasText: 'Unassigned-notes.txt' });
  await unassigned.getByRole('button', { name: '查看', exact: true }).click();
  await expect(page.locator('#dialog-body')).toContainText('陶瓷');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '确认归属', exact: true }).click();
  await page.getByRole('button', { name: '确认并处理' }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await worker.runOnce();
  await refresh();
  checked('automatic classification proposal, unassigned source inspection, explicit assignment');
  await page.screenshot({ path: join(screenshotDir, 'materials-desktop.png'), fullPage: true });
  await nav('企业与产品');
  const retained = page
    .locator('.fact')
    .filter({ has: page.locator('.fact-value', { hasText: '304 不锈钢' }) });
  await retained.getByRole('button', { name: '保留此值', exact: true }).click();
  await page.getByLabel('确认说明（可选）').fill('已核对当前版本，陶瓷说明属于另一产品。');
  await page.locator('#dialog-body input[type="checkbox"]').check();
  await page.getByRole('button', { name: '确认知识', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(retained.getByRole('button', { name: '保留此值', exact: true })).toHaveCount(0);
  checked('explicit retain with replace and reason resolves a conflicting candidate');
  await nav('待补充');
  const openQuestion = page.locator('.question').first();
  await openQuestion.getByRole('button', { name: '暂时无法回答' }).click();
  await page.getByLabel('暂缓原因').fill('等待工厂核实后补充。');
  await page.getByRole('button', { name: '暂缓处理' }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.getByRole('button', { name: '恢复处理' })).toBeVisible();
  await page.getByRole('button', { name: '恢复处理' }).click();
  await expect(page.getByRole('button', { name: '恢复处理' })).toHaveCount(0);
  checked('question defer and resume');
  await nav('运行设置');
  await page.getByRole('button', { name: '启用自动同步' }).click();
  await page.getByLabel('同步间隔（分钟）').fill('60');
  const unavailableRoute = async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'TEST_UNAVAILABLE', message: '测试服务暂不可用，请重试。' },
        }),
      });
    } else await route.continue();
  };
  await page.route('**/v1/schedules', unavailableRoute);
  await page.getByRole('button', { name: '保存并启用' }).click();
  await expect(page.locator('#action-dialog')).toBeVisible();
  await expect(page.locator('#dialog-body .form-error')).toContainText('测试服务暂不可用');
  await expect(page.getByLabel('同步间隔（分钟）')).toHaveValue('60');
  assert.equal(server.jobs.listSchedules().length, 0);
  await page.unroute('**/v1/schedules', unavailableRoute);
  checked('failed mutation stays open, preserves input, and cannot report success');
  await page.getByRole('button', { name: '保存并启用' }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.getByText('每 60 分钟执行一次', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '停用', exact: true }).click();
  await page.getByRole('button', { name: '确认停用', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.getByText('当前未开启定期同步', { exact: true })).toBeVisible();
  checked('schedule enable and disable persisted');
  await page.getByRole('button', { name: '立即同步一次' }).click();
  await expect(page.locator('#notice')).toContainText('任务已加入队列');
  await nav('任务记录');
  const syncRow = page.locator('tr').filter({ hasText: '同步资料库' }).first();
  await syncRow.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '确认取消', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(syncRow.getByText('已取消', { exact: true })).toBeVisible();
  await syncRow.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('button', { name: '开始重试', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(syncRow.getByText('排队中', { exact: true })).toBeVisible();
  checked('durable queued job cancellation and explicit retry');
  await nav('企业与产品');
  await page.getByRole('button', { name: '添加企业 / 产品', exact: true }).first().click();
  await page.getByLabel('对象类型').selectOption('product');
  await page.getByLabel('显示名称').fill('B200 访谈样品');
  await page.getByLabel('稳定标识').fill('B200');
  await page.getByLabel('学习目标', { exact: true }).selectOption('product.application');
  await page.getByRole('button', { name: '添加对象', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await nav('学习访谈');
  await page.getByRole('button', { name: '学习目标与别名', exact: true }).click();
  await expect(page.getByLabel('学习目标', { exact: true })).toHaveValue('product.application');
  await page.getByLabel('已确认的别名').fill('访谈乙型');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await page.getByRole('button', { name: '开始新访谈', exact: true }).click();
  await expect(page.getByRole('button', { name: '回答这个问题' })).toBeVisible();
  await page.getByRole('button', { name: '回答这个问题' }).click();
  await page.getByLabel('你的回答', { exact: true }).fill('材质：铝合金，标准版本');
  await page.getByRole('button', { name: '提交回答', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  const interviewJob = server.jobs.listJobs().find((job) => job.args.entity?.id === 'B200');
  assert.ok(interviewJob);
  for (
    let attempt = 0;
    attempt < 5 && server.jobs.getJob(interviewJob.id).status !== 'succeeded';
    attempt++
  )
    await worker.runOnce();
  assert.equal(server.jobs.getJob(interviewJob.id).status, 'succeeded');
  await page.getByRole('button', { name: '更新进度 / 下一问', exact: true }).click();
  await expect(page.getByRole('button', { name: '核对候选知识', exact: true })).toBeVisible();
  checked('goal selection, alias editing, and interview answer become a durable candidate review');
  await page.getByRole('button', { name: '核对候选知识', exact: true }).click();
  await expect(page.locator('.fact-value', { hasText: '铝合金，标准版本' })).toBeVisible();
  await page
    .locator('.fact')
    .filter({ hasText: '铝合金，标准版本' })
    .getByRole('button', { name: '确认', exact: true })
    .click();
  await page.getByRole('button', { name: '确认知识', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await nav('学习访谈');
  await page.getByRole('button', { name: '更新进度 / 下一问', exact: true }).click();
  await expect(page.getByRole('heading', { name: /这个型号的起订量是多少/ })).toBeVisible();
  await page.getByRole('button', { name: '暂停访谈', exact: true }).click();
  await expect(page.getByRole('button', { name: '继续访谈', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '继续访谈', exact: true }).click();
  await expect(page.getByRole('button', { name: '回答这个问题' })).toBeVisible();
  await page.getByRole('button', { name: '查看学习记忆', exact: true }).click();
  await expect(page.locator('#dialog-body')).toContainText('访谈乙型');
  await expect(page.locator('#dialog-body')).toContainText('铝合金');
  await page.locator('#dialog-close').click();
  checked('review advances interview; pause/resume and separated learning memory are usable');
  await page.getByRole('button', { name: '暂时不知道', exact: true }).click();
  await expect(page.getByRole('button', { name: '继续访谈', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '继续访谈', exact: true }).click();
  await expect(page.getByRole('heading', { name: /这个型号的起订量是多少/ })).toBeVisible();
  checked('unknown answer pauses without losing the unanswered question and can resume');
  await page.screenshot({ path: join(screenshotDir, 'interview-desktop.png'), fullPage: true });
  const failedInterviewList = async (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: false,
        error: { code: 'TEST_UNAVAILABLE', message: 'Fixture list unavailable' },
      }),
    });
  await page.route('**/v1/interviews?entity=product%3AA100', failedInterviewList);
  await page.getByLabel('选择企业或产品', { exact: true }).selectOption('product:A100');
  await expect(page.getByRole('button', { name: '回答这个问题' })).toHaveCount(0);
  await expect(page.locator('#content')).not.toContainText('铝合金，标准版本');
  await page.unroute('**/v1/interviews?entity=product%3AA100', failedInterviewList);
  await page.getByLabel('选择企业或产品', { exact: true }).selectOption('product:B200');
  await expect(page.getByRole('button', { name: '回答这个问题' })).toBeVisible();
  let releaseInterview;
  let interviewHeld = false;
  let finishInterview;
  let delayedFailure;
  const finishedInterview = new Promise((resolve) => {
    finishInterview = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseInterview = resolve;
  });
  const delayedInterview = async (route) => {
    const response = await route.fetch();
    interviewHeld = true;
    await gate;
    try {
      await route.fulfill({ response });
    } catch (error) {
      delayedFailure = error;
    } finally {
      finishInterview();
    }
  };
  await page.route('**/v1/interview?session_id=*', delayedInterview);
  const selectedInterview = await page.getByLabel('选择访谈记录', { exact: true }).inputValue();
  await page.getByLabel('选择访谈记录', { exact: true }).selectOption(selectedInterview);
  await expect.poll(() => interviewHeld).toBe(true);
  await page.getByLabel('选择企业或产品', { exact: true }).selectOption('product:A100');
  await expect(page.getByRole('button', { name: '回答这个问题' })).toHaveCount(0);
  releaseInterview();
  await finishedInterview;
  assert.equal(delayedFailure, undefined);
  await page.unroute('**/v1/interview?session_id=*', delayedInterview);
  await expect(page.locator('#content')).not.toContainText('铝合金，标准版本');
  await page.getByLabel('选择企业或产品', { exact: true }).selectOption('product:B200');
  await expect(page.getByRole('button', { name: '回答这个问题' })).toBeVisible();
  checked('switching entities clears interviews even on list failure or a late detail response');
  await nav('知识关系');
  await expect(page.locator('tr').filter({ hasText: '铝合金，标准版本' })).toBeVisible();
  await page.getByRole('button', { name: '添加有依据的关系' }).click();
  await page
    .getByLabel('依据与适用条件', { exact: true })
    .fill('从当前确认的材质说明建立完整描述。');
  await page.getByRole('button', { name: '保存候选关系' }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  const candidateRelation = page.locator('tr').filter({ hasText: '待确认' });
  await candidateRelation.getByRole('button', { name: '查看依据' }).click();
  await page.getByRole('button', { name: '确认关系', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(
    page.locator('tr').filter({ hasText: '已确认' }).getByText('已确认', { exact: true }),
  ).toBeVisible();
  await page
    .locator('tr')
    .filter({ has: page.getByText('已确认', { exact: true }) })
    .getByRole('button', { name: '查看依据' })
    .click();
  await page.getByRole('button', { name: '撤回关系', exact: true }).click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.locator('tr').getByText('已撤回', { exact: true })).toBeVisible();
  checked(
    'knowledge relationships preserve complete conditions and support proposal, confirmation, withdrawal',
  );
  await page.screenshot({ path: join(screenshotDir, 'graph-desktop.png'), fullPage: true });
  await nav('运行设置');
  await page.getByRole('button', { name: '运行合成流程验证', exact: true }).click();
  await expect(page.locator('#notice')).toContainText('任务已加入队列');
  await runQueuedKind('evaluate');
  await refresh();
  await expect(page.getByText(/6\/6 样例完全匹配/)).toBeVisible();
  await page.getByRole('button', { name: '检查配置与连接', exact: true }).click();
  await expect(page.locator('#notice')).toContainText('任务已加入队列');
  await runQueuedKind('diagnose');
  await refresh();
  await expect(page.getByText('OCR 语言包', { exact: true })).toBeVisible();
  await expect(page.getByText('已配置，尚未验证可用', { exact: true })).toBeVisible();
  checked('queued evaluation and honest local/remote diagnostic status are visible');
  await page.screenshot({ path: join(screenshotDir, 'diagnostics-desktop.png'), fullPage: true });

  // A generated 300-page document exercises real excerpt provenance and layout.
  // Nothing here comes from an uploaded enterprise document or a live provider.
  const brochureName =
    '合成测试专用企业资料—浴室柜系列产品规格与材料说明（跨页证据和移动端显示验收）2026.pdf';
  const brochurePath = join(directory, brochureName);
  execFileSync(
    process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3',
    [
      '-c',
      `import fitz,sys
with fitz.open() as document:
 for number in range(1,301):
  page=document.new_page()
  page.insert_text((72,72), 'SYNTHETIC ACCEPTANCE PAGE '+str(number))
  if number==270:
   page.insert_text((72,110), '材质：合成钢材，限定测试版本', fontname='china-s', fontsize=12)
 document.save(sys.argv[1])`,
      brochurePath,
    ],
    { timeout: 30_000, maxBuffer: 1024 * 1024 },
  );
  const preparedBrochure = await prepareBrochure({
    path: brochurePath,
    outputDir: join(directory, 'prepared-brochure'),
    batchPages: 20,
    python: process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3',
  });
  const brochureUnit = server.createWorkerUnit({ actorId: '合成画册操作员' });
  let brochurePart;
  try {
    const imported = await importBrochure({
      unit: brochureUnit,
      directory: preparedBrochure.directory,
      python: process.env.CODEX_PRIMARY_RUNTIME_PYTHON || 'python3',
    });
    assert.equal(imported.parts.length, 15);
    const pending = () =>
      imported.parts.some((part) => server.jobs.getJob(part.job_id).status !== 'succeeded');
    for (let attempt = 0; attempt < 40 && pending(); attempt++) await worker.runOnce();
    assert.equal(pending(), false, 'Every synthetic excerpt must finish its real intake job');
    brochurePart = imported.parts.find((part) => part.start_page === 261);
    assert.ok(brochurePart);
    const brochureEntity = { type: 'product', id: 'C300', label: 'C300 合成画册验收样品' };
    brochureUnit.registerEntity({ entity: brochureEntity });
    const assignment = brochureUnit.assignSource({
      ...brochurePart,
      entity: brochureEntity,
      segment_ids: ['p270'],
    });
    for (
      let attempt = 0;
      attempt < 10 && server.jobs.getJob(assignment.job.id).status !== 'succeeded';
      attempt++
    )
      await worker.runOnce();
    assert.equal(server.jobs.getJob(assignment.job.id).status, 'succeeded');
    assert.equal(brochureUnit.consumerKnowledge(brochureEntity).facts.length, 0);
  } finally {
    brochureUnit.close();
  }
  await refresh();
  await nav('资料库');
  await page.getByLabel('搜索资料', { exact: true }).fill('跨页证据和移动端显示验收');
  await expect(page.locator('section[aria-label="资料列表"] tbody tr')).toHaveCount(15);
  await page.getByLabel('搜索资料', { exact: true }).fill('PDF 第 261–280 页');
  const brochureRow = page.locator('section[aria-label="资料列表"] tbody tr');
  await expect(brochureRow).toHaveCount(1);
  await expect(brochureRow.locator('strong')).toHaveText(`${brochureName} · PDF 第 261–280 页`);
  await brochureRow.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, 'brochure-materials-desktop.png') });
  checked(
    'synthetic 300-page brochure is searchable by its long Chinese original name and original page range',
  );
  await brochureRow.getByRole('button', { name: '查看', exact: true }).click();
  const brochureSourceEvidence = page
    .locator('#dialog-body .evidence')
    .filter({ hasText: 'SYNTHETIC ACCEPTANCE PAGE 270' });
  await expect(brochureSourceEvidence).toContainText('页 270 · 分段页 10');
  await expect(brochureSourceEvidence).toContainText('合成钢材');
  await brochureSourceEvidence.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, 'brochure-source-desktop.png') });
  checked('real parsed brochure source shows original page 270 and excerpt page 10 together');
  await page.locator('#dialog-close').click();
  await nav('企业与产品');
  await page.locator('.entity-option').filter({ hasText: 'C300 合成画册验收样品' }).click();
  const brochureFact = page.locator('.fact').filter({ hasText: '合成钢材，限定测试版本' });
  await expect(brochureFact.getByRole('button', { name: '确认', exact: true })).toBeVisible();
  await brochureFact.getByRole('button', { name: '查看证据 · 1', exact: true }).click();
  await expect(page.locator('#dialog-body .evidence strong')).toContainText(brochureName);
  await expect(page.locator('#dialog-body .evidence')).toContainText('页 270 · 分段页 10');
  await page.screenshot({ path: join(screenshotDir, 'brochure-evidence-desktop.png') });
  checked(
    'brochure candidate evidence uses the original filename and both page numbers without automatic confirmation',
  );
  await page.setViewportSize({ width: 360, height: 800 });
  const assertDialogFits = async () => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 360), true);
    assert.equal(
      await page
        .locator('#dialog-body')
        .evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      true,
    );
  };
  await assertDialogFits();
  await page.screenshot({ path: join(screenshotDir, 'brochure-evidence-mobile.png') });
  await page.locator('#dialog-close').click();
  await nav('资料库');
  await brochureRow.scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 360), true);
  await page.screenshot({ path: join(screenshotDir, 'brochure-materials-mobile.png') });
  await brochureRow.getByRole('button', { name: '查看', exact: true }).click();
  await brochureSourceEvidence.scrollIntoViewIfNeeded();
  await assertDialogFits();
  await expect(brochureSourceEvidence).toContainText('页 270 · 分段页 10');
  await page.screenshot({ path: join(screenshotDir, 'brochure-source-mobile.png') });
  await page.locator('#dialog-close').click();
  await page.getByLabel('搜索资料', { exact: true }).fill('');
  checked(
    'long original brochure names and original/excerpt page evidence fit 360px materials and dialogs',
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await nav('企业与产品');
  await page.locator('.entity-option').filter({ hasText: 'B200 访谈样品' }).click();
  await nav('工作概览');
  await page.screenshot({ path: join(screenshotDir, 'overview-desktop.png'), fullPage: true });
  await nav('企业与产品');
  await page.screenshot({ path: join(screenshotDir, 'knowledge-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 360, height: 800 });
  for (const name of [
    '工作概览',
    '资料库',
    '企业与产品',
    '待补充',
    '学习访谈',
    '知识关系',
    '任务记录',
    '运行设置',
  ]) {
    await nav(name);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(360);
    layouts.push({
      page: name,
      viewport_width: 360,
      document_width: await page.evaluate(() => document.documentElement.scrollWidth),
    });
  }
  await nav('企业与产品');
  await page.screenshot({ path: join(screenshotDir, 'knowledge-mobile.png'), fullPage: true });
  await nav('学习访谈');
  await page.screenshot({ path: join(screenshotDir, 'interview-mobile.png'), fullPage: true });
  checked('all eight pages fit a 360px viewport without page overflow');
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  checked('access token never stored in browser storage');
  await page.locator('#logout').click();
  await login(viewer);
  await nav('企业与产品');
  await expect(page.getByRole('button', { name: '添加企业 / 产品', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '纠正', exact: true })).toHaveCount(0);
  await nav('待补充');
  await expect(page.getByRole('button', { name: '补充回答', exact: true })).toHaveCount(0);
  checked('viewer sees read-only knowledge and questions');
  await page.locator('#logout').click();
  await login(operator);
  await nav('企业与产品');
  await expect(page.getByRole('button', { name: '补充资料', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '纠正', exact: true })).toHaveCount(0);
  checked('operator can manage materials but cannot review facts');
  await page.reload();
  await expect(page.locator('#login')).toBeVisible();
  await expect(page.locator('#access-token')).toHaveValue('');
  await page.screenshot({ path: join(screenshotDir, 'login-mobile.png'), fullPage: true });
  checked('page reload clears the in-memory token and requires login');
  assert.deepEqual(errors, []);
  checked('no browser JavaScript exceptions');
  await writeFile(
    join(screenshotDir, 'report.json'),
    JSON.stringify(
      {
        fixture: 'Deterministic local extraction provider; real HTTP, SQLite, and worker',
        production_services_tested: false,
        assertions_passed: report.length,
        checked: report,
        page_errors: errors,
        layouts,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed: report.length, screenshotDir }));
} catch (error) {
  await page.screenshot({ path: join(screenshotDir, 'failure.png'), fullPage: true });
  console.error(error);
  console.error('PAGE', (await page.locator('body').innerText()).slice(-6500));
  process.exitCode = 1;
} finally {
  await browser.close();
  await worker.stop();
  await server.close();
  await rm(directory, { recursive: true, force: true });
}
