const test = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../src/db');
// PGlite đã cài ở parking-node: dùng lại, không thêm dependency.
const { makePool } = require('../../parking-node/test/helpers');
const fs = require('node:fs');
const path = require('node:path');

test('khách trả thêm phần chênh: doanh thu phiên là tổng các lần thu; tin gửi lại không cộng hai lần', async (t) => {
  const db = await makePool('A', 1);
  t.after(() => db.db.close());
  await db.query(fs.readFileSync(path.join(__dirname, '../src/schema.sql'), 'utf8'));
  pool.connect = db.connect;
  const { processEvent } = require('../src/consumer');
  const pay = (eventId, fee) => processEvent({ content: Buffer.from(JSON.stringify({
    event: 'PAYMENT_COMPLETED', eventId, parkingId: 'A', sessionId: 's1', fee, occurredAt: '2026-12-22T03:00:00Z' })) }, 0);
  await pay('e1', 25000);
  await pay('e2', 40000);
  await pay('e2', 40000);
  assert.equal(Number((await db.query('SELECT fee FROM stats_sessions')).rows[0].fee), 65000);
  assert.equal(Number((await db.query('SELECT sum(revenue) AS n FROM stats_hourly')).rows[0].n), 65000);
});
