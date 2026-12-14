# SmartHover Media Downloader `v1.1.0`

**SmartHover Media Downloader** là tiện ích mở rộng (Extension) dành cho **Firefox / Firefox Developer Edition** kết hợp **Local Companion Bridge** (Node.js thuần không phụ thuộc thư viện ngoài), mang lại trải nghiệm nhận diện và tải xuống video/hình ảnh/âm thanh tốc độ cao kiểu IDM trên hầu hết các nền tảng web hiện đại.

---

## Mục lục

- [Tính năng nổi bật](#tính-năng-nổi-bật)
- [Yêu cầu hệ thống](#yêu-cầu-hệ-thống)
- [Hướng dẫn cài đặt](#hướng-dẫn-cài-đặt)
- [Hướng dẫn sử dụng chi tiết (kèm hình ảnh)](#hướng-dẫn-sử-dụng-chi-tiết-kèm-hình-ảnh)
  - [1. Rê chuột (Mini Pill), Chọn chất lượng & Mở thư mục](#1-rê-chuột-mini-pill-chọn-chất-lượng--mở-thư-mục)
  - [2. Quản lý bằng Popup 3 Tab & Cài đặt tốc độ](#2-quản-lý-bằng-popup-3-tab--cài-đặt-tốc-độ)
  - [3. Hiểu Thác Đổ 4 Tầng & Khi nào dùng ⚡ Fast REC](#3-hiểu-thác-đổ-4-tầng--khi-nào-dùng--fast-rec)
  - [4. Công cụ M3U8 Analyzer chuyên sâu](#4-công-cu-m3u8-analyzer-chuyên-sâu)
- [Xử lý sự cố thường gặp](#xử-lý-sự-cố-thường-gặp)
- [Cấu trúc thư mục & Scripts phát triển](#cấu-trúc-thư-mục--scripts-phát-triển)

---

## Tính năng nổi bật

- **Smart Multi-Layer Video Hit-Testing & Highlight:**
  - Theo dõi liên tục các thẻ `<video>` sinh động trong DOM (`MutationObserver` + `Set<HTMLVideoElement>`), xuyên qua open Shadow Roots và lớp phủ overlay với dung sai mép `8px`.
  - Chấm điểm chọn đúng 1 video duy nhất khi nhiều video chồng vùng (ưu tiên video đang phát > diện tích hiển thị & tâm con trỏ > `z-index` > thứ tự DOM).
  - Hiển thị khung highlight ôm sát video đang chọn khi di chuột vào Mini Pill; khóa hover đơn điểm xuyên iframe (**Single Active Hover Lock**).
  - Phím tắt **`Alt + D`** (hoặc **`Alt + Shift + D`** trong Cài đặt) tải nhanh video đang hover hoặc video lớn nhất đang phát trong viewport.
- **Live Resolution & React Fiber / API Stream Binding:**
  - Truy xuất động danh tính video ngay tại thời điểm hover/bấm tải (không gắn thuộc tính tĩnh lên thẻ `<video>` bị tái sử dụng trên SPA).
  - Đọc React Fiber + bắt ngầm metadata từ API JSON của **TikTok** (không logo), **Facebook** (Feed, Reels, Watch, Stories, Group kín), **Instagram**, và **X (Twitter)**.
  - Cô lập luồng mạng theo từng `${tabId}:${frameId}` và ưu tiên luồng đang phát thực sự (`Range: bytes=0-`) thay vì luồng preload.
- **Động cơ Tăng tốc độ tải kiểu IDM (`v1.1.0`):**
  - **T1 Service Worker HLS Tăng tốc:** Khởi chạy **8 → 16+ luồng** ở chế độ *Cân bằng* và **12 → 24 luồng** ở chế độ *Turbo ⚡* (`slidingWindow` tới `32`), hàng đợi upload sang Bridge bất đồng bộ không chặn worker mạng, và ghi trực tiếp 1-syscall trên ổ đĩa.
  - **Tải đa luồng MP4 (Multi-Part HTTP 206 Range):** Tự động chia nhỏ tệp MP4/WebM `>= 4MB` thành nhiều kết nối song song (`2x–8x`) ghi trực tiếp qua random-access offset của Bridge.
  - **Facebook Dual-Track song song:** Tải đồng thời 2 track Video + Audio và ghi song song sang 2 chuỗi disk riêng biệt trước khi mux FFmpeg.
  - **Tăng tốc `yt-dlp`:** Tùy chỉnh `--concurrent-fragments` (tới `16`), `--http-chunk-size 10M` vượt bóp băng thông YouTube, `--buffer-size 16K`, giới hạn băng thông `--limit-rate`, và tự động nhận diện **`aria2c`** nếu đã cài đặt.
  - **Fast REC phản ứng sự kiện:** Bắt sự kiện `progress` của `<video>` thay vì chỉ polling, loại bỏ copy bộ đệm thừa khi thu MSE.
- **Tab Cài đặt chuyên sâu (`⚙ Cài đặt`):**
  - 3 chế độ tốc độ 1-click (**An toàn** / **Cân bằng** / **Turbo ⚡**), tùy chỉnh số luồng HLS (tối đa **24 luồng**), số mảnh `yt-dlp`, số kết nối Multi-Part, giới hạn băng thông và `aria2c`.
  - Chất lượng mặc định (`Best / 1080p / 720p / 480p / MP3`), mẫu đặt tên tệp, thư mục con lưu file an toàn trong `Downloads`.
  - Vị trí & độ mờ Mini Pill, kích thước media tối thiểu, bật/tắt khung highlight & Toast, đổi phím tắt, **1-click tắt SmartHover theo tên miền**, tùy chỉnh địa chỉ Bridge, và **Xuất / Nhập cấu hình JSON**.
- **Mở thư mục thông minh Online + Offline:**
  - Khi Bridge bật: gọi `explorer.exe /select,"<path>"` mở Windows Explorer và bôi đen đúng file vừa tải.
  - Khi Bridge tắt: tự động fallback sang `browser.downloads.show()` / `showDefaultFolder()` của Firefox nên nút **Mở thư mục** luôn hoạt động.

---

## Yêu cầu hệ thống

- **Trình duyệt:** Firefox hoặc Firefox Developer Edition (khuyến nghị `>= 115.0`).
- **Node.js:** `>= 18.0.0` (chạy Local Companion Bridge — không cần `npm install` thêm package ngoài).
- **yt-dlp:** Cài đặt và có sẵn trong `PATH` (tải YouTube, TikTok, Facebook, DASH).
- **FFmpeg:** Cài đặt và có sẵn trong `PATH` (ghép Video + Audio MP4 và remux HLS/REC).
- *(Tùy chọn)* **aria2c:** Cài thêm nếu muốn dùng tùy chọn tăng tốc `--downloader aria2c` trong `yt-dlp`.

> Trên Windows, mở PowerShell và cài nhanh tất cả bằng WinGet:
> ```powershell
> winget install OpenJS.NodeJS.LTS yt-dlp.yt-dlp Gyan.FFmpeg
> ```

---

## Hướng dẫn cài đặt

### Bước 1: Khởi chạy Local Companion Bridge

- **Windows (khuyến nghị — chạy ngầm & tự khởi động cùng Windows):**
  Chạy file:
  ```bat
  companion\install-autostart.bat
  ```
  *(Nếu muốn chạy thủ công cho 1 phiên làm việc, dùng `companion\start-bridge.bat` hoặc `npm start`. Để gỡ tự khởi động, chạy `companion\uninstall-autostart.bat`.)*

- **Linux / macOS:**
  ```bash
  chmod +x companion/start-bridge.sh
  ./companion/start-bridge.sh
  ```
  *(Hoặc chạy bằng `npm start`.)*

Kiểm tra Bridge đang hoạt động bằng cách mở trình duyệt vào: `http://127.0.0.1:17890/health` (sẽ thấy `"ok": true, "version": "1.1.0"`).

### Bước 2: Đóng gói & Cài đặt Extension vào Firefox

1. *(Nếu tự build từ mã nguồn)* Chạy lệnh:
   ```bash
   npm run build
   ```
   File đóng gói sạch sẽ nằm tại `dist/smarthover-media-downloader.xpi` (hoặc tải trực tiếp từ mục **Releases** trên GitHub).

2. **Nạp Extension vào Firefox:**
   - **Cách A (Tạm thời để test nhanh trên Firefox thường / Developer Edition):**
     1. Mở `about:debugging#/runtime/this-firefox`.
     2. Bấm **Load Temporary Add-on...** → chọn file `manifest.json` trong thư mục dự án.
   - **Cách B (Cài cố định file `.xpi` trên Firefox Developer Edition / Nightly):**
     1. Mở `about:config` → tìm `xpinstall.signatures.required` và chuyển thành **`false`**.
     2. Mở `about:addons` → bấm biểu tượng bánh răng ⚙ → **Install Add-on From File...** → chọn file `smarthover-media-downloader.xpi`.
   - Sau khi cài xong, bấm **F5** lại các tab video đang mở để trang nạp script.

---

## Hướng dẫn sử dụng chi tiết (kèm hình ảnh)

### 1. Rê chuột (Mini Pill), Chọn chất lượng & Mở thư mục

![Hướng dẫn Mini Pill, Quality Picker và Mở thư mục](docs/images/01-minipill-hover.png)

1. **Rê chuột vào bất kỳ video/ảnh nào:** Thanh **Mini Pill** sẽ hiện ở góc khung video kèm khung viền highlight.
2. **Tải ngay:** Bấm nút mũi tên tải xuống trên Mini Pill, hoặc nhấn phím tắt **`Alt + D`** để tải nhanh video đang xem mà không cần rê chuột vào nút.
3. **Chọn chất lượng (`▾`):** Nếu video có nhiều độ phân giải (YouTube `Best / 1080p / 720p / Audio MP3`, HLS nhiều mức bitrate, Facebook `HD / SD`), bấm nút **`▾`** ngay cạnh nút tải để chọn trước khi tải.
4. **Theo dõi & Hủy nhanh:** Trong lúc tải, rê chuột lên Mini Pill để xem tầng đang chạy, `%` và tốc độ (`KB/s` / `MB/s`). Bấm nút **`✕`** nếu muốn hủy tác vụ ngay lập tức.
5. **Mở thư mục:** Khi tải xong, thông báo Toast màu xanh hiện ở góc dưới kèm nút **Mở thư mục** — bấm vào để mở Windows Explorer chọn đúng file vừa tải.

---

### 2. Quản lý bằng Popup 3 Tab & Cài đặt tốc độ

![Giao diện Popup 3 Tab: Media, Tiến trình và Cài đặt](docs/images/02-popup-dashboard.png)

Bấm biểu tượng **SmartHover** trên thanh công cụ Firefox để mở bảng điều khiển gồm 3 tab:

- **Tab 1 — Media trên trang:**
  - Liệt kê toàn bộ video, audio, luồng HLS (`.m3u8`), DASH, YouTube, Facebook và ảnh bắt được trên tab hiện tại.
  - Có nút tải trực tiếp, chọn độ phân giải, copy link gốc hoặc mở nhanh **Phân tích M3U8**.
- **Tab 2 — Tiến trình & Lịch sử:**
  - Hiển thị tiến độ theo thời gian thực (`%`, tốc độ, tầng đang dùng), cho phép **Hủy**, **Thử lại** (nếu lỗi), **Mở thư mục**, hoặc **Xóa lịch sử**.
  - Tích hợp nút **Xem Log Bridge** (xem/copy log chẩn đoán) và **Update yt-dlp** chỉ với 1 click.
- **Tab 3 — ⚙ Cài đặt:**
  - **Tăng tốc độ tải:** Chọn nhanh **An toàn** / **Cân bằng** (mặc định **16 luồng HLS**) / **Turbo ⚡** (**24 luồng HLS**, `16` mảnh `yt-dlp`, `8x` Multi-Part MP4).
  - **Lưu file & Phím tắt:** Đặt thư mục con trong `Downloads` (ví dụ `SmartHover/Courses`), chọn mẫu tên file, chất lượng mặc định, vị trí/độ mờ Mini Pill, đổi phím tắt (`Alt+D` hoặc `Alt+Shift+D`), **tắt SmartHover theo tên miền** (1-click cho trang hiện tại), và **Xuất / Nhập cấu hình JSON**.

---

### 3. Hiểu Thác Đổ 4 Tầng & Khi nào dùng ⚡ Fast REC

![Kiến trúc Thác Đổ 4 Tầng SmartHover](docs/images/03-4tier-cascade.png)

Khi bạn bấm tải một video, SmartHover tự động chọn chiến lược tối ưu nhất và **tự động chuyển tầng dự phòng** nếu bị trang web chặn:

| Tầng | Cơ chế hoạt động | Phù hợp với |
| :--- | :--- | :--- |
| **T1 (`T1 SW` / `T1 Range`)** | Tải trực tiếp trong ngữ cảnh trang bằng XHR gốc + Zero-Copy Transferable (**8 → 24 luồng**) | Các trang học trực tuyến dùng Service Worker (`idquiz.vn`), link yêu cầu Cookie/Referer nội bộ |
| **T2 (`T2 BG`)** | Fetch từ background Firefox vượt CORS/hotlink, đa luồng HTTP 206 kiểu IDM, tự cắt header giả `0x47`, ghép song song Video+Audio | AnimeVietsub, Facebook DASH dual-track (`fbcdn.net`), file MP4/HLS bị chặn CORS |
| **T3 (`T3 yt-dlp`)** | Gửi qua Local Companion Bridge chạy `yt-dlp` + `FFmpeg` (+ `aria2c` nếu có), Smart Retry 2 tầng | YouTube (Watch/Shorts/Embed/Live), TikTok không logo, Facebook Reels/Watch/Stories/Group kín |
| **T4 (`⚡ Fast REC`)** | Ghi trực tiếp dữ liệu đang phát từ MSE `appendBuffer` / HTTP 206 + tự tua đệm nhanh | Stream khóa token theo giây, chống tải lại từ đầu, hoặc khi T1–T3 đều trả về lỗi `403` |

> **Mẹo dùng `⚡ Fast REC`:** Bấm nút chấm tròn đỏ **`⏺`** trên Mini Pill, để video chạy (tính năng Fast-Seek sẽ tự tua nhanh vùng chưa đệm) và bấm `⏺` lần nữa nếu muốn dừng sớm — FFmpeg sẽ tự động ghép phần đã thu thành file `.mp4` sạch sẽ.

---

### 4. Công cụ M3U8 Analyzer chuyên sâu

![Giao diện M3U8 Analyzer](docs/images/04-m3u8-analyzer.png)

Khi gặp link HLS `.m3u8` phức tạp (hoặc mở từ nút **Phân tích M3U8** trong Popup), công cụ `m3u8.html` giúp bạn:
- Dán URL `.m3u8` + `Referer` tùy chỉnh để phân tích danh sách **Master Playlist variants** (1080p, 720p, 480p...).
- Chọn số luồng tải song song lên tới **24 luồng (Turbo)** (tự động đồng bộ từ tab Cài đặt).
- Tự động giải mã **AES-128** (hoặc nhập thủ công **32 ký tự hex Key** nếu key bị ẩn).
- Tự động chạy vòng **Rescue Pass** cứu các phân đoạn lỗi cuối phiên, có nút **✕ Hủy tải** và **Mở thư mục** ngay khi ghép xong.

---

## Xử lý sự cố thường gặp

- **Tốc độ tải HLS còn chậm:** Vào Popup → tab **⚙ Cài đặt** → chuyển sang chế độ **Turbo ⚡** (24 luồng) hoặc tăng **Luồng tải HLS song song** lên `20` / `24`. Đảm bảo Local Companion Bridge đang chạy để các phân đoạn được ghép song song qua hàng đợi không chặn.
- **YouTube / TikTok / Facebook báo "Bridge chưa chạy":** Kiểm tra `http://127.0.0.1:17890/health`. Nếu chưa mở, chạy `companion\start-bridge.bat` (hoặc cài tự chạy bằng `companion\install-autostart.bat`).
- **Tải video học trực tuyến báo lỗi `403` / hết hạn token:** Hãy bấm nút **`⏺` (Fast REC)** trên Mini Pill để thu trực tiếp luồng đang phát trong trình duyệt.
- **Vừa cập nhật Add-on nhưng trang web vẫn chạy bản cũ:** Reload Add-on trong `about:debugging` (hoặc cài đè file `.xpi` mới) và bấm **F5** lại tab trang web đang mở.

---

## Cấu trúc thư mục & Scripts phát triển

```text
smarthover-media-downloader/
├── manifest.json                 # Firefox WebExtension Manifest (v1.1.0)
├── background.js                 # Network sniffer, frame isolation, 4-Tier Cascade & Bridge coordinator
├── content.js                    # Smart Hit-Testing, Shadow DOM Mini Pill, Quality Picker & Alt+D
├── page-hook.js                  # Main-world fetch/XHR/MSE hook, React Fiber & API metadata extractor
├── popup.html / popup.css / popup.js
│                                 # Dashboard 3 tab: Media trên trang, Tiến trình & Lịch sử, ⚙ Cài đặt
├── m3u8.html / m3u8.js           # Công cụ phân tích & tải HLS (.m3u8) chuyên sâu (tối đa 24 luồng)
├── docs/images/                  # Hình ảnh minh họa hướng dẫn sử dụng trên GitHub
├── icons/                        # Biểu tượng extension (16/32/48/128px + SVG)
├── companion/
│   ├── server.js                 # Local Companion Bridge (Node.js thuần, cổng 127.0.0.1:17890)
│   ├── install-autostart.bat     # Cài đặt chạy ngầm tự khởi động trên Windows
│   ├── uninstall-autostart.bat   # Gỡ tự khởi động trên Windows
│   ├── start-bridge.bat          # Chạy thủ công trên Windows
│   └── start-bridge.sh           # Chạy thủ công trên Linux / macOS
├── scripts/
│   └── build.js                  # Script đóng gói dist/smarthover-media-downloader.xpi
├── verify_v500.js                # Bộ kiểm thử tự động toàn diện (20 tests)
├── package.json
├── .gitignore
├── LICENSE
└── README.md
```

### Lệnh phát triển & kiểm thử

```bash
npm start      # Khởi chạy Local Companion Bridge (http://127.0.0.1:17890)
npm test       # Chạy toàn bộ bộ kiểm thử tự động (20/20 tests trong verify_v500.js)
npm run build  # Đóng gói extension ra dist/smarthover-media-downloader.xpi
```

---

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE).
