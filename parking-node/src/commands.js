const hlc = require('./hlc');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const amqp = require('amqplib');
const { makeConnector } = require('./amqp-connect');
const { canonical, verifySignature } = require('./command-signature');
const { enrichReply } = require('./reply-envelope');
const { reserveIn, endReservationIn, confirmSagaIn, payIn } = require('./slots');
const { checkFencing } = require('./fencing');
const { normalizePlate, isPlate } = require('./plate');
const { tokenFor } = require('./gate');
const { decodeAdmin, dispatchAdminIn } = require('./admin-commands');
const { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } = require('@opentelemetry/api');
const commandTracer = trace.getTracer('parking-node/commands');

class InvalidCommand extends Error {}
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, n = 128) => typeof v === 'string' && v.length > 0 && v.length <= n && !/[\u0000-\u001f\u007f]/.test(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META = ['causationId', 'traceparent', 'hlc', 'fencingToken'];

function decodeCommand(m, parkingId, internalKey) {
  if (m.content.length > 10240) throw new InvalidCommand('COMMAND_TOO_LARGE');
  let body;
  try { body = JSON.parse(m.content.toString()); } catch { throw new InvalidCommand('INVALID_JSON'); }
  const p = m.properties ?? {};
  if (!object(body) || !verifySignature(internalKey, body, p)) throw new InvalidCommand('UNTRUSTED_COMMAND');
  if (body.schemaVersion !== 1 || !['reserve', 'cancel', 'pay', 'confirm'].includes(body.type) || body.parkingId !== parkingId || !object(body.payload)) {
    throw new InvalidCommand('INVALID_ENVELOPE');
  }
  if (!object(body.actor) || !str(body.actor.userId, 64) || !/^[A-Za-z0-9_-]+$/.test(body.actor.userId) || !['USER', 'STAFF', 'ADMIN'].includes(body.actor.role)) {
    throw new InvalidCommand('INVALID_ACTOR');
  }
  const prefix = `${body.actor.userId}:`;
  const saga = body.payload.sagaId;
  if (saga !== undefined && (!UUID.test(saga) || body.fencingToken === undefined ||
      !['reserve', 'cancel', 'confirm'].includes(body.type) ||
      p.messageId !== `${saga}:${body.payload.step}:${body.type}` ||
      !Number.isInteger(body.payload.step) || body.payload.step < 0 || body.payload.step > 4 ||
      (body.type === 'reserve' && body.payload.requestId !== undefined && body.payload.requestId !== p.messageId))) {
    throw new InvalidCommand('INVALID_SAGA_COMMAND');
  }
  if (body.type === 'confirm' && saga === undefined) throw new InvalidCommand('INVALID_SAGA_COMMAND');
  if (saga !== undefined && body.type !== 'reserve' && !UUID.test(body.payload.reservationId ?? '')) {
    throw new InvalidCommand('INVALID_SAGA_COMMAND');
  }
  if (!str(p.messageId, 128) || (saga === undefined && (!p.messageId.startsWith(prefix) || !str(p.messageId.slice(prefix.length), 64))) ||
      !str(p.correlationId, 255) || !str(p.replyTo) || !/^[A-Za-z0-9._-]+$/.test(p.replyTo) ||
      (p.expiration !== undefined && !/^\d+$/.test(p.expiration))) throw new InvalidCommand('INVALID_PROPERTIES');
  for (const k of ['messageId', 'correlationId', 'replyTo', 'expiration']) {
    if (body[k] !== undefined && body[k] !== p[k]) throw new InvalidCommand('PROPERTY_MISMATCH');
  }
  if (p.type !== undefined && p.type !== body.type) throw new InvalidCommand('TYPE_MISMATCH');
  if (m.fields?.routingKey && ![`cmd.${parkingId}.${body.type}`, `cmd.${parkingId}.${body.type}.admin`].includes(m.fields.routingKey)) throw new InvalidCommand('ROUTING_MISMATCH');
  for (const k of ['schemaVersion', 'actor', ...META]) {
    if (p.headers?.[k] !== undefined && canonical(p.headers[k]) !== canonical(body[k])) throw new InvalidCommand('HEADER_MISMATCH');
  }
  if (META.some((k) => body[k] !== undefined && (k === 'fencingToken'
    ? !((Number.isSafeInteger(body[k]) && body[k] >= 0) || (typeof body[k] === 'string' && /^\d{1,20}$/.test(body[k])))
    : !str(body[k], 512)))) throw new InvalidCommand('INVALID_METADATA');
  if (
    body.hlc !== undefined
    && !/^\d{13}-\d{4}$/.test(body.hlc)
  ) {
    throw new InvalidCommand('INVALID_HLC');
  }
  return { ...body, messageId: p.messageId, correlationId: p.correlationId, replyTo: p.replyTo, expiration: p.expiration };
}

async function dispatch(c, env, { parkingId, reservationMinutes, qrSecret }) {
  const b = env.payload;
  const actor = env.actor;
  const error = (code, message) => ({ code, body: { error: message } });
  // Identity always comes from the signed server actor; payload identity cannot widen access.
  if ((b.userId !== undefined && b.userId !== actor.userId) ||
      (b.requestId !== undefined && b.requestId !== env.messageId) ||
      (b.paymentKey !== undefined && b.paymentKey !== env.messageId)) return error(403, 'IDENTITY_MISMATCH');
  if (actor.role === 'STAFF' && actor.parkingId !== parkingId) return error(403, 'FORBIDDEN');
  if (b.sagaId && (!['USER', 'ADMIN'].includes(actor.role) || env.fencingToken === undefined)) return error(403, 'FORBIDDEN');
  if (env.type === 'reserve') {
    if (!['USER', 'ADMIN'].includes(actor.role)) return error(403, 'FORBIDDEN');
    if (!str(b.slotCode) || !str(b.licensePlate)) return error(400, 'INVALID_RESERVATION');
    const licensePlate = normalizePlate(b.licensePlate);
    if (!isPlate(licensePlate)) return error(400, 'INVALID_PLATE');
    if (b.startTime !== undefined && !(Date.parse(b.startTime) < Date.now() + 7 * 86400_000)) return error(400, 'INVALID_START_TIME');
    const durationMinutes = b.durationMinutes ?? 120;
    if (!Number.isInteger(durationMinutes) || durationMinutes < 30 || durationMinutes > 1440) return error(400, 'INVALID_DURATION');
    const out = await reserveIn(c, parkingId, { ...b, licensePlate, durationMinutes, requestId: env.messageId, userId: actor.userId }, reservationMinutes);
    if (out.code < 300) out.body = { ...out.body, qrToken: tokenFor(qrSecret, parkingId, out.body) };
    return out;
  }
  if (env.type === 'cancel' || env.type === 'confirm') {
    if (!UUID.test(b.reservationId ?? '')) return error(404, 'RESERVATION_NOT_ACTIVE');
    if (env.type === 'confirm') return confirmSagaIn(c, b.reservationId, actor.userId, b.sagaId, b.step);
    return endReservationIn(c, parkingId, b.reservationId, 'CANCELLED',
      actor.role === 'USER' || b.sagaId ? actor.userId : undefined, b.sagaId, b.step);
  }
  if (!['USER', 'ADMIN'].includes(actor.role)) return error(403, 'FORBIDDEN');
  if (!UUID.test(b.sessionId ?? '')) return error(404, 'SESSION_NOT_FOUND');
  if (b.method !== undefined && b.method !== 'ONLINE') return error(400, 'INVALID_PAYMENT_METHOD');
  return payIn(c, {
    sessionId: b.sessionId,
    method: 'ONLINE',
    paymentKey: env.messageId,
    userId: actor.userId,
    parkingId
  });
}

// PD-14b: DB lệch epoch etcd (primary cũ) hoặc mất etcd quá lâu -> trả mã lỗi, không ghi. Không lưu inbox để gửi lại được.
async function epochError(pool, c) {
  if (typeof pool.checkEpoch !== 'function') return null;
  try { await pool.checkEpoch(c); return null; } catch (e) {
    if (e.code === 'STALE_DB_EPOCH' || e.code === 'ETCD_UNREACHABLE') return { code: e.status, body: { error: e.code, ...e.details } };
    throw e;
  }
}

function makeCommandProcessor({ pool, parkingId, internalKey, reservationMinutes = 15, qrSecret = `${internalKey}:qr:${parkingId}`, now = Date.now, adminEnabled = true, beforeDispatch }) {
  const processCommand = async (m, transaction = null) => {
    const adminCommand = /^cmd\.(zone-|all\.)/.test(m.fields?.routingKey ?? '');
    let env;
    try {
      env = adminCommand && adminEnabled ? decodeAdmin(m, parkingId, internalKey) : decodeCommand(m, parkingId, internalKey);
    } catch (error) {
      if (adminCommand && !(error instanceof InvalidCommand)) throw new InvalidCommand(error.message);
      throw error;
    }

    const parent = env.traceparent ? propagation.extract(ROOT_CONTEXT, { traceparent: env.traceparent }) : ROOT_CONTEXT;
    return commandTracer.startActiveSpan('command.receive', {
      kind: SpanKind.CONSUMER,
      attributes: { 'messaging.system': 'rabbitmq', 'messaging.destination.name': m.fields?.routingKey ?? `cmd.${parkingId}` },
    }, parent, async (span) => {
      try { return await processEnvelope(m, env, adminCommand, transaction); }
      catch (error) {
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        throw error;
      } finally { span.end(); }
    });
  };

  // A static primary can commit a FIFO batch together. Epoch-aware deployments keep per-command fencing.
  if (typeof pool.checkEpoch !== 'function') {
    processCommand.batch = async (messages) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const results = [];
        for (let index = 0; index < messages.length; index++) {
          try {
            results.push(await processCommand(messages[index], client));
          } catch (error) {
            error.commandBatchIndex = index;
            throw error;
          }
        }
        await client.query('COMMIT');
        return results;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    };
  }
  return processCommand;

  async function processEnvelope(m, env, adminCommand, transaction) {
    // Cập nhật HLC ngay khi nhận lệnh, trước khi phát sinh sự kiện mới.
    if (env.hlc !== undefined) {
      hlc.update(env.hlc);
    }

    const hash = createHash('sha256').update(canonical({ type: env.type, parkingId, actor: env.actor, payload: env.payload })).digest('hex');
    const c = transaction ?? await pool.connect();
    try {
      if (!transaction) await c.query('BEGIN');
      const stale = await epochError(pool, c);
      if (stale) { await c.query('ROLLBACK'); return { ...stale, messageId: env.messageId }; }
      // Token và ghi nghiệp vụ nằm trong cùng giao dịch inbox.
      const fence = await checkFencing(c, env.payload.sagaId ? 'reconcile' : 'default', env.fencingToken);
      let out;
      if (!fence.ok) {
        // Không lưu lỗi token cũ vào inbox: leader mới phải được gửi lại cùng messageId.
        if (transaction) throw Object.assign(new Error('FENCING_REQUIRES_INDIVIDUAL_TRANSACTION'), { individual: true });
        await c.query('ROLLBACK');
        return { code: fence.code, body: { error: fence.error }, messageId: env.messageId };
      }
      const inserted = await c.query(`INSERT INTO inbox_messages(message_id, command_type, request_hash)
        VALUES ($1,$2,$3) ON CONFLICT (message_id) DO NOTHING RETURNING message_id`, [env.messageId, env.type, hash]);
      if (!inserted.rowCount) {
        const prior = (await c.query('SELECT command_type, request_hash, result, status_code FROM inbox_messages WHERE message_id=$1', [env.messageId])).rows[0];
        if (!prior) throw new Error('Inbox row disappeared');
        out = prior.request_hash !== hash || prior.command_type !== env.type
          ? { code: 422, body: { error: 'IDEMPOTENCY_KEY_REUSED' } }
          : { code: prior.status_code, body: prior.result };
        if (out.code == null || out.body == null) throw new Error('Incomplete inbox result');
      } else if (Number.isSafeInteger(env.deadlineAt) && now() > env.deadlineAt) {
        // PD-06: TTL của RabbitMQ chỉ tính lúc tin nằm trong queue; tin đã prefetch rồi chờ s.tail có thể quá hạn.
        // Không áp dụng nữa, lưu kết quả 410 vào inbox để gửi lại cùng messageId cũng nhận đúng kết quả này.
        out = { code: 410, body: { error: 'COMMAND_EXPIRED' } };
        // Lệnh saga được leader gửi lại cùng ID với hạn mới: không giữ 410, để lần sau thực hiện thật.
        if (env.payload.sagaId) await c.query('DELETE FROM inbox_messages WHERE message_id=$1', [env.messageId]);
      } else {
        await beforeDispatch?.(m, c); // Test-only faults exercise the real inbox transaction rollback.
        out = adminCommand ? await dispatchAdminIn(c, env, { parkingId }) : await dispatch(c, env, { parkingId, reservationMinutes, qrSecret });
        // Normalize Date values once: first delivery and replay return identical JSON.
        out.body = JSON.parse(JSON.stringify(out.body));
      }
      const metadata = Object.fromEntries(
        META
          .filter((k) => k !== 'hlc' && env[k] !== undefined)
          .map((k) => [k, env[k]])
      );

      const carrier = {};
      propagation.inject(context.active(), carrier);
      if (carrier.traceparent) metadata.traceparent = carrier.traceparent;
      // Phản hồi là thông điệp mới của Node, nên dùng timestamp mới.
      metadata.hlc = hlc.now();
      const payload = { schemaVersion: 1, type: 'COMMAND_RESULT', commandType: env.type, parkingId, commandId: env.messageId,
        actor: env.actor, statusCode: out.code, result: out.body, ...metadata };
      const properties = { messageId: randomUUID(), correlationId: env.correlationId, type: 'COMMAND_RESULT',
        headers: { schemaVersion: 1, ...metadata, causationId: env.causationId ?? env.messageId } };
      await enrichReply(c, env, payload, properties, internalKey, out.replySlot);
      await c.query(`WITH saved AS (
        UPDATE inbox_messages SET result=$5,status_code=$6,processed_at=now()
        WHERE message_id=$1 AND $7::boolean
      )
      INSERT INTO command_reply_outbox(command_id, reply_to, payload, properties) VALUES ($1,$2,$3,$4)`,
        [env.messageId, env.replyTo, payload, properties, out.body, out.code, inserted.rowCount > 0]);
      // Kiểm lại trước COMMIT: giao dịch đã qua lần kiểm đầu rồi bị chậm thì không được commit vào primary cũ sau failover
      const late = await epochError(pool, c);
      if (late) { await c.query('ROLLBACK'); return { ...late, messageId: env.messageId }; }
      if (!transaction) await c.query('COMMIT');
      return { ...out, messageId: env.messageId, duplicate: !inserted.rowCount };
    } catch (e) {
      if (!transaction) await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { if (!transaction) c.release(); }
  }
}

function crashAfterCommitOnce(result) {
  if (process.env.NODE_ENV !== 'test' || process.env.COMMAND_TEST_CRASH_MESSAGE_ID !== result.messageId) return;
  const name = createHash('sha256').update(result.messageId).digest('hex');
  try { fs.closeSync(fs.openSync(path.join(os.tmpdir(), `pd02-crash-${name}`), 'wx')); }
  catch (e) { if (e.code === 'EEXIST') return; throw e; }
  process.exit(86);
}

function startCommandConsumer({ url, pool, parkingId, internalKey, log = console,
  connect = amqp.connect, retryMs = 5000, timers = { setTimeout, clearTimeout },
  processCommand = makeCommandProcessor({ pool, parkingId, internalKey }), afterCommit = crashAfterCommitOnce, retryOrDead }) {
  const connectAny = makeConnector(url, connect);
  let stopped = false;
  let state;
  let wake;
  let retryTimer;
  const initialRetryMs = Math.min(60000, Math.max(1, retryMs));
  let reconnectMs = initialRetryMs;
  const end = (s) => {
    if (s.dead) return;
    s.dead = true;
    s.closed();
    s.conn.close().catch(() => {});
  };
  const loop = (async () => {
    while (!stopped) {
      let s;
      try {
        const conn = await connectAny();
        s = { conn, dead: false, tail: Promise.resolve(), pending: [], draining: false }; state = s;
        const closed = new Promise((r) => { s.closed = r; });
        conn.on('error', () => end(s)); conn.on('close', () => end(s));
        if (stopped) { end(s); break; }
        s.channels = [];
        // PD-06: hàng thường prefetch 16, hàng quản trị prefetch 4. Hàng admin là tuỳ chọn: bãi chưa có
        // queue admin (vd D–F của overlay 6 bãi) thì bỏ qua, không làm hỏng consumer hàng thường.
        for (const [queue, prefetch, optional] of [[`cmd.${parkingId}`, 16, false], [`cmd.${parkingId}.admin`, 4, true]]) {
          const ch = await conn.createChannel();
          if (optional) {
            ch.on('error', () => {});
            const ok = await ch.checkQueue(queue).then(() => true, () => false);
            if (!ok) {
              if (!s.adminWarned) log.info?.('không có hàng đợi lệnh quản trị, bỏ qua', { parkingId, queue });
              s.adminWarned = true;
              try { await ch.close(); } catch { /* channel đã đóng do lỗi 404 */ }
              continue;
            }
          } else {
            // A missing required queue emits channel.error as well as rejecting checkQueue.
            // Install listeners first so that setup failure enters the reconnect loop.
            ch.on('error', () => end(s)); ch.on('close', () => end(s));
            await ch.checkQueue(queue); // Topology owned by definitions/policy, not redeclared here.
          }
          if (optional) { ch.on('error', () => end(s)); ch.on('close', () => end(s)); }
          const entry = { ch }; s.channels.push(entry);
          await ch.prefetch(prefetch);
          if (stopped) { end(s); break; }
          if (s.dead) throw new Error('Command channel closed during setup');
          const { consumerTag } = await ch.consume(queue, (m) => {
            if (!m) { end(s); return; }
            if (m.fields?.redelivered) require('./metrics').incRedelivered();   // PD-25
            const receivedAt = performance.now();
            const processOne = async (failure) => {
              if (s.dead || stopped) return;
              try {
                if (failure) throw failure;
                const metric = require('./metrics').consumerStage;
                metric.observe({ stage: 'prefetch_wait' }, (performance.now() - receivedAt) / 1000);
                const endProcessing = metric.startTimer({ stage: 'processing' });
                let result;
                try { result = await processCommand(m); } finally { endProcessing(); }
                await afterCommit(result);
                if (!s.dead) ch.ack(m); // processor returns only after COMMIT succeeds.
              } catch (error) {
                log.error('command processing failed', { parkingId, error: error.message });
                if (s.dead) return;
                // PD-08 transfers only after rollback; a failed transfer leaves the source unacked.
                const transferred = await retryOrDead?.({ ch, message: m, error, permanent: error instanceof InvalidCommand });
                if (transferred === true) ch.ack(m);
                else if (retryOrDead) end(s); // Failed transfer: keep source unacked, including malformed messages.
                else if (error instanceof InvalidCommand) ch.nack(m, false, false); // durable DLX target; no hot requeue.
                else end(s); // Leave unacked, close/reconnect with backoff after rollback.
              }
            };
            // SAC chooses a consumer, NOT a serial async callback execution order.
            if (processCommand.batch) {
              s.pending.push({ m, ch, receivedAt, processOne });
              if (s.draining) return;
              s.draining = true;
              s.tail = s.tail.then(async () => {
                await new Promise((resolve) => setTimeout(resolve, 2));
                while (s.pending.length && !s.dead && !stopped) {
                  const batch = s.pending.splice(0, 16);
                  const metric = require('./metrics').consumerStage;
                  const finish = batch.map((entry) => {
                    metric.observe({ stage: 'prefetch_wait' }, (performance.now() - entry.receivedAt) / 1000);
                    return metric.startTimer({ stage: 'processing' });
                  });
                  let results;
                  let batchFailure;
                  try {
                    results = await processCommand.batch(batch.map((entry) => entry.m));
                  } catch (error) {
                    // The whole batch rolled back. Apply the established retry/DLQ rules per message.
                    batchFailure = error;
                    log.error('command batch rolled back', { parkingId, error: error.message });
                  } finally {
                    finish.forEach((done) => done());
                  }
                  if (!results) {
                    for (let index = 0; index < batch.length; index++) {
                      // A message needing its own transaction is reprocessed alone, not retried.
                      await batch[index].processOne(index === batchFailure?.commandBatchIndex && !batchFailure.individual ? batchFailure : undefined);
                    }
                    continue;
                  }
                  for (let index = 0; index < batch.length; index++) {
                    await afterCommit(results[index]);
                    if (!s.dead) batch[index].ch.ack(batch[index].m);
                  }
                }
                s.draining = false;
              }).catch((error) => { log.error('command consumer failed', { error: error.message }); end(s); });
            } else {
              s.tail = s.tail.then(() => processOne())
                .catch((error) => { log.error('command consumer failed', { error: error.message }); end(s); });
            }
          }, { noAck: false });
          entry.tag = consumerTag;
          log.info?.('command consumer ready', { parkingId, queue, consumerTag, prefetch });
        }
        // A TCP connection alone is insufficient: queue/channel/consumer setup must succeed.
        if (!s.dead && !stopped) reconnectMs = initialRetryMs;
        await closed;
      } catch (e) {
        log.error('command consumer reconnect', { parkingId, error: e.message });
        if (s) end(s);
      }
      if (s) await s.tail;
      if (!stopped) {
        await new Promise((resolve) => {
          wake = () => { retryTimer = undefined; wake = undefined; resolve(); };
          retryTimer = timers.setTimeout(wake, reconnectMs);
        });
        reconnectMs = Math.min(60000, reconnectMs * 2);
      }
    }
  })();
  return {
    async stop() {
      stopped = true; timers.clearTimeout(retryTimer); wake?.();
      const s = state;
      if (s && !s.dead) {
        for (const { ch, tag } of s.channels ?? []) if (tag) await ch.cancel(tag).catch(() => {});
        await s.tail;
        end(s);
      }
      await loop;
    },
  };
}

const cleanupInbox = (pool) => pool.query("DELETE FROM inbox_messages WHERE processed_at < now() - interval '7 days'");
module.exports = { decodeCommand, makeCommandProcessor, startCommandConsumer, cleanupInbox, InvalidCommand, crashAfterCommitOnce };
