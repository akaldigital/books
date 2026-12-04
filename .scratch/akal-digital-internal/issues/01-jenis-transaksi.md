# Cakupan Jenis Transaksi Akal Digital

Status: resolved
Type: grilling
Map: [Peta MVP Manajemen Internal Akal Digital](../map.md)

## Question

Jenis transaksi apa saja yang benar-benar terjadi di Akal Digital dan harus bisa dibukukan saat rilis pertama? Untuk tiap jenis, contoh kejadian dan dokumen apa yang dapat dipakai sebagai dasar spesifikasi?

Mulai dari alur nyata seperti penagihan dan pembayaran klien, pengeluaran perusahaan, serta perpindahan dana. Konfirmasi juga apakah ada kejadian yang lebih jarang, seperti uang muka, pembayaran sebagian, pengembalian dana, setoran modal, atau pembelian aset. Daftar ini menjadi batas cakupan yang bisa diperiksa untuk syarat mencakup seluruh jenis transaksi perusahaan.

## Answer

Akal Digital menyepakati cakupan berikut untuk rilis pertama. Perusahaan masih di tahap awal dan belum memiliki bukti transaksi konkret. Spesifikasi menggunakan skenario simulasi dengan contoh dokumen pendukung.

| Jenis transaksi | Skenario simulasi | Contoh bukti |
| --- | --- | --- |
| Tagihan dan pembayaran lunas | Akal Digital menerbitkan tagihan proyek dan klien melunasinya dalam satu pembayaran. | Invoice dan bukti pembayaran |
| Uang muka | Klien membayar uang muka sebelum proyek dimulai. | Invoice uang muka dan bukti pembayaran |
| Cicilan | Klien melunasi satu tagihan melalui beberapa pembayaran. | Invoice dan bukti tiap pembayaran |
| Pengembalian dana | Akal Digital mengembalikan sebagian dana yang sudah dibayar klien. | Referensi tagihan, bukti pembayaran awal, dan bukti pengembalian dana |
| Pendapatan di luar proyek | Akal Digital menerima pendapatan dari kegiatan di luar proyek. | Dokumen sumber pendapatan dan bukti penerimaan |
| Pengeluaran perusahaan | Langganan dibayar langsung, tagihan vendor proyek dibayar kemudian, dan honor dibayarkan. | Tagihan, kuitansi, atau bukti pembayaran |
| Pembelian aset | Akal Digital membeli peralatan untuk operasional. | Invoice pembelian dan bukti pembayaran |
| Talangan dan penggantian biaya | Anggota tim membayar kebutuhan perusahaan dengan dana pribadi, lalu Akal Digital mengganti biayanya. | Bukti pengeluaran awal dan bukti penggantian biaya |
| Transfer antar rekening perusahaan | Akal Digital memindahkan dana dari satu rekening perusahaan ke rekening perusahaan lain. | Bukti transfer atau mutasi kedua rekening |
| Setoran modal dan pinjaman pemilik | Pemilik menyetor dana sebagai modal dalam satu skenario dan memberi pinjaman kepada perusahaan dalam skenario lain. | Bukti transfer dan dokumen pendukung sesuai tujuan dana |
| Pembayaran pajak | Akal Digital membayar kewajiban pajak. | Bukti pembayaran pajak |
