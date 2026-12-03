# SmartHover Media Downloader

**SmartHover Media Downloader** là tiện ích mở rộng (Extension) dành cho **Firefox / Firefox Developer Edition** kết hợp **Local Companion Bridge** (Node.js thuần không phụ thuộc thư viện ngoài), mang lại trải nghiệm nhận diện và tải xuống video/hình ảnh/âm thanh chính xác như IDM trên hầu hết các nền tảng web hiện đại.

---

## Tính năng nổi bật

- **Smart Multi-Layer Video Hit-Testing & Highlight:**
  - Theo dõi liên tục các thẻ `<video>` sinh động trong DOM (`MutationObserver` + `Set<HTMLVideoElement>`), xuyên qua open Shadow Roots và lớp phủ overlay với dung sai mép `8px`.
  - Chấm điểm chọn đúng 1 video duy nhất khi nhiều video chồng vùng (ưu tiên video đang phát > diện tích hiển thị & tâm con trỏ > `z-index` > thứ tự DOM).
  - Hiển thị khung highlight ôm sát video đang chọn khi di chuột vào Mini Pill; khóa hover đơn điểm xuyên iframe (**Single Active Hover Lock**).
  - Phím tắt **`Alt + D`** tải nhanh video đang hover hoặc video lớn nhất đang phát trong viewport.
- **Live Resolution & React Fiber / API Stream Binding:**
  - Truy xuất động danh tính video ngay tại thời điểm hover/bấm tải (không lưu cache tĩnh trên thẻ `<video>` bị tái sử dụng trên SPA).
  - Đọc React Fiber + bắt ngầm metadata từ API JSON của **TikTok**, **Facebook GraphQL** (Feed, Reels, Watch, Stories, Group kín), **Instagram**, và **X (Twitter)**.
  - Cô lập luồng mạng theo từng `${tabId}:${frameId}` và ưu tiên luồng đang phát thực sự (`Range: bytes=0-`) thay vì luồng preload.
- **Hệ thống tải Thác Đổ 4 Tầng (4-Tier Download Cascade):**
  - **T1 (In-Page Service Worker HLS / Range):** Tải trực tiếp qua ngữ cảnh trình duyệt + Service Worker (hỗ trợ các nền tảng học trực tuyến như `idquiz.vn`), truyền dữ liệu zero-copy qua Persistent Port + vòng cứu hộ mảnh lỗi cuối phiên.
  - **T2 (Background Fetch → Bridge FFmpeg):** Vượt CORS/hotlink, tự động bỏ header giả trước MPEG-TS `0x47`, tự ghép Video + Audio DASH tách rời của Facebook thành 1 file `.mp4` có tiếng.
  - **T3 (Local Companion Bridge `yt-dlp`):** Tải YouTube (tự chuẩn hóa `/embed/`, `/shorts/`, `/live/`, `youtu.be/` + trích `widget_referrer`), TikTok không logo (`cookies.txt` + `--impersonate`), Facebook Reels/Stories/Group kín với Smart Multi-Strategy Retry 2 tầng và chống báo xong ảo (xác thực file thật `> 10KB` + bộ tìm file dự phòng theo `[videoId]` chống mất dấu tiếng Việt trên Windows).
  - **T4 (`⚡ Fast REC` / `REC`):** Ghi luồng MSE/HTTP 206 trực tiếp miễn nhiễm lỗi 403/token dùng 1 lần.
- **Tiện ích thông minh kiểu IDM:**
  - **Quality Picker (`▾`)** ngay trên Mini Pill (YouTube `Best / 1080p / 720p / MP3`, HLS Master Playlist `#EXT-X-STREAM-INF`, Facebook `Auto / HD / SD`).
  - **M3U8 Analyzer** (`m3u8.html`) phân tích, giải mã AES-128 và tải playlist HLS chuyên sâu.
  - **Downloads Manager & Bridge Logs** ngay trong Popup: theo dõi tốc độ, mở nhanh thư mục chứa file (**Mở thư mục**), và cập nhật **`yt-dlp`** chỉ với 1 click (**Update yt-dlp**).

---

## Cấu trúc thư mục

```text
smarthover-media-downloader/
├── manifest.json                 # Firefox WebExtension Manifest (v1.0.0)
├── background.js                 # Network sniffer, frame isolation, 4-Tier Cascade & Bridge coordinator
├── content.js                    # Smart Hit-Testing, Shadow DOM Mini Pill, Quality Picker & Alt+D
├── page-hook.js                  # Main-world fetch/XHR/MSE hook, React Fiber & API metadata extractor
├── popup.html / popup.css / popup.js
│                                 # Dashboard quản lý media, Tiến trình & Lịch sử, Bridge Logs
├── m3u8.html / m3u8.js           # Công cụ phân tích & tải HLS (.m3u8) chuyên sâu
├── icons/                        # Biểu tượng extension (16/32/48/128px + SVG)
├── companion/
│   ├── server.js                 # Local Companion Bridge (Node.js thuần, cổng 127.0.0.1:17890)
│   ├── install-autostart.bat     # Cài đặt chạy ngầm tự khởi động trên Windows
│   ├── uninstall-autostart.bat   # Gỡ tự khởi động trên Windows
│   ├── start-bridge.bat          # Chạy thủ công trên Windows
│   └── start-bridge.sh           # Chạy thủ công trên Linux / macOS
├── scripts/
│   └── build.js                  # Script đóng gói dist/smarthover-media-downloader.xpi
├── verify_v500.js                # Bộ kiểm thử tự động toàn diện (14 tests)
├── package.json
├── .gitignore
├── LICENSE
└── README.md
```

---

## Yêu cầu hệ thống

- **Trình duyệt:** Firefox hoặc Firefox Developer Edition (khuyến nghị `>= 115.0`).
- **Node.js:** `>= 18.0.0` (chạy Local Companion Bridge — zero external npm dependencies).
- **yt-dlp:** Cài đặt và có sẵn trong `PATH` (dùng để tải YouTube, TikTok, Facebook, DASH).
- **FFmpeg:** Cài đặt và có sẵn trong `PATH` (dùng để ghép Video + Audio MP4 và remux HLS/REC).

> Trên Windows, có thể cài nhanh bằng WinGet:
> ```powershell
> winget install OpenJS.NodeJS.LTS yt-dlp.yt-dlp Gyan.FFmpeg
> ```

---

## Hướng dẫn cài đặt

### Bước 1: Khởi chạy Local Companion Bridge

- **Windows (khuyến nghị — chạy ngầm & tự khởi động cùng Windows):**
  ```bat
  companion\install-autostart.bat
  ```
  *(Hoặc chạy thủ công bằng `npm start` / `companion\start-bridge.bat`.)*

- **Linux / macOS:**
  ```bash
  chmod +x companion/start-bridge.sh
  ./companion/start-bridge.sh
  ```
  *(Hoặc chạy bằng `npm start`.)*

Kiểm tra Bridge đang hoạt động tại: `http://127.0.0.1:17890/health`

### Bước 2: Đóng gói & Nạp Extension vào Firefox

1. **Đóng gói file `.xpi`:**
   ```bash
   npm run build
   ```
   File đóng gói sạch sẽ nằm tại `dist/smarthover-media-downloader.xpi`.

2. **Nạp vào Firefox:**
   - **Cách A (Tạm thời để phát triển — Firefox thường / Developer Edition):**
     1. Mở `about:debugging#/runtime/this-firefox`.
     2. Bấm **Load Temporary Add-on...** → chọn file `manifest.json` trong thư mục dự án.
   - **Cách B (Cài lâu dài từ `.xpi` — Firefox Developer Edition / Nightly):**
     1. Mở `about:config` → đặt `xpinstall.signatures.required = false`.
     2. Mở `about:addons` → bấm biểu tượng bánh răng → **Install Add-on From File...** → chọn `dist/smarthover-media-downloader.xpi`.

---

## Scripts phát triển & Kiểm thử

```bash
npm start   # Khởi chạy Local Companion Bridge (http://127.0.0.1:17890)
npm test    # Chạy toàn bộ bộ kiểm thử tự động (verify_v500.js)
npm run build  # Đóng gói extension ra dist/smarthover-media-downloader.xpi
```

---

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE).
