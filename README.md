# Spriter — Multi-User 3D glTF Design Review & Realtime Annotation

Nền tảng review thiết kế 3D `.glb/.gltf` đa người dùng theo thời gian thực, xây dựng theo kiến trúc **Modular Monolith + Hexagonal Boundaries + Optimistic Concurrency Control (OCC)** trên `npm workspaces` (`@spriter/shared`, `@spriter/api`, `@spriter/web`).

- **Online Demo (GitHub Pages):** [`https://se2026-3d-web-02-2.github.io/General-Information/`](https://se2026-3d-web-02-2.github.io/General-Information/)
- **Hướng dẫn demo bảo vệ & E2E runbook:** [`docs/E2E_DEMO_GUIDE.md`](docs/E2E_DEMO_GUIDE.md)

---

## 1. Tính năng chính đã hoàn thiện

### 3D Studio Viewport (`apps/web/src/viewport/`)
- **Không gian 3D chuẩn Studio:** Ánh sáng 3 điểm (Key / Fill / Rim + Hemisphere), lưới sàn CAD tự căn theo kích thước mô hình, tự động căn khung camera một lần theo bounding box (`B1`), và thanh HUD **Đặt lại góc nhìn 3D**.
- **Nạp `.glb/.gltf` thực tế (`B5`):** Hỗ trợ giải mã Draco & Meshopt, hiển thị tiến độ tải, xử lý thu hồi bộ nhớ GPU an toàn với React StrictMode và tự động gia hạn URL khi Presigned S3 URL hết hạn (`403 URL_EXPIRED`).
- **Đặt & Di chuyển Pin 3D (`B2`, `B3`, `B7`, `B8`):** Raycast trong không gian **Model-Local Space** kèm vector pháp tuyến; vẽ toàn bộ pin trong **1 draw call duy nhất** (`InstancedMesh`, giữ mượt 500 pin); làm mờ pin bị che khuất (`OcclusionScheduler`); kéo thả pin trực tiếp trên bề mặt 3D (hỗ trợ nhấn `Esc` hủy kéo) và tự động khóa kéo khi pin ở trạng thái `RESOLVED` hoặc `ARCHIVED`.
- **Tương tác Pin trực quan:**
  - **Hover Highlight hai chiều:** Di chuột vào pin trên 3D (hoặc dòng pin ở thanh bên) làm nổi bật vòng sáng halo trên mô hình 3D kèm thẻ xem nhanh gọn.
  - **Hộp Popover xem nhanh & thao tác nhanh:** Nhấn trực tiếp vào pin 3D để mở hộp nổi neo đúng tọa độ màn hình (tự động tránh tràn mép & cập nhật mượt theo góc xoay camera), cho phép xem tổng quan, chuyển trạng thái theo đúng luật `@spriter/shared`, bay tới góc nhìn hoặc mở chi tiết thread.
  - **Không làm nhảy camera người khác (`B6`):** Nhận pin/bình luận mới qua Socket.IO tuyệt đối không làm reset góc nhìn 3D của người dùng đang xem.

### 2D Collaboration Workspace (`apps/web/src/features/` & `apps/web/src/adapters/`)
- **Ẩn / Hiện thanh bên (Full-Screen 3D Review):** Bấm nút **Ẩn bảng / Hiện bảng** trên thanh công cụ (hoặc phím `B`) để mở rộng viewport 3D toàn màn hình; khi ẩn vẫn có cụm nút nổi khôi phục bảng và đặt pin nhanh, đồng thời hộp Popover trên pin 3D hoạt động đầy đủ.
- **Inspector v2:** Kéo để đổi kích thước theo 2 trục (chiều rộng thanh bên, chiều cao phần chi tiết; hỗ trợ bàn phím, nhấp đúp để đặt lại), thu gọn / mở rộng **Chi tiết pin**, và ô soạn bình luận luôn cố định dưới phần thảo luận.
- **Theo dõi bản cập nhật mô hình (Model Revision Tracking):** Khi tải file 3D mới, chọn **Mô hình mới** (độc lập) hoặc **Cập nhật model hiện tại** kèm ghi chú thay đổi:
  - **Global:** mốc cập nhật chung, hiển thị trong mọi pin chưa lưu trữ của bản mới.
  - **Theo góp ý:** gắn với **1 pin** hoặc **nhiều pin** cụ thể; pin được gắn có nhãn `Rev #N` trong danh sách và thẻ lịch sử trong Chi tiết pin.
  - **Chuyển tiếp pin giữa các model:** pin `OPEN`/`IN_PROGRESS` được sao chép sang bản mới với ID mới (`CLONE_AS_NEW`); model cũ giữ nguyên để đối chiếu.
- **Xác thực & Phân quyền RBAC (`A3`, `C5`):** Đăng nhập / đăng ký JWT Bearer, hiển thị badge vai trò (`Lead` / `Reviewer`) cạnh avatar người dùng, ẩn tuyệt đối `password_hash` trên mọi API.
- **Xử lý Xung đột OCC `409 Conflict` (`A2`, `C3`, `C8`):** Khi có chỉnh sửa đồng thời (`expectedVersion` cũ), giữ nguyên ý định thao tác & không ghi đè bình luận của người khác, mở hộp thoại đối chiếu `serverSnapshot` để **Chấp nhận bản server** hoặc **Thử lại trên bản mới**.
- **Xuất / Nhập JSON v1 (`A6`, `C4`):** Xuất chuẩn `ExportFileV1`; khi nhập kiểm tra toàn vẹn từng dòng (rollback 100% nếu có lỗi bất biến `422`), cảnh báo sai mã băm SHA-256 (`409 IMPORT_MODEL_HASH_MISMATCH`) và tăng version đơn điệu khi nhập cưỡng bức.
- **Upload `.glb` qua Presigned URL (`A5`, `C6`):** Gửi file trực tiếp lên S3/MinIO kèm thanh tiến độ và tự động chuyển ngay sang không gian review mô hình mới.

### Backend API, Realtime & Lưu trữ (`apps/api/`)
- **HTTP + Socket.IO Realtime (`A4`, `A7`):** Xác thực JWT khi handshake & mỗi lần `room:join`, đồng bộ `annotation:created/updated/deleted`, hỗ trợ bắt kịp khi mất mạng (`updatedAfter` + `deletedAnnotationIds`).
- **PostgreSQL 16 & S3 SigV4 (`A5`, `A8–A10`):** Hỗ trợ cả chế độ in-memory chạy tức thì lẫn **PostgreSQL 16** (migrations `0000_init.sql`, `0001_audit_deleted_outcome.sql` & `0002_model_revisions.sql`, SQL CAS chống Lost Update), ký URL **AWS Signature Version 4** tương thích MinIO/S3 kèm xác thực magic bytes `.glb`.
- **Telemetry 7 ngày & ADR-001 (`A9`, `A10`):** Worker tự động dọn `operational_audit_logs` quá 7 ngày và endpoint `GET /api/v1/metrics` tính `conflictRatePercent` kích hoạt cờ cảnh báo **ADR-001 (`> 8%`)**.

### Phím tắt Workspace
| Phím tắt | Chức năng |
| :--- | :--- |
| `N` | Bật chế độ đặt pin 3D mới trên bề mặt mô hình |
| `B` | Ẩn / hiện thanh bên Annotations |
| `Esc` | Hủy kéo pin / hủy đặt pin / đóng hộp xem nhanh / bỏ chọn pin |
| `↑` / `↓` hoặc `J` / `K` | Chuyển nhanh qua pin trước / sau và bay camera tới góc nhìn đã lưu |

---

## 2. Khởi chạy & Kiểm chứng Nhanh

Dự án sử dụng **`npm workspaces`** chuẩn đi kèm Node.js (Node `>= 22`):

```bash
# 1. Cài đặt toàn bộ dependencies giữa @spriter/shared, @spriter/api, @spriter/web
npm ci

# 2. Chạy cổng kiểm tra kiến trúc (R1–R6) và toàn bộ Unit / Boundary Tests
npm run verify

# 3. Kiểm tra TypeScript toàn monorepo & đóng gói bản production web
npm run typecheck
npm run build:web

# 4. Chạy bộ kiểm thử Full-Stack E2E (10 kịch bản qua HTTP + Socket.IO thật)
npm run test:e2e

# 5. Chạy benchmark tải 984 tác vụ đồng thời (SLA p95 <= 2500ms, 0 Lost Updates)
npm run test:load
```

### Chế độ Demo Nhanh (Không cần Backend / Docker)
```bash
npm run dev:web
```
Mở `http://localhost:5173/`. Trang chính chạy **3D Viewport thật** (`ThreeViewportBridge` + `ModelViewport`) với `FakeWorkspaceApi`: bấm **+ Thêm annotation** (hoặc `N`) rồi click lên bề mặt 3D để đặt pin, hover/click vào pin để xem hộp thao tác nhanh, hoặc kéo pin `OPEN`/`IN_PROGRESS` để đổi vị trí.

### Chế độ Live Full-Stack (In-Memory vs. PostgreSQL 16 + MinIO)

Xem danh sách biến môi trường đầy đủ trong [`.env.example`](.env.example).

1. **Chế độ Live — In-Memory (mặc định khi chưa đặt `DATABASE_URL`):**
   - Trong `apps/web/.env.local`:
     ```env
     VITE_DATA_MODE=live
     VITE_API_BASE_URL=http://localhost:4000
     VITE_MODEL_ID=model-gltf-01
     ```
   - Chạy `npm run dev:api` (Terminal 1) và `npm run dev:web` (Terminal 2).

2. **Chế độ Live — PostgreSQL 16 + MinIO (persistent DB & seeded `.glb`):**
   - Khởi động PostgreSQL 16 + MinIO + seed demo `.glb`:
     ```bash
     docker compose -f infra/docker-compose.yml up -d
     ```
   - Trong `apps/web/.env.local` **dùng UUID model mặc định của Postgres** (cột `models.id` có kiểu `UUID`):
     ```env
     VITE_DATA_MODE=live
     VITE_API_BASE_URL=http://localhost:4000
     VITE_MODEL_ID=00000000-0000-4000-8000-000000000101
     ```
   - Chạy API kết nối PostgreSQL 16 và chạy Web:
     ```bash
     DATABASE_URL=postgres://spriter:spriter_dev_password@localhost:5432/spriter_dev npm run dev:api
     npm run dev:web
     ```

### Tài khoản Dev mặc định (Seeded Users)
| Email | Mật khẩu | Vai trò (`role`) | Quyền RBAC nổi bật |
| :--- | :--- | :--- | :--- |
| `lead@spriter.local` | `SpriterLead#2026` | `PROJECT_LEAD` | Toàn quyền, `ARCHIVED`/`DELETE` mọi pin, truy cập `/api/v1/metrics` |
| `huy@spriter.local` | `Spriter3D#2026` | `REVIEWER` | Tạo pin, bình luận, đổi trạng thái; chỉ `ARCHIVED`/`DELETE` pin của chính mình |
| `hieu@spriter.local` | `SpriterUI#2026` | `REVIEWER` | Tạo pin, bình luận, đổi trạng thái; chỉ `ARCHIVED`/`DELETE` pin của chính mình |

### Khởi tạo & Nâng cấp PostgreSQL cục bộ (Docker Compose)
- **DB mới (chưa có volume `postgres_data`):** `docker compose -f infra/docker-compose.yml up -d` tự chạy toàn bộ file trong `apps/api/src/db/migrations/` (`0000_init.sql`, `0001_audit_deleted_outcome.sql`, `0002_model_revisions.sql` — bảng `model_revisions` và `model_revision_annotations`).
- **Volume `postgres_data` đã có dữ liệu trước đó:** chạy migration `0001` và `0002` thủ công (idempotent, giữ nguyên dữ liệu):
  ```bash
  docker compose -f infra/docker-compose.yml up -d --wait postgres
  for migration in 0001_audit_deleted_outcome 0002_model_revisions; do
    docker compose -f infra/docker-compose.yml exec -T postgres \
      psql -U spriter -d spriter_dev -v ON_ERROR_STOP=1 \
      < "apps/api/src/db/migrations/$migration.sql"
  done
  ```
- **Tạo lại sạch từ đầu (xóa toàn bộ dữ liệu cục bộ):**
  ```bash
  docker compose -f infra/docker-compose.yml down -v
  docker compose -f infra/docker-compose.yml up -d
  ```

> **Lưu ý Bảo mật & Hợp đồng API:**
> - Các endpoint vận hành `/metrics`, `/api/v1/metrics` và `POST /api/v1/internal/audit-logs/purge` yêu cầu Bearer JWT của `PROJECT_LEAD` hoặc header `x-internal-token` khớp `INTERNAL_ADMIN_TOKEN` (`REVIEWER` nhận `403 FORBIDDEN_OPERATION`).
> - `POST /api/v1/models/upload-url` trả `400 VALIDATION_FAILED` khi tên file/đuôi file (`.glb`/`.gltf`), `fileSize` (`1..500 MiB`), hoặc `fileHash` (SHA-256 hex) không hợp lệ.

---

## 3. Kiến trúc, Đội ngũ & Bản đồ Tài liệu

Mọi ràng buộc biên kiến trúc được kiểm tra tự động trong CI ([`ci.yml`](.github/workflows/ci.yml)) qua `npm run arch:check`:
- **`R1 (shared-is-pure)`:** `packages/shared/**` không có runtime dependency ngoài và không import `apps/*`, `three`, hay `react`.
- **`R2 (no-cross-app)`:** `apps/web/**` và `apps/api/**` chỉ giao tiếp qua `@spriter/shared`.
- **`R3 (domain-is-pure)`:** Domain trong `apps/api` không import HTTP controller hay infrastructure driver.
- **`R4 (viewport-features-isolated)`:** `apps/web/src/viewport/**` và `apps/web/src/features/**` không import trực tiếp nhau; nối qua `ViewportBridge` và composition root `apps/web/src/main.tsx`.
- **`R5 (no-three-in-features)`:** `apps/web/src/features/**` và `apps/web/src/adapters/**` không import `three` hay `@react-three/*`.
- **`R6 (single-source-business-rules)`:** Toàn bộ luật chuyển trạng thái, độ dài bình luận tối thiểu (`10`), khóa tọa độ `RESOLVED` và kiểm tra vector pháp tuyến tập trung tại `packages/shared/src/domain/annotation-policy.ts`.

### Đội ngũ phát triển (`SE2026-3D-WEB-02-2`)
| Luồng | Thành viên | Phạm vi sở hữu |
| :--- | :--- | :--- |
| **Stream A — Backend, Realtime & Infra** | **Nekover2** (Tech Lead) | `apps/api/**`, `infra/**`, `scripts/**`, `.github/**`, `apps/web/src/app/**` |
| **Stream B — 3D Viewport & Raycast** | **Hoàng Đức Huy** (`@NilsNielsen`) | `apps/web/src/viewport/**` |
| **Stream C — Collaboration UI & Adapters** | **Hồ Trọng Hiếu** (`@soshyz27`) | `apps/web/src/features/**`, `apps/web/src/adapters/**` |

### Tài liệu tham chiếu
| Tài liệu | Mục đích |
| :--- | :--- |
| [`AGENTS.md`](AGENTS.md) | Chỉ dẫn kiến trúc, 6 luật cấm import (`R1–R6`) và định tuyến task cho AI Agents. |
| [`TECHNICAL_DESIGN.md`](TECHNICAL_DESIGN.md) | Thiết kế kỹ thuật tổng thể, sơ đồ kiến trúc, ERD, ADR-001 và Refactoring Plan. |
| [`docs/contracts/DATA_AND_EVENTS.md`](docs/contracts/DATA_AND_EVENTS.md) | Hợp đồng dữ liệu chi tiết: Ma trận trạng thái, REST API, `ViewportBridge`, Socket.IO, `409 Conflict` & Export/Import. |
| [`docs/E2E_DEMO_GUIDE.md`](docs/E2E_DEMO_GUIDE.md) | Runbook demo bảo vệ trực tiếp & 10 kịch bản kiểm thử E2E toàn hệ thống. |
| [`docs/LIVE_3D_INTEGRATION_GUIDE.md`](docs/LIVE_3D_INTEGRATION_GUIDE.md) | Hướng dẫn đấu nối Live 3D AppShell & vòng đời URL tải mô hình. |
| [`docs/TEAM_PLAN.md`](docs/TEAM_PLAN.md) | Kế hoạch 3 thành viên, CODEOWNERS và các cổng tích hợp `G1–G4`. |
| [`docs/tasks/STREAM_A_BACKEND.md`](docs/tasks/STREAM_A_BACKEND.md) | Đặc tả chi tiết Stream A (`A1–A10`). |
| [`docs/tasks/STREAM_B_3D_VIEWPORT.md`](docs/tasks/STREAM_B_3D_VIEWPORT.md) | Đặc tả chi tiết Stream B (`B1–B8`). |
| [`docs/tasks/STREAM_C_COLLAB_UI.md`](docs/tasks/STREAM_C_COLLAB_UI.md) | Đặc tả chi tiết Stream C (`C1–C9`). |
