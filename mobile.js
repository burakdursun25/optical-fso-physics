/**
 * Hareketli verici paneli
 * -----------------------
 * POST /api/mobile-link : bir rota boyunca giden verici, başlangıç noktasındaki sabit alıcıya OOK veri yollar.
 * Sonuçta: karar, özet kartları, takip modu karşılaştırması, üstten rota görünümü, zaman grafikleri,
 * zaman kaydırıcısı ve oynatma.
 */
(function () {
    'use strict';

    const bus = (window.FSOBus = window.FSOBus || new EventTarget());
    const app = () => window.FSOApp || { log() {} };
    const log = (t, m) => app().log(t, m);
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const $ = (id) => document.getElementById(id);

    const MODES = { none: 'Takip yok', reactive: 'Gecikmeli takip', predictive: 'Öngörülü takip' };
    const MARGIN_FLOOR = -40;
    const PLAY_MS = 6000;
    // grafik ortak zaman ekseni
    const CW = 600, CH = 140, PL = 48, PR = 10, PT = 8, PB = 18;

    let seq = 0;
    let view = null; // { samples, duration, t, xy }
    let ran = false;
    let raf = null;

    // ───────────────────────── biçimlendirme ─────────────────────────
    const has = (v) => v !== null && v !== undefined && isFinite(v);
    const fix = (v, d) => has(v) ? v.toFixed(d) : '—';
    function scaled(v, units) {
        if (!has(v)) return '—';
        let i = 0;
        while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
        return v.toFixed(2) + ' ' + units[i];
    }
    const fmtBytes = (b) => scaled(b, ['B', 'kB', 'MB', 'GB', 'TB']);
    const fmtBps = (b) => scaled(b, ['b/s', 'kb/s', 'Mb/s', 'Gb/s', 'Tb/s']);
    const fmtAngle = (r) => !has(r) ? '—' : r < 1e-3 ? (r * 1e6).toFixed(1) + ' µrad' : (r * 1e3).toFixed(2) + ' mrad';
    const fmtDb = (v) => !has(v) ? '—' : v < -100 ? '< -100 dB' : v.toFixed(1) + ' dB';
    const fmtSec = (s) => !has(s) ? '—' : s < 0.1 ? (s * 1000).toFixed(1) + ' ms' : s.toFixed(2) + ' s';

    // ───────────────────────── arayüz ─────────────────────────
    const field = (id, label, value, attrs) => `<div class="v2-field"><label for="${id}" id="${id}-lab">${label}</label><input class="v2-input" id="${id}" type="number" step="any" value="${value}" ${attrs || ''}></div>`;
    const select = (id, label, options, selected) => `<div class="v2-field"><label for="${id}">${label}</label><select id="${id}">${options.map(([v, t, opt]) => `<option value="${v}"${v === selected ? ' selected' : ''}${opt ? ` data-opt="${opt}"` : ''}>${t}</option>`).join('')}</select></div>`;

    function buildUI(pane) {
        pane.innerHTML = `
        <div class="v2-grid cols-2">
            <div class="v2-card"><h4>✈️ Hareket</h4><div class="v2-grid cols-2">
                ${field('mb-speed', 'Hız (km/saat)', 500, 'min="1" max="30000"')}
                ${select('mb-route', 'Rota', [['flyby', 'Yandan geçiş'], ['approach', 'Yaklaşma'], ['orbit', 'Dairesel']], 'flyby')}
                ${field('mb-half', 'Yarım rota uzunluğu (m)', 2000, 'min="1" max="100000"')}
                ${field('mb-offset', 'Yanal uzaklık (m)', 1000, 'min="0" max="50000"')}
                ${field('mb-alt', 'Yükseklik (m)', 300, 'min="0" max="20000"')}
            </div></div>
            <div class="v2-card"><h4>🎯 Takip</h4><div class="v2-grid cols-2">
                ${select('mb-mode', 'Takip modu', Object.entries(MODES), 'reactive')}
                ${field('mb-latency', 'Gecikme (ms)', 5, 'min="0" max="1000"')}
                ${field('mb-rateerr', 'Hız tahmin hatası (%)', 1, 'min="0" max="100"')}
                ${field('mb-jitter', '<span>Titreşim<span class="pes-only"> σ</span> (µrad)</span>', 50, 'min="0" max="10000"')}
                ${field('mb-bias', 'Sabit nişan hatası (µrad)', 0, 'min="0" max="10000"')}
                ${field('mb-acq', 'Yakalama süresi (s)', 1, 'min="0" max="3600"')}
            </div><div class="v2-muted">Gecikme takipli iki modu, hız tahmin hatası yalnızca öngörülü takibi etkiler; karşılaştırma tablosu üç modu da bu değerlerle hesaplar.<span class="pes-only"> En kötü durum: gecikme ×1,2 ile hesaplanır, titreşimin %99,9 değeri hataya eklenir.</span></div></div>
        </div>
        <div class="v2-card" style="margin-top:12px"><h4>📡 Bağlantı</h4>
            <div class="v2-grid cols-4">
                ${field('mb-power', 'Güç (mW)', 10, 'min="0" max="100000"')}
                ${field('mb-wl', 'Dalga boyu (nm)', 1550, 'min="200" max="10000"')}
                ${field('mb-div', 'Yarım diverjans (mrad)', 1, 'min="0" max="100"')}
                ${field('mb-rxd', 'Alıcı çapı (cm)', 10, 'min="0" max="1000"')}
                ${field('mb-sens', 'Hassasiyet (dBm)', -30, 'min="-100" max="30"')}
                ${select('mb-weather', 'Hava', [['clear', 'Açık (görüş 10 km)', 'Açık'], ['haze', 'Puslu (görüş 2 km)', 'Pus'], ['fog', 'Sisli (görüş 0,2 km)', 'Sis'], ['rain', 'Yağmur (50 mm/sa)', 'Yağmur'], ['snow', 'Kar (5 mm/sa)', 'Kar'], ['storm', 'Fırtına (görüş 0,05 km)', 'Fırtına']], 'clear')}
                ${select('mb-cn2', '<span>Cn²<span class="pes-only"> (hesapta ×10)</span></span>', [['1e-16', '1e-16 (zayıf)'], ['1e-15', '1e-15'], ['1e-14', '1e-14 (orta)'], ['1e-13', '1e-13 (güçlü)']], '1e-15')}
                ${select('mb-rate', 'Bit hızı', [['1e6', '1 Mb/s'], ['1e8', '100 Mb/s'], ['1e9', '1 Gb/s'], ['1e10', '10 Gb/s']], '1e9')}
                ${field('mb-seg', 'Segment (bayt)', 1024, 'min="1" max="65535"')}
                ${field('mb-payload', 'Mesaj boyutu (MB)', 100, 'min="0"')}
            </div>
            <div class="v2-btn-row"><button class="btn btn-primary" id="mb-run">✈️ Geçişi Hesapla</button></div>
            <div id="mb-error" class="v2-error" role="alert" style="display:none"></div>
        </div>
        <div id="mb-out" style="margin-top:12px"></div>
        <div class="v2-tooltip"><b>Modellenmeyenler:</b> gövde çevresindeki aero-optik etkiler,<span class="opt-only"> ilk yakalama ve yeniden yakalama süresi,</span> bulutlar,
            Cn² ve zayıflamanın irtifayla değişimi, görüş hattının engellenmesi, Dünya'nın eğriliği.
            <span class="opt-only">Titreşim yalnızca ortalama güç kaybı olarak hesaba katılır, ek BER dalgalanması olarak değil.</span>
            <span class="pes-only">İlk yakalama, her temas penceresi başında sabit bir süre olarak modellenir. Titreşim ortalama kayıp değil,
            %99,9 değeri nişan hatasına eklenerek hesaba katılır; ek BER dalgalanması olarak değil. Takip gecikmesi ×1,2 ile değerlendirilir.</span></div>`;
    }

    function syncInputs() {
        const orbit = $('mb-route').value === 'orbit';
        $('mb-offset-lab').textContent = orbit ? 'Yörünge yarıçapı (m)' : 'Yanal uzaklık (m)';
        $('mb-half').disabled = orbit;
        const optimistic = window.FSOEngine.getMode() === 'optimistic';
        $('mb-acq').disabled = optimistic;
        $('mb-acq').title = optimistic ? 'Optimistik modda yakalama süresi hesaba katılmaz.' : '';
    }

    function requestBody() {
        const body = { route: $('mb-route').value, trackingMode: $('mb-mode').value, weather: $('mb-weather').value,
            cn2: parseFloat($('mb-cn2').value), bitrateBps: parseFloat($('mb-rate').value) };
        const nums = [['speed', 'speedKmh'], ['half', 'trackHalfM'], ['offset', 'offsetM'], ['alt', 'altitudeM'],
            ['latency', 'latencyMs'], ['rateerr', 'rateErrorPct'], ['jitter', 'jitterUrad'], ['bias', 'biasUrad'], ['acq', 'acquisitionS'],
            ['power', 'laserPowerMw'], ['wl', 'wavelengthNm'], ['div', 'beamDivRad', 1e-3], ['rxd', 'receiverDiamM', 1e-2],
            ['sens', 'receiverSensitivityDbm'], ['seg', 'segmentBytes'], ['payload', 'payloadMB']];
        for (const [id, key, factor] of nums) {
            const el = $('mb-' + id);
            if (el.disabled) continue;
            const v = parseFloat(el.value);
            if (!isFinite(v)) throw new Error($('mb-' + id + '-lab').textContent + ': geçerli bir sayı girin.');
            body[key] = v * (factor || 1);
        }
        if (body.segmentBytes !== undefined) body.segmentBytes = Math.round(body.segmentBytes);
        return body;
    }

    // ───────────────────────── sonuçlar ─────────────────────────
    function verdict(s) {
        const ok = s.payload_completed;
        const pct = s.payload_bytes > 0 ? Math.min(100, 100 * s.delivered_bytes / s.payload_bytes) : 0;
        const text = ok
            ? `${fmtBytes(s.payload_bytes)} boyutundaki mesajın tamamı, geçişin başından itibaren ${fmtSec(s.payload_completion_time_s)} içinde iletildi.`
            : `Mesaj tamamlanamadı: ${fmtBytes(s.payload_bytes)} mesajın ${fmtBytes(Math.min(s.delivered_bytes, s.payload_bytes))} kadarı (%${pct.toFixed(pct < 1 ? 3 : 1)}) iletilebildi.`;
        return `<div class="v2-card" role="status"><span class="v2-badge ${ok ? 'ok' : 'bad'}">${ok ? '✓ MESAJ İLETİLDİ' : '✗ MESAJ EKSİK'}</span>
            <span class="mb-verdict">${esc(text)}</span></div>`;
    }

    function statCards(s) {
        const stat = (label, value, note) => `<div class="v2-card mb-stat"><div class="result-label">${label}</div><div class="result-value">${esc(value)}</div>${note ? `<div class="v2-muted">${esc(note)}</div>` : ''}</div>`;
        const lat = s.max_tolerable_latency_s;
        return `<div class="v2-grid cols-4" style="margin-top:12px">
            ${stat('Temas süresi', fmtSec(s.contact_time_s), `geçiş süresinin %${fix(100 * s.contact_fraction, 1)} kadarı (toplam ${fmtSec(s.duration_s)})${window.FSOEngine.getMode() === 'pessimistic' ? `; yakalama sonrası veri akan süre: ${fmtSec(s.usable_time_s)}` : ''}`)}
            ${stat('Aktarılan veri', fmtBytes(s.delivered_bytes), 'tüm geçiş boyunca aktarılabilecek miktar')}
            ${stat('Ortalama hız', fmtBps(s.mean_goodput_bps), 'goodput, tüm geçiş')}
            ${stat('En düşük / en yüksek link payı', fmtDb(s.min_link_margin_dB) + ' / ' + fmtDb(s.max_link_margin_dB), 'pay > 0 dB: bağlantı var')}
            ${stat('En büyük açısal hız', has(s.max_los_rate_rad_s) ? (s.max_los_rate_rad_s * 180 / Math.PI).toFixed(2) + ' °/s' : '—')}
            ${stat('En büyük takip hatası', fmtAngle(s.max_tracking_error_rad))}
            ${stat('En büyük Doppler', has(s.max_doppler_hz) ? (s.max_doppler_hz / 1e6).toFixed(1) + ' MHz' : '—')}
            ${stat('İzin verilen en büyük takip gecikmesi', has(lat) ? (lat * 1000).toFixed(2) + ' ms' : '—',
                has(lat) ? 'gecikmeli takip için' : 'bazı anlarda kusursuz takipte bile pay yok ya da açı hiç değişmiyor')}
        </div>`;
    }

    function comparisonTable(rows, selected) {
        const body = rows.map((r) => `<tr><td>${esc(MODES[r.mode] || r.mode)}${r.mode === selected ? ' <b>(seçili)</b>' : ''}</td>
            <td>${esc(fmtSec(r.contact_time_s))}</td><td>${esc(fmtBytes(r.delivered_bytes))}</td>
            <td><span class="v2-badge ${r.payload_completed ? 'ok' : 'bad'}">${r.payload_completed ? '✓ tamam' : '✗ eksik'}</span></td></tr>`).join('');
        return `<div class="v2-card" style="margin-top:12px"><h4>⚖️ Takip modu karşılaştırması</h4><div class="v2-table-wrap">
            <table class="verify-table"><thead><tr><th>Mod</th><th>Temas süresi</th><th>Aktarılan veri</th><th>Mesaj</th></tr></thead><tbody>${body}</tbody></table></div></div>`;
    }

    // Üstten görünüm: x-y eşit ölçekli, alıcı (0,0). Bağlantı değişimi noktaları doğrusal ara değerlenir.
    function routeSvg(samples, duration) {
        const W = 600, H = 340, pad = 34;
        let x0 = 0, x1 = 0, y0 = 0, y1 = 0;
        samples.forEach((p) => { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); });
        const k = Math.min((W - 2 * pad) / Math.max(x1 - x0, 1), (H - 2 * pad) / Math.max(y1 - y0, 1));
        const ox = W / 2 - k * (x0 + x1) / 2, oy = H / 2 + k * (y0 + y1) / 2;
        const xy = (p) => [ox + k * p.x, oy - k * p.y];
        const pt = (c) => c[0].toFixed(1) + ',' + c[1].toFixed(1);

        const d = { up: '', down: '' };
        let last = ''; // kesintisiz alt yol: her parçada yeniden başlayan kesikli çizgi düz görünür
        for (let i = 1; i < samples.length; i++) {
            const a = samples[i - 1], b = samples[i], A = xy(a), B = xy(b);
            const add = (up, P, Q) => {
                const key = up ? 'up' : 'down';
                d[key] += (last === key ? '' : 'M' + pt(P)) + 'L' + pt(Q);
                last = key;
            };
            if (a.link_up === b.link_up) add(a.link_up, A, B);
            else {
                const f = Math.max(0, Math.min(1, a.link_margin_dB / (a.link_margin_dB - b.link_margin_dB || 1)));
                const M = [A[0] + f * (B[0] - A[0]), A[1] + f * (B[1] - A[1])];
                add(a.link_up, A, M); add(b.link_up, M, B);
            }
        }
        const start = xy(samples[0]);
        const i = Math.max(1, nearest(samples, duration * 0.2));
        const a = xy(samples[i - 1]), b = xy(samples[i]);
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
        const R = xy({ x: 0, y: 0 });
        const svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Rotanın üstten görünümü; yeşil düz çizgi bağlantı var, kırmızı kesik çizgi bağlantı yok">
            <path d="${d.up}" fill="none" stroke="#10b981" stroke-width="3" stroke-linecap="round"/>
            <path d="${d.down}" fill="none" stroke="#f43f5e" stroke-width="3" stroke-dasharray="4 3"/>
            <path d="M-6,-6L8,0L-6,6Z" fill="#cbd5e1" transform="translate(${pt(b)}) rotate(${ang.toFixed(1)})"><title>Hareket yönü</title></path>
            <rect x="${start[0] - 4}" y="${start[1] - 4}" width="8" height="8" fill="#cbd5e1"/>
            <text x="${start[0]}" y="${start[1] - 9}" fill="#cbd5e1" font-size="10" text-anchor="middle">Başlangıç</text>
            <path d="M0,-7L7,6L-7,6Z" fill="#06b6d4" transform="translate(${pt(R)})"/>
            <text x="${R[0]}" y="${R[1] + 19}" fill="#06b6d4" font-size="10" text-anchor="middle">Alıcı (0, 0)</text>
            <g id="mb-marker"><circle r="7" fill="none" stroke="#fbbf24" stroke-width="2.5"/><circle r="2" fill="#fbbf24"/></g>
            <text x="8" y="${H - 6}" fill="#64748b" font-size="9">Kutu genişliği ≈ ${Math.round(W / k)} m · x →, y ↑</text></svg>`;
        return { svg, xy };
    }

    function chartSvg(samples, duration, value, opts) {
        const lo = opts.lo, hi = opts.hi > lo ? opts.hi : lo + 1;
        const X = (t) => PL + (CW - PL - PR) * t / (duration || 1);
        const Y = (v) => PT + (CH - PT - PB) * (1 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo));
        const path = samples.map((p, i) => (i ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(value(p)).toFixed(1)).join('');
        let svg = `<svg viewBox="0 0 ${CW} ${CH}" role="img" aria-label="${esc(opts.title)}">`;
        for (let g = 0; g <= 4; g++) {
            const v = lo + (hi - lo) * g / 4, y = Y(v);
            svg += `<line x1="${PL}" x2="${CW - PR}" y1="${y}" y2="${y}" stroke="rgba(255,255,255,0.06)"/>`;
            svg += `<text x="${PL - 4}" y="${y + 3}" fill="#64748b" font-size="8" text-anchor="end">${v.toFixed(hi - lo < 4 ? 2 : hi - lo < 40 ? 1 : 0)}</text>`;
            svg += `<text x="${X(duration * g / 4)}" y="${CH - 5}" fill="#64748b" font-size="8" text-anchor="${g === 4 ? 'end' : 'middle'}">${(duration * g / 4).toFixed(1)} s</text>`;
        }
        if (opts.zero) svg += `<line x1="${PL}" x2="${CW - PR}" y1="${Y(0)}" y2="${Y(0)}" stroke="#f59e0b" stroke-dasharray="5 3"/>`;
        svg += `<path d="${path}" fill="none" stroke="${opts.color}" stroke-width="1.6"/>`;
        svg += `<line class="mb-cursor" x1="${PL}" x2="${PL}" y1="${PT}" y2="${CH - PB}" stroke="#fbbf24" stroke-width="1"/></svg>`;
        return `<div class="v2-muted">${esc(opts.title)}</div><div class="v2-chart">${svg}</div>`;
    }

    function charts(samples, duration) {
        let mMax = 10, eMax = 0, bMax = 0;
        samples.forEach((p) => { mMax = Math.max(mMax, p.link_margin_dB); eMax = Math.max(eMax, p.tracking_error_rad * 1e3); bMax = Math.max(bMax, p.delivered_bytes); });
        const units = ['B', 'kB', 'MB', 'GB', 'TB'];
        let div = 1, u = 0;
        while (bMax / div >= 1000 && u < units.length - 1) { div *= 1000; u++; }
        return chartSvg(samples, duration, (p) => p.link_margin_dB, { title: `Link payı (dB); kesikli turuncu çizgi 0 dB bağlantı sınırı, ${MARGIN_FLOOR} dB altındaki değerler alt sınırda gösterilir`, lo: MARGIN_FLOOR, hi: Math.ceil(mMax / 10) * 10, zero: true, color: '#3b82f6' })
            + chartSvg(samples, duration, (p) => p.tracking_error_rad * 1e3, { title: 'Takip hatası (mrad)', lo: 0, hi: eMax * 1.05, color: '#a78bfa' })
            + chartSvg(samples, duration, (p) => p.delivered_bytes / div, { title: `Aktarılan veri, birikimli (${units[u]})`, lo: 0, hi: bMax / div * 1.05, color: '#06b6d4' });
    }

    // örnekler zamanda eşit aralıklı değil: ikili arama ile en yakın örnek
    function nearest(samples, t) {
        let lo = 0, hi = samples.length - 1;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (samples[m].t <= t) lo = m; else hi = m; }
        return t - samples[lo].t <= samples[hi].t - t ? lo : hi;
    }

    function setTime(t) {
        if (!view) return;
        view.t = Math.max(0, Math.min(view.duration, t));
        const p = view.samples[nearest(view.samples, view.t)];
        $('mb-time').value = view.t;
        const c = view.xy(p);
        $('mb-marker').setAttribute('transform', `translate(${c[0].toFixed(1)},${c[1].toFixed(1)})`);
        const x = PL + (CW - PL - PR) * view.t / (view.duration || 1);
        $('mb-out').querySelectorAll('.mb-cursor').forEach((l) => { l.setAttribute('x1', x); l.setAttribute('x2', x); });
        $('mb-read').innerHTML = `<span>t <b>${p.t.toFixed(3)} s</b></span><span>Mesafe <b>${p.range_m.toFixed(0)} m</b></span>
            <span>Takip hatası <b>${esc(fmtAngle(p.tracking_error_rad))}</b></span><span>Link payı <b>${esc(fmtDb(p.link_margin_dB))}</b></span>
            <span>Goodput <b>${esc(fmtBps(p.goodput_bps))}</b></span><span>Bağlantı <b>${p.link_up ? '✓ var' : '✗ yok'}</b></span>`;
    }

    function stopPlay() {
        if (raf !== null) cancelAnimationFrame(raf);
        raf = null;
        const b = $('mb-play');
        if (b) b.textContent = '▶ Oynat';
    }

    function togglePlay() {
        if (raf !== null) { stopPlay(); return; }
        if (!view) return;
        const from = view.t >= view.duration ? 0 : view.t;
        let t0 = null;
        const step = (now) => {
            if (t0 === null) t0 = now;
            const t = from + view.duration * (now - t0) / PLAY_MS;
            setTime(t);
            if (t >= view.duration) stopPlay(); else raf = requestAnimationFrame(step);
        };
        $('mb-play').textContent = '⏸ Durdur';
        raf = requestAnimationFrame(step);
    }

    function render(res, mode) {
        const s = res.summary, samples = res.samples;
        const duration = s.duration_s;
        const route = routeSvg(samples, duration);
        $('mb-out').innerHTML = `${verdict(s)}${statCards(s)}${comparisonTable(res.comparison, mode)}
        <div class="v2-card" style="margin-top:12px"><h4>🗺️ Rota (üstten görünüm)</h4>
            <div class="v2-muted"><span style="color:#10b981">━ yeşil düz: bağlantı var</span> · <span style="color:#f43f5e">┅ kırmızı kesik: bağlantı yok</span> · sarı halka: verici</div>
            <div class="v2-chart">${route.svg}</div>
            <div class="v2-row"><button class="btn btn-outline" id="mb-play">▶ Oynat</button>
                <label for="mb-time">Zaman</label><input id="mb-time" class="mb-time" type="range" min="0" max="${Number(duration)}" step="any" value="0"></div>
            <div class="v2-readouts" id="mb-read"></div></div>
        <div class="v2-card" style="margin-top:12px"><h4>📈 Zaman grafikleri</h4>${charts(samples, duration)}</div>`;
        view = { samples, duration, t: 0, xy: route.xy };
        $('mb-play').addEventListener('click', togglePlay);
        $('mb-time').addEventListener('input', (e) => { stopPlay(); setTime(parseFloat(e.target.value)); });
        setTime(0);
    }

    async function run() {
        ran = true;
        const mine = ++seq;
        const err = $('mb-error'), btn = $('mb-run');
        const fail = (msg) => {
            // eski sonuç yeni girdilere aitmiş gibi görünmesin
            view = null; $('mb-out').innerHTML = '';
            err.style.display = 'block'; err.textContent = msg;
            log('error', 'Hareketli verici hatası: ' + msg);
        };
        stopPlay();
        err.style.display = 'none';
        let body;
        try { body = requestBody(); } catch (e) { btn.textContent = '✈️ Geçişi Hesapla'; fail(e.message); return; }
        btn.textContent = '⏳ Hesaplanıyor…';
        const r = await window.FSOApi('/api/mobile-link', body);
        if (mine !== seq || r.stale) return;
        btn.textContent = '✈️ Geçişi Hesapla';
        stopPlay();
        if (!r.ok) { fail(r.error); return; }
        if (!r.data || !r.data.summary || !(r.data.samples || []).length) { fail('Sunucudan beklenmeyen yanıt.'); return; }
        render(r.data, body.trackingMode);
        const s = r.data.summary;
        log('success', `✈️ Hareketli verici: temas ${fmtSec(s.contact_time_s)}, aktarılan ${fmtBytes(s.delivered_bytes)}, mesaj ${s.payload_completed ? 'tam' : 'eksik'}.`);
    }

    function init() {
        const pane = $('v2-pane-mobile');
        if (!pane) return;
        buildUI(pane);
        syncInputs();
        $('mb-route').addEventListener('change', syncInputs);
        $('mb-run').addEventListener('click', run);
        bus.addEventListener('mode-changed', () => {
            syncInputs();
            if (!ran) return;
            view = null; $('mb-out').innerHTML = '';
            run(); // girdiler aynı kalır, yeni modda yeniden hesaplanır
        });
        bus.addEventListener('v2-tab', (e) => { if (e.detail !== 'mobile') stopPlay(); });
        document.addEventListener('visibilitychange', () => { if (document.hidden) stopPlay(); });
    }

    document.addEventListener('DOMContentLoaded', init);
})();
