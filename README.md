# PesanPanggung

Web panggung interaktif: penonton kirim pesan, request lagu berbayar (QRIS/Kasera),
dan tiap panggung punya wall, reaksi emoji, serta live alert sendiri.

## Struktur halaman

Setiap panggung punya foldernya sendiri di `public/`, jadi panggung baru tidak
mengganggu file panggung lain:

```
public/
├── index.html                  # beranda: daftar panggung
├── avatars/                    # aset bersama (foto profil penonton)
├── bg.png                      # aset bersama
├── payment-checkout.html       # halaman pembayaran bersama
├── qris-payment.html
├── kasera-return.html
├── saintdiva/
│   ├── stage.html              # /saintdiva
│   ├── send.html               # /saintdiva/send
│   ├── request.html            # /saintdiva/request
│   ├── live-alert.html         # /saintdiva/live-alert
│   └── admin.html              # /saintdiva/admin
└── djamoan/
    ├── stage.html              # /djamoan
    ├── send.html               # /djamoan/send
    ├── request.html            # /djamoan/request
    ├── live-alert.html         # /djamoan/live-alert
    └── admin.html              # /djamoan/admin
```

## Menambah panggung baru

1. Buat folder `public/<slug>/` berisi lima halaman di atas.
2. Daftarkan di `server.js`:

   ```js
   const STAGE_PAGES = {
     // ...
     namapanggung: {
       stage: "stage.html",
       send: "send.html",
       request: "request.html",
       "live-alert": "live-alert.html",
       admin: "admin.html"
     }
   };
   ```

3. Tambahkan slug ke `STAGE_SLUGS` di `server.js` agar socket memakai room
   `stage:<slug>` (riwayat wall, reaksi, dan alert terpisah per panggung).
4. Tambahkan kartu panggungnya di `public/index.html`.

## Menjalankan

```bash
npm install
npm test        # 23 tes
npm start
```

Aplikasi berjalan di `http://localhost:3200` (di produksi lewat nginx + pm2).
