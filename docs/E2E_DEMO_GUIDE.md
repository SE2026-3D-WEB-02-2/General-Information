# Hướng dẫn Demo Trực tiếp & Kiểm thử E2E Toàn hệ thống (Spriter Runbook)

Tài liệu thực chiến dành cho nhóm 3 thành viên (Stream A, B, C) khi tích hợp cuối kỳ và bảo vệ đồ án **Spriter 3D Design Review**.

---

## 1. Chế độ Demo Nhanh (Không cần Backend / Docker)

### 1.1. Online Demo (GitHub Pages)
- Mở trực tiếp bản tĩnh đã triển khai tại:
  **`https://se2026-3d-web-02-2.github.io/General-Information/`**
- Phù hợp để trình bày nhanh viewport 3D (đặt pin, kéo pin, camera bay tới pin), giao diện 2D Collaboration UI, lọc trạng thái, tìm kiếm, xem thread bình luận, và luồng Export/Import mà không cần cài môi trường.

### 1.2. Local Demo Mode
```bash
npm ci
npm run dev:web
```
- Mở trình duyệt tại `http://localhost:5173/`.
- Mặc định `apps/web` chạy ở chế độ `demo` (viewport 3D thật với `ThreeViewportBridge`, dữ liệu mẫu từ `FakeWorkspaceApi`).
- Để tạo pin thử nghiệm trên giao diện Demo: bấm **Thêm annotation** $\rightarrow$ click lên bề mặt model 3D $\rightarrow$ nhập bình luận khởi tạo ($\ge 10$ ký tự) và lưu.

---

## 2. Chế độ Live Full-Stack (Local)

### 2.1. Khởi động hạ tầng Docker (PostgreSQL 16 + MinIO)
```bash
docker compose -f infra/docker-compose.yml up -d
```
- **PostgreSQL 16:** `localhost:5432` (`spriter` / `spriter_dev_password`, DB `spriter_dev`, tự chạy migration `apps/api/src/db/migrations/0000_init.sql`).
- **MinIO S3 API / Console:** `http://localhost:9000` / `http://localhost:9001` (`spriter_minio` / `spriter_minio_password`, bucket khởi tạo `models`).
- Dừng hạ tầng sau khi demo:
  ```bash
  docker compose -f infra/docker-compose.yml down
  ```

### 2.2. Khởi chạy Backend API và Web Client ở chế độ Live
- **Terminal 1 — Backend API (cổng mặc định `4000`):**
  ```bash
  npm run dev:api
  ```
  Kiểm tra nhanh API đã sẵn sàng:
  ```bash
  curl http://localhost:4000/health
  ```
  `/api/v1/metrics` yêu cầu quyền `PROJECT_LEAD` hoặc token nội bộ (gọi không kèm header sẽ nhận `401 UNAUTHORIZED`):
  ```bash
  # Cách 1: đăng nhập tài khoản lead, rồi thay <LEAD_TOKEN> bằng "accessToken" trong kết quả
  curl -X POST http://localhost:4000/api/v1/auth/login \
    -H "Content-Type: application/json" \
    -d '{"email":"lead@spriter.local","password":"SpriterLead#2026"}'
  curl -H "Authorization: Bearer <LEAD_TOKEN>" http://localhost:4000/api/v1/metrics

  # Cách 2: dùng token nội bộ (API phải được khởi chạy với cùng biến môi trường INTERNAL_ADMIN_TOKEN)
  curl -H "x-internal-token: $INTERNAL_ADMIN_TOKEN" http://localhost:4000/api/v1/metrics
  ```
- **Terminal 2 — Web Client (`VITE_DATA_MODE=live`):**
  ```bash
  VITE_DATA_MODE=live VITE_API_BASE_URL=http://localhost:4000 VITE_MODEL_ID=model-gltf-01 npm run dev:web
  ```
  *(Hoặc đặt 3 biến trên vào `apps/web/.env.local` rồi chạy `npm run dev:web`.)*

### 2.3. Bảng Tài khoản Dev Mặc định (Seeded Users)

| Email | Mật khẩu | Vai trò (`role`) | Thành viên | Quyền nổi bật (RBAC) |
| :--- | :--- | :--- | :--- | :--- |
| `lead@spriter.local` | `SpriterLead#2026` | `PROJECT_LEAD` | Nekover2 (Tech Lead) | Toàn quyền, bao gồm `ARCHIVED` và `DELETE` mọi annotation |
| `huy@spriter.local` | `Spriter3D#2026` | `REVIEWER` | Hoàng Đức Huy (3D Viewport) | Tạo pin, bình luận, đổi trạng thái; chỉ `ARCHIVED`/`DELETE` pin của chính mình |
| `hieu@spriter.local` | `SpriterUI#2026` | `REVIEWER` | Hồ Trọng Hiếu (Collab UI) | Tạo pin, bình luận, đổi trạng thái; chỉ `ARCHIVED`/`DELETE` pin của chính mình |

> **Lưu ý về phân quyền khi tự đăng ký (`#33` / PR `#39`):** Endpoint `POST /api/v1/auth/register` luôn gán cứng `role = 'REVIEWER'` và bỏ qua mọi trường `role` do client gửi. Ở chế độ in-memory, tài khoản `lead@spriter.local` đã được seed sẵn với `PROJECT_LEAD`; khi chạy trên PostgreSQL thật, có thể nâng quyền tài khoản lead bằng SQL:
> ```sql
> UPDATE users SET role = 'PROJECT_LEAD' WHERE email = 'lead@spriter.local';
> ```

---

## 3. Bộ lệnh Kiểm chứng Tự động (Chạy trước khi Bảo vệ & Merge)

| Lệnh | Mục đích & Phạm vi kiểm chứng | Thời gian |
| :--- | :--- | :--- |
| `npm run verify` | Chạy `arch:check` (6 luật biên kiến trúc `R1–R6` + 13 tài liệu agent) và toàn bộ unit/boundary tests (`@spriter/shared`, `@spriter/api`, `@spriter/web`). | ~1 giây |
| `npm run test:e2e` | Chạy **Full-Stack E2E Smoke Harness** (`scripts/e2e-fullstack-smoke.mjs`) qua HTTP thật (`startSpriterHttpServer(0)`), kiểm tra đủ 9 kịch bản end-to-end mà không cần dịch vụ ngoài. | < 1 giây |
| `E2E_BASE_URL=http://localhost:4000 npm run test:e2e` | Chạy lại bộ E2E Smoke trỏ trực tiếp vào một tiến trình API đang chạy sẵn trên máy. | < 1 giây |
| `npm run test:load` | Chạy benchmark **984 tác vụ đồng thời** (`scripts/load-test-984.mjs`), kiểm chứng SLA `p95 <= 2500ms`, `0 Lost Updates` và ngưỡng cảnh báo ADR-001 (`conflict_rate > 8%`). | < 1 giây |
| `npx tsc -p apps/web --noEmit` | Kiểm tra chặt kiểu TypeScript của toàn bộ `@spriter/web` (không phát sinh file build). | ~2 giây |
| `npm run build:web` | Kiểm tra đóng gói production Vite + TypeScript cho web client. | ~3 giây |

### 9 Kịch bản được xác minh tự động trong `npm run test:e2e`
1. **HTTP Server Startup & Health:** Khởi chạy `startSpriterHttpServer(0)` trên cổng ephemeral, kiểm tra `/health` (`200`), CORS `OPTIONS` (`204`), và đóng server sạch trong `finally`.
2. **Auth & RBAC (`[A3/C5]`):** Chặn request thiếu/sai token (`401 UNAUTHORIZED`), đăng nhập `hieu@spriter.local` và `lead@spriter.local` qua `HttpAnnotationApi`, xác nhận `/api/v1/auth/me` không trả `password_hash`.
3. **Presigned `.glb` Upload & 1MB/Binary Guard (`[A5/C6]`):** Chặn POST raw `model/gltf-binary` và JSON $> 1\text{MB}$ (`413 PAYLOAD_TOO_LARGE`); xin presigned URL (`POST /api/v1/models/upload-url`), xác nhận (`POST /api/v1/models/:id/confirm`), và kiểm tra `GET /api/v1/models/:id` ở trạng thái `READY` kèm `downloadUrl`.
4. **3D Pick $\rightarrow$ Create Pin $\rightarrow$ Realtime Sync (`[A4/A7/B1–B6/C1–C2/C7]`):** User A bật placement mode, pick bề mặt qua `ThreeViewportBridge`, tạo pin qua HTTP (`201`, `v1`, `OPEN`) $\rightarrow$ User B nhận `annotation:created` qua `SocketRealtimeGateway` + `SocketRealtimeAdapter` và hiển thị 1 pin **mà không gọi camera driver của User B**.
5. **Concurrent Multi-User `409` Conflict & Retry (`[A2/A4/C3/C8]`):** User A thêm comment ($\ge 10$ ký tự, lên `v2`); User B dùng `AnnotationThreadPanelController` giữ bản cũ `v1` chuyển sang `RESOLVED` $\rightarrow$ nhận `409 CONCURRENCY_CONFLICT` (`currentVersion: 2`, `serverSnapshot`), giữ nguyên ý định `RESOLVED`, sau đó `retryPendingStatusOnLatestVersion()` thành công (`200 OK`, `v3`, `RESOLVED`).
6. **Spatial Lock (`[A2/B7]`):** HTTP `PATCH` đổi `position` trên pin `RESOLVED` bị chặn (`422 SPATIAL_LOCKED_WHEN_RESOLVED`) và `evaluatePinDrag` phía 3D viewport cũng khóa kéo thả (`not-allowed`, giữ nguyên tọa độ gốc).
7. **Export / Import JSON v1 (`[A6/C4]`):** Xuất `ExportFileV1`, chặn lệch `fileHash` ở chế độ `STRICT` (`409 IMPORT_MODEL_HASH_MISMATCH`), chặn batch chứa pin `RESOLVED` comment ngắn (`422 IMPORT_VALIDATION_FAILED` + rollback 100%), và nạp hợp lệ giữ version tăng đơn điệu (`v3 -> v4`).
8. **RBAC Archive / Delete (`[A3]`):** `huy@spriter.local` (`REVIEWER`, không phải tác giả) cố Archive/Delete pin của Hiếu bị chặn (`403 FORBIDDEN_OPERATION`); `lead@spriter.local` (`PROJECT_LEAD`) Archive thành công (`200 OK`, `ARCHIVED`); mọi comment/patch sau đó đều bị chặn (`422 ANNOTATION_ARCHIVED_IMMUTABLE`).
9. **Operational Telemetry (`[A9/A10]`):** `GET /api/v1/metrics` trả đúng cửa sổ 7 ngày (`windowDays: 7`), `conflictCount >= 1`, `invariantViolationCount >= 1` và `conflictRatePercent` hợp lệ.

---

## 4. Kịch bản Demo Bảo vệ 5 Phút (3 Thành viên)

**Chuẩn bị trước khi lên trình bày:**
- Chạy sẵn `npm run dev:api` (Terminal 1) và `VITE_DATA_MODE=live npm run dev:web` (Terminal 2).
- Mở sẵn **2 cửa sổ/tab trình duyệt cạnh nhau** tại `http://localhost:5173/` (dùng 1 cửa sổ ẩn danh để giữ 2 phiên đăng nhập độc lập) và mở sẵn 1 Terminal thứ 3 tại thư mục gốc repo.

| Thời gian | Phần trình diễn | Thao tác trực tiếp & Điểm nhấn kỹ thuật |
| :--- | :--- | :--- |
| **0:00 – 0:45** | **1. Xác thực & Phân quyền (`[A3/C5]`)** | Tab A đăng nhập `hieu@spriter.local` (`REVIEWER`), Tab B đăng nhập `lead@spriter.local` (`PROJECT_LEAD`). Nhấn mạnh JWT Bearer + cơ chế Information Hiding (`/api/v1/auth/me` không bao giờ lộ `password_hash`). |
| **0:45 – 1:45** | **2. Tạo Pin 3D & Đồng bộ (`[A4/A7/B1–B6/C1–C2]`):** | Trên Tab A: bật đặt pin, chọn bề mặt (raycast Model-Local Space), nhập bình luận $\ge 10$ ký tự và tạo Pin `v1 (OPEN)`. Cho thấy Tab A chọn pin từ sidebar thì camera bay tới (`focusCamera`), còn cập nhật pin mới sang Tab B **tuyệt đối không làm nhảy/reset camera** của người xem kia. |
| **1:45 – 2:45** | **3. Xung đột `409 Conflict` & Retry (`[A2/A4/C3/C8]`):** | Tab A thêm bình luận mới khiến annotation tăng `v1 -> v2`. Trên Tab B (vẫn đang mở bản `v1`), bấm chuyển trạng thái `RESOLVED` $\rightarrow$ Server trả **`409 CONCURRENCY_CONFLICT`** kèm `serverSnapshot (v2)`. Giải thích **vì sao không auto-merge từng trường** (tránh vi phạm bất biến chéo), sau đó bấm **Áp dụng lại trên bản mới nhất** $\rightarrow$ thành công `200 OK` lên `v3 (RESOLVED)`. |
| **2:45 – 3:30** | **4. Khóa tọa độ 3D (`[A2/B7]`):** | Trên pin đang `RESOLVED (v3)`, minh họa cả hai tầng bảo vệ dùng chung **Single Source of Truth** (`@spriter/shared`): Viewport khóa thao tác kéo thả (`not-allowed`) và Backend từ chối mọi `PATCH` sửa `position/normal` với `422 SPATIAL_LOCKED_WHEN_RESOLVED` (muốn dời pin bắt buộc mở lại `IN_PROGRESS`). |
| **3:30 – 4:20** | **5. Export / Import JSON v1 & RBAC Archive (`[A3/A6/C4]`):** | Xuất JSON v1 từ Tab A. Minh họa nạp file sai `fileHash` $\rightarrow$ hộp thoại cảnh báo `409 IMPORT_MODEL_HASH_MISMATCH`; nạp file có phần tử vi phạm $\rightarrow$ báo lỗi chi tiết theo từng dòng (`422` + rollback toàn bộ). Trên Tab B (`PROJECT_LEAD`), chuyển pin sang `ARCHIVED` (chỉ tác giả hoặc Lead được phép; `huy@spriter.local` bị chặn `403`) $\rightarrow$ pin trở thành bất biến hoàn toàn (`422 ANNOTATION_ARCHIVED_IMMUTABLE`). |
| **4:20 – 5:00** | **6. Telemetry `/api/v1/metrics` & Chứng minh tự động (`[A8–A10]`):** | Trên Terminal 3, chạy `curl -H "Authorization: Bearer <LEAD_TOKEN>" http://localhost:4000/api/v1/metrics` (hoặc `-H "x-internal-token: $INTERNAL_ADMIN_TOKEN"`; mở thẳng URL trên trình duyệt sẽ nhận `401`, xem mục 2.2) cho hội đồng thấy `windowDays: 7`, `conflictCount`, `invariantViolationCount`, `conflictRatePercent` và cờ cảnh báo **ADR-001 (`> 8%`)**. Cuối cùng chạy nhanh `npm run test:e2e && npm run test:load` trên Terminal 3 để chứng minh toàn bộ 9 kịch bản Full-Stack E2E (< 0.2s) và 984 tác vụ đồng thời (`0 Lost Updates`, `p95 <= 2.5s`). |

---

## 5. Ghi chú các Điểm Tích hợp Đang Hoàn thiện (Known Gaps)

Nhóm cần nắm rõ 3 điểm hiện trạng sau để chủ động khi chạy demo trực tiếp:

1. **Model 3D ở chế độ Live (issue `#53`) — đã hoàn thiện và nối trong `apps/web/src/main.tsx`:**
   - **Tải model thật:** sau khi đăng nhập, `LiveModelSessionController` lấy presigned `downloadUrl` từ `GET /api/v1/models/:id` rồi đưa vào `ModelViewport`. Trước khi đăng nhập và sau khi đăng xuất, viewport để trống nên không còn nháy model demo.
   - **Đổi model:** Model Switcher trên topbar lấy danh sách từ `GET /api/v1/models` (model `READY`, mới nhất trước). Khi đổi model, các lớp phủ pin (hover, popover, trạng thái kéo) được đặt lại.
   - **Upload & URL hết hạn:** model vừa upload qua presigned URL được mở ngay; khi lượt tải trả `403` do URL hết hạn, web client tự xin URL mới một lần, sau đó người dùng có thể thử lại thủ công.
   - **Điều kiện khi demo:** file `.glb` được tải trực tiếp từ MinIO/S3, nên cần chạy hạ tầng Docker ở mục 2.1. `VITE_MODEL_URL` (hoặc model demo đi kèm) chỉ còn là phương án dự phòng khi server không trả `downloadUrl`.
2. **Backend HTTP + Socket.io server & cấu hình MinIO / CORS local:**
   - `apps/api/src/server.ts` hiện đã gắn trực tiếp **`socket.io` server** lên cùng cổng HTTP (`4000`) với xác thực JWT handshake và xử lý `room:join` + catch-up `missedAnnotations`, đồng thời mặc định dùng kho in-memory để `npm run dev:api` khởi chạy tức thì (adapter `PostgresAnnotationRepository` đã sẵn sàng cho kết nối PostgreSQL 16).
   - `S3CompatiblePresignerAdapter` ký URL theo chuẩn **AWS SigV4** (ràng buộc `content-length` + `host`) và khớp sẵn mặc định với `infra/docker-compose.yml` (`http://localhost:9000`, bucket `models`, `spriter_minio` / `spriter_minio_password`).
   - Lưu ý bảo mật: `CORS_ALLOW_ORIGIN='*'` (HTTP + Socket.io) và `MINIO_API_CORS_ALLOW_ORIGIN: '*'` trong `infra/docker-compose.yml` chỉ dành cho môi trường dev/demo local; khi triển khai production cần giới hạn rõ origin của web client.
3. **Đường dẫn chuẩn cho Export / Import JSON v1:**
   - Theo hợp đồng `docs/contracts/DATA_AND_EVENTS.md`, đường dẫn chuẩn là `GET /api/v1/models/:modelId/export` và `POST /api/v1/models/:modelId/import`.
   - Router backend (`apps/api/src/http/app-router.ts`) hiện chấp nhận thêm alias tương thích ngược `/api/v1/models/:modelId/annotations/export|import` để khớp với `HttpAnnotationApi` của Stream C mà không cần phá vỡ phạm vi sở hữu code giữa các stream.
