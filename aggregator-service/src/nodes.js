// Danh sách bãi + failure detector (health check) + circuit breaker + gọi node có timeout/retry.
//
// Health check chỉ là failure detector "eventually perfect": không phân biệt được node chết / chậm / mất tin.
// Vì vậy chỉ đánh dấu OFFLINE sau `failThreshold` lần lỗi liên tiếp, và mọi quyết định khi OFFLINE
// đều an toàn nếu báo nhầm (chỉ từ chối thừa, không bao giờ đặt trùng).
//
// Circuit breaker (PT-04): lỗi của request thật cũng cộng vào `fails`. Đủ ngưỡng thì "mở mạch" (OFFLINE) ngay,
// request sau bị từ chối tức thì thay vì chờ timeout. Health check định kỳ là phép thử "nửa mở":
// thành công thì "đóng mạch" (ONLINE) và đối soát.
const hlc = require('./hlc');
const dns = require('node:dns');
const { requestId } = require('./log');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Tra DNS tên bãi -> IP mỗi vòng health check, request thật gọi thẳng IP. Lý do: fetch mở kết nối mới nào cũng
// tra DNS bằng getaddrinfo, chạy trên thread pool 4 luồng của Node; 250 người vào cùng lúc = vài trăm lần tra
// xếp hàng (đo được 375 lần mất 4,2 s) -> vượt timeout 2 s -> cả 3 bãi bị đánh dấu OFFLINE dù bãi vẫn khoẻ.
// Container đổi IP (khởi động lại) thì vòng health check sau (≤ 5 s) tra lại; tra lỗi thì dùng tên như cũ.
async function resolveUrl(url) {
  const u = new URL(url);
  if (!/^[\d.]+$/.test(u.hostname)) {
    try { u.hostname = (await dns.promises.lookup(u.hostname, { family: 4 })).address; } catch { return url; }
  }
  return u.href.replace(/\/$/, '');
}

function makeRegistry({
  internalKey,
  timeoutMs = 2000,
  failThreshold = 3,
  config,
  leader,
  zone = 'bac',
  hedgeWindowMs = 60_000,
  hedgeDisableMs = 60_000,
}) {
  const nodes = new Map();

  // PD-20: thống kê request và kiểm soát tỷ lệ hedged request.
  const HEDGE_RATIO_LIMIT = 0.05;
  const HEDGE_WINDOW_MS = hedgeWindowMs;
  const HEDGE_DISABLE_MS = hedgeDisableMs;

  let hedgeWindowStart = Date.now();
  let totalGetRequests = 0;
  let additionalRequests = 0;
  let hedgingDisabledUntil = 0;

  function resetHedgeWindow() {
    if (Date.now() - hedgeWindowStart >= HEDGE_WINDOW_MS) {
      hedgeWindowStart = Date.now();
      totalGetRequests = 0;
      additionalRequests = 0;
    }
  }

  function recordGetRequest(isAdditional = false) {
    resetHedgeWindow();

    if (isAdditional) {
      additionalRequests++;
    } else {
      totalGetRequests++;
    }

    if (
      isAdditional && totalGetRequests > 0 &&
      additionalRequests / totalGetRequests > HEDGE_RATIO_LIMIT
    ) {
      hedgingDisabledUntil = Date.now() + HEDGE_DISABLE_MS;
      console.warn(
        `[PD-20] Hedging disabled: additional ratio = ${
          (additionalRequests / totalGetRequests * 100).toFixed(2)
        }%`
      );
    }
  }

  // PD-12: bãi cùng vùng với Aggregator đứng trước (gọi trước, không qua đường liên vùng), sau đó theo mã bãi.
  const ordered = () => [...nodes.values()].sort((a, b) =>
    ((a.zone ?? zone) !== zone) - ((b.zone ?? zone) !== zone) || a.id.localeCompare(b.id));

  const getTimeout = () => (config ? config.get('timeoutMs', timeoutMs) : (typeof timeoutMs === 'function' ? timeoutMs() : timeoutMs));
  const getThreshold = () => (config ? config.get('failThreshold', failThreshold) : (typeof failThreshold === 'function' ? failThreshold() : failThreshold));

  function computeStatus(n) {
    const httpOk = n.fails < getThreshold();
    if (!httpOk) return 'OFFLINE';
    if (n.hasLease === false) return 'DEGRADED';
    return 'ONLINE';
  }

  function setStatus(n, status) {
    const prev = n.status;
    n.status = status;
    if (prev !== status) api.onChange?.(n, prev);
  }

  function setLease(id, hasLease) {
    const n = nodes.get(id);
    if (!n) return;
    n.hasLease = hasLease;
    setStatus(n, computeStatus(n));
  }

  // Bãi mới bắt đầu ở OFFLINE: lần health check thành công đầu tiên = chuyển ONLINE = đối soát luôn.
  const add = (row) => {
    const url = row.api_url?.trim().replace(/\/+$/, '');   // "http://bai:8004/" + "/api/..." thành "//api" -> 404
    let n = nodes.get(row.parking_id);
    if (n) {
      if (url) n.url = url;
      if (row.name) n.name = row.name;
      if (row.address !== undefined) n.address = row.address;
      if (row.lat !== undefined) n.lat = row.lat;
      if (row.lng !== undefined) n.lng = row.lng;
      if (row.public_url !== undefined) n.publicUrl = row.public_url;
      if (row.zone !== undefined) n.zone = row.zone;
      if (row.hasLease !== undefined) n.hasLease = row.hasLease;
      setStatus(n, computeStatus(n));
      return n;
    }
    n = {
      id: row.parking_id,
      name: row.name || `Bãi ${row.parking_id}`,
      url,
      address: row.address ?? null,
      lat: row.lat ?? null,
      lng: row.lng ?? null,
      publicUrl: row.public_url ?? null,
      status: 'OFFLINE',
      fails: getThreshold(),
      lastSeen: null,
      zone: row.zone ?? null,
      hasLease: row.hasLease,
    };
    nodes.set(row.parking_id, n);
    setStatus(n, computeStatus(n));
    return n;
  };

  // Timeout dùng AbortSignal.timeout: bộ đếm của runtime, không phụ thuộc giờ hệ thống bị chỉnh.
  // job: chỉ việc của leader (đối soát, khôi phục saga) mới mang fencing token. Request của người dùng không gắn:
  // gắn vào thì mọi lệnh ghi phải xếp hàng trên dòng `fencing` ở node và người dùng có thể nhận 409.
  // fencingToken: việc của leader (khôi phục saga) truyền token lúc lên leader, để vẫn gửi token đó sau khi mất quyền
  // và node từ chối khi đã thấy token mới hơn; không truyền thì lấy token hiện tại.
  const raw = (n, path, {
    method = 'GET',
    body,
    ms,
    job,
    fencingToken,
    minLSN,
    signal,
    baseUrl,
  } = {}) => {
    const effectiveMs = ms ?? getTimeout();
    const token = job ? (fencingToken ?? leader?.getToken?.()) : null;
    const fencingHeaders = token ? {
      'x-fencing-token': String(token),
      'x-fencing-job': job,
    } : {};

    const timeoutSignal = AbortSignal.timeout(effectiveMs);
    const requestSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    return fetch((baseUrl ?? n.target ?? n.url) + path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-internal-key': internalKey,
        ...(requestId() && { 'x-request-id': requestId() }),
        ...fencingHeaders,
        ...(minLSN && { 'x-min-lsn': minLSN }),
        ...(method !== 'GET' && { 'x-hlc': hlc.now() }),
      },
      body: body && JSON.stringify(body),
      signal: requestSignal,
    });
  };

  const failed = (n) => {
    if (++n.fails >= getThreshold()) {
      setStatus(n, computeStatus(n));
    }
  };

  // Gọi node. Lỗi = mất kết nối, timeout hoặc 5xx. Retry tối đa 1 lần, chờ ngẫu nhiên 100–300 ms (jitter để
  // nhiều client không dồn vào cùng lúc), và CHỈ khi thao tác idempotent: GET (mặc định) hoặc ghi có
  // Idempotency-Key (người gọi truyền retry: true). Xe vào/ra không idempotent nên không bao giờ tự retry.
  // Cả 2 lần thử nằm trong CÙNG ngân sách `ms`: retry không kéo dài thời gian chờ của người dùng.
  async function call(n, path, { method = 'GET', body, ms, retry = method === 'GET', job, fencingToken, minLSN } = {}) {
    const effectiveMs = ms ?? getTimeout();
    const deadline = Date.now() + effectiveMs;
    if (method === 'GET') recordGetRequest();
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await raw(n, path, {
          method,
          body,
          ms: Math.max(1, deadline - Date.now()),
          job,
          fencingToken,
          minLSN,
        });
        if (res.status === 409) {
          try {
            const data = await res.clone().json();
            if (data?.error === 'STALE_LEADER') {
              leader?.demote?.();
            }
          } catch { /* ignore */ }
        }
        if (res.status < 500) { n.fails = 0; return res; }
      } catch (e) {
        res = e;
      }
      failed(n);
      const wait = 100 + Math.random() * 200;
      if (!retry || attempt >= 1 || n.status === 'OFFLINE' || Date.now() + wait >= deadline) {
        if (res instanceof Error) throw res;
        return res;   // 5xx: trả nguyên phản hồi của node cho người gọi
      }
      await sleep(wait);
    }
  }

  // PD-20: Hedged GET - gửi request dự phòng sau 120 ms nếu replica đầu chưa phản hồi.
  const HEDGE_MS = 120;
  const HEDGE_ENABLED = process.env.HEDGE_ENABLED !== 'false';
  const preferredReadUrl = new WeakMap();

  async function hedgedGet(n, path, { ms, ...opts } = {}) {
    if (!HEDGE_ENABLED) {
      return call(n, path, { ...opts, method: 'GET', ms, retry: false });
    }
    const replicas = n.replicas instanceof Map
      ? [...n.replicas.values()].slice(0, 2)
      : [];

    // Không đủ hai replica thì dùng cơ chế GET thông thường.
    if (replicas.length < 2) {
      return call(n, path, { ...opts, method: 'GET', ms });
    }

    // Prefer the replica that most recently won. Keep it only while discovery still lists it.
    if (replicas[1].url === preferredReadUrl.get(n)) replicas.reverse();
    recordGetRequest();

    const effectiveMs = ms ?? getTimeout();
    const endpoint = (replica) => replica.url === n.url && n.target ? n.target : replica.url;

    const controllers = [new AbortController(), new AbortController()];

    return new Promise((resolve, reject) => {
      let finished = false;
      let completed = 0;
      let secondStarted = false;
      let secondSuppressed = false;
      let hedgeTimer;

      const finish = (error, response, winnerIndex = -1) => {
        if (finished) return;

        finished = true;
        clearTimeout(hedgeTimer);

        // Chỉ hủy request thua cuộc, giữ request thắng để đọc response body.
        controllers.forEach((controller, index) => {
          if (index !== winnerIndex && !controller.signal.aborted) {
            controller.abort();
          }
        });

        if (error) reject(error);
        else {
          if (winnerIndex === 1) preferredReadUrl.set(n, replicas[1].url);
          resolve(response);
        }
      };

      const launch = (index, isHedge = false) => {
        if (finished) return;

        if (index === 1) {
          // Chỉ chặn hedge theo timer, không chặn failover.
          if (isHedge && Date.now() < hedgingDisabledUntil) {
            secondStarted = true;
            secondSuppressed = true;
            return;
          }

          secondStarted = true;
          secondSuppressed = false;
          recordGetRequest(true);
        }

        raw(n, path, {
          ...opts,
          method: 'GET',
          ms: effectiveMs,
          signal: controllers[index].signal,
          baseUrl: endpoint(replicas[index]),
        }).then((response) => {
          if (response.status >= 500) {
            void response.body?.cancel().catch(() => {});
            throw new Error(`Replica returned HTTP ${response.status}`);
          }
          finish(null, response, index);
        }).catch((error) => {
            completed++;

            // Replica đầu lỗi trước 120 ms hoặc hedge đã bị chặn:
            // vẫn phải gọi replica thứ hai để failover.
            if (index === 0 && (!secondStarted || secondSuppressed)) {
              clearTimeout(hedgeTimer);
              secondSuppressed = false;
              launch(1, false);
            } else if (completed === 2) {
              finish(error);
            }
        });
      };

      launch(0);

      hedgeTimer = setTimeout(() => {
        if (!finished && !secondStarted) launch(1, true);
      }, HEDGE_MS);
    });
  }

  const json = async (n, path, opts) => {
    const r = await call(n, path, opts);
    if (!r.ok) throw new Error(`${n.id} ${path} -> ${r.status}`);
    return r.json();
  };

  async function checkOne(n) {
    const replicas = n.replicas instanceof Map
      ? [...n.replicas.values()]
      : [];

    const endpoints = replicas.length
      ? replicas.map((replica) => replica.url)
      : [n.url];

    const checks = endpoints.map(async (url) => {
      const baseUrl = await resolveUrl(url);
      const response = await raw(n, '/health', {
        baseUrl,
        ms: getTimeout(),
      });

      if (!response.ok) {
        throw new Error(`Health check failed: ${response.status}`);
      }

      return true;
    });

    try {
      await Promise.any(checks);
      n.fails = 0;
      n.lastSeen = new Date().toISOString();
    } catch {
      n.fails++;
    }

    setStatus(n, computeStatus(n));
  }

  // onChange(n, prev): báo khi bãi đổi ONLINE/OFFLINE/DEGRADED, do health check hoặc do mạch mở khi gọi lỗi.
  const check = (onChange) => {
    if (onChange) api.onChange = onChange;
    return Promise.all([...nodes.values()].map(checkOne));
  };

  // Scatter–gather: gọi song song, bãi lỗi/chậm thì bỏ qua và gắn nhãn, vẫn trả phần còn lại.
  const gather = (fn) => Promise.all(ordered().map(async (n) => {
    if (n.status === 'OFFLINE') return { parkingId: n.id, status: 'OFFLINE' };
    try { return { parkingId: n.id, status: n.status, ...(await fn(n)) }; }
    catch { return { parkingId: n.id, status: 'OFFLINE' }; }
  }));

  // PT-01: nhiều bản Aggregator dùng chung DB điều phối -> mỗi vòng health check đồng bộ theo bảng parking_nodes:
  // nạp bãi mới, cập nhật bãi bị sửa (PATCH) và bỏ bãi đã gỡ (DELETE) ở bản Aggregator khác. Trả về mã các bãi mới.
  // Chỉ bỏ bãi đã từng có dòng trong bảng và không còn lease etcd; chỉ ghi đè khi dòng DB đổi so với vòng trước,
  // để bãi tự đăng ký qua etcd không bị xoá và địa chỉ etcd báo về không bị trả lại giá trị cũ.
  const sync = (rows) => {
    const ids = new Set(rows.map((r) => r.parking_id));
    for (const n of [...nodes.values()]) if (n.dbRow && n.hasLease !== true && !ids.has(n.id)) nodes.delete(n.id);
    const fresh = [];
    for (const row of rows) {
      const known = nodes.get(row.parking_id);
      const dbRow = JSON.stringify(row);
      if (!known) fresh.push(row.parking_id);
      // Bãi đang có lease tự báo địa chỉ và vùng qua etcd: DB chỉ bổ sung tên, địa chỉ, toạ độ.
      if (known?.dbRow !== dbRow) add(known?.hasLease ? { ...row, api_url: undefined, zone: undefined } : row);
      nodes.get(row.parking_id).dbRow = dbRow;
    }
    return fresh;
  };

  const api = {
    nodes,
    add,
    sync,
    get: (id) => nodes.get(id),
    all: () => [...nodes.values()],
    ordered,
    call,
    hedgedGet,
    json,
    check,
    checkOne,
    gather,
    setStatus,
    setLease,
    computeStatus,
    onChange: null,
    getHedgeStats: () => {
      resetHedgeWindow();
      return {
        totalGetRequests,
        additionalRequests,
        additionalRatio: totalGetRequests
          ? additionalRequests / totalGetRequests
          : 0,
        hedgingDisabled: Date.now() < hedgingDisabledUntil,
      };
    },
  };
  return api;
}

module.exports = { makeRegistry, resolveUrl };
