# Key cho bản EXE & Trang Admin duy nhất trên Cloudflare

## 1. Triển khai 1 trang Admin duy nhất trên Cloudflare Worker

1. Kiểm tra KV binding `DKHP_KEYS` trong `wrangler.jsonc` (ID phải thuộc tài khoản Cloudflare của bạn).
2. Đặt mật khẩu quản trị dưới dạng secret (chỉ cần làm 1 lần):
   ```bash
   npx wrangler secret put ADMIN_PASSWORD
   ```
3. Deploy Worker + trang Admin lên Cloudflare:
   ```bash
   npx wrangler deploy
   ```
4. Sau khi deploy xong, ghi lại URL gốc Worker (ví dụ `https://tooldkhp-golang.<subdomain>.workers.dev`).
   * Trang Admin duy nhất: `https://<domain-worker>/admin.html`
   * API xác thực key: `https://<domain-worker>/api/keys/validate`

## 2. Build file EXE gắn với Cloudflare Worker

1. Cài Go SDK, chạy `build-go.bat` và nhập URL gốc HTTPS của Worker (ví dụ `https://tooldkhp-golang.<subdomain>.workers.dev`).
   * Hoặc đặt biến môi trường `set KEY_SERVER_URL=https://tooldkhp-golang.<subdomain>.workers.dev` trước khi chạy `build-go.bat`.
2. Script sẽ:
   * Nhúng URL máy chủ key trực tiếp vào binary `dkhp-tool-golang.exe`.
   * Tự động tắt toàn bộ trang admin cục bộ (`/admin.html`, `/api/keys/*`) và không tạo file `data/keys.json` trong bản `.exe`.
   * Tạo sẵn thư mục phát hành `dist-exe/` gồm `dkhp-tool-golang.exe` + `public/` (đã loại bỏ `admin.html`).
3. Nén thư mục `dist-exe/` để gửi cho người dùng. Khi đổi URL Worker, chỉ cần build lại.

## 3. Tạo Key & Sử dụng

1. Mở trang Admin duy nhất tại `https://<domain-worker>/admin.html` và đăng nhập bằng `ADMIN_PASSWORD`.
2. Chọn loại key khi tạo:
   * **Key thường — gắn MSSV (mặc định):** khóa chặt theo 1 MSSV đầu tiên kích hoạt; nếu MSSV khác đăng nhập bằng key đó sẽ bị chặn (không dùng được), còn MSSV chủ key vẫn dùng bình thường (không tự thu hồi key).
   * **Key thường — gắn Thiết bị:** khóa theo mã máy Windows (`MachineGuid`) đầu tiên kích hoạt; máy khác sẽ không dùng được key đó.
   * **Key chung (`shared`):** dùng chung nhiều máy/MSSV đến hết thời hạn.
3. Khi người dùng mở `dkhp-tool-golang.exe` và truy cập `http://localhost:3000`:
   * Bắt buộc nhập **MSSV**, **Mật khẩu** và **Mã Key kích hoạt** mới đăng nhập được vào Portal.
   * Mọi API trong `.exe` đều bị chặn (`403`) nếu chưa kích hoạt key hợp lệ từ Cloudflare.
   * Trong khi chạy, `.exe` tự kiểm tra lại trạng thái key định kỳ mỗi 3 phút; nếu admin xóa hoặc thu hồi key trên Cloudflare, phiên làm việc sẽ tự đăng xuất.
   * Khi admin cần cấp lại key bị thu hồi hoặc đổi máy/MSSV, bấm nút **🔄 Reset** ngay trên trang Admin Cloudflare.
