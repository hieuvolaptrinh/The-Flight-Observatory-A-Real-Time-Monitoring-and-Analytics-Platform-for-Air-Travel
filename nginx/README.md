# HTTPS trên EC2

Hướng dẫn dùng cho Ubuntu/Debian có systemd và Docker Compose hỗ trợ `!override`/`!reset`.
Nếu EC2 dùng Amazon Linux, cần thay lệnh cài package cho hệ điều hành đó.

Luồng request:

```text
Internet :80/:443 -> Nginx trên EC2 -> 127.0.0.1:3000 -> gateway Docker
                                                       |-- / -> frontend
                                                       `-- /api/{service}/... -> backend
```

- FE: https://plane-delay.vndtech.vn
- BE: https://api.plane-delay.vndtech.vn/api
- FE hiện gọi `/api` cùng origin; domain FE cũng chuyển các request này vào backend.
  Không cần đổi biến build của frontend. Domain API dùng được độc lập với cùng prefix `/api`.
- Giữ chính sách cũ: public chỉ GET/HEAD/OPTIONS. POST/PUT/PATCH/DELETE bị chặn trên cả hai domain.
  Các nút admin thay đổi dữ liệu trên web public sẽ nhận 403; dùng SSH tunnel ở bước 7.
- API JSON dùng `{code, message, data, errors}`. Lỗi API do Nginx tạo (403/404/405/413/500/502/503/504) cũng trả envelope với đúng HTTP status; các trang web vẫn dùng HTML. Sau khi nâng cấp contract, cài lại site config và reload Nginx ở bước 5.
- `nginx.conf` là **site config**, không phải file cấu hình gốc `/etc/nginx/nginx.conf`.
- Chứng chỉ/private key chỉ nằm trên EC2, không commit vào Git.

## 1. DNS và Security Group

Tạo hai bản ghi A cùng trỏ tới Elastic IP của EC2:

| Tên đầy đủ | Giá trị |
| --- | --- |
| plane-delay.vndtech.vn | EC2_ELASTIC_IP |
| api.plane-delay.vndtech.vn | EC2_ELASTIC_IP |

Chỉ tạo AAAA nếu EC2 đã phục vụ IPv6; cấu hình đi kèm hiện chỉ listen IPv4.
Nếu dùng Cloudflare, để DNS only trong lúc cài và kiểm tra chứng chỉ.

Cho phép inbound TCP 80 và 443 từ Internet; SSH 22 chỉ từ IP quản trị.
Không mở public 3000, 2002, các cổng service hay PostgreSQL.

Kiểm tra DNS trên máy của bạn:

```bash
nslookup plane-delay.vndtech.vn
nslookup api.plane-delay.vndtech.vn
```

## 2. Deploy phiên bản mới trước

Commit/push các thay đổi rồi chạy pipeline deploy hiện có (main, DEPLOY_ENABLED=true).
Pipeline đưa cả thư mục `nginx` vào release, nhưng không tự sửa cấu hình host cần sudo.
Gateway phải chuyển sang localhost để nhường 80/443 cho Nginx host.

Trên EC2, sau khi pipeline thành công:

```bash
cd ~/flight-observatory/current
curl -fsS http://127.0.0.1:3000/api/ingestion/health
curl -fsS -o /dev/null http://127.0.0.1:3000/
```

Nếu deploy thủ công bằng checkout repo thay vì pipeline, từ thư mục gốc repo:

```bash
docker compose -f backend/docker-compose.yml -f backend/docker-compose.edge.yml up -d --build --wait --wait-timeout 300
```

Các bước sau chạy từ thư mục có `nginx/` của release hoặc checkout vừa cập nhật.

## 3. Cài công cụ và kiểm tra cấu hình cũ

```bash
sudo apt-get update
sudo apt-get install -y nginx certbot
sudo nginx -T
```

Sao lưu site cũ trước khi thay đổi. Gỡ kích hoạt site `flight-observatory` cũ nếu
nó nằm trong `/etc/nginx/sites-enabled/` hoặc một file khác trong `/etc/nginx/conf.d/`.
Chỉ để một site quản lý hai domain trên; không gỡ site của ứng dụng khác.
Nếu site cũ đã nằm tại `/etc/nginx/conf.d/flight-observatory.conf`, các lệnh install bên dưới sẽ thay nó.

## 4. Bật HTTP tạm để cấp chứng chỉ lần đầu

Chưa cài file HTTPS trước khi chứng chỉ tồn tại, vì `nginx -t` sẽ thất bại.

```bash
sudo mkdir -p /var/www/letsencrypt
sudo install -m 644 nginx/bootstrap.conf /etc/nginx/conf.d/flight-observatory.conf
sudo nginx -t
sudo systemctl enable --now nginx
sudo systemctl reload nginx
```

Lấy một chứng chỉ chứa cả hai domain. Certbot sẽ hỏi email và chấp thuận điều khoản:

```bash
sudo certbot certonly --webroot -w /var/www/letsencrypt --cert-name plane-delay.vndtech.vn -d plane-delay.vndtech.vn -d api.plane-delay.vndtech.vn
```

Nếu thất bại, kiểm tra DNS, port 80 và đường dẫn ACME trước khi tiếp tục.

## 5. Bật HTTPS

```bash
sudo install -m 644 nginx/nginx.conf /etc/nginx/conf.d/flight-observatory.conf
sudo nginx -t
sudo systemctl reload nginx
```

HTTP sẽ chuyển sang HTTPS. Domain API giữ nguyên prefix `/api`:

```bash
curl -I http://plane-delay.vndtech.vn
curl -I https://plane-delay.vndtech.vn
curl -fsS https://api.plane-delay.vndtech.vn/api/ingestion/health
curl -fsS https://plane-delay.vndtech.vn/api/ingestion/health
curl -i -X POST https://api.plane-delay.vndtech.vn/api/ingestion/health
```

Lệnh cuối phải trả 403 do chính sách public chỉ đọc. Mở Swagger tổng tại:
https://api.plane-delay.vndtech.vn/docs (dropdown chọn Ingestion, Analytics, Clustering, Prediction).
Các trang Swagger riêng tại `/api/{service}/docs` vẫn dùng được.

## 6. Gia hạn tự động

Giữ đường dẫn `/.well-known/acme-challenge/` và cổng 80 để Certbot gia hạn bằng webroot.
Thêm deploy hook để Nginx đọc chứng chỉ mới sau khi gia hạn thành công:

```bash
sudo mkdir -p /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nnginx -t && systemctl reload nginx\n' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh > /dev/null
sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
sudo systemctl enable --now certbot.timer
sudo certbot renew --dry-run
systemctl list-timers --all | grep certbot
```

## 7. Admin qua SSH tunnel

Trên máy cá nhân (thay USER và EC2_IP):

```bash
ssh -N -L 13000:127.0.0.1:3000 USER@EC2_IP
```

Mở http://localhost:13000 để dùng giao diện và request ghi qua tunnel.
FE mặc định gọi `/api` cùng origin nên request admin cũng đi qua tunnel.
Mở http://localhost:13000/docs để thử POST/DELETE trong Swagger tổng qua tunnel.

## Các lần cập nhật sau

Code ứng dụng: pipeline deploy như bình thường; Nginx host tiếp tục giữ 80/443.
Nếu sửa `nginx/nginx.conf`, sau khi deploy chạy lại từ release mới:

```bash
cd ~/flight-observatory/current
sudo install -m 644 nginx/nginx.conf /etc/nginx/conf.d/flight-observatory.conf
sudo nginx -t
sudo systemctl reload nginx
```

Không chạy lại bootstrap sau khi đã bật HTTPS. Không xóa volume database khi đổi cấu hình mạng.

Tài liệu: https://nginx.org/en/docs/http/configuring_https_servers.html
và https://eff-certbot.readthedocs.io/en/stable/using.html#webroot
