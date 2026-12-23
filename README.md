# Spriter — Multi-User 3D glTF Design Review & Realtime Annotation

Hệ thống review thiết kế 3D đa người dùng theo kiến trúc **Modular Monolith + Hexagonal Boundaries + Optimistic Concurrency Control (OCC)**, được thiết kế **AI-Agent-First** cho đội ngũ 3 thành viên làm việc song song.

---

## 1. Khởi chạy & Kiểm chứng Nhanh (Zero Global Dependencies)

Dự án sử dụng **`npm workspaces`** chuẩn đi kèm Node.js:

```bash
# 1. Cài đặt liên kết giữa các workspaces (@spriter/shared, @spriter/api, @spriter/web)
npm install

# 2. Chạy toàn bộ cổng kiểm tra kiến trúc (R1-R6) và bộ Unit/Boundary Tests
npm run verify

# 3. Chạy Collaboration UI (dữ liệu mẫu, chưa cần API/3D thật)
npm run dev:web

# 4. Kiểm tra bản web production
npm run build:web

# 5. Xem danh sách 4 Milestones & 27 Issues chuẩn bị đồng bộ lên GitHub
npm run github:dry-run
```

Mở địa chỉ Vite in ra terminal, mặc định `http://localhost:5173/`. Bản demo dùng `FakeViewportBridge` và `FakeWorkspaceApi`: bấm **Thêm annotation** rồi **Mô phỏng chọn bề mặt** để thử luồng đặt pin.

### Chế độ Live (In-Memory vs. PostgreSQL 16 + MinIO)

Xem danh sách biến môi trường đầy đủ trong [`.env.example`](.env.example).

1. **Chế độ Live — In-Memory (mặc định khi chưa đặt `DATABASE_URL`):**
   - Trong `apps/web/.env.local`:
     ```env
     VITE_DATA_MODE=live
     VITE_API_BASE_URL=http://localhost:4000
     VITE_MODEL_ID=model-gltf-01
     ```
   - Chạy `npm run dev:api` và `npm run dev:web`.

2. **Chế độ Live — PostgreSQL 16 + MinIO (persistent DB & seeded `.glb`):**
   - Khởi động PostgreSQL 16 + MinIO + seed demo `.glb`:
     ```bash
     docker compose -f infra/docker-compose.yml up -d
     ```
   - Trong `apps/web/.env.local` **bắt buộc dùng UUID model mặc định của Postgres** (nếu để `model-gltf-01` sẽ trả `404` vì cột `models.id` là `UUID`):
     ```env
     VITE_DATA_MODE=live
     VITE_API_BASE_URL=http://localhost:4000
     VITE_MODEL_ID=00000000-0000-4000-8000-000000000101
     ```
   - Chạy API kết nối Postgres và chạy Web:
     ```bash
     DATABASE_URL=postgres://spriter:spriter_dev_password@localhost:5432/spriter_dev npm run dev:api
     npm run dev:web
     ```

### Khởi tạo & Nâng cấp PostgreSQL cục bộ (Docker Compose)

**DB mới (chưa có volume `postgres_data`):** container tự chạy mọi file trong `apps/api/src/db/migrations/` theo thứ tự tên (`0000_init.sql`, rồi `0001_audit_deleted_outcome.sql`):

```bash
docker compose -f infra/docker-compose.yml up -d
```

**Volume `postgres_data` đã khởi tạo trước đó:** PostgreSQL bỏ qua `/docker-entrypoint-initdb.d` khi đã có dữ liệu, nên cần chạy migration `0001` thủ công (giữ nguyên dữ liệu, chạy lại nhiều lần vẫn an toàn):

```bash
docker compose -f infra/docker-compose.yml up -d --wait postgres
docker compose -f infra/docker-compose.yml exec -T postgres \
  psql -U spriter -d spriter_dev -v ON_ERROR_STOP=1 \
  < apps/api/src/db/migrations/0001_audit_deleted_outcome.sql
```

Hoặc tạo lại từ đầu nếu không cần dữ liệu cũ (**xóa toàn bộ** dữ liệu PostgreSQL và MinIO cục bộ):

```bash
docker compose -f infra/docker-compose.yml down -v
docker compose -f infra/docker-compose.yml up -d
```

> **Lưu ý Bảo mật & Hợp đồng API:**
> - Các endpoint vận hành `/metrics`, `/api/v1/metrics` và `POST /api/v1/internal/audit-logs/purge` yêu cầu Bearer JWT của `PROJECT_LEAD` hoặc header `x-internal-token` khớp `INTERNAL_ADMIN_TOKEN` (`REVIEWER` nhận `403 FORBIDDEN_OPERATION`).
> - `POST /api/v1/models/upload-url` trả `400 VALIDATION_FAILED` khi tên file/đuôi file (`.glb`/`.gltf`), `fileSize` (`1..500 MiB`), hoặc `fileHash` (SHA-256 hex) không hợp lệ.

---

## 2. Bản đồ Tài liệu cho 3 Thành viên & AI Agents

Mọi AI Agent (Antigravity/Gemini, Claude Code, Cursor, Copilot) khi mở repo đều tự động đọc `/AGENTS.md` và các file `AGENTS.md` phân cấp theo thư mục:

| Tài liệu | Mục đích |
| :--- | :--- |
| [`AGENTS.md`](file:///Users/nekover2/Developments/Spriter/AGENTS.md) | Chỉ dẫn gốc cho AI Agent: Kiến trúc, 6 luật cấm import (`R1–R6`) và định tuyến task. |
| [`TECHNICAL_DESIGN.md`](file:///Users/nekover2/Developments/Spriter/TECHNICAL_DESIGN.md) | Thiết kế kỹ thuật tổng thể, sơ đồ kiến trúc, ERD, ADR-001 và Refactoring Plan. |
| [`docs/contracts/DATA_AND_EVENTS.md`](file:///Users/nekover2/Developments/Spriter/docs/contracts/DATA_AND_EVENTS.md) | **Hợp đồng dữ liệu chi tiết:** Ma trận trạng thái, REST API, `ViewportBridge`, Socket.io và xử lý `409 Conflict` / Import. |
| [`docs/TEAM_PLAN.md`](file:///Users/nekover2/Developments/Spriter/docs/TEAM_PLAN.md) | Kế hoạch tổng thể cho 3 người, CODEOWNERS và các cổng tích hợp `G1–G4`. |
| [`docs/tasks/STREAM_A_BACKEND.md`](file:///Users/nekover2/Developments/Spriter/docs/tasks/STREAM_A_BACKEND.md) | **Luồng A (Bạn — Tech Lead / Backend & Realtime):** Đặc tả chi tiết Tasks `A1–A10`. |
| [`docs/tasks/STREAM_B_3D_VIEWPORT.md`](file:///Users/nekover2/Developments/Spriter/docs/tasks/STREAM_B_3D_VIEWPORT.md) | **Luồng B (Thành viên 2 — 3D Viewport & Raycast):** Đặc tả chi tiết Tasks `B1–B8`. |
| [`docs/tasks/STREAM_C_COLLAB_UI.md`](file:///Users/nekover2/Developments/Spriter/docs/tasks/STREAM_C_COLLAB_UI.md) | **Luồng C (Thành viên 3 — Collaboration UI & Store):** Đặc tả chi tiết Tasks `C1–C9`. |

---

## 3. Tự động Tạo Milestones, Labels & 27 Issues trên GitHub

Repo đã tích hợp sẵn cả **GitHub Actions Workflow** và **CLI Script** để tự động tạo toàn bộ **4 Milestones (`M1–M4`)**, **4 Labels** và **27 Task Issues (`[A1]–[A10]`, `[B1]–[B8]`, `[C1]–[C9]`)**:

### Cách 1: Bấm 1 nút trực tiếp trên giao diện GitHub (Không cần tạo Token tay)
1. Push repo này lên GitHub (`git remote add origin <URL> && git push -u origin master`).
2. Vào tab **Actions** trên GitHub $\rightarrow$ chọn workflow **"Bootstrap GitHub Milestones & 27 Task Issues"** ([`bootstrap-github-issues.yml`](file:///Users/nekover2/Developments/Spriter/.github/workflows/bootstrap-github-issues.yml)).
3. Bấm **"Run workflow"** $\rightarrow$ GitHub Actions sẽ tự động dùng `GITHUB_TOKEN` sẵn có để khởi tạo toàn bộ 4 Milestones, Labels và 27 Issues!

### Cách 2: Chạy trực tiếp từ máy local
```bash
GITHUB_TOKEN=ghp_your_token GITHUB_REPOSITORY=owner/repo npm run github:sync
```
