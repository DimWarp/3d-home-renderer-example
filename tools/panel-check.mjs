/**
 * 验收：左侧渲染参数面板的**大项**（折叠节 + 总开关）。
 *
 * 断言的是"开关的语义"，不只是"有没有画出来"：
 *   · 每一节 = describe().sections 的一项，顺序 / 标题 / 有无开关 / 子项数全对上
 *   · 没有子项可折的节（调色）不给折角 —— 点了没反应的箭头比没有更糟
 *   · 关 AO / 阴影：写的是 0（强度 / 预算），子项全部禁用
 *   · 关掉再打开：回到**关之前那一档**，不是回到出厂默认
 *   · 关 PFX 类（辉光 / 雾 / 景深）：写 bloomOn/fogOn/dofOn=false，行内勾选框跟着走
 *   · 折叠：点标题收起、状态记进 localStorage，重开还是收着的
 *   · 点标题右侧的开关**不会**顺手把这一节收起来
 *
 * 用法：node tools/panel-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 1000, deviceScaleFactor: 1 },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  /* 每一轮从"全展开、全默认"开始，别被上一轮的 localStorage 带偏 */
  await page.evaluate(() => localStorage.removeItem('showroom.sections'));
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  const secs = () => page.evaluate(() => [...document.querySelectorAll('#panelBody .sec')].map((s) => ({
    label: s.querySelector('.seclab')?.textContent,
    tog: s.querySelector('.sectog input')?.checked ?? null,
    togText: s.querySelector('.sectog span')?.textContent ?? null,
    collapsed: s.classList.contains('collapsed'),
    caret: !!s.querySelector('.caret'),
    rows: [...s.querySelectorAll('.secbody .row')].map((r) => ({
      label: r.querySelector('span')?.textContent,
      dis: r.classList.contains('dis'),
      /* 一行可能不止一个控件（三联数字）：**全部**禁用才算这行关掉 */
      ctls: r.querySelectorAll('input,select').length,
      allDisabled: [...r.querySelectorAll('input,select')].every((x) => x.disabled),
    })),
  })));
  const byLabel = async (l) => (await secs()).find((s) => s.label === l);
  const at = (l) => (async () => {
    const s = await byLabel(l);
    return s;
  })();

  /* 参数当前值（describe 的 def 就是活值） */
  const val = (key) => page.evaluate((k) => {
    const p = window.__dbg.describe().params.find((x) => x.key === k);
    return p ? p.def : undefined;
  }, key);

  const clickTog = (label) => page.evaluate((l) => {
    const s = [...document.querySelectorAll('#panelBody .sec')]
      .find((x) => x.querySelector('.seclab').textContent === l);
    s.querySelector('.sectog input').click();
  }, label);
  const clickHead = (label) => page.evaluate((l) => {
    const s = [...document.querySelectorAll('#panelBody .sec')]
      .find((x) => x.querySelector('.seclab').textContent === l);
    s.querySelector('.sechd').click();
  }, label);
  const rowSlider = (label, v) => page.evaluate(([l, value]) => {
    const r = [...document.querySelectorAll('#panelBody .row')]
      .find((x) => x.querySelector('span')?.textContent === l);
    const inp = r.querySelector('input');
    inp.value = String(value);
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));   // regroup 级：松手才提交
  }, [label, v]);

  /* ── 0. 结构：面板 = describe().sections ── */
  const want = await page.evaluate(() => {
    const d = window.__dbg.describe();
    const render = d.params.filter((p) => p.scope === 'render' && p.type !== 'enum');
    const boolTog = new Set(d.sections.filter((s) => s.toggle).map((s) => s.toggle.key));
    return d.sections.map((s) => ({
      label: s.label,
      hasTog: !!s.toggle,
      /* 布尔开关本身不占一行（勾选框在标题上）；其余都占 */
      rows: render.filter((p) => p.section === s.key
        && !(p.type === 'bool' && boolTog.has(p.key))).length,
    }));
  });
  const got = (await secs()).map((s) => ({ label: s.label, hasTog: s.tog !== null, rows: s.rows.length }));
  assert.deepEqual(got, want, '面板大项结构与 describe().sections 不一致');
  assert.equal(want.length, 7, `大项数应为 7，实际 ${want.length}`);

  /* 只有一行开关的节不画折角（调色） */
  const grade = await at('调色');
  assert.equal(grade.caret, false, '调色只有开关、没有子项，不该画折角');
  const ao = await at('环境光遮蔽');
  assert.equal(ao.caret, true, 'AO 有子项，必须有折角');
  assert.equal(ao.tog, true, 'AO 出厂是开的');
  assert.equal(ao.togText, '开', '开关旁边的文字应显示「开」');

  /* ── 1. 强度型总开关（AO）：写 0、子项禁用、关掉再开回到原档 ── */
  await rowSlider('AO 强度', 2.4);
  await sleep(400);
  assert.equal(await val('pipeline.aoStrength'), 2.4, '滑杆没落到 AO 强度');

  await clickTog('环境光遮蔽');
  await sleep(500);
  assert.equal(await val('pipeline.aoStrength'), 0, '关 AO 应该把强度写 0（摘掉 pass）');
  const aoOff = await at('环境光遮蔽');
  assert.equal(aoOff.tog, false);
  assert.equal(aoOff.togText, '关');
  assert.ok(aoOff.rows.length > 0, 'AO 的滑杆应该还在（只是禁用），不能整段消失');
  for (const r of aoOff.rows) {
    assert.equal(r.dis, true, `关掉 AO 后「${r.label}」还在可点`);
    assert.ok(r.ctls > 0, `「${r.label}」这一行没有控件`);
    assert.equal(r.allDisabled, true, `关掉 AO 后「${r.label}」的控件没全部禁用`);
  }

  await clickTog('环境光遮蔽');
  await sleep(500);
  assert.equal(await val('pipeline.aoStrength'), 2.4,
    '再打开应该回到关之前那一档（2.4），不是出厂 1.2');
  const aoOn = await at('环境光遮蔽');
  assert.equal(aoOn.tog, true);
  for (const r of aoOn.rows) assert.equal(r.dis, false, `打开 AO 后「${r.label}」仍禁用`);

  /* ── 2. 强度型总开关（阴影）：预算 0 = 所有投影灯不投影 ── */
  const shadowBefore = await val('quality.shadowLights');
  assert.ok(shadowBefore > 0, '阴影出厂应该是开的');
  await clickTog('阴影');
  await sleep(500);
  assert.equal(await val('quality.shadowLights'), 0, '关阴影应该把投影灯预算写 0');
  for (const r of (await at('阴影')).rows) {
    assert.equal(r.allDisabled, true, `关阴影后「${r.label}」的控件没全部禁用`);
  }
  /* 辉光这节有三联数字行：整节关掉时三个框都得禁（曾经只禁第一个） */
  await clickTog('辉光');
  await sleep(400);
  const bloomOff = await at('辉光');
  const vecRow = bloomOff.rows.find((r) => r.label === '强度 / 半径 / 阈值');
  assert.ok(vecRow, '辉光缺三联数字行');
  assert.equal(vecRow.ctls, 3, `三联数字行应有 3 个输入框，实际 ${vecRow.ctls}`);
  assert.equal(vecRow.allDisabled, true, '关辉光后三联数字仍有可编辑的框');
  await clickTog('辉光');
  await sleep(400);
  await clickTog('阴影');
  await sleep(500);
  assert.equal(await val('quality.shadowLights'), shadowBefore, '再打开应回到原来的预算');

  /* ── 3. bool 型总开关（辉光 / 雾）：写 false，且行内不再重复一个勾选框 ── */
  assert.equal(await val('pipeline.bloomOn'), true, '辉光出厂是开的');
  const bloom = await at('辉光');
  assert.equal(bloom.rows.some((r) => r.label === '辉光'), false,
    '辉光的勾选框应该在标题上，子项里不该再有一个同名的');

  await clickTog('辉光');
  await sleep(500);
  assert.equal(await val('pipeline.bloomOn'), false, '关辉光应该写 bloomOn=false');
  assert.equal((await at('辉光')).togText, '关');
  await clickTog('辉光');
  await sleep(500);
  assert.equal(await val('pipeline.bloomOn'), true, '再打开应恢复');

  /* 雾同理（出厂开） */
  await clickTog('雾与光轴');
  await sleep(400);
  assert.equal(await val('pipeline.fogOn'), false, '关雾应该写 fogOn=false');
  await clickTog('雾与光轴');
  await sleep(400);
  assert.equal(await val('pipeline.fogOn'), true);

  /* 景深出厂是关的：标题上的勾选框应该未勾、子项禁用 */
  const dof = await at('景深');
  assert.equal(dof.tog, false, '景深出厂关，勾选框应为未勾');
  assert.equal(dof.togText, '关');
  for (const r of dof.rows) assert.equal(r.allDisabled, true, `景深关着，「${r.label}」不该可点`);

  /* ── 4. 折叠：点标题收起；点开关不该顺手收起 ── */
  await clickTog('阴影');
  await sleep(300);
  assert.equal((await at('阴影')).collapsed, false, '点开关把这一节收起来了');
  await clickTog('阴影');           // 还原
  await sleep(300);

  await clickHead('辉光');
  await sleep(250);
  assert.equal((await at('辉光')).collapsed, true, '点标题没把这一节收起');
  const stored = await page.evaluate(() => localStorage.getItem('showroom.sections'));
  assert.equal(JSON.parse(stored).bloom, false, '折叠状态没记进 localStorage');
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  assert.equal((await at('辉光')).collapsed, true, '刷新后折叠状态丢了');

  /* ── 5. 整卡折叠仍然有效 ── */
  await page.click('#panelHead');
  assert.equal(await page.evaluate(() =>
    document.getElementById('panel').classList.contains('collapsed')), true);
  await page.click('#panelHead');

  assert.deepEqual(errors, [], `页面错误：${errors.join('; ')}`);
  const total = (await secs()).reduce((n, s) => n + s.rows.length, 0);
  console.log(`[panel] ok  ${want.length} 节 / ${total} 行 · `
    + `开关 ${want.filter((s) => s.hasTog).length} 个 · 关→开回到原档 · 折叠记忆`);
} finally {
  await browser.close();
}
