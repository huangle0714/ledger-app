'use strict';
const assert = require('node:assert/strict');
const { test, before } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').split('/* ---------- 启动 ---------- */')[0];
let SQL;
before(async () => { SQL = await require('../vendor/sql-wasm.js')(); });

function app(t) {
  const storage = new Map(), timers = new Map(), elements = { recSave: { disabled: false } }, messages = [], snapshots = [];
  const diffClasses = new Set(['hide']);
  elements.diffBox = { classList: { add: c => diffClasses.add(c), remove: c => diffClasses.delete(c), contains: c => diffClasses.has(c) } };
  elements.diffText = { innerHTML: '' };
  elements.diffSw = { className: '' };
  let timerId = 0, form = {}, type = 'spend';
  const ctx = vm.createContext({
    localStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
    document: { getElementById: id => elements[id] || null, querySelector: () => ({ dataset: { t: type } }) },
    navigator: { onLine: true }, setTimeout: fn => { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => timers.delete(id),
    btoa: s => Buffer.from(s, 'binary').toString('base64'), atob: s => Buffer.from(s, 'base64').toString('binary'), SQLModule: SQL
  });
  vm.runInContext(source, ctx, { filename: 'app.js' });
  vm.runInContext('SQL=SQLModule; db=new SQL.Database(); migrate(db); appReady=true;', ctx);
  ctx.run("INSERT INTO cards(id,bank,total,fixed,temporary,available,billDay,repayDay) VALUES(1,'测试',20000,20000,0,1000,'每月22号','固定：2026-10-11')");
  ctx.todayStr = () => '2026-10-15';
  ctx.persistNow = async () => { snapshots.push(vm.runInContext('db.export()', ctx)); };
  ctx.toast = message => messages.push(message);
  ctx.renderAll = () => ctx.resetOverdueCache();
  ctx.openCard = ctx.closeM = ctx.go = () => {};
  ctx.setModal = title => messages.push(title);
  ctx.val = key => form[key] || '';
  t.after(() => { try { vm.runInContext('db.close()', ctx); } catch (_) {} });
  return { ctx, timers, elements, messages, snapshots, setForm: (values, txType = 'spend') => { form = values; type = txType; } };
}
const add = (ctx, type, date, amount, extra = {}) => ctx.addTransaction(1, { type, date, amount, ...extra });
const bytes = ctx => vm.runInContext('db.export()', ctx);
const state = (ctx, expression) => vm.runInContext(expression, ctx);
function remote(ctx, initialBytes) {
  const server = { sha: 'v1', bytes: initialBytes, puts: [], reads: 0 };
  ctx.ghCfg = () => ({ user: 'mock', repo: 'backup', token: 'not-a-real-token' });
  ctx.ghFetchDbBytes = async () => ({ status: server.sha === null ? 404 : 200, bytes: server.bytes });
  ctx.ghRequest = async (_cfg, method, body) => {
    if (method === 'GET') {
      server.reads++;
      if (server.onRead) await server.onRead();
      return { status: server.sha === null ? 404 : 200, ok: server.sha !== null, json: async () => ({ sha: server.sha }) };
    }
    if (server.onPut) return server.onPut(body);
    assert.equal(body.sha || null, server.sha);
    server.puts.push(body);
    server.bytes = new Uint8Array(Buffer.from(body.content, 'base64'));
    server.sha = 'v' + (server.puts.length + 1);
    return { ok: true, status: 200, json: async () => ({ content: { sha: server.sha } }) };
  };
  return server;
}
function changedCloud(ctx) {
  const db = new SQL.Database(bytes(ctx));
  db.run("UPDATE cards SET bank='云端更新' WHERE id=1");
  const result = db.export(); db.close(); return result;
}

test('费率设置：默认 0.25%，修改后新消费使用新费率、历史流水不变', async t => {
  const { ctx, setForm, snapshots, elements } = app(t);
  assert.equal(ctx.getDefaultFeeRate(), 0.0025);
  const oldId = await add(ctx, 'spend', '2026-10-15', 10000);
  elements.feeRateLabel = { textContent: '' };
  setForm({ feePercent: '0.38' });
  await ctx.saveFeeSetting();
  assert.equal(ctx.getDefaultFeeRate(), 0.0038);
  assert.equal(elements.feeRateLabel.textContent, '0.38%');
  const newId = await add(ctx, 'spend', '2026-10-15', 10000);
  const oldTx = ctx.allTx().find(x => x.id === oldId), newTx = ctx.allTx().find(x => x.id === newId);
  assert.equal(oldTx.feeRate, 0.0025); assert.equal(ctx.getFeeAmount(oldTx), 25);
  assert.equal(newTx.feeRate, 0.0038); assert.equal(ctx.getFeeAmount(newTx), 38);
  const restored = new SQL.Database(snapshots.at(-1));
  assert.equal(ctx.getDefaultFeeRate(restored), 0.0038); restored.close();
});

test('费率设置：设置示例、记账预览与保存手续费一致', async t => {
  const { ctx, setForm, elements } = app(t);
  elements.feeExample = { textContent: '' };
  setForm({ feePercent: '0.38' }); ctx.updateFeeExample();
  assert.match(elements.feeExample.textContent, /手续费 ¥38，到账 ¥9,962/);
  await ctx.saveFeeSetting();
  elements.settleBox = { classList: { add() {}, remove() {} } };
  for (const key of ['recFee', 'recSettle', 'recFeeRate']) elements[key] = { textContent: '' };
  setForm({ recAmt: '10000', recDate: '2026-10-15' });
  ctx.updateSettle();
  assert.equal(elements.recFeeRate.textContent, '0.38%');
  assert.equal(elements.recFee.textContent, '¥38');
  assert.equal(elements.recSettle.textContent, '¥9,962');
  await ctx.saveRecord(1);
  assert.equal(ctx.getFeeAmount(ctx.allTx()[0]), 38);
});

test('费率设置：支持零费率，显式费率、还款和分期不使用默认值', async t => {
  const { ctx } = app(t);
  await ctx.setDefaultFeePercent('0');
  const zeroId = await add(ctx, 'spend', '2026-10-15', 100);
  assert.equal(ctx.allTx().find(x => x.id === zeroId).feeRate, 0);
  await ctx.setDefaultFeePercent('0.6');
  for (const [type, extra, rate] of [
    ['spend', { feeRate: 0 }, 0], ['spend', { feeRate: 0.001 }, 0.001],
    ['spend', { feeRate: 0, instId: 1, instPeriod: 1 }, 0], ['repayment', {}, null]
  ]) {
    const id = await add(ctx, type, '2026-10-15', 100, extra);
    assert.equal(ctx.allTx().find(x => x.id === id).feeRate, rate);
  }
  for (const feeRate of [null, undefined, '']) {
    const id = await add(ctx, 'spend', '2026-10-15', 100, { feeRate });
    assert.equal(ctx.allTx().find(x => x.id === id).feeRate, 0.006);
  }
});

test('费率设置：拒绝空值、负值、超限及非法输入，保存失败保留原值', async t => {
  const { ctx, snapshots } = app(t);
  await ctx.setDefaultFeePercent('0.38');
  const saves = snapshots.length;
  for (const value of ['', ' ', '-0.1', '101', 'Infinity', 'abc', '0.25%', '0.2x', '0x10', '0.1234567']) {
    await assert.rejects(ctx.setDefaultFeePercent(value), /请输入/);
    assert.equal(ctx.getDefaultFeeRate(), 0.0038);
  }
  assert.equal(snapshots.length, saves);
  ctx.persistNow = async () => { throw new Error('disk full'); };
  await assert.rejects(ctx.setDefaultFeePercent('0.6'), /disk full/);
  assert.equal(ctx.getDefaultFeeRate(), 0.0038);
});

test('费率设置：旧库兼容、导入恢复及同步差异均包含默认费率', async t => {
  const { ctx } = app(t);
  const original = ctx.summarizeDb(state(ctx, 'db'));
  await ctx.setDefaultFeePercent('0.25');
  assert.equal(ctx.summarizeDb(state(ctx, 'db')).canon, original.canon);
  await ctx.setDefaultFeePercent('0.38');
  const custom = bytes(ctx), summary = ctx.summarizeDb(state(ctx, 'db'));
  assert.notEqual(summary.canon, original.canon);
  const diffs = ctx.computeDiffs(original, summary);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].title, '设置 消费手续费率');
  assert.equal(diffs[0].lines[0].a, '0.25%'); assert.equal(diffs[0].lines[0].b, '0.38%');
  const legacy = new SQL.Database(custom); legacy.run('DROP TABLE settings');
  await ctx.replaceDatabase(legacy.export()); legacy.close();
  assert.equal(ctx.getDefaultFeeRate(), 0.0025);
  await ctx.replaceDatabase(custom);
  assert.equal(ctx.getDefaultFeeRate(), 0.0038);
});

test('费率设置：仅费率不同也触发同步冲突，自定义费率不会被当成空库', async t => {
  const { ctx, messages } = app(t);
  remote(ctx, bytes(ctx));
  await ctx.setDefaultFeePercent('0.38');
  await ctx.syncOnOpen();
  assert.ok(messages.includes('数据不一致,请选择'));
  assert.ok(state(ctx, 'pendingCloudBytes'));
  ctx.run('DELETE FROM cards');
  assert.equal(ctx.isDbEmpty(), false);
  assert.equal(ctx.summarizeDb(state(ctx, 'db')).empty, false);
});

test('R1：逾期补还只结清旧账，下一期仍需还款', async t => {
  const { ctx } = app(t);
  await add(ctx, 'spend', '2026-08-25', 6000);
  await add(ctx, 'spend', '2026-09-25', 5900);
  await add(ctx, 'repayment', '2026-10-15', 6000);
  const c = ctx.getCard(1);
  assert.equal(ctx.cycleDue(c, ctx.parseDate('2026-09-22'), '2026-10-15').need, 0);
  const next = ctx.cycleDue(c, ctx.parseDate('2026-10-22'), '2026-10-23');
  assert.equal(next.paid, 0); assert.equal(next.need, 5900);
});
test('R1：两期都已出账后合并还款，差额拆分不吞掉另一期', async t => {
  const { ctx, setForm } = app(t);
  await add(ctx, 'spend', '2026-08-25', 6000);
  await add(ctx, 'spend', '2026-09-25', 5900);
  setForm({ recAmt: '11940', recDate: '2026-10-23' }, 'repayment');
  await ctx.saveRecord(1);
  assert.equal(ctx.allTx().find(x => x.note === '还款差额').amount, 40);
  assert.equal(ctx.overdueInfo(ctx.getCard(1), '2026-11-12'), null);
  const ledger = ctx.repaymentLedger(ctx.getCard(1), '2026-11-12');
  assert.equal(ledger.reduce((n, x) => n + x.paid, 0), 11900);
});

async function repaymentFixture(t) {
  const env = app(t), { ctx } = env;
  ctx.run('UPDATE cards SET available=20000 WHERE id=1');
  await add(ctx, 'spend', '2026-08-25', 6000);
  await add(ctx, 'spend', '2026-09-25', 5900);
  state(ctx, 'recCard=getCard(1)');
  return env;
}

test('还款拆分：下一期未出账消费不吞掉差额，预览、额度和账单一致', async t => {
  const { ctx, setForm, elements, snapshots } = await repaymentFixture(t);
  setForm({ recAmt: '6040', recDate: '2026-10-15', recNote: '银行还款' }, 'repayment');
  ctx.updateDiff();
  assert.equal(elements.diffBox.classList.contains('hide'), false);
  assert.match(elements.diffText.innerHTML, /大额 <b>¥6,000<\/b> 入额度 · 差额 <b>¥40<\/b> 只留档/);
  assert.equal(elements.recSave.textContent, '保存(拆成 2 条流水)');
  const before = ctx.getCard(1).available, saves = snapshots.length;
  await ctx.saveRecord(1);
  const payments = ctx.allTx().filter(x => x.type === 'repayment');
  assert.equal(payments.length, 2);
  const main = payments.find(x => x.note === '银行还款'), diff = payments.find(x => x.note === '还款差额');
  assert.equal(main.amount, 6000); assert.equal(main.availableDelta, 6000);
  assert.equal(diff.amount, 40); assert.equal(diff.limitAmount, 0); assert.equal(diff.availableDelta, 0);
  assert.equal(ctx.getCard(1).available, before + 6000);
  assert.equal(snapshots.length, saves + 1);
  assert.equal(ctx.cycleDue(ctx.getCard(1), ctx.parseDate('2026-09-22'), '2026-10-15').need, 0);
  assert.equal(ctx.cycleDue(ctx.getCard(1), ctx.parseDate('2026-10-22'), '2026-10-23').need, 5900);
  await ctx.deleteTransaction(diff.id);
  assert.equal(ctx.getCard(1).available, before + 6000);
  await ctx.deleteTransaction(main.id);
  assert.equal(ctx.getCard(1).available, before);
});

test('还款拆分：补记按所选日期判断账单，账单日当天才纳入下一期', async t => {
  const { ctx, setForm, elements } = await repaymentFixture(t);
  ctx.todayStr = () => '2026-10-23';
  for (const [date, remain] of [['2026-10-21', 6000], ['2026-10-22', 11900]]) {
    assert.equal(ctx.repaymentCapacity(ctx.getCard(1), date).remain, remain);
    setForm({ recAmt: '6040', recDate: date }, 'repayment');
    ctx.updateDiff();
    assert.equal(elements.diffBox.classList.contains('hide'), date === '2026-10-22');
  }
  setForm({ recAmt: '6040', recDate: '2026-10-15' }, 'repayment');
  await ctx.saveRecord(1);
  assert.equal(ctx.allTx().find(x => x.note === '还款差额').amount, 40);
});

test('还款拆分：已部分偿还时只把剩余账单金额加回额度', async t => {
  const { ctx, setForm } = await repaymentFixture(t);
  await add(ctx, 'repayment', '2026-10-10', 1000.25);
  setForm({ recAmt: '5040', recDate: '2026-10-15' }, 'repayment');
  const before = ctx.getCard(1).available;
  await ctx.saveRecord(1);
  assert.equal(ctx.allTx().find(x => x.note === '还款差额').amount, 40.25);
  assert.equal(ctx.getCard(1).available, ctx.money2(before + 4999.75));
});

test('还款拆分：已出账单结清后再次还款全部留作差额，不增加额度', async t => {
  const { ctx, setForm, elements } = await repaymentFixture(t);
  await add(ctx, 'repayment', '2026-10-11', 6000);
  state(ctx, 'recCard=getCard(1)');
  setForm({ recAmt: '40', recDate: '2026-10-15' }, 'repayment');
  ctx.updateDiff();
  assert.equal(elements.diffBox.classList.contains('hide'), false);
  assert.equal(elements.recSave.textContent, '保存(仅记还款差额)');
  const before = ctx.getCard(1).available;
  await ctx.saveRecord(1);
  const diff = ctx.allTx().find(x => x.note === '还款差额');
  assert.equal(diff.amount, 40); assert.equal(diff.availableDelta, 0);
  assert.equal(ctx.getCard(1).available, before);
  assert.equal(ctx.allTx().filter(x => x.type === 'repayment').length, 2);
  assert.equal(ctx.cycleDue(ctx.getCard(1), ctx.parseDate('2026-10-22'), '2026-10-23').need, 5900);
});

for (const amount of [5000, 6000]) {
  test(`还款拆分：还款 ${amount} 未超账单时保持单笔正常还款`, async t => {
    const { ctx, setForm, elements } = await repaymentFixture(t);
    setForm({ recAmt: String(amount), recDate: '2026-10-15' }, 'repayment');
    ctx.updateDiff();
    assert.equal(elements.diffBox.classList.contains('hide'), true);
    const before = ctx.getCard(1).available;
    await ctx.saveRecord(1);
    assert.equal(ctx.allTx().filter(x => x.type === 'repayment').length, 1);
    assert.equal(ctx.getCard(1).available, before + amount);
  });
}

test('还款拆分：主动关闭开关时仍按完整金额增加额度', async t => {
  const { ctx, setForm, elements } = await repaymentFixture(t);
  setForm({ recAmt: '6040', recDate: '2026-10-15' }, 'repayment');
  ctx.toggleDiffSplit();
  assert.equal(elements.recSave.textContent, '保存流水');
  const before = ctx.getCard(1).available;
  await ctx.saveRecord(1);
  const payments = ctx.allTx().filter(x => x.type === 'repayment');
  assert.equal(payments.length, 1); assert.equal(payments[0].amount, 6040);
  assert.equal(ctx.getCard(1).available, before + 6040);
});
test('R2：无新消费的旧账数月后仍提醒，部分偿还后剩余正确', async t => {
  const { ctx } = app(t);
  await add(ctx, 'spend', '2026-08-25', 6000);
  assert.equal(ctx.overdueInfo(ctx.getCard(1), '2027-03-15').remain, 6000);
  await add(ctx, 'repayment', '2027-03-16', 1500);
  const late = ctx.overdueInfo(ctx.getCard(1), '2027-03-17');
  assert.equal(late.repay, '2026-10-11'); assert.equal(late.remain, 4500);
});
test('R2：多期欠款合计且保持最早逾期日期，列表与详情一致', async t => {
  const { ctx } = app(t);
  await add(ctx, 'spend', '2026-08-25', 6000);
  await add(ctx, 'spend', '2026-09-25', 5900);
  ctx.todayStr = () => '2026-11-12';
  assert.equal(ctx.cardNeed(ctx.getCard(1)), 11900);
  const late = ctx.overdueInfo(ctx.getCard(1));
  assert.equal(late.repay, '2026-10-11'); assert.equal(late.cycles.length, 2);
  assert.match(ctx.cardCycleRowsHTML(ctx.getCard(1)), /另有逾期 ¥6,000/);
  assert.doesNotMatch(ctx.cardCycleRowsHTML(ctx.getCard(1)), /另有逾期 ¥11,900/);
});
test('R3：触及额度上限的还款和下限的消费撤销后恢复原值', async t => {
  const { ctx } = app(t);
  for (const [type, available, amount] of [['repayment', 9500, 1000], ['spend', 500, 1000]]) {
    ctx.run('UPDATE cards SET total=10000,available=? WHERE id=1', [available]);
    const id = await add(ctx, type, '2026-10-11', amount);
    assert.equal(Math.abs(ctx.allTx()[0].availableDelta), 500);
    await ctx.deleteTransaction(id);
    assert.equal(ctx.getCard(1).available, available);
  }
});
test('R3：不动额度还款撤销也不动额度，旧库升级保留记录和余额', async t => {
  const { ctx } = app(t);
  const id = await add(ctx, 'repayment', '2026-10-11', 1000, { note: '还款(额度已手改)', limitAmount: 0 });
  assert.equal(ctx.allTx()[0].availableDelta, 0);
  await ctx.deleteTransaction(id); assert.equal(ctx.getCard(1).available, 1000);
  const legacy = new SQL.Database(bytes(ctx));
  legacy.run('ALTER TABLE transactions DROP COLUMN availableDelta');
  legacy.run("INSERT INTO transactions(id,cardId,date,amount,type) VALUES(1,1,'2026-10-11',100,'repayment')");
  ctx.loadBytesIntoDb(legacy.export()); legacy.close();
  assert.equal(ctx.getCard(1).available, 1000);
  assert.equal(ctx.allTx()[0].availableDelta, null);
  assert.equal(ctx.needsBalanceCheck(ctx.allTx()[0]), true);
  await ctx.deleteTransaction(1); assert.equal(ctx.getCard(1).available, 1000);
});
test('R4：连续保存只入账一次，保存按钮期间禁用', async t => {
  const { ctx, setForm, elements } = app(t);
  let finish;
  ctx.persistNow = () => new Promise(resolve => { finish = resolve; });
  setForm({ recAmt: '100', recDate: '2026-10-15' });
  const first = ctx.saveRecord(1);
  assert.equal(elements.recSave.disabled, true);
  await ctx.saveRecord(1);
  assert.equal(ctx.allTx().length, 1);
  finish(); await first;
  assert.equal(elements.recSave.disabled, false);
});
test('R4：两笔拆分只持久化一次，SQL 写入失败时整组回滚', async t => {
  const { ctx, snapshots } = app(t);
  await ctx.addTransactions(1, [{ type: 'repayment', date: '2026-10-15', amount: 100 }, { type: 'repayment', date: '2026-10-15', amount: 5, limitAmount: 0, note: '还款差额' }]);
  assert.equal(snapshots.length, 1);
  const before = ctx.getCard(1).available;
  ctx.run("CREATE TRIGGER fail_second BEFORE INSERT ON transactions WHEN NEW.note='bad' BEGIN SELECT RAISE(ABORT,'injected'); END");
  await assert.rejects(ctx.addTransactions(1, [{ type: 'spend', date: '2026-10-15', amount: 20 }, { type: 'spend', date: '2026-10-15', amount: 20, note: 'bad' }]), /injected/);
  assert.equal(ctx.allTx().length, 2); assert.equal(ctx.getCard(1).available, before);
});
test('R5：冲突检查会取消排队的自动上传，等待选择时禁止上传', async t => {
  const { ctx, timers, messages } = app(t);
  const server = remote(ctx, bytes(ctx));
  await ctx.syncOnOpen();
  ctx.setDirty(true); ctx.scheduleAutoSync();
  assert.equal(timers.size, 1);
  const staleTimer = [...timers.values()][0];
  server.sha = 'changed'; server.bytes = changedCloud(ctx);
  await ctx.syncOnOpen();
  assert.ok(messages.includes('数据不一致,请选择')); assert.equal(timers.size, 0);
  await staleTimer(); await ctx.doSync();
  assert.equal(server.puts.length, 0); assert.ok(state(ctx, 'pendingCloudBytes'));
});
test('R5：账本启动期间补记产生的改动不会自动上传', async t => {
  const { ctx, timers } = app(t);
  const server = remote(ctx, changedCloud(ctx));
  state(ctx, 'appReady=false');
  await add(ctx, 'spend', '2026-10-15', 100);
  await ctx.doSync({ automatic: true });
  assert.equal(timers.size, 0); assert.equal(server.puts.length, 0);
});
test('R5：检查后远端再次变化，不使用新 SHA 盲目覆盖', async t => {
  const { ctx } = app(t);
  const server = remote(ctx, bytes(ctx));
  await ctx.syncOnOpen();
  await add(ctx, 'spend', '2026-10-15', 100);
  server.sha = 'v2'; server.bytes = changedCloud(ctx);
  assert.equal(await ctx.doSync(), false);
  assert.equal(server.puts.length, 0); assert.ok(state(ctx, 'pendingCloudBytes'));
});
test('R5：明确选择本机后仅上传所确认版本，上传失败保留冲突', async t => {
  const { ctx } = app(t);
  const server = remote(ctx, changedCloud(ctx));
  await ctx.syncOnOpen();
  server.onPut = () => ({ ok: false, status: 500 });
  await ctx.resolveSyncUseLocal();
  assert.ok(state(ctx, 'pendingCloudBytes')); assert.equal(state(ctx, 'syncRunning'), false);
  server.onPut = null;
  await ctx.resolveSyncUseLocal();
  assert.equal(server.puts.length, 1); assert.equal(server.puts[0].sha, 'v1');
  assert.equal(state(ctx, 'pendingCloudBytes'), null); assert.equal(state(ctx, 'dirty'), false);
});
test('R5：网络或版本冲突失败不会无限重试覆盖', async t => {
  const { ctx, timers } = app(t);
  const server = remote(ctx, bytes(ctx));
  await ctx.syncOnOpen(); await add(ctx, 'spend', '2026-10-15', 100);
  server.onPut = () => { server.sha = 'v3'; server.bytes = changedCloud(ctx); return { ok: false, status: 409 }; };
  await ctx.doSync();
  assert.equal(server.puts.length, 0); assert.ok(state(ctx, 'pendingCloudBytes')); assert.equal(timers.size, 0);
});
test('R6：旧格式重复 ID 导入失败后原库仍可查询和记账', async t => {
  const { ctx } = app(t);
  const original = state(ctx, 'db');
  const legacy = new SQL.Database();
  legacy.run('CREATE TABLE credit_cards(id INTEGER,bank TEXT,creditLimit REAL,available REAL)');
  legacy.run("INSERT INTO credit_cards VALUES(1,'甲',10000,9000),(1,'乙',10000,9000)");
  assert.throws(() => ctx.loadBytesIntoDb(legacy.export()), /UNIQUE/); legacy.close();
  assert.equal(state(ctx, 'db'), original); assert.equal(ctx.getCard(1).bank, '测试');
  await add(ctx, 'spend', '2026-10-15', 100); assert.equal(ctx.allTx().length, 1);
});
test('R6/R8：恢复持久化失败保留原库及同步状态', async t => {
  const { ctx } = app(t);
  const original = state(ctx, 'db'), cloud = changedCloud(ctx);
  ctx.setDirty(true); ctx.persistNow = async () => { throw new Error('disk full'); };
  await assert.rejects(ctx.replaceDatabase(cloud), /disk full/);
  assert.equal(state(ctx, 'db'), original); assert.equal(ctx.getCard(1).bank, '测试');
  assert.equal(state(ctx, 'dirty'), true); assert.equal(state(ctx, 'databaseReplacing'), false);
});
test('R7：不一致的分期本金无法保存，异常历史分期不会生成负数流水', async t => {
  const { ctx, messages } = app(t);
  const input = { principal: 10000, periods: 12, perPrincipal: 1000, remaining: 12, startDate: '2026-01-01' };
  await assert.rejects(ctx.saveInst(1, null, input), /负数末期/);
  assert.equal(ctx.allInsts().length, 0);
  ctx.run("INSERT INTO installments(id,cardId,principal,periods,perPrincipal,startDate,status) VALUES(1,1,10000,12,1000,'2026-01-01','active')");
  assert.equal(await ctx.catchUpInstallments(), 0); assert.equal(ctx.allTx().length, 0);
  assert.match(ctx.instRowHTML(1, ctx.getInst(1, 1)), /参数异常/);
  assert.ok(messages.some(m => m.includes('暂停自动入账')));
});
test('R7：正常等额本金及占额度分期按期入账、金额准确且幂等', async t => {
  const { ctx } = app(t);
  await ctx.saveInst(1, null, { principal: 1200, periods: 12, remaining: 12, startDate: '2026-09-01', feeMode: 'declining', monthRate: 0.01, occupyLimit: true });
  const info = ctx.instInfo(ctx.getInst(1, 1));
  assert.equal(info.plan.reduce((n, x) => n + x.p, 0), 1200);
  assert.ok(Math.abs(info.rate - 0.12) < 1e-8);
  assert.equal(await ctx.catchUpInstallments(), 2);
  assert.deepEqual(Array.from(ctx.allTx(), x => x.amount), [111, 112]);
  assert.equal(ctx.getCard(1).available, 977);
  assert.equal(await ctx.catchUpInstallments(), 0);
});

for (const method of ['import', 'pull', 'empty-startup', 'conflict-cloud']) {
  test(`R8：${method} 恢复后立即补记并保留待同步标记`, async t => {
    const sourceApp = app(t).ctx;
    await sourceApp.saveInst(1, null, { principal: 1200, periods: 12, remaining: 12, startDate: '2026-09-01' });
    const backup = bytes(sourceApp);
    const { ctx, elements } = app(t);
    remote(ctx, backup);
    if (method === 'import') {
      elements.impFile = { files: [{ arrayBuffer: async () => backup.slice().buffer }] };
      await ctx.doImport();
    } else if (method === 'pull') await ctx.pullFromCloud();
    else if (method === 'empty-startup') { ctx.run('DELETE FROM cards'); await ctx.syncOnOpen(); }
    else { await ctx.syncOnOpen(); assert.ok(state(ctx, 'pendingCloudBytes')); await ctx.resolveSyncUseCloud(); }
    assert.equal(ctx.allTx().length, 2); assert.equal(ctx.getCard(1).available, 800);
    assert.equal(state(ctx, 'dirty'), true);
    assert.equal(await ctx.catchUpInstallments(), 0);
  });
}
test('恢复下载期间新增的本机流水不会被覆盖', async t => {
  const { ctx } = app(t);
  const server = remote(ctx, changedCloud(ctx));
  let resume;
  server.onRead = () => { server.onRead = null; return new Promise(resolve => { resume = resolve; }); };
  const pull = ctx.pullFromCloud();
  await add(ctx, 'spend', '2026-10-15', 100);
  resume(); await pull;
  assert.equal(ctx.getCard(1).bank, '测试'); assert.equal(ctx.allTx().length, 1);
});

// 当期账单分期。默认 9/22 已出账，10/15 办理，首期 10/22。
const billInput = (overrides = {}) => ({
  sourceBill: '2026-09-22', startDate: '2026-10-22', principal: 6000,
  periods: 6, firstAmounts: [1500, 1300], perFee: 0, ...overrides
});
async function billApp(t) {
  const fixture = app(t);
  fixture.ctx.run('UPDATE cards SET available=18000 WHERE id=1');
  await add(fixture.ctx, 'spend', '2026-09-15', 6000);
  return fixture;
}
test('账单分期：只移走本期本金，不虚记还款，手填两期后均分，逐期入账不二次占用额度', async t => {
  const { ctx, elements } = await billApp(t);
  const card = ctx.getCard(1);
  assert.equal(ctx.billContext(card).limit, 6000);
  assert.equal(ctx.billContext(card).next, '2026-10-22');
  assert.equal(await ctx.saveBillInst(1, null, billInput()), 0);
  const current = ctx.cycleDue(card, ctx.parseDate('2026-09-22'), '2026-10-15');
  assert.equal(current.due, 6000); assert.equal(current.transferred, 6000);
  assert.equal(current.paid, 0); assert.equal(current.need, 0);
  assert.equal(ctx.overdueInfo(card), null);
  assert.equal(ctx.repaymentCapacity(card, '2026-10-14').remain, 6000);
  assert.equal(ctx.repaymentCapacity(card, '2026-10-15').remain, 0);
  assert.equal(ctx.allTx().length, 1);
  assert.match(ctx.cardCycleRowsHTML(card), /本期已转分期/);
  const n = ctx.getInst(1, 1);
  assert.deepEqual(Array.from(ctx.instInfo(n).plan, x => x.pay), [1500,1300,800,800,800,800]);
  assert.equal(ctx.instInfo(n).rate, 0);
  ctx.todayStr = () => '2026-10-21';
  assert.equal(await ctx.catchUpInstallments(), 0);
  ctx.todayStr = () => '2026-10-22';
  assert.equal(await ctx.catchUpInstallments(), 1);
  assert.equal(ctx.cardNeed(card), 1500);
  assert.equal(ctx.instInfo(n).leftP, 4500);
  assert.equal(ctx.instInfo(n).perPay, 1300);
  assert.equal(ctx.cardInstSummary(1).occupyP, 4500);
  assert.equal(ctx.getCard(1).available, card.available);
  await add(ctx, 'repayment', '2026-10-23', 1500);
  ctx.todayStr = () => '2026-12-22';
  assert.equal(await ctx.catchUpInstallments(), 2);
  assert.equal(await ctx.catchUpInstallments(), 0);
  assert.equal(ctx.getCard(1).available, card.available + 1500);
  assert.equal(ctx.cardInstSummary(1).pendingP, 2400);
  assert.equal(ctx.repaymentCapacity(card).remain, 2100);
  ctx.todayStr = () => '2027-04-10';
  assert.equal(await ctx.catchUpInstallments(), 3);
  assert.equal(ctx.instInfo(n).closed, true); assert.equal(ctx.instInfo(n).leftP, 0);
  const posted = ctx.allTx().filter(x => x.instId);
  assert.ok(posted.every(x => x.limitAmount === 0 && x.availableDelta === 0 && x.feeRate === 0));
  assert.deepEqual(Array.from(posted, x => x.date), ['2027-03-22','2027-02-22','2027-01-22','2026-12-22','2026-11-22','2026-10-22']);
  for (const id of ['qOut', 'qPay', 'qCount', 'qList']) elements[id] = {};
  ctx.runQuery();
  assert.equal(elements.qOut.textContent, '¥6,000');
  assert.equal(elements.qPay.textContent, '¥1,500');
});
test('账单分期：转出前已还部分、旧账及未出账消费相互独立，编辑和删除重算还差', async t => {
  const { ctx } = await billApp(t);
  await add(ctx, 'spend', '2026-08-10', 500);
  await add(ctx, 'repayment', '2026-09-28', 1500);
  await add(ctx, 'spend', '2026-10-01', 8000);
  const card = ctx.getCard(1);
  assert.equal(ctx.billContext(card).limit, 5000);
  // 预览后还款导致待还变化，必须重新核对。重新填写时只转出当前仍欠的 5000。
  await assert.rejects(ctx.saveBillInst(1, null, billInput({ billLimit:6000 })), /还差已变化/);
  await ctx.saveBillInst(1, null, billInput({ billLimit:5000 }));
  assert.equal(ctx.getInst(1, 1).principal, 5000);
  assert.equal(ctx.instInfo(ctx.getInst(1, 1)).split.difference, 1000);
  assert.equal(ctx.repaymentCapacity(card).remain, 0);
  await ctx.saveBillInst(1, 1, billInput({ principal: 4000, firstAmounts: [1000] }));
  assert.equal(ctx.instInfo(ctx.getInst(1, 1)).split.difference, 0);
  assert.equal(ctx.repaymentCapacity(card).remain, 1000);
  assert.equal(ctx.cardNeed(card), 1000);
  assert.deepEqual(Array.from(ctx.instInfo(ctx.getInst(1, 1)).plan, x => x.p), [1000,600,600,600,600,600]);
  await ctx.saveBillInst(1, 1, billInput({ principal: 3000, firstAmounts: [] }));
  assert.equal(ctx.cardNeed(card), 2000);
  await ctx.saveBillInst(1, null, billInput({ principal: 2000, firstAmounts: [] }));
  assert.equal(ctx.cardNeed(card), 0);
  await ctx.deleteInst(1, 1);
  assert.equal(ctx.cardNeed(card), 3000);
  await ctx.deleteInst(1, 2);
  assert.equal(ctx.cardNeed(card), 5000);
  ctx.todayStr = () => '2026-10-22';
  await assert.rejects(ctx.saveBillInst(1, null, billInput()), /周期/);
});
test('账单分期：等额按账本本金转出和入账，银行差额只留档，不算还款或可用额度', async t => {
  const { ctx, elements } = app(t);
  ctx.run('UPDATE cards SET available=18000');
  await add(ctx, 'spend', '2026-09-15', 11777.77);
  const card = ctx.getCard(1);
  const input = billInput({ principal:12000, firstAmounts:[] });
  await ctx.saveBillInst(1, null, input);
  const n = ctx.getInst(1, 1), info = ctx.instInfo(n);
  assert.equal(n.actualPrincipal, 12000);
  assert.equal(n.principal, 11777.77);
  assert.equal(info.split.difference, 222.23);
  assert.equal(info.rate, 0);
  assert.deepEqual(Array.from(info.plan, r => r.actual), Array(6).fill(2000));
  assert.deepEqual(Array.from(info.plan, r => r.p), [1962.96,1962.96,1962.96,1962.96,1962.96,1962.97]);
  assert.deepEqual(Array.from(info.plan, r => r.difference), [37.04,37.04,37.04,37.04,37.04,37.03]);
  const original = ctx.cycleDue(card, ctx.parseDate(input.sourceBill), ctx.todayStr());
  assert.equal(original.transferred, 11777.77);
  assert.equal(original.paid, 0); assert.equal(original.need, 0);
  assert.equal(ctx.cardInstSummary(1).pendingP, 11777.77);
  await assert.rejects(ctx.saveBillInst(1, null, input), /暂无待还/);
  assert.equal(ctx.allTx().length, 1);
  ctx.todayStr = () => '2027-03-22';
  assert.equal(await ctx.catchUpInstallments(), 6);
  assert.equal(await ctx.catchUpInstallments(), 0);
  const rows = ctx.allTx().filter(t => t.instId);
  const main = rows.filter(t => t.type === 'spend'), gaps = rows.filter(t => t.type === 'installment_diff');
  assert.equal(rows.length, 12);
  assert.deepEqual(Array.from(main, t => t.amount).reverse(), Array.from(info.plan, r => r.p));
  assert.deepEqual(Array.from(gaps, t => t.amount).reverse(), Array.from(info.plan, r => r.difference));
  assert.ok(rows.every(t => t.availableDelta === 0 && t.limitAmount === 0 && t.feeRate === 0));
  gaps.forEach((t, i) => {
    assert.equal(t.note, '分期差额');
    assert.equal(t.instPeriod, main[i].instPeriod);
    assert.equal(t.date, main[i].date);
    assert.equal(t.time, main[i].time);
    assert.equal(ctx.money2(t.amount + main[i].amount), 2000);
  });
  assert.equal(ctx.instInfo(n).posted, 6);
  await assert.rejects(ctx.deleteTransaction(gaps[0].id), /整笔删除/);
  await assert.rejects(ctx.deleteTransaction(main[0].id), /整笔删除/);
  assert.equal(ctx.getCard(1).available, card.available);
  assert.equal(ctx.repaymentCapacity(card).remain, 11777.77);
  assert.equal(ctx.instInfo(n).leftP, 0);
  for (const id of ['qOut', 'qPay', 'qCount', 'qList']) elements[id] = {};
  ctx.runQuery();
  assert.equal(elements.qPay.textContent, '¥0');
  assert.equal(elements.qOut.textContent, '¥11,777.77');
  assert.equal(elements.qCount.textContent, '13 笔');
  assert.match(elements.qList.innerHTML, /分期差额.*不动额度.*不计入应还/);
  await ctx.deleteInst(1, 1);
  assert.equal(ctx.allTx().length, 1);
  assert.equal(ctx.cycleDue(card, ctx.parseDate(input.sourceBill), ctx.todayStr()).need, 11777.77);
});

test('账单分期：前几期填银行本金，按比例分摊差额，手续费单计，备份后按原金额补记', async t => {
  const { ctx } = await billApp(t);
  const before = ctx.getCard(1).available;
  await ctx.saveBillInst(1, null, billInput({ principal:7500, firstAmounts:[2000.01,1500.03], perFee:2 }));
  const n = ctx.getInst(1, 1), info = ctx.instInfo(n);
  assert.equal(info.split.difference, 1500);
  assert.deepEqual(Array.from(info.plan, r => r.actual), [2000.01,1500.03,999.99,999.99,999.99,999.99]);
  assert.deepEqual(Array.from(info.plan, r => r.difference), [400,300.01,200,200,200,199.99]);
  assert.deepEqual(Array.from(info.plan, r => r.p), [1600.01,1200.02,799.99,799.99,799.99,800]);
  assert.equal(info.payTotal, 6012);
  assert.equal(info.rate, ctx.instIRR(7500, [2002.01,1502.03,1001.99,1001.99,1001.99,1001.99]));
  const backup = bytes(ctx), original = ctx.summarizeDb(state(ctx, 'db'));
  ctx.run('UPDATE installments SET actualPrincipal=7600');
  const updated = ctx.summarizeDb(state(ctx, 'db'));
  assert.notEqual(original.canon, updated.canon);
  assert.equal(ctx.computeDiffs(original, updated)[0].lines[0].name, '实际分期金额');
  ctx.todayStr = () => '2026-10-22';
  await ctx.replaceDatabase(backup);
  const restored = ctx.getInst(1, 1);
  assert.equal(restored.actualPrincipal, 7500);
  assert.equal(ctx.instInfo(restored).leftP, 4399.99);
  assert.equal(ctx.cardNeed(ctx.getCard(1)), 1602.01);
  assert.equal(ctx.getCard(1).available, before - 2);
  ctx.todayStr = () => '2027-03-22';
  assert.equal(await ctx.catchUpInstallments(), 5);
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 6012);
  assert.equal(ctx.getCard(1).available, before - 12);
});

test('流水查询：用持卡人或尾号筛选两类差额，日期和指定卡可叠加', async t => {
  const { ctx, elements, setForm } = app(t);
  ctx.run("UPDATE cards SET user='测试甲', tail='0123' WHERE id=1");
  await ctx.addCard({user:'测试甲', bank:'另一银行', tail:'4567', fixed:10000});
  await ctx.addCard({user:'测试乙', bank:'第三银行', tail:'0123', fixed:10000});
  const addFor = (id, type, date, amount, note, limitAmount) => ctx.addTransaction(id, {type,date,amount,note,limitAmount});
  await addFor(1,'repayment','2026-10-12',12.37,'还款差额',0);
  await addFor(1,'installment_diff','2026-10-13',7.03,'分期差额',0);
  await addFor(1,'repayment','2026-10-13',120,'额度已手改',0);
  await addFor(1,'spend','2026-10-13',60,'还款差额',0);
  await addFor(2,'repayment','2026-10-14',3.15,'还款差额',0);
  await addFor(3,'installment_diff','2026-10-14',4.2,'分期差额',0);
  let mode = 'all';
  elements.qMode = {querySelector: () => ({value:mode})};
  for (const id of ['qNormalSummary','qDiffSummary','qRepayGroup','qBillGroup','qOut','qPay','qRepayDiff','qBillDiff','qCount','qList']) elements[id] = {};
  function query(filter, nextMode) {
    mode = nextMode;
    setForm(filter);
    ctx.runQuery();
  }
  query({qSearch:'测试甲'},'all');
  assert.equal(elements.qCount.textContent,'5 笔');
  assert.equal(elements.qOut.textContent,'¥60');
  assert.equal(elements.qPay.textContent,'¥135.52');
  assert.equal(elements.qDiffSummary.hidden,true);
  query({qSearch:'测试 甲'},'diff');
  assert.equal(elements.qCount.textContent,'3 笔');
  assert.equal(elements.qRepayDiff.textContent,'¥15.52');
  assert.equal(elements.qBillDiff.textContent,'¥7.03');
  assert.equal(elements.qNormalSummary.hidden,true);
  assert.equal(elements.qDiffSummary.hidden,false);
  assert.doesNotMatch(elements.qList.innerHTML,/额度已手改|测试乙/);
  query({qSearch:'０１２３'},'bill');
  assert.equal(elements.qCount.textContent,'2 笔');
  assert.equal(elements.qBillDiff.textContent,'¥11.23');
  assert.equal(elements.qRepayGroup.hidden,true);
  assert.match(elements.qList.innerHTML,/测试乙/);
  query({qSearch:'0123',qCard:'1',qFrom:'2026-10-13',qTo:'2026-10-13'},'diff');
  assert.equal(elements.qCount.textContent,'1 笔');
  assert.equal(elements.qRepayDiff.textContent,'¥0');
  assert.equal(elements.qBillDiff.textContent,'¥7.03');
  query({qSearch:'测试甲',qTo:'2026-10-12'},'repay');
  assert.equal(elements.qCount.textContent,'1 笔');
  assert.equal(elements.qRepayDiff.textContent,'¥12.37');
  assert.equal(elements.qBillGroup.hidden,true);
  query({qSearch:'不存在的卡片'},'diff');
  assert.equal(elements.qCount.textContent,'0 笔');
  assert.match(elements.qList.innerHTML,/没有匹配的差额/);
  query({qSearch:'测试甲',qFrom:'2026-10-14',qTo:'2026-10-12'},'diff');
  assert.equal(elements.qCount.textContent,'0 笔');
  assert.match(elements.qList.innerHTML,/开始日期不能晚于结束日期/);
  assert.equal(elements.qRepayDiff.textContent,'¥0');
  assert.equal(elements.qBillDiff.textContent,'¥0');
});

test('分期差额和还款差额独立留档，同一笔银行还款只抵扣账本应还', async t => {
  const { ctx, setForm, elements } = await billApp(t);
  const before = ctx.getCard(1).available;
  await ctx.saveBillInst(1, null, billInput({principal:7500, firstAmounts:[], perFee:3}));
  ctx.todayStr = () => '2026-10-22';
  assert.equal(await ctx.catchUpInstallments(), 1);
  assert.equal(ctx.getCard(1).available, before - 3);
  assert.equal(ctx.cardNeed(ctx.getCard(1)), 1003);
  state(ctx, 'recCard=getCard(1)');
  setForm({recAmt:'1253',recDate:'2026-10-22'}, 'repayment');
  await ctx.saveRecord(1);
  const txs = ctx.allTx(), gap = txs.find(r => r.type === 'installment_diff');
  assert.equal(gap.amount, 250);
  assert.equal(txs.find(r => r.note === '还款差额').amount, 250);
  assert.equal(ctx.getCard(1).available, before + 1000);
  const cycle = ctx.cycleDue(ctx.getCard(1), ctx.parseDate('2026-10-22'), ctx.todayStr());
  assert.equal(cycle.due, 1003); assert.equal(cycle.paid, 1003); assert.equal(cycle.need, 0);
  for (const id of ['qOut', 'qPay', 'qCount', 'qList']) elements[id] = {};
  setForm({ qFrom:'2026-10-22', qTo:'2026-10-22' });
  ctx.runQuery();
  assert.equal(elements.qOut.textContent, '¥3');
  assert.equal(elements.qPay.textContent, '¥1,253');
  assert.equal(elements.qCount.textContent, '4 笔');
  assert.match(elements.qList.innerHTML, /还款差额/);
  assert.match(elements.qList.innerHTML, /分期差额/);
  await ctx.deleteInst(1, 1);
  assert.equal(ctx.allTx().filter(r => r.instId).length, 0);
  assert.equal(ctx.allTx().find(r => r.note === '还款差额').amount, 250);
  assert.equal(ctx.getCard(1).available, before + 1003);
});

test('分期差额：恢复旧备份只补缺少的差额，结清后不提前入账，不重复扣费', async t => {
  const { ctx } = await billApp(t);
  const before = ctx.getCard(1).available;
  await ctx.saveBillInst(1, null, billInput({principal:7500, perFee:2, startDate:'2026-10-12'}));
  await ctx.closeInst(1,1);
  const main = ctx.allTx().find(t => t.instId && t.type === 'spend');
  ctx.run("DELETE FROM transactions WHERE type='installment_diff'");
  const backup = bytes(ctx);
  ctx.todayStr = () => '2026-11-22';
  await ctx.replaceDatabase(backup);
  const rows = ctx.allTx().filter(r => r.instId);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.type === 'spend').id, main.id);
  const diff = rows.find(r => r.type === 'installment_diff');
  assert.equal(diff.amount, 300); assert.equal(diff.date, main.date);
  assert.equal(ctx.getCard(1).available, before - 2);
  assert.equal(ctx.instInfo(ctx.getInst(1,1)).posted, 1);
  assert.equal(await ctx.catchUpInstallments(), 0);
  await ctx.replaceDatabase(bytes(ctx));
  assert.equal(ctx.allTx().length, 3);
  await ctx.reopenInst(1,1);
  assert.equal(await ctx.catchUpInstallments(), 1);
  assert.equal(ctx.allTx().length, 5);
  assert.equal(ctx.getCard(1).available, before - 4);
});

test('分期差额：写第二笔失败时整期回滚，允许重试。零差额不生成流水', async t => {
  const { ctx } = await billApp(t);
  const before = ctx.getCard(1).available;
  const input = billInput({principal:7500, perFee:5, startDate:'2026-10-10'});
  ctx.run("CREATE TRIGGER fail_gap BEFORE INSERT ON transactions WHEN NEW.type='installment_diff' BEGIN SELECT RAISE(ABORT,'gap failed'); END");
  await assert.rejects(ctx.saveBillInst(1,null,input), /gap failed/);
  assert.equal(ctx.allTx().length, 1);
  assert.equal(ctx.allInsts().length, 0);
  assert.equal(ctx.getCard(1).available, before);
  ctx.run('DROP TRIGGER fail_gap');
  assert.equal(await ctx.saveBillInst(1,null,input), 1);
  assert.equal(ctx.allTx().length, 3);
  await ctx.deleteInst(1,1);
  assert.equal(ctx.getCard(1).available, before);
  await ctx.saveBillInst(1,null,billInput({principal:6000.01,firstAmounts:[]}));
  ctx.todayStr = () => '2027-03-22';
  assert.equal(await ctx.catchUpInstallments(), 6);
  const gaps = ctx.allTx().filter(t => t.type === 'installment_diff');
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].amount, 0.01); assert.equal(gaps[0].instPeriod, 6);
});

test('账单分期：极小差额和手填尾款按分保留正本金，不产生负差额', async t => {
  const { ctx } = await billApp(t);
  const context = ctx.billContext(ctx.getCard(1));
  for (const [actual, limit, firstAmounts] of [[0.09,0.08,[]],[0.12,0.09,[0.02]],[100,0.06,[99.95]],[10.01,10,[0.01,0.02]]]) {
    const n = ctx.billInstDraft({ ...context, limit }, billInput({ principal:actual, firstAmounts }));
    const { plan } = ctx.instInfo({ ...n, id:1, cardId:1 });
    assert.equal(plan.length, 6);
    assert.ok(plan.every(r => r.p >= 0.01 && r.difference >= 0 && ctx.money2(r.p + r.difference) === r.actual));
    assert.equal(ctx.money2(plan.reduce((s, r) => s + r.p, 0)), limit);
    assert.equal(ctx.money2(plan.reduce((s, r) => s + r.actual, 0)), actual);
  }
});

test('账单分期：旧账单分期迁移后无差额，已记金额和后续计划不变', async t => {
  const { ctx } = await billApp(t);
  await ctx.saveBillInst(1, null, billInput({ startDate:'2026-10-10' }));
  const legacy = new SQL.Database(bytes(ctx));
  legacy.run('ALTER TABLE installments DROP COLUMN actualPrincipal');
  await ctx.replaceDatabase(legacy.export());
  legacy.close();
  const n = ctx.getInst(1, 1), info = ctx.instInfo(n);
  assert.equal(n.actualPrincipal, null);
  assert.equal(info.split.actual, 6000);
  assert.equal(info.split.difference, 0);
  assert.equal(info.posted, 1);
  assert.deepEqual(Array.from(info.plan, r => r.p), [1500,1300,800,800,800,800]);
  ctx.todayStr = () => '2026-11-10';
  assert.equal(await ctx.catchUpInstallments(), 1);
  // 11/10 的第二期已经入账，11/22 出账后才参与还款拆分。
  assert.equal(ctx.allTx().find(r => r.instPeriod === 2).amount, 1300);
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 1500);
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1), '2026-11-22').remain, 2800);
});

test('账单分期：等额、尾差、非免息及提前指定首期，入账只扣手续费，删除恢复', async t => {
  const { ctx } = await billApp(t);
  const before = ctx.getCard(1).available;
  const posted = await ctx.saveBillInst(1, null, billInput({
    principal: 1000, periods: 3, firstAmounts: [], perFee: 3.25, startDate: '2026-10-12'
  }));
  assert.equal(posted, 1);
  const info = ctx.instInfo(ctx.getInst(1, 1));
  assert.deepEqual(Array.from(info.plan, x => x.p), [333.33,333.33,333.34]);
  assert.equal(info.payTotal, 1009.75);
  assert.equal(ctx.getCard(1).available, before-3.25);
  assert.equal(ctx.instInfo(ctx.getInst(1,1)).leftP, 666.67);
  await assert.rejects(ctx.saveBillInst(1, 1, billInput()), /已有入账/);
  await ctx.closeInst(1, 1);
  ctx.todayStr = () => '2026-12-12';
  assert.equal(await ctx.catchUpInstallments(), 0);
  assert.equal(ctx.cycleDue(ctx.getCard(1), ctx.parseDate('2026-09-22'), ctx.todayStr()).need, 5000);
  await ctx.reopenInst(1, 1);
  assert.equal(await ctx.catchUpInstallments(), 2);
  assert.equal(ctx.getCard(1).available, before-9.75);
  assert.equal(ctx.allTx().find(x => x.instPeriod === 3).amount, 336.59);
  await ctx.deleteInst(1, 1);
  assert.equal(ctx.getCard(1).available, before);
  assert.equal(ctx.allTx().length, 1);
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 6000);
});
test('账单分期：31号卡跨闰年二月，回到前台只补记一次，备份恢复保留计划和原账单', async t => {
  const { ctx } = app(t);
  ctx.run("UPDATE cards SET billDay='每月31号', available=15000");
  ctx.todayStr = () => '2028-02-03';
  await add(ctx, 'spend', '2028-01-24', 6000);
  const input = billInput({ sourceBill:'2028-01-31', startDate:'2028-02-29' });
  assert.equal(ctx.billContext(ctx.getCard(1)).next, input.startDate);
  await ctx.saveBillInst(1, null, input);
  const backup = bytes(ctx);
  assert.deepEqual(Array.from(ctx.instInfo(ctx.getInst(1, 1)).plan, x => x.date),
    ['2028-02-29','2028-03-31','2028-04-30','2028-05-31','2028-06-30','2028-07-31']);
  state(ctx, "checkedDay='2028-02-28'");
  ctx.todayStr = () => '2028-02-29';
  await Promise.all([ctx.checkBillDay(), ctx.checkBillDay()]);
  assert.equal(ctx.allTx().length, 2);
  assert.equal(ctx.cardNeed(ctx.getCard(1)), 1500);
  ctx.todayStr = () => '2028-03-31';
  await ctx.replaceDatabase(backup);
  assert.equal(ctx.allTx().length, 3);
  assert.equal(ctx.instInfo(ctx.getInst(1, 1)).leftP, 3200);
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 2800);
  const original = ctx.summarizeDb(state(ctx, 'db'));
  ctx.run("UPDATE installments SET firstAmounts='[1300,1500]'");
  const updated = ctx.summarizeDb(state(ctx, 'db'));
  assert.notEqual(original.canon, updated.canon);
  assert.equal(ctx.computeDiffs(original, updated)[0].lines[0].name, '前几期本金');
});
test('账单分期：拒绝非法金额、无剩余可分及重复提交，写入失败可重试', async t => {
  const { ctx } = await billApp(t);
  for (const bad of [
    {principal:0}, {principal:0.01,firstAmounts:[]}, {principal:10.123}, {periods:1}, {periods:2.5},
    {periods:1201}, {periods:2}, {firstAmounts:[null]}, {firstAmounts:[100,-2]}, {firstAmounts:[0]},
    {firstAmounts:[123.456]}, {firstAmounts:[6000]}, {firstAmounts:[5000,1200]}, {firstAmounts:[5999.99]},
    {startDate:'2026-09-22'}, {startDate:'2026-11-31'}, {startDate:''}, {perFee:-1}, {perFee:NaN}
  ]) await assert.rejects(ctx.saveBillInst(1, null, billInput(bad)));
  assert.equal(ctx.allInsts().length, 0);
  const persist = ctx.persistNow;
  ctx.persistNow = async () => {throw new Error('模拟保存失败')};
  const before = ctx.getCard(1).available;
  await assert.rejects(ctx.saveBillInst(1, null, billInput({ perFee:15, startDate:'2026-10-10' })), /保存失败/);
  assert.equal(ctx.getCard(1).available, before);
  assert.equal(ctx.allTx().length, 1);
  assert.equal(ctx.billContext(ctx.getCard(1)).limit, 6000);
  ctx.persistNow = persist;
  const saved = await Promise.allSettled([ctx.saveBillInst(1, null, billInput()), ctx.saveBillInst(1, null, billInput())]);
  assert.deepEqual(saved.map(x => x.status), ['fulfilled','rejected']);
  assert.equal(ctx.allInsts().length, 1);
  ctx.run("UPDATE installments SET firstAmounts='bad'");
  ctx.todayStr = () => '2026-10-22';
  assert.equal(await ctx.catchUpInstallments(), 0);
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 6000);
});

test('账单分期：旧分期迁移后计划不变，新旧分期可同时入账并独立还原', async t => {
  const { ctx } = await billApp(t);
  await ctx.saveInst(1, null, { name:'原分期', principal:600, periods:3, perFee:4, startDate:'2026-10-22' });
  const legacy = new SQL.Database(bytes(ctx));
  for (const name of ['sourceBill', 'transferDate', 'anchorDay', 'firstAmounts']) {
    legacy.run('ALTER TABLE installments DROP COLUMN ' + name);
  }
  await ctx.replaceDatabase(legacy.export());
  legacy.close();
  const old = ctx.getInst(1, 1);
  assert.equal(old.sourceBill, null);
  assert.equal(ctx.instInfo(old).perPay, 204);
  await ctx.saveBillInst(1, null, billInput({ firstAmounts:[] }));
  ctx.todayStr = () => '2026-10-22';
  assert.equal(await ctx.catchUpInstallments(), 2);
  assert.equal(ctx.cardNeed(ctx.getCard(1)), 1204);
  assert.equal(ctx.getCard(1).available, 12000 - 204);
  await ctx.deleteInst(1, 2);
  assert.equal(ctx.getInst(1, 1).name, '原分期');
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 6204);
  assert.equal(ctx.getCard(1).available, 12000 - 204);
});
test('账单分期：不能转走其他账期欠款，也不影响其他卡片', async t => {
  const { ctx } = await billApp(t);
  await add(ctx, 'spend', '2026-08-03', 500);
  await add(ctx, 'spend', '2026-10-14', 3000);
  await ctx.addCard({ bank:'另一张卡', fixed:10000, billDay:'每月22号', repayDay:'固定：2026-10-11' });
  await ctx.addTransaction(2, { date:'2026-09-01', type:'spend', amount:200 });
  await ctx.saveBillInst(1, null, billInput());
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 500);
  assert.equal(ctx.overdueInfo(ctx.getCard(1)).remain, 500);
  assert.equal(ctx.billContext(ctx.getCard(1)).limit, 0);
  assert.equal(ctx.billContext(ctx.getCard(2)).limit, 200);
  ctx.todayStr = () => '2026-10-22';
  await ctx.catchUpInstallments();
  assert.equal(ctx.repaymentCapacity(ctx.getCard(1)).remain, 500 + 3000 + 1500);
  assert.equal(ctx.repaymentCapacity(ctx.getCard(2)).remain, 200);
});
