const test = require('node:test');
const assert = require('node:assert/strict');
const { makePool } = require('./helpers');
const { makeApp } = require('../src/app');

async function start() {
  const pool = await makePool('B', 3);
  const server = makeApp({ pool, parkingId: 'B', internalKey: 'k' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { key = 'k', method = 'GET', body } = {}) =>
    fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(key ? { 'x-internal-key': key } : {}) },
      body: body && JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  return { call, pool, close: () => server.close() };
}

test('HTTP: health mở, API cần khoá nội bộ, luồng đặt/vào/ra/huỷ', async (t) => {
  const { call, close } = await start();
  t.after(close);

  assert.deepEqual(await call('/health', { key: null }), { status: 200, body: { status: 'UP', parkingId: 'B' } });
  assert.equal((await call('/api/availability', { key: null })).status, 401);
  assert.equal((await call('/api/availability', { key: 'sai' })).status, 401);
  assert.deepEqual((await call('/api/availability')).body, { parkingId: 'B', available: 3, total: 3, byType: { CAR: { available: 3, total: 3 } } });

  assert.equal((await call('/api/reservations', { method: 'POST', body: { slotCode: 'B01' } })).status, 400);
  const body = { requestId: 'q1', userId: 'u1', slotCode: 'B01', licensePlate: '29A-111.11' };
  const r = await call('/api/reservations', { method: 'POST', body });
  assert.equal(r.status, 201);
  assert.equal((await call('/api/reservations', { method: 'POST', body })).status, 200);   // retry
  assert.equal((await call('/api/reservations', { method: 'POST', body: { ...body, requestId: 'q2' } })).status, 409);
  // TC54: biển số sai định dạng -> 400; đúng thì lưu dạng chuẩn
  assert.deepEqual((await call('/api/reservations', { method: 'POST', body: { ...body, requestId: 'q3', slotCode: 'B03', licensePlate: 'abc' } })).body, { error: 'INVALID_PLATE' });
  assert.equal(r.body.license_plate, '29A11111');
  assert.equal((await call('/api/slots/B03/enter', { method: 'POST', body: { licensePlate: '12' } })).status, 400);

  assert.equal((await call('/api/slots/B02/fly', { method: 'POST' })).status, 404);
  assert.equal((await call('/api/slots/B02/exit', { method: 'POST' })).status, 409);
  assert.equal((await call('/api/slots/B02/enter', { method: 'POST' })).body.status, 'OCCUPIED');
  assert.deepEqual((await call('/api/slots/available')).body.map((x) => x.slotCode), ['B03']);

  assert.equal((await call('/api/reservations/not-a-uuid', { method: 'DELETE' })).status, 404);
  assert.equal((await call(`/api/reservations/${r.body.id}?userId=u1`, { method: 'DELETE' })).status, 200);
  assert.deepEqual((await call('/api/reservations?userId=u1')).body.map((x) => x.status), ['CANCELLED']);
});

test('bảng giá: xem, sửa (kiểm dữ liệu), seed không ghi đè giá đã sửa', async (t) => {
  const { call, pool, close } = await start();
  t.after(close);
  const list = await call('/api/pricing');
  assert.deepEqual(list.body.map((r) => r.vehicleType), ['CAR', 'MOTO']);
  const car = { ...list.body[0], firstBlockFee: 30000 };
  assert.equal((await call('/api/pricing', { method: 'PUT', body: [{ ...car, nextHourFee: -5 }] })).status, 400);
  assert.equal((await call('/api/pricing', { method: 'PUT', body: [car] })).body[0].firstBlockFee, 30000);
  await require('../src/db').init(pool, 'B', 3);
  assert.equal((await call('/api/pricing')).body[0].firstBlockFee, 30000);
});

test('TC29–TC32 QR ở cổng: đúng thì vào/ra được; sửa ký tự 401; QR bãi khác 403; dùng lại 409', async (t) => {
  const { call, close } = await start();
  t.after(close);
  const res = await call('/api/reservations', { method: 'POST', body: { requestId: 'qr1', userId: 'u1', slotCode: 'B01', licensePlate: '30A-123.45' } });
  const { qrToken } = res.body;
  assert.ok(qrToken);
  const scan = (token, action = 'enter') => call('/api/gate/scan', { method: 'POST', body: { token, action } });

  assert.equal((await scan(qrToken.slice(0, 5) + (qrToken[5] === 'x' ? 'y' : 'x') + qrToken.slice(6))).status, 401);   // TC30
  const other = require('../src/qr').sign('k:qr:A', { p: 'A', r: res.body.id, e: 9e9 });
  assert.equal((await scan(other)).status, 401);                                       // khoá bãi A không hợp lệ ở bãi B
  const forged = require('../src/qr').sign('k:qr:B', { p: 'A', r: res.body.id, e: 9e9 });
  assert.deepEqual((await scan(forged)).body, { error: 'WRONG_PARKING' });             // TC31

  const enter = await scan(qrToken);                                                   // TC29
  assert.deepEqual([enter.status, enter.body.status, enter.body.session.licensePlate], [200, 'OCCUPIED', '30A12345']);
  assert.deepEqual([(await scan(qrToken)).status, (await scan(qrToken)).body.error], [409, 'QR_USED']);   // TC32
  // xe đang trong bãi (USED): danh sách vẫn trả QR để khách quét ở cổng ra
  assert.equal((await call('/api/reservations')).body[0].qrToken, qrToken);
  assert.equal((await scan(qrToken, 'exit')).body.status, 'AVAILABLE');               // ra bằng QR (dưới 5 phút: miễn phí)
  assert.deepEqual((await scan(qrToken, 'exit')).body, { error: 'NOT_INSIDE' });
  // đã ra khỏi bãi: không còn QR
  assert.equal((await call('/api/reservations')).body[0].qrToken, undefined);
});

test('QR của lượt đặt sau không vào được bằng chỗ đang giữ cho người khác', async (t) => {
  const { call, pool, close } = await start();
  t.after(close);
  const book = (id, userId, plate) => call('/api/reservations', { method: 'POST',
    body: { requestId: id, userId, slotCode: 'B01', licensePlate: plate, durationMinutes: 30,
      ...(userId === 'bob' && { startTime: new Date(Date.now() + 40 * 60_000).toISOString() }) } });
  const alice = await book('a', 'alice', '30A-111.11');
  const bob = await book('b', 'bob', '30A-222.22');
  assert.deepEqual([alice.status, bob.status], [201, 201]);
  const scan = (token) => call('/api/gate/scan', { method: 'POST', body: { token, action: 'enter' } });
  assert.deepEqual(await scan(bob.body.qrToken), { status: 409, body: { error: 'INVALID_STATE' } });
  assert.deepEqual((await pool.query('SELECT status FROM reservations ORDER BY start_time')).rows.map((r) => r.status), ['ACTIVE', 'ACTIVE']);
  assert.equal((await scan(alice.body.qrToken)).body.session.userId, 'alice');
});

test('NV-01 HTTP: kiểm giờ đến / thời lượng; đặt trước rồi xem lịch slot', async (t) => {
  const { call, close } = await start();
  t.after(close);
  const body = (id, extra) => ({ requestId: id, userId: 'u1', slotCode: 'B01', licensePlate: '30A-123.45', ...extra });
  const post = (b) => call('/api/reservations', { method: 'POST', body: b });
  assert.deepEqual((await post(body('t1', { startTime: 'hôm qua' }))).body, { error: 'INVALID_START_TIME' });
  assert.deepEqual((await post(body('t2', { startTime: new Date(Date.now() + 8 * 86400_000).toISOString() }))).body, { error: 'INVALID_START_TIME' });
  assert.deepEqual((await post(body('t3', { durationMinutes: 10 }))).body, { error: 'INVALID_DURATION' });
  const at = new Date(Date.now() + 3 * 3600_000);
  const r = await post(body('t4', { startTime: at.toISOString(), durationMinutes: 90 }));
  assert.equal(r.status, 201);
  assert.equal(new Date(r.body.end_time) - new Date(r.body.start_time), 90 * 60_000);
  const date = new Date(at.getTime() + 7 * 3600_000).toISOString().slice(0, 10);
  assert.equal((await call(`/api/slots/B01/schedule?date=${date}`)).body.length, 1);
  assert.equal((await call('/api/slots/B01/schedule')).status, 400);
});

test('PT-05 nhân viên gọi thẳng node bằng JWT: chỉ bãi mình, chỉ thao tác được phép; CORS cho trang web', async (t) => {
  const crypto = require('node:crypto');
  const k = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const tok = (p) => {
    const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ ...p, exp: Date.now() / 1000 + 600 })}`;
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), k.privateKey).toString('base64url')}`;
  };
  const pool = await makePool('B', 3);
  const server = makeApp({ pool, parkingId: 'B', internalKey: 'k', jwtPublicKey: k.publicKey }).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, token, { method = 'GET', body } = {}) => fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), origin: 'http://localhost:3000' },
    body: body && JSON.stringify(body) });

  const staffB = tok({ role: 'STAFF', parkingId: 'B' });
  const enter = await call('/api/slots/B01/enter', staffB, { method: 'POST', body: {} });
  assert.equal(enter.status, 200);
  assert.equal(enter.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  assert.equal((await call('/api/slots', staffB)).status, 200);
  assert.equal((await call('/api/slots/B02/enter', tok({ role: 'STAFF', parkingId: 'A' }), { method: 'POST', body: {} })).status, 403);
  assert.equal((await call('/api/slots/B02/enter', tok({ role: 'USER' }), { method: 'POST', body: {} })).status, 403);
  assert.equal((await call('/api/pricing', staffB, { method: 'PUT', body: [] })).status, 403);   // không nằm trong danh sách được phép
  assert.equal((await call('/api/slots/B02/enter', tok({ role: 'ADMIN' }), { method: 'POST', body: {} })).status, 200);
  assert.equal((await call('/api/slots', 'rác')).status, 401);
  const pre = await fetch(`${base}/api/slots`, { method: 'OPTIONS', headers: { origin: 'http://localhost:3000' } });
  assert.equal(pre.status, 204);
});

test('GS-04 /metrics: không cần khoá; có thời gian request, outbox chưa gửi, số chỗ theo loại', async (t) => {
  const pool = await makePool('B', 3);
  const server = makeApp({ pool, parkingId: 'B', internalKey: 'k' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${base}/api/slots/B01/enter`, { method: 'POST', headers: { 'x-internal-key': 'k', 'content-type': 'application/json' }, body: '{}' });
  require('../src/metrics').incRedelivered();
  const text = await (await fetch(`${base}/metrics`)).text();
  assert.match(text, /cmd_redelivered_total\{parking="B"\} [1-9]/);   // PD-25
  assert.match(text, /outbox_unpublished\{parking="B"\} 1/);
  assert.match(text, /parking_slots\{type="CAR",state="available",parking="B"\} 2/);
  assert.match(text, /http_request_duration_seconds_count\{parking="B",method="POST",route="\/api\/slots\/:code\/:action",code="200"\} 1/);
});

test('PD-17 chỉ request nội bộ được phép cập nhật HLC qua HTTP', async (t) => {
  const crypto = require('node:crypto');
  const { compareHlc } = require('../src/hlc');

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

  const claims = {
    role: 'STAFF',
    parkingId: 'B',
    exp: Date.now() / 1000 + 600,
  };

  const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}`;
  const token = `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}`;

  const pool = await makePool('B', 3);
  const server = makeApp({
    pool,
    parkingId: 'B',
    internalKey: 'k',
    jwtPublicKey: publicKey,
  }).listen(0);

  await new Promise((resolve) => server.once('listening', resolve));

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.db.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (path, headers = {}) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({}),
    });

    return {
      status: response.status,
      body: await response.json(),
    };
  };

  // 1. JWT hợp lệ nhưng tự gửi HLC tương lai: node phải bỏ qua.
  const forgedHlc = `${String(Date.now() + 86_400_000).padStart(13, '0')}-0000`;

  const staffResult = await call('/api/slots/B01/enter', {
    authorization: `Bearer ${token}`,
    'x-hlc': forgedHlc,
  });

  assert.equal(staffResult.status, 200);

  assert.ok(
    compareHlc(staffResult.body.session.hlc, forgedHlc) < 0,
    'Nhân viên không được tự điều khiển HLC của node',
  );

  // 2. Internal key đúng nhưng HLC không hợp lệ: phải bị từ chối.
  const invalid = await call('/api/slots/B02/enter', {
    'x-internal-key': 'k',
    'x-hlc': 'invalid-hlc',
  });

  assert.deepEqual(invalid, {
    status: 400,
    body: { error: 'INVALID_HLC' },
  });

  // Slot B02 vẫn phải trống vì request lỗi không được thực hiện nghiệp vụ.
  const slot = await pool.query(
    `SELECT status FROM parking_slots WHERE slot_code = 'B02'`,
  );

  assert.equal(slot.rows[0].status, 'AVAILABLE');

  // 3. Internal key đúng và HLC hợp lệ: session phải lớn hơn HLC cha.
  const parentHlc = `${String(Date.now() + 120_000).padStart(13, '0')}-0000`;

  const internalResult = await call('/api/slots/B02/enter', {
    'x-internal-key': 'k',
    'x-hlc': parentHlc,
  });

  assert.equal(internalResult.status, 200);

  assert.ok(
    compareHlc(internalResult.body.session.hlc, parentHlc) > 0,
    'Parking Node phải cập nhật HLC trước khi tạo session',
  );
});
