# Roadmap — dari YouTube dulu, lalu medsos lain

## v1 — YouTube (sudah ada di paket ini)
- OAuth Google, upload video, judul/deskripsi/tag, publish langsung / jadwalkan (publishAt), status + link terbit di antrean.
- Butuh: Google Cloud project + YouTube Data API v3 (gratis, lihat PANDUAN_GOOGLE_CLOUD.txt).

## v2 — Facebook Page + Instagram
- Butuh: Meta for Developers app, Facebook Page, Instagram Business/Creator yang terhubung ke Page itu.
- Facebook: Graph API, post video ke Page.
- Instagram: Instagram Graph API, Reels — video harus di-host di URL publik dulu, lalu IG yang mengambilnya. Akun harus Business/Creator, bukan Personal.
- Butuh persetujuan Meta (app review) untuk publish publik.

## v3 — TikTok
- Butuh: TikTok for Developers app, Content Posting API.
- Video di-upload langsung via API, atau via URL. Akun TikTok harus disetujui untuk posting API.
- Butuh app review TikTok.

## Kenapa tidak sekaligus?
Setiap platform punya developer portal, OAuth, dan persetujuan sendiri. Kalau dipaksa sekaligus tanpa itu, hasilnya cuma tombol palsu yang tidak benar-benar publish — seperti yang sudah terjadi di studio sebelumnya. Jadi satu platform yang benar-benar jalan lebih baik daripada empat tombol yang tidak jalan.

## Yang tetap dari Muse/Ejaa
- Judul anti-spam, deskripsi, hashtag: tetap dibuat Muse/Ejaa dari analisis tren, lalu ditempel ke web ini.
- Potong klip 9:16: tetap dari skill auto-clipper / paket lokal, lalu file klipnya di-upload ke web ini untuk dipublish.
