# Pesimistik (en kötü durum) hesap modeli

Uygulamada iki mod vardır ve üst başlıktaki düğmeyle geçilir: iyimser (nominal) ve pesimistik (varsayılan). Bu belge
pesimistik modu anlatır: bağlantı hesapları **seçilen koşulun en kötü ucuna** göre yapılır. API'de mod
`X-FSO-Mode: optimistic | pessimistic` başlığıyla seçilir (yoksa `pessimistic`, geçersizse 422). İyimser mod
`optimistic` dalının hesabını aynen verir; tek istisna `/api/send-data`: sintilasyon sönümü iki modda da bir kez sayılır.

**İlke:** Kullanıcının seçtiği koşul (hava, mesafe, güç, hız…) değiştirilmez; "Açık hava" seçilince fırtına
hesaplanmaz. Bunun yerine o koşulun sınıf içindeki en kötü değeri ve donanım toleranslarının en kötü ucu aynı anda
uygulanır. Kırılma, Snell, lens geometrisi ve sayısal yöntemler kesin fizik olduğu için aynıdır.

Sabitlerin tek kaynağı `backend/worstcase.py`; tarayıcı yedeği için aynısı `engine.js` içindeki `WORST_CASE`.

## 1. Hava (zayıflama)

| Hava | Nominal (1550 nm) | En kötü durum | Dayanak |
|---|---:|---:|---|
| Açık | 0,20 dB/km | 0,44 dB/km | Kim modeli, V = 10 km (sınıfın alt sınırı) |
| Pus | 1,77 dB/km | 4,28 dB/km | Kim, V = 2 km |
| Sis | 33,96 dB/km | 84,9 dB/km | Kim, V = 0,2 km |
| Yağmur | 6 dB/km | 14,8 dB/km | 1,076·R^0,67, R = 50 mm/sa |
| Kar | 20 dB/km | 51,4 dB/km | kuru kar, S = 5 mm/sa: (5,42e-5·λ_nm + 5,4958776)·S^1,38 |
| Fırtına | 201,8 dB/km | 414,6 dB/km | V = 0,05 km sis + R = 100 mm/sa yağmur + yukarıdaki kar |

Açık hava artık dalga boyuna bağlıdır, ama nominal 0,20 dB/km'nin altına inmez. Görüş mesafesi (`visibility_km`) açıkça verilirse o kullanılır.
Doğrudan dB/km verilirse o değer kullanılır; varsayılanı en kötü açık havadır.

## 2. Türbülans

- **Cn² × 10** (`CN2_FACTOR`): ızgarada ve sayısal `cn2` alan uç noktalarda bir kez uygulanır.
- **Sönümlenme payı %99,9:** `(10/ln10)·(0,5·s² + 3,09·s)`, `s² = ln(1+σ_I²)`. Nominalde %95 (1,645).
- **Doyum iyimserliği yok:** σ_I² formülü σ_R² = 10,31'de tepe yapıp azalır. Daha güçlü türbülansın sonucu
  iyileştirmemesi için σ_R² bu değerde (`RYTOV_PEAK`) sınırlanır. Raporlanan σ_R² sınırlanmaz.
- **BER hep derin sönümde:** `ArqChannel` sönümleme örneği `z = min(z, −3,09)`. Böylece "link payı > 0" ile
  "BER ≤ 1e-9" aynı anlama gelir ve pay iki kez sayılmaz.

## 3. Donanım ve hizalama

| Sabit | Değer | Anlam |
|---|---:|---|
| `SYSTEM_LOSS_DB` | 6 dB | 1 dB lazer yaşlanması + 2 dB kirli/yanlış ayarlı optik + 3 dB alıcı hassasiyet kaybı (eşdeğer kayıp) |
| `RESIDUAL_POINTING` | 0,5 | Kalan nişan hatası = 0,5 × diverjans yarı açısı; Gauss ışınında 2,17 dB |
| `DIVERGENCE_FACTOR` | 1,2 | Diverjans / M² toleransı |
| `CROSSTALK_DB` | 3 dB | Dubleks yakın uç sızıntısı ve filtre toleransı |

- Motor link bütçesinde kayıp hem nominal hem 1,2 katı diverjansla hesaplanır, **büyük olan** alınır: nişan hatası
  büyükken geniş ışın daha iyi olabilir.
- Toplanan güç `min((D/D_ışın)², 1 − exp(−2(D/D_ışın)²))`; ikisinden kötüsü.
- Kalan nişan hatası, hesaplanan diverjansla birlikte büyür (1,2 katı ışında 0,5 × 1,2 × diverjans).
- ABCD/Gauss modelinde (bitcheck, ARQ, dubleks, 3B) varsayılan M² = 1,2 ve sabit 2,17 dB nişan kaybı kullanılır.
- 3B yayılımda ışın gezinmesinin **%99,9 değeri** (`2,63 × rms`) kırılma sapmasıyla aynı yönde toplanır; toplanan güç
  hem en geniş hem en dar ışınla hesaplanır, kötü olan alınır.

## 4. Hareketli verici

- Titreşim ortalama değil **%99,9 değeri**: `3,717·σ` (Rayleigh, √(2·ln 1000)), diğer hatalarla aynı yönde toplanır.
- Takip gecikmesi `× 1,2` (`LATENCY_FACTOR`).
- Toplam hata = takip hatası + sabit hata + 3,717·σ; buna link bütçesinin kalan nişan hatası da eklenir.
- **Yakalama süresi** (`acquisitionS`, varsayılan 1 s): her temas penceresinin başında veri akmaz.
- Link payı ≤ 0 iken veri sayılmaz.

## Sınırlar

Bu bir "eşzamanlı en kötü değerler" hesabıdır; gerçekte hepsinin aynı anda olması çok düşük olasılıklıdır. Yine de
mutlak alt sınır değildir: görüşün kapanması, bulut, donanım arızası ve gövde çevresindeki aero-optik etki modelde
yoktur. Tolerans değerleri (Bölüm 2–4) mühendislik varsayımıdır, ölçüm değildir.
