# Stream B: 3D Viewport (`apps/web/src/viewport/`)

Người phụ trách: Hoàng Đức Huy (`@NilsNielsen`). Spec: `docs/tasks/STREAM_B_3D_VIEWPORT.md`, issue #11–#18.

## 1. Sơ đồ thành phần

```mermaid
flowchart LR
  subgraph App["apps/web/src/app + features (Stream C)"]
    Store[AnnotationWorkspaceStore]
    UI[Sidebar / form tạo pin]
  end
  subgraph Viewport["apps/web/src/viewport (Stream B)"]
    Bridge[ThreeViewportBridge<br/>implements ViewportBridge]
    MV[ModelViewport.tsx<br/>R3F Canvas, chỉ là glue]
    Load[model-loader / model-load-state<br/>gltf-loader / model-dispose]
    Frame[camera-framing / camera-focus / camera-flight]
    Pick[surface-pick]
    Pins[pin-instances / pin-material<br/>occlusion-scheduler / pin-diff]
  end
  Shared["@spriter/shared<br/>validateSurfacePick, validateVec3,<br/>evaluateAnnotationMutation"]

  UI --> Store
  Store -- setPins / focusCamera / setPlacementMode --> Bridge
  Bridge -- onSurfacePicked / onPinSelected --> Store
  Bridge -- getSnapshot / subscribe / attachCameraDriver --> MV
  MV --> Load
  MV --> Frame
  MV --> Pick
  MV --> Pins
  Pick --> Shared
  Frame --> Shared
  Bridge --> Shared
```

`features/**` không import gì trong thư mục này ngoài `bridge.ts` (quy tắc R4). Mọi quy tắc và con số nằm trong module có test; `ModelViewport.tsx` chỉ nối chúng với React Three Fiber.

## 2. ADR-002: Cách dựng viewport 3D

**Bối cảnh.** Viewport phải tải model `.glb` lớn từ presigned URL, đặt pin đúng chỗ dù model có transform, hiển thị 200–500 pin ở ≥ 30 FPS, và chạy test trong Node (CI không có GPU).

**Quyết định.**
1. **Toạ độ model-local.** Pin, pháp tuyến và `cameraState` lưu theo hệ toạ độ của model gốc (nhân nghịch đảo `matrixWorld`). Không gọi `geometry.center()`, không sửa đỉnh. Lý do: annotation vẫn đúng khi model được đặt hay framing khác đi (#11, #12).
2. **`camera-controls`** thay cho OrbitControls, vì có sẵn `setLookAt(..., true)` để bay mượt (#14).
3. **Một `InstancedMesh` cho mọi pin** và một thuộc tính opacity theo từng instance (`pin-material.ts`). Pin bị che có opacity 0.25 mà vẫn chỉ một draw call (#13, #18). Pin vẽ đè lên model (`depthTest: false`) để vẫn thấy pin phía sau.
4. **Kiểm tra che khuất theo lô:** tối đa 40 raycast mỗi frame, xoay vòng; với 500 pin, mỗi pin được kiểm lại sau 13 frame (#18). Raycast nhanh nhờ BVH (`three-mesh-bvh`, `indirect: true` để không đổi thứ tự index).
5. **Logic tách khỏi canvas.** State machine tải model, phân loại lỗi, framing, pick, buffer pin, lịch che khuất đều là hàm/lớp thuần, test bằng `node --test` không cần WebGL. Phần chỉ kiểm được trong trình duyệt (FPS, Draco worker) có trang dev riêng.

**Hệ quả.** Thêm 3 thư viện: `@react-three/fiber`, `camera-controls`, `three-mesh-bvh`. Pin luôn vẽ đè nên pin ở mặt sau model vẫn hiện (mờ). Shader patch phụ thuộc chuỗi trong shader của three r187; test B8-9 sẽ đỏ nếu bản three mới đổi chuỗi đó.

**Đã cân nhắc và bỏ:** mỗi pin một `Mesh` (500 draw call); hai `InstancedMesh` cho pin thấy/bị che (2 draw call, phải chuyển pin qua lại); raycast mọi pin mỗi frame (500 raycast/frame).

## 3. User story và kịch bản nghiệm thu

| Issue | User story | Given / When / Then | Test |
|---|---|---|---|
| #11 B1 | Là reviewer, tôi muốn model hiện vừa khung hình ngay khi mở, để không phải tự tìm model. | Given model lệch tâm, cỡ 0.01 m đến 1000 m; When tải xong; Then camera nhìn vào tâm hộp bao, `near = max(r/1000, 0.001)`, `far = max(r·100, 100)`, đỉnh không bị sửa | B1-1…B1-11 |
| #12 B2 | Là reviewer, tôi muốn click lên bề mặt để đặt pin đúng chỗ. | Given đang bật đặt pin; When click (lệch ≤ 5 px); Then phát `SurfacePick` model-local, pháp tuyến đơn vị. When kéo > 5 px; Then không tạo pick | B2-1…B2-11 |
| #13 B3 | Là reviewer, tôi muốn nhìn màu pin là biết trạng thái. | Given 4 pin 4 trạng thái; Then màu `#ef4444 #f59e0b #10b981 #6b7280`; pin chọn to 1.35 lần; pin bị che opacity 0.25 | B3-*, B8-5…B8-7 |
| #14 B4 | Là reviewer, tôi muốn chọn annotation ở sidebar thì camera bay về góc nhìn của tác giả. | Given annotation có `cameraState` hợp lệ; When chọn ở sidebar; Then `setLookAt(6 số, true)`. Given toạ độ `NaN`; Then camera không nhận lệnh. Given camera đang bay; When người dùng kéo hoặc cuộn; Then camera dừng ngay tại chỗ và theo tay người dùng | B4-1…B4-16 |
| #15 B5 | Là reviewer, tôi muốn thấy tiến độ tải model lớn và biết khi link hết hạn. | Given presigned URL; When tải; Then `IDLE → LOADING(progressPercent) → READY`. Given URL trả 403; Then `ERROR` với `URL_EXPIRED` và nút lấy link mới | B5-1…B5-10, B5-L1…L7, B5-F1…F9, B5-D1…D5, B5-C1…C2 |
| #16 B6 | Là reviewer, tôi muốn pin của người khác cập nhật mà góc nhìn của tôi không bị giật. | Given đang xoay camera; When pin đổi qua realtime; Then chỉ pin đó được vẽ lại, camera giữ nguyên | B6-* |
| #17 B7 | Là reviewer, tôi muốn kéo pin sang chỗ đúng hơn, nhưng pin đã chốt thì không ai dời được. | Given pin `OPEN`/`IN_PROGRESS`; When kéo; Then được đề xuất vị trí mới. Given pin `RESOLVED`/`ARCHIVED`; When kéo; Then con trỏ `not-allowed`, pin đứng yên, lý do `SPATIAL_LOCKED_WHEN_RESOLVED`/`ANNOTATION_ARCHIVED_IMMUTABLE`. Nhấn rồi nhích ≤ 5 px là click, không kéo; pin bị xoá giữa lúc kéo thì dừng kéo và báo. Nhấn `Escape` giữa lúc kéo thì hủy kéo, pin về chỗ cũ, vẫn được chọn, không gửi PATCH | drag-guard, B7-1…B7-30, B7-S1…S18, viewer-layers |
| #18 B8 | Là reviewer, tôi muốn model có 500 pin vẫn mượt. | Given 500 pin; Then tính buffer < 5 ms, ≤ 40 raycast/frame, đủ 500 pin sau 13 frame | B8-1…B8-15 |

## 4. Trang dev

```bash
npm run dev:web
# mở http://localhost:5173/src/viewport/dev/index.html
```

Tham số: `?pins=500` (tạo sẵn 500 pin), `?expired=1` (giả lập presigned URL trả 403), `?model=<url>` (model khác). Góc phải hiện FPS.

Danh sách kiểm tra trên trình duyệt (CI không làm được):
1. `?pins=500`: xoay camera vài giây, FPS ≥ 30.
2. Pin ở sau toà tháp hiện mờ khi xoay ra sau.
3. Bấm "Đặt pin", click lên mặt đế: có pin mới, được chọn (to hơn), chế độ đặt pin tự tắt.
4. Bấm một mục trong danh sách: camera bay mượt về pin đó.
5. Kéo một pin `OPEN`: pin đi theo con trỏ, thả ra thì sau ~150 ms về đúng chỗ mới. Kéo pin `RESOLVED` hoặc `ARCHIVED`: con trỏ `not-allowed`, pin đứng yên, có thông báo.
6. `?expired=1`: hiện "Đường dẫn tải model đã hết hạn (HTTP 403)" và nút "Lấy đường dẫn mới"; bấm nút thì model tải lại.

## 5. Giới hạn đã biết

- Giải nén Draco chạy trong Web Worker nên chỉ kiểm được trong trình duyệt. Test B5-C1/B5-C2 giải nén hai file mẫu trong Node (cách tạo: `dev/fixtures/README.md`).
- Kéo pin (B7): viewport chỉ đề xuất vị trí mới qua prop `onPinMoveRequested`. Kèm theo là `cameraState` lúc thả pin, để lần sau chọn pin thì camera bay tới góc nhìn thấy pin. Việc lưu (PATCH có `expectedVersion`) do trang chủ nối vào store/API; chưa nối thì viewport báo "Chưa lưu vị trí mới". Kéo chỉ bắt đầu khi con trỏ đi quá 5 px (`CLICK_MOVE_TOLERANCE_PX`, giống click đặt pin), để click chọn pin không gửi PATCH.
