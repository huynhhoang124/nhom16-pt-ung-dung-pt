# AGENTS.md: Nhóm 16, bãi đỗ xe thông minh liên kết nhiều bãi

BTL môn Ứng dụng phân tán (PTIT). Hệ thống gồm 3 bãi (A/B/C), một Aggregator, sự kiện qua RabbitMQ, transactional outbox và các demo chịu lỗi.

## Quy tắc chung
- Trả lời và viết tài liệu, comment bằng tiếng Việt.
- Đọc `tai-lieu/tien-do.md` và `PLAN.md` trước khi làm.
- Giữ thay đổi gọn. Sửa xong phải chạy test của service bị đụng tới.

## Stack
Node.js >= 20 (CI dùng 22), Postgres (test dùng PGlite), RabbitMQ (quorum queues), frontend Vite chạy sau nginx, Docker Compose, Prometheus/Grafana, toxiproxy, etcd (profile `coord`), k6.

## Thư mục
- `parking-node/`: service cho từng bãi (`src/slots.js`, `schema.sql`, `relay.js` outbox).
- `aggregator-service/`: định tuyến, failure detector, sự kiện. Test của nó dùng lại code parking-node.
- `notification-service/`: luật thông báo.
- `frontend/`: giao diện Vite. `dist/` là thư mục sinh ra.
- `tests/`: e2e, chaos, load (`load/k6.js`).
- `scripts/`: `gen-keys.mjs`, `dev-no-docker.cjs`, `du-lieu-mau.mjs`, `barrier.mjs`, `net.mjs`.
- `rabbitmq/`, `postgres/`, `observability/`, `toxiproxy/`: cấu hình hạ tầng.
- `tai-lieu/`: kế hoạch và báo cáo. `so-do/`: sơ đồ drawio. `slide/`: `lam_slide.py`.

## Lệnh
```powershell
cp .env.example .env
docker compose up -d --build          # profile: ha, extra, obs, coord; chaos cần thêm -f docker-compose.chaos.yml
node scripts/dev-no-docker.cjs        # chạy UI không cần Docker, sau đó: cd frontend; npm run dev
```
Unit test phải chạy theo đúng thứ tự: `npm install; npm test` trong `parking-node`, rồi `aggregator-service`, rồi `notification-service`. Frontend: `npm test; npm run build`.
e2e: `node --test tests/e2e.test.mjs` (cần Docker). TC46 cần chạy `node scripts/gen-keys.mjs` trước. `HA=1` cần profile `ha`.

Cổng: 3000 web, 8000 aggregator, 8001–8003 các bãi (8004 bãi D), 15672 RabbitMQ, 3001 Grafana, 9090 Prometheus.

## Git
- Nhánh `huynh/PD-xx` tách từ `origin/dev`. PR vào `dev`.
- Mã việc: PD-xx, TC-xx, GS-xx.
- Cherry-pick để giữ authorship. Không sửa và không force-push nhánh của thành viên khác.
- CI (`.github/workflows/ci.yml`) chạy khi push hoặc mở PR vào `dev`/`main`. e2e chỉ chạy khi push, khi PR vào main, hoặc khi PR có label `e2e`.

## Cẩn thận
- `.env` chứa secret: không đọc, không in ra, không commit.
- `docker compose down -v` xóa sạch dữ liệu, phải hỏi trước khi chạy.
- `node_modules/` và `dist/` là thư mục sinh ra, không sửa tay.
