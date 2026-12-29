/**
 * ============================================================
 *  FSO Physics Engine v2.0 – Application Controller
 *  ─────────────────────────────────────────────────
 *  6 km Range + COMSOL Multiphysics Integration
 * ============================================================
 */

document.addEventListener('DOMContentLoaded', () => {
    const { Vec3, AtmosphereGrid, vectorialSnellLaw, verifySnellLaw,
            RayTracer, DataTransmissionSimulator,
            AtmosphericLoss, ATM_CONSTANTS, WORST_CASE,
            setMode, getMode, getModeEpoch,
            LensSystem, EnvironmentPresets, ComprehensiveTransmissionTest } = window.FSOEngine;

    const bus = (window.FSOBus = window.FSOBus || new EventTarget());
    const MODE_KEY = 'fso-mode';
    const MODE_NAMES = { optimistic: 'Optimistik', pessimistic: 'Pesimistik' };
    // setMode geçersiz değeri yok sayar; varsayılan pesimistik kalır
    try { setMode(localStorage.getItem(MODE_KEY)); } catch (e) { /* depolama kapalı */ }
    const isPessimistic = () => getMode() === 'pessimistic';
    const modeHeaders = (extra) => Object.assign({ 'X-FSO-Mode': getMode() }, extra);
    const JSON_TYPE = { 'Content-Type': 'application/json' };

    // ── DOM Elements ──────────────────────────────────────────
    const topCanvas    = document.getElementById('canvas-top');
    const sideCanvas   = document.getElementById('canvas-side');
    const consoleBody  = document.getElementById('console-body');

    // Controls
    const gridXSlider       = document.getElementById('grid-x');
    const gridZSlider       = document.getElementById('grid-z');
    const cellSizeSlider    = document.getElementById('cell-size');
    const thermalSelect     = document.getElementById('thermal-profile');
    const baseTempSlider    = document.getElementById('base-temp');
    const deltaTSlider      = document.getElementById('delta-t');
    const humiditySlider    = document.getElementById('humidity');
    const weatherSelect     = document.getElementById('weather-condition');
    const cn2Select         = document.getElementById('cn2-level');
    const windSpeedSlider   = document.getElementById('wind-speed');
    const wavelengthSlider  = document.getElementById('wavelength');
    const laserPowerSlider  = document.getElementById('laser-power');
    const receiverDiamSlider= document.getElementById('receiver-diameter');
    const beamDivSlider     = document.getElementById('beam-div');
    const pointingErrorSlider = document.getElementById('pointing-error');
    const dataPatternSelect = document.getElementById('data-pattern');
    const dataBitsSlider    = document.getElementById('data-bits');

    // Value displays
    const gridXVal       = document.getElementById('grid-x-val');
    const gridZVal       = document.getElementById('grid-z-val');
    const cellSizeVal    = document.getElementById('cell-size-val');
    const baseTempVal    = document.getElementById('base-temp-val');
    const deltaTVal      = document.getElementById('delta-t-val');
    const humidityVal    = document.getElementById('humidity-val');
    const windSpeedVal   = document.getElementById('wind-speed-val');
    const wavelengthVal  = document.getElementById('wavelength-val');
    const laserPowerVal  = document.getElementById('laser-power-val');
    const receiverDiamVal= document.getElementById('receiver-diameter-val');
    const beamDivVal     = document.getElementById('beam-div-val');
    const pointingErrorVal = document.getElementById('pointing-error-val');
    const dataBitsVal    = document.getElementById('data-bits-val');
    const totalDistVal   = document.getElementById('total-distance-val');

    // Result cards – link budget
    const resultLinkMargin = document.getElementById('result-link-margin');
    const linkMarginDetail = document.getElementById('link-margin-detail');
    const resultRxPower    = document.getElementById('result-rx-power');
    const rxPowerDetail    = document.getElementById('rx-power-detail');
    const resultAtmLoss    = document.getElementById('result-atm-loss');
    const atmLossDetail    = document.getElementById('atm-loss-detail');
    const resultScint      = document.getElementById('result-scint');
    const scintDetail      = document.getElementById('scint-detail');

    // Result cards – ray trace
    const resultBER       = document.getElementById('result-ber');
    const resultDeviation = document.getElementById('result-deviation');
    const resultRefract   = document.getElementById('result-refract');
    const resultTIR       = document.getElementById('result-tir');
    const resultDistance  = document.getElementById('result-distance');
    const resultSnell     = document.getElementById('result-snell');
    const berDetail       = document.getElementById('ber-detail');
    const devDetail       = document.getElementById('dev-detail');
    const refractDetail   = document.getElementById('refract-detail');
    const tirDetail       = document.getElementById('tir-detail');

    // Bit display
    const sentBitsEl = document.getElementById('sent-bits');
    const recvBitsEl = document.getElementById('recv-bits');

    // Buttons
    const btnRunSim   = document.getElementById('btn-run-sim');
    const btnRunTest  = document.getElementById('btn-run-test');
    const btnSendData = document.getElementById('btn-send-data');

    // COMSOL buttons
    const btnComsolJava    = document.getElementById('btn-comsol-java');
    const btnComsolMatlab  = document.getElementById('btn-comsol-matlab');
    const btnComsolCsv     = document.getElementById('btn-comsol-csv');
    const btnComsolRaypath = document.getElementById('btn-comsol-raypath');
    const btnComsolParams  = document.getElementById('btn-comsol-params');

    // Tables
    const verifyTableBody = document.getElementById('verify-table-body');
    const linkBudgetBody  = document.getElementById('link-budget-body');

    // Progress
    const progressFill = document.getElementById('progress-fill');

    // ── State ─────────────────────────────────────────────────
    let atmosphere, rayTracer, renderer, transmitter, comsolBridge;
    let currentTrace = null;
    let currentSourcePos = null;
    let currentTargetPos = null;
    let animFrameId = null;
    let usePythonBackend = false;
    const BACKEND_URL = window.location.protocol === 'file:'
        ? 'http://localhost:8000'
        : window.location.origin;

    comsolBridge = new COMSOLBridge();

    // /api/health bir kez okunur; yanıt alınamazsa sonraki çağrı yeniden dener
    let healthPromise = null;
    function health() {
        if (!healthPromise) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 5000);
            healthPromise = fetch(`${BACKEND_URL}/api/health`, { signal: controller.signal })
                .then((res) => res.json())
                .catch(() => { healthPromise = null; return null; })
                .finally(() => clearTimeout(timeoutId));
        }
        return healthPromise;
    }

    // Eski sunucu (modes yok) her zaman pesimistik hesaplar: optimistik modda kullanılmaz.
    let backendHasModes = false;
    const usePython = () => usePythonBackend && (isPessimistic() || backendHasModes);

    function renderBackendStatus() {
        const statusEl = document.getElementById('backend-status');
        if (usePython()) {
            statusEl.style.background = 'rgba(16, 185, 129, 0.08)';
            statusEl.style.borderColor = 'rgba(16, 185, 129, 0.2)';
            statusEl.style.color = 'var(--accent-emerald)';
            statusEl.innerHTML = '<span class="dot" style="background: var(--accent-emerald)"></span>Backend: Python (FastAPI)';
        } else {
            statusEl.style.background = 'rgba(244, 63, 94, 0.08)';
            statusEl.style.borderColor = 'rgba(244, 63, 94, 0.2)';
            statusEl.style.color = 'var(--accent-rose)';
            statusEl.innerHTML = '<span class="dot" style="background: var(--accent-rose); animation: none;"></span>Backend: JS Fallback';
        }
    }

    function warnOldBackend() {
        if (usePythonBackend && !usePython()) {
            log('warn', 'Python sunucusu eski (mod desteği yok). Optimistik modda tarayıcı motoru (JS Fallback) kullanılıyor; sunucuyu yeniden başlatın.');
        }
    }

    async function checkBackendStatus() {
        const data = await Promise.race([health(), new Promise((resolve) => setTimeout(() => resolve(null), 1000))]);
        usePythonBackend = !!(data && data.status === 'ok' && data.backend === 'python');
        backendHasModes = !!(data && Array.isArray(data.modes) && data.modes.includes('optimistic'));
        renderBackendStatus();
        if (!usePythonBackend) log('warn', 'Python backend aktif değil. Simülasyon tarayıcı üzerinde (JS Fallback) çalışıyor.');
        else if (usePython()) log('info', 'Python backend tespit edildi. Fizik hesaplamaları Python üzerinde yürütülecek.');
        else warnOldBackend();
    }

    // ── Logger ────────────────────────────────────────────────
    const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const logLines = [];
    function log(type, msg, trustedHtml = true) {
        const safeType = /^(info|warn|error|success|test)$/.test(type) ? type : 'info';
        const now = new Date();
        const time = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`;
        logLines.push({ time, type: safeType, msg });
        if (logLines.length > 300) logLines.shift();

        const line = document.createElement('div');
        line.className = 'log-line';
        line.innerHTML = `
            <span class="log-time">${time}</span>
            <span class="log-type ${safeType}">[${safeType.toUpperCase()}]</span>
            <span class="log-msg">${trustedHtml ? msg : escHtml(msg)}</span>
        `;
        consoleBody.appendChild(line);
        consoleBody.scrollTop = consoleBody.scrollHeight;
    }

    // ── Slider bindings ───────────────────────────────────────
    function bindSlider(slider, valEl, suffix = '', transform = null) {
        slider.addEventListener('input', () => {
            valEl.textContent = (transform ? transform(slider.value) : slider.value) + suffix;
            updateTotalDistance();
        });
    }

    bindSlider(gridXSlider, gridXVal);
    bindSlider(gridZSlider, gridZVal);
    bindSlider(cellSizeSlider, cellSizeVal, 'm');
    bindSlider(baseTempSlider, baseTempVal, '°C');
    bindSlider(deltaTSlider, deltaTVal, '°C');
    bindSlider(humiditySlider, humidityVal, '%');
    bindSlider(windSpeedSlider, windSpeedVal, ' m/s');
    bindSlider(wavelengthSlider, wavelengthVal, ' nm');
    bindSlider(laserPowerSlider, laserPowerVal, ' mW');
    bindSlider(receiverDiamSlider, receiverDiamVal, ' m');
    bindSlider(beamDivSlider, beamDivVal, ' mrad');
    bindSlider(pointingErrorSlider, pointingErrorVal, ' µrad');
    bindSlider(dataBitsSlider, dataBitsVal, ' bit');

    function updateTotalDistance() {
        const totalM = parseInt(gridXSlider.value) * parseFloat(cellSizeSlider.value);
        totalDistVal.textContent = (totalM / 1000).toFixed(1) + ' km';
        updateDistanceLabels(totalM);
    }

    // Every "6 km" label follows the real link distance (gridX x cellSize).
    function distLabel() {
        return (parseInt(gridXSlider.value) * parseFloat(cellSizeSlider.value) / 1000).toFixed(1) + ' km';
    }
    function updateDistanceLabels() {
        const d = distLabel();
        document.querySelectorAll('[data-dist-tpl]').forEach((el) => {
            el.textContent = el.getAttribute('data-dist-tpl').replace('{d}', d);
        });
        document.title = `FSO Fizik Motoru – ${d} Optik Veri Aktarım · COMSOL Entegrasyonu`;
    }
    updateTotalDistance();

    // ── Get current params ───────────────────────────────────────────
    function getParams() {
        const lensTypeEl = document.getElementById('lens-type');
        return {
            gridX: parseInt(gridXSlider.value),
            gridY: 10,
            gridZ: parseInt(gridZSlider.value),
            cellSize: parseFloat(cellSizeSlider.value),
            thermalProfile: thermalSelect.value,
            baseTemp: parseFloat(baseTempSlider.value),
            deltaT: parseFloat(deltaTSlider.value),
            humidity: parseFloat(humiditySlider.value),
            weather: weatherSelect.value,
            Cn2Level: cn2Select.value,
            windSpeed: parseFloat(windSpeedSlider.value),
            wavelengthNm: parseInt(wavelengthSlider.value),
            wavelengthUm: parseInt(wavelengthSlider.value) / 1000,
            laserPower_mW: parseFloat(laserPowerSlider.value),
            laserPower_W: parseFloat(laserPowerSlider.value) / 1000,
            receiverDiamM: parseFloat(receiverDiamSlider.value),
            receiverSensitivity_dBm: -40,
            pointingErrorRad: parseFloat(pointingErrorSlider.value) / 1000000,
            beamDivRad: parseFloat(beamDivSlider.value) / 1000,
            lensType: lensTypeEl ? lensTypeEl.value : 'none',
        };
    }

    // v2 modülleri (lens-designer.js, viz3d.js, duplex.js) için köprü
    window.FSOApp = { log: (type, msg) => log(type, msg, false), BACKEND_URL, health, getParams: () => getParams() };

    function getLensAdjustedBeam(p) {
        return new LensSystem(p.lensType).applyToBeam({
            divergenceRad: p.beamDivRad,
            beamDiamM: 0.004,
            receiverDiamM: p.receiverDiamM
        });
    }

    function getLinkBudgetParams(p) {
        const beam = getLensAdjustedBeam(p);
        return {
            laserPower_W: p.laserPower_W,
            weather: p.weather,
            wavelengthNm: p.wavelengthNm,
            beamDivRad: beam.divergenceRad,
            receiverDiamM: beam.receiverDiamM,
            beamDiamM: beam.beamDiamM,
            pointingErrorRad: p.pointingErrorRad,
            receiverSensitivity_dBm: p.receiverSensitivity_dBm,
            transmittance: beam.transmittance
        };
    }

    // ── Lens UI ───────────────────────────────────────────────
    const lensTypeEl = document.getElementById('lens-type');
    const lensInfoBox = document.getElementById('lens-info-box');

    function updateLensInfo(lensKey) {
        const spec = LensSystem.LENS_TYPES[lensKey];
        if (!spec || lensKey === 'none') {
            lensInfoBox.style.display = 'none';
            return;
        }
        lensInfoBox.style.display = 'block';
        document.getElementById('lens-div-reduction').textContent =
            spec.divergenceReduction >= 0
            ? `${(spec.divergenceReduction * 100).toFixed(0)}% azaltılır`
            : `${(Math.abs(spec.divergenceReduction) * 100).toFixed(0)}% artırılır`;
        document.getElementById('lens-aperture-boost').textContent = `×${spec.apertureBoost.toFixed(1)}`;
        document.getElementById('lens-transmittance').textContent = `${(spec.transmittance * 100).toFixed(0)}%`;
        document.getElementById('lens-description').textContent = spec.description;
    }

    if (lensTypeEl) {
        lensTypeEl.addEventListener('change', () => {
            updateLensInfo(lensTypeEl.value);
            const p = getParams();
            const lens = new LensSystem(lensTypeEl.value);
            const distance = p.gridX * p.cellSize;
            const gain = lens.getLinkBudgetGain_dB(distance, p.beamDivRad, p.receiverDiamM, 0.004);
            log('info', `🔭 Lens değiştirildi: ${LensSystem.LENS_TYPES[lensTypeEl.value].name} | Kazanç: ${gain >= 0 ? '+' : ''}${gain.toFixed(2)} dB @ ${(distance/1000).toFixed(1)} km`);
        });
    }

    // ── Environment Preset Buttons ───────────────────────────────
    const presetButtons = document.querySelectorAll('.env-preset-btn');
    const presetBadgeEl = document.getElementById('active-preset-badge');

    presetButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            const presetKey = btn.dataset.preset;
            const preset = EnvironmentPresets.getPreset(presetKey);

            // Update all relevant sliders/selects
            thermalSelect.value = preset.thermalProfile;
            document.getElementById('base-temp').value = preset.baseTemp;
            document.getElementById('base-temp-val').textContent = preset.baseTemp + '°C';
            document.getElementById('delta-t').value = preset.deltaT;
            document.getElementById('delta-t-val').textContent = preset.deltaT + '°C';
            humiditySlider.value = preset.humidity;
            humidityVal.textContent = preset.humidity + '%';
            weatherSelect.value = preset.weather;
            cn2Select.value = preset.Cn2Level;
            document.getElementById('wind-speed').value = preset.windSpeed;
            document.getElementById('wind-speed-val').textContent = preset.windSpeed + ' m/s';

            // Highlight active button
            presetButtons.forEach(b => b.style.borderColor = '');
            btn.style.borderColor = 'var(--accent-cyan)';
            btn.style.color = 'var(--accent-cyan)';

            // Update badge
            if (presetBadgeEl) {
                presetBadgeEl.textContent = `Aktif: ${preset.name}`;
                presetBadgeEl.style.color = 'var(--accent-cyan)';
            }

            log('success', `🌍 Ortam Preset: ${preset.name} | ${preset.description}`);
        });
    });

    // ── Comprehensive Transmission Test ─────────────────────────
    const btnComprehensiveTest = document.getElementById('btn-comprehensive-test');

    function renderComprehensiveTestResults(results) {
        const tbody = document.getElementById('transmission-test-body');
        const table = document.getElementById('transmission-test-table');
        const summaryCards = document.getElementById('test-summary-cards');

        if (!tbody || !table) return;
        tbody.innerHTML = '';

        if (!results || results.length === 0) return;

        // Sort by successRate descending
        const sorted = [...results].sort((a, b) => b.successRate - a.successRate);
        const rates = results.map(r => r.successRate);
        const avgRate = (rates.reduce((s, x) => s + x, 0) / rates.length).toFixed(1);
        const best = sorted[0];
        const worst = sorted[sorted.length - 1];

        // Summary cards
        if (summaryCards) {
            summaryCards.style.display = 'grid';
            document.getElementById('test-avg-rate').textContent = avgRate + '%';
            document.getElementById('test-best').textContent =
                `${best.successRate}% \u2013 ${best.envName} + ${best.lensName}`;
            document.getElementById('test-worst').textContent =
                `${worst.successRate}% \u2013 ${worst.envName} + ${worst.lensName}`;
        }

        // Table rows
        const weatherEmoji = { clear: '☀️', haze: '🌫️', fog: '🌨️', rain: '🌧️', snow: '❄️' };
        const cn2Color = { weak: 'var(--accent-emerald)', moderate: 'var(--accent-amber)', strong: 'var(--accent-rose)' };

        sorted.forEach(r => {
            const rate = r.successRate;
            const color = rate >= 80 ? 'var(--accent-emerald)'
                        : rate >= 50 ? 'var(--accent-amber)'
                        : 'var(--accent-rose)';
            const bar = `<div style="width:${rate}%; height:3px; background:${color}; border-radius:2px; margin-top:2px;"></div>`;
            const gainStr = r.lensGain_dB >= 0 ? `+${r.lensGain_dB}` : `${r.lensGain_dB}`;
            const prx = r.P_rx_dBm !== undefined ? r.P_rx_dBm.toFixed(1) : '—';
            const viable = r.linkViable !== undefined ? (r.linkViable ? '✅' : '❌') : '—';

            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td style="font-size:0.7rem">${escHtml(r.envName)}</td>
                <td style="font-size:0.7rem">${escHtml(r.lensName)}</td>
                <td style="color:${color}; font-weight:700">${escHtml(rate)}%${bar}</td>
                <td>${escHtml(r.correctBits)}/${escHtml(r.totalBits)}</td>
                <td style="color:${r.lensGain_dB >= 0 ? 'var(--accent-emerald)' : 'var(--accent-rose)'}">${escHtml(gainStr)} dB</td>
                <td>${escHtml(weatherEmoji[r.weather] || r.weather)}</td>
                <td style="color:${cn2Color[r.Cn2Level] || 'inherit'}">${escHtml(r.Cn2Level)}</td>
                <td>${escHtml(prx)} dBm</td>
                <td>${viable}</td>
            `;
            tbody.appendChild(tr);
        });

        table.style.display = 'table';
        log('success', `🔬 Kapsamlı Test Tamamlandı | Ortalama Başarı: ${avgRate}% | En İyi: ${best.successRate}% (${best.environment}/${best.lens}) | En Kötü: ${worst.successRate}% (${worst.environment}/${worst.lens})`);
    }

    if (btnComprehensiveTest) {
        btnComprehensiveTest.addEventListener('click', async () => {
            const statusEl = document.getElementById('comprehensive-test-status');
            btnComprehensiveTest.disabled = true;
            btnComprehensiveTest.textContent = '⏳ Hesaplanıyor...';
            if (statusEl) statusEl.textContent = 'Tüm ortam × lens kombinasyonları test ediliyor...';

            log('info', '🔬 Kapsamlı veri aktarım testi başlatılıyor (6 ortam × 6 lens = 36 kombinasyon)...');

            const p = getParams();
            const testParams = {
                gridX: 20,
                gridY: 6,
                gridZ: 6,
                cellSize: p.cellSize || 300,
                wavelengthNm: p.wavelengthNm,
                numBits: parseInt(document.getElementById('data-bits').value) || 32,
                pattern: document.getElementById('data-pattern').value || 'alternating',
                laserPower_mW: p.laserPower_mW,
                receiverDiamM: p.receiverDiamM,
                beamDivRad: p.beamDivRad
            };

            // Try backend first, fallback to JS
            let results = null;
            if (usePython()) {
                const epoch = getModeEpoch();
                try {
                    const res = await fetch(`${BACKEND_URL}/api/test-transmission`, {
                        method: 'POST',
                        headers: modeHeaders(JSON_TYPE),
                        body: JSON.stringify(testParams)
                    });
                    const data = await res.json();
                    if (epoch !== getModeEpoch()) return;
                    results = data.results;
                    log('info', `[Python Backend] ${data.summary.totalCombinations} kombinasyon test edildi`);
                } catch (e) {
                    if (epoch !== getModeEpoch()) return;
                    log('warn', `Backend test hatası: ${e.message}. JS Fallback kullanılıyor.`, false);
                }
            }

            if (!results) {
                // JS fallback – run synchronously
                results = ComprehensiveTransmissionTest.runAll(testParams);
                log('info', `[JS Fallback] ${results.length} kombinasyon hesaplandı`);
            }

            renderComprehensiveTestResults(results);

            btnComprehensiveTest.disabled = false;
            btnComprehensiveTest.textContent = '▶ Tüm Kombinasyonları Test Et';
            if (statusEl) statusEl.textContent = `${results.length} kombinasyon tamamlandı.`;
        });
    }

    // ── Initialize System ─────────────────────────────────────
    function initSystem() {
        const p = getParams();
        const beam = getLensAdjustedBeam(p);

        atmosphere = new AtmosphereGrid(p.gridX, p.gridY, p.gridZ, p.cellSize);
        atmosphere.applyThermalProfile(p.thermalProfile, {
            baseTemp: p.baseTemp,
            deltaT: p.deltaT,
            seed: 42,
            humidity: p.humidity,
            windSpeed: p.windSpeed,
            Cn2Level: p.Cn2Level,
            wavelengthUm: p.wavelengthUm,
            useEdlen: true
        });

        rayTracer = new RayTracer(atmosphere);

        const sourcePos = new Vec3(0, p.gridY * p.cellSize * 0.5, p.gridZ * p.cellSize * 0.5);
        const targetPos = new Vec3(p.gridX * p.cellSize, p.gridY * p.cellSize * 0.5, p.gridZ * p.cellSize * 0.5);
        const recvR = beam.receiverDiamM / 2;

        currentSourcePos = sourcePos;
        currentTargetPos = targetPos;

        transmitter = new DataTransmissionSimulator(rayTracer, sourcePos, targetPos, recvR, getLinkBudgetParams(p));

        if (!renderer) {
            renderer = new FSORenderer(topCanvas, sideCanvas);
        }

        const totalKm = (p.gridX * p.cellSize / 1000).toFixed(1);
        log('info', `Atmosfer grid: <span class="highlight">${p.gridX}×${p.gridY}×${p.gridZ}</span> hücre, boyut: <span class="highlight">${p.cellSize}m</span>, toplam: <span class="highlight">${totalKm} km</span>`);
        log('info', `Termal: <span class="highlight">${p.thermalProfile}</span>, T=${p.baseTemp}°C, ΔT=${p.deltaT}°C, Hava: <span class="highlight">${p.weather}</span>`);
        log('info', `Lazer: <span class="highlight">λ=${p.wavelengthNm}nm</span>, P=${p.laserPower_mW}mW, div=${p.beamDivRad*1000}mrad`);
        log('info', `Alıcı: çap=${p.receiverDiamM}m, Cn²: <span class="highlight">${p.Cn2Level}</span>`);

        return { sourcePos, targetPos, recvR, params: p };
    }

    // ── Update Link Budget Display ────────────────────────────
    // Sistem payı yalnızca pesimistik modda vardır
    function lossDetailText(lb) {
        const base = `Abs: ${lb.absorption.loss_dB.toFixed(1)}dB + Geo: ${lb.geometric.loss_dB.toFixed(1)}dB + Sint: ${lb.scintPenalty_dB.toFixed(1)}dB`;
        return isPessimistic() ? `${base} + Sistem: ${lb.systemLoss_dB.toFixed(1)}dB` : base;
    }
    function totalLossRows(lb) {
        const total = lb.totalLoss_dB.toFixed(2);
        if (!isPessimistic()) return [['Toplam Kayıp', total, 'dB', 'Abs + Geo + Scint']];
        return [
            ['Sistem payı (en kötü durum)', lb.systemLoss_dB.toFixed(2), 'dB', 'Lazer yaşlanması, optik, alıcı hassasiyeti'],
            ['Toplam Kayıp', total, 'dB', 'Abs + Geo + Scint + Sistem'],
        ];
    }

    function updateLinkBudget(p, distance_m, avgCn2) {
        const { transmittance, ...linkParams } = getLinkBudgetParams(p);
        const lb = AtmosphericLoss.linkBudget({
            distance_m,
            Cn2: avgCn2 || 1e-15 * WORST_CASE.CN2_FACTOR,
            ...linkParams
        });
        lb.P_rx_dBm += 10 * Math.log10(Math.max(1e-300, transmittance));
        lb.P_rx_W = Math.pow(10, lb.P_rx_dBm / 10) / 1000;
        lb.linkMargin_dB = lb.P_rx_dBm - p.receiverSensitivity_dBm;
        lb.linkViable = lb.linkMargin_dB > 0;

        // Link Margin
        resultLinkMargin.textContent = `${lb.linkMargin_dB.toFixed(1)} dB`;
        resultLinkMargin.className = `result-value ${lb.linkViable ? 'emerald' : 'rose'}`;
        linkMarginDetail.textContent = lb.linkViable ? 'Link Aktif ✓' : 'Link Kopuk ✗';
        resultLinkMargin.closest('.result-card').className = `result-card ${lb.linkViable ? 'success' : 'danger'}`;

        // Rx Power
        resultRxPower.textContent = `${lb.P_rx_dBm.toFixed(1)} dBm`;
        resultRxPower.className = `result-value ${lb.P_rx_dBm > -40 ? 'cyan' : 'rose'}`;
        rxPowerDetail.textContent = `Tx: ${lb.P_tx_dBm.toFixed(1)} dBm`;

        // Atmospheric Loss
        resultAtmLoss.textContent = `${lb.totalLoss_dB.toFixed(1)} dB`;
        resultAtmLoss.className = `result-value ${lb.totalLoss_dB < 30 ? 'amber' : 'rose'}`;
        atmLossDetail.textContent = lossDetailText(lb);

        // Scintillation
        resultScint.textContent = lb.scintillation.sigma2_R.toExponential(2);
        resultScint.className = `result-value ${lb.scintillation.regime === 'weak' ? 'emerald' : lb.scintillation.regime === 'moderate' ? 'amber' : 'rose'}`;
        scintDetail.textContent = `${lb.scintillation.regime} türbülans`;

        // Link budget table
        linkBudgetBody.innerHTML = '';
        const rows = [
            ['Verici Gücü (Pₜₓ)', lb.P_tx_dBm.toFixed(2), 'dBm', `${p.laserPower_mW} mW lazer`],
            ['Dalga Boyu (λ)', p.wavelengthNm, 'nm', 'Telecom bant'],
            ['Mesafe (L)', (distance_m/1000).toFixed(2), 'km', 'Kaynak → Alıcı'],
            ['Atmosferik Kayıp', lb.absorption.loss_dB.toFixed(2), 'dB', `${p.weather} – α=${lb.absorption.alpha_dB_km.toFixed(2)} dB/km`],
            ['Geometrik Kayıp', lb.geometric.loss_dB.toFixed(2), 'dB', `Beam Ø at recv: ${lb.geometric.beamDiamAtReceiver.toFixed(2)}m`],
            ['Scintilasyon Penalty', lb.scintPenalty_dB.toFixed(2), 'dB', `σ²ᵣ=${lb.scintillation.sigma2_R.toExponential(2)} (${lb.scintillation.regime})`],
            ...totalLossRows(lb),
            ['Alıcı Güç (Pᵣₓ)', lb.P_rx_dBm.toFixed(2), 'dBm', `${lb.P_rx_W.toExponential(2)} W`],
            ['Alıcı Hassasiyeti', '-40.00', 'dBm', 'APD/PIN diode'],
            ['Link Marjı', lb.linkMargin_dB.toFixed(2), 'dB', lb.linkViable ? '✓ Yeterli' : '✗ Yetersiz'],
        ];

        rows.forEach(([param, val, unit, desc]) => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${escHtml(param)}</td><td style="font-family:'JetBrains Mono',monospace;color:var(--accent-cyan)">${escHtml(val)}</td><td>${escHtml(unit)}</td><td style="color:var(--text-tertiary)">${escHtml(desc)}</td>`;
            linkBudgetBody.appendChild(tr);
        });

        log('info', `Link bütçesi: Pₜₓ=<span class="highlight">${lb.P_tx_dBm.toFixed(1)}dBm</span> → Pᵣₓ=<span class="highlight">${lb.P_rx_dBm.toFixed(1)}dBm</span>, Marj: <span class="highlight">${lb.linkMargin_dB.toFixed(1)}dB</span>`);
        log(lb.linkViable ? 'success' : 'error', lb.linkViable ? `✓ ${distLabel()} link aktif – veri iletilebilir` : '✗ Link kopuk – sinyal yetersiz');

        return lb;
    }

    // ── Run Simulation ────────────────────────────────────────
    let simHasRun = false;
    async function runSimulation() {
        simHasRun = true;
        const epoch = getModeEpoch();
        const { sourcePos, targetPos, recvR, params: p } = initSystem();
        
        if (usePython()) {
            log('info', '─── Python Backend ile Simülasyon Çalıştırılıyor ───');
            const t0 = performance.now();
            try {
                const res = await fetch(`${BACKEND_URL}/api/simulate`, {
                    method: 'POST',
                    headers: modeHeaders(JSON_TYPE),
                    body: JSON.stringify(p)
                });
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                if (epoch !== getModeEpoch()) return;
                const elapsed = (performance.now() - t0).toFixed(2);
                
                // Reconstruct response data into local states
                currentTrace = data.trace;
                currentTrace.path = currentTrace.path.map(pt => ({
                    ...pt,
                    position: new Vec3(pt.position.x, pt.position.y, pt.position.z),
                    direction: new Vec3(pt.direction.x, pt.direction.y, pt.direction.z)
                }));
                if (currentTrace.exitPosition) {
                    currentTrace.exitPosition = new Vec3(currentTrace.exitPosition.x, currentTrace.exitPosition.y, currentTrace.exitPosition.z);
                }
                if (currentTrace.exitDirection) {
                    currentTrace.exitDirection = new Vec3(currentTrace.exitDirection.x, currentTrace.exitDirection.y, currentTrace.exitDirection.z);
                }
                currentTrace.refractionEvents = currentTrace.refractionEvents.map(evt => ({
                    ...evt,
                    position: new Vec3(evt.position.x, evt.position.y, evt.position.z),
                    incidentDir: evt.incidentDir ? new Vec3(evt.incidentDir.x, evt.incidentDir.y, evt.incidentDir.z) : null,
                    refractedDir: evt.refractedDir ? new Vec3(evt.refractedDir.x, evt.refractedDir.y, evt.refractedDir.z) : null
                }));

                log('info', `[Python] Ray trace: <span class="highlight">${elapsed}ms</span>, ${currentTrace.steps} adım, ${currentTrace.path.length} path noktası`);

                if (currentTrace.success) {
                    log('success', `✓ [Python] Işın ${distLabel()} sonunda alıcıya ulaştı!`);
                    if (currentTrace.exitPosition) {
                        const latDev = Math.sqrt(
                            Math.pow(currentTrace.exitPosition.y - targetPos.y, 2) +
                            Math.pow(currentTrace.exitPosition.z - targetPos.z, 2)
                        );
                        log('info', `[Python] Yanal sapma: <span class="highlight">${(latDev * 100).toFixed(4)} cm</span> (${latDev < recvR ? '✓ alıcı içinde' : '✗ alıcı dışında'})`);
                    }
                } else {
                    log('warn', `✗ [Python] Işın ${distLabel()} mesafede alıcıya ulaşamadı!`);
                }

                log('info', `[Python] Kırılma: <span class="highlight">${currentTrace.refractionEvents.length}</span>, TIR: <span class="highlight">${currentTrace.totalInternalReflections}</span>`);
                log('info', `[Python] Ort. Cn²: <span class="highlight">${currentTrace.avgCn2.toExponential(3)}</span> m⁻²/³`);

                updateResults(currentTrace, targetPos, recvR);
                
                const lb = data.linkBudget;
                resultLinkMargin.textContent = `${lb.linkMargin_dB.toFixed(1)} dB`;
                resultLinkMargin.className = `result-value ${lb.linkViable ? 'emerald' : 'rose'}`;
                linkMarginDetail.textContent = lb.linkViable ? 'Link Aktif ✓' : 'Link Kopuk ✗';
                resultLinkMargin.closest('.result-card').className = `result-card ${lb.linkViable ? 'success' : 'danger'}`;

                resultRxPower.textContent = `${lb.P_rx_dBm.toFixed(1)} dBm`;
                resultRxPower.className = `result-value ${lb.P_rx_dBm > -40 ? 'cyan' : 'rose'}`;
                rxPowerDetail.textContent = `Tx: ${lb.P_tx_dBm.toFixed(1)} dBm`;

                resultAtmLoss.textContent = `${lb.totalLoss_dB.toFixed(1)} dB`;
                resultAtmLoss.className = `result-value ${lb.totalLoss_dB < 30 ? 'amber' : 'rose'}`;
                atmLossDetail.textContent = lossDetailText(lb);

                resultScint.textContent = lb.scintillation.sigma2_R.toExponential(2);
                resultScint.className = `result-value ${lb.scintillation.regime === 'weak' ? 'emerald' : lb.scintillation.regime === 'moderate' ? 'amber' : 'rose'}`;
                scintDetail.textContent = `${lb.scintillation.regime} türbülans`;

                // Update table
                linkBudgetBody.innerHTML = '';
                const rows = [
                    ['Verici Gücü (Pₜₓ)', lb.P_tx_dBm.toFixed(2), 'dBm', `${p.laserPower_mW} mW lazer`],
                    ['Dalga Boyu (λ)', p.wavelengthNm, 'nm', 'Telecom bant'],
                    ['Mesafe (L)', (currentTrace.totalDistance/1000).toFixed(2), 'km', 'Kaynak → Alıcı'],
                    ['Atmosferik Kayıp', lb.absorption.loss_dB.toFixed(2), 'dB', `${p.weather} – α=${lb.absorption.alpha_dB_km.toFixed(2)} dB/km`],
                    ['Geometrik Kayıp', lb.geometric.loss_dB.toFixed(2), 'dB', `Beam Ø at recv: ${lb.geometric.beamDiamAtReceiver.toFixed(2)}m`],
                    ['Scintilasyon Penalty', lb.scintPenalty_dB.toFixed(2), 'dB', `σ²ᵣ=${lb.scintillation.sigma2_R.toExponential(2)} (${lb.scintillation.regime})`],
                    ...totalLossRows(lb),
                    ['Alıcı Güç (Pᵣₓ)', lb.P_rx_dBm.toFixed(2), 'dBm', `${lb.P_rx_W.toExponential(2)} W`],
                    ['Alıcı Hassasiyeti', '-40.00', 'dBm', 'APD/PIN diode'],
                    ['Link Marjı', lb.linkMargin_dB.toFixed(2), 'dB', lb.linkViable ? '✓ Yeterli' : '✗ Yetersiz'],
                ];
                rows.forEach(([param, val, unit, desc]) => {
                    const tr = document.createElement('tr');
                    tr.innerHTML = `<td>${escHtml(param)}</td><td style="font-family:'JetBrains Mono',monospace;color:var(--accent-cyan)">${escHtml(val)}</td><td>${escHtml(unit)}</td><td style="color:var(--text-tertiary)">${escHtml(desc)}</td>`;
                    linkBudgetBody.appendChild(tr);
                });

                verifyAllSnellEvents(currentTrace);
                renderer.render(atmosphere, currentTrace, sourcePos, targetPos, recvR);
                startAnimation(sourcePos, targetPos, recvR);
                return;
            } catch (err) {
                if (epoch !== getModeEpoch()) return;
                log('error', `Python API Simülasyonu başarısız: ${err.message}. JS fallback motoru devralıyor.`, false);
            }
        }

        const dir = targetPos.sub(sourcePos).normalize();
        log('info', `Işın yönü: ${dir.toString()}`);

        const t0 = performance.now();
        currentTrace = rayTracer.trace(sourcePos, dir);
        const elapsed = (performance.now() - t0).toFixed(2);

        log('info', `Ray trace: <span class="highlight">${elapsed}ms</span>, ${currentTrace.steps} adım, ${currentTrace.path.length} path noktası`);

        if (currentTrace.success) {
            log('success', `✓ Işın ${distLabel()} sonunda alıcıya ulaştı!`);
            if (currentTrace.exitPosition) {
                const latDev = Math.sqrt(
                    Math.pow(currentTrace.exitPosition.y - targetPos.y, 2) +
                    Math.pow(currentTrace.exitPosition.z - targetPos.z, 2)
                );
                log('info', `Yanal sapma: <span class="highlight">${(latDev * 100).toFixed(4)} cm</span> (${latDev < recvR ? '✓ alıcı içinde' : '✗ alıcı dışında'})`);
            }
        } else {
            log('warn', `✗ Işın ${distLabel()} mesafede alıcıya ulaşamadı!`);
        }

        log('info', `Kırılma: <span class="highlight">${currentTrace.refractionEvents.length}</span>, TIR: <span class="highlight">${currentTrace.totalInternalReflections}</span>`);
        log('info', `Ort. Cn²: <span class="highlight">${currentTrace.avgCn2.toExponential(3)}</span> m⁻²/³`);

        updateResults(currentTrace, targetPos, recvR);
        updateLinkBudget(p, currentTrace.totalDistance, currentTrace.avgCn2);
        verifyAllSnellEvents(currentTrace);
        renderer.render(atmosphere, currentTrace, sourcePos, targetPos, recvR);
        startAnimation(sourcePos, targetPos, recvR);
    }

    // ── Formula Tests ─────────────────────────────────────────
    async function runFormulaTests() {
        if (usePython()) {
            log('test', '═══════════════════════════════════════════');
            log('test', '  VEKTÖREL SNELL YASASI – PYTHON BİRİM TESTLERİ');
            log('test', '═══════════════════════════════════════════');
            const epoch = getModeEpoch();
            try {
                const res = await fetch(`${BACKEND_URL}/api/test`, { method: 'POST', headers: modeHeaders() });
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                if (epoch !== getModeEpoch()) return runFormulaTests(); // mod değişti: yeni modda yinele
                const passedCount = data.results.filter(test => test.pass).length;
                const totalCount = data.results.length;
                
                data.results.forEach(t => {
                    log(t.pass ? 'success' : 'error', `${t.name}: ${t.pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'} ${t.error}`, false);
                });
                
                log('test', '═══════════════════════════════════════════');
                log(data.allPassed ? 'success' : 'error', data.allPassed
                    ? `  TÜM ${totalCount} PYTHON TESTİ GEÇTİ ✓ – Python Motoru Doğrulandı!`
                    : `  ${passedCount}/${totalCount} PYTHON TESTİ GEÇTİ – HATA VAR ✗`);
                log('test', '═══════════════════════════════════════════');
                
                resultSnell.className = `verification-badge ${data.allPassed ? 'pass' : 'fail'}`;
                resultSnell.textContent = `${passedCount}/${totalCount} PYTHON OK`;
                return data.allPassed;
            } catch (e) {
                if (epoch !== getModeEpoch()) return runFormulaTests();
                log('error', `Python testleri çalıştırılamadı: ${e.message}. JS testleri çalıştırılıyor.`, false);
            }
        }
        return runLocalFormulaTests();
    }

    function runLocalFormulaTests() {
        log('test', '═══════════════════════════════════════════');
        log('test', '  VEKTÖREL SNELL YASASI – 6 km BİRİM TESTLERİ (JS)');
        log('test', '═══════════════════════════════════════════');

        let allPassed = true;

        // Test 1: Normal incidence
        {
            const i = new Vec3(0, 0, -1);
            const n = new Vec3(0, 0, 1);
            const result = vectorialSnellLaw(i, n, 1.0, 1.5);
            const pass = result && Math.abs(result.direction.z - (-1)) < 1e-6;
            log(pass ? 'success' : 'error', `T1 – Normal geliş (θi=0°): ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'}`);
            if (!pass) allPassed = false;
        }

        // Test 2: Air→Glass 30°
        {
            const theta_i = 30 * Math.PI / 180;
            const i = new Vec3(Math.sin(theta_i), 0, -Math.cos(theta_i));
            const n = new Vec3(0, 0, 1);
            const result = vectorialSnellLaw(i, n, 1.0, 1.5);
            const expectedSin = (1.0 / 1.5) * Math.sin(theta_i);
            const actualSin = Math.sqrt(1 - result.cosTheta_t * result.cosTheta_t);
            const pass = Math.abs(actualSin - expectedSin) < 1e-10;
            const verify = verifySnellLaw(1.0, 1.5, result.cosTheta_i, result.cosTheta_t);
            log(pass ? 'success' : 'error', `T2 – Hava→Cam (30°): ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'} hata=${verify.error.toExponential(3)}`);
            if (!pass) allPassed = false;
        }

        // Test 3: TIR
        {
            const critAngle = Math.asin(1.0 / 1.5);
            const theta = critAngle + 5 * Math.PI / 180;
            const i = new Vec3(Math.sin(theta), 0, -Math.cos(theta));
            const result = vectorialSnellLaw(i, new Vec3(0, 0, 1), 1.5, 1.0);
            const pass = result === null;
            log(pass ? 'success' : 'error', `T3 – TIR (θ>${(critAngle*180/Math.PI).toFixed(1)}°): ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'}`);
            if (!pass) allPassed = false;
        }

        // Test 4: Atmosphere boundary (6 km realistic Δn)
        {
            const n1 = 1.000293, n2 = 1.000270;
            const theta_i = 5 * Math.PI / 180;
            const i = new Vec3(Math.cos(theta_i), Math.sin(theta_i), 0);
            const result = vectorialSnellLaw(i, new Vec3(-1, 0, 0), n1, n2);
            const verify = verifySnellLaw(n1, n2, result.cosTheta_i, result.cosTheta_t);
            log(verify.valid ? 'success' : 'error', `T4 – Atmosfer sınırı (Δn=${(n2-n1).toExponential(3)}): ${verify.valid ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'}`);
            if (!verify.valid) allPassed = false;
        }

        // Test 5: Reciprocity
        {
            const n1 = 1.0003, n2 = 1.0001;
            const theta_i = 10 * Math.PI / 180;
            const i = new Vec3(Math.sin(theta_i), 0, -Math.cos(theta_i));
            const forward = vectorialSnellLaw(i, new Vec3(0, 0, 1), n1, n2);
            const backward = vectorialSnellLaw(forward.direction.scale(-1), new Vec3(0, 0, -1), n2, n1);
            const recovered = backward.direction.scale(-1);
            const error = Math.sqrt(Math.pow(recovered.x - i.x, 2) + Math.pow(recovered.y - i.y, 2) + Math.pow(recovered.z - i.z, 2));
            const pass = error < 1e-10;
            log(pass ? 'success' : 'error', `T5 – Tersinirlik: ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'} hata=${error.toExponential(3)}`);
            if (!pass) allPassed = false;
        }

        // Test 6: Tangential conservation
        {
            const n1 = 1.33, n2 = 1.0;
            const theta_i = 20 * Math.PI / 180;
            const i = new Vec3(Math.sin(theta_i), 0, -Math.cos(theta_i));
            const n = new Vec3(0, 0, 1);
            const result = vectorialSnellLaw(i, n, n1, n2);
            const i_tan = i.sub(n.scale(i.dot(n)));
            const t_tan = result.direction.sub(n.scale(result.direction.dot(n)));
            const pass = Math.abs(n1 * i_tan.length() - n2 * t_tan.length()) < 1e-10;
            log(pass ? 'success' : 'error', `T6 – Teğetsel korunum: ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'}`);
            if (!pass) allPassed = false;
        }

        // Test 7: Angle sweep with atmosphere indices
        {
            let sweepPass = true;
            const n1 = 1.000293, n2 = 1.000310;
            const angles = [0, 5, 10, 15, 20, 30, 45, 60, 75, 85];
            for (const deg of angles) {
                const theta = deg * Math.PI / 180;
                const i = new Vec3(Math.sin(theta), 0, -Math.cos(theta));
                const result = vectorialSnellLaw(i, new Vec3(0, 0, 1), n1, n2);
                if (result) {
                    const v = verifySnellLaw(n1, n2, result.cosTheta_i, result.cosTheta_t);
                    if (!v.valid) sweepPass = false;
                }
            }
            log(sweepPass ? 'success' : 'error', `T7 – Açı tarama (0°-85°): ${sweepPass ? 'TÜM GEÇTİ ✓' : 'BAŞARISIZ ✗'}`);
            if (!sweepPass) allPassed = false;
        }

        // Test 8: Beer-Lambert absorption (6 km clear)
        {
            const loss = AtmosphericLoss.absorptionLoss(6000, 'clear', 1550);
            // pesimistik: en kötü açık hava (Kim, V = 10 km, 1550 nm); optimistik: 0.2 dB/km
            const expectedLoss_dB = (isPessimistic() ? 0.4416 : 0.2) * 6;
            const pass = Math.abs(loss.loss_dB - expectedLoss_dB) < 0.01;
            log(pass ? 'success' : 'error', `T8 – Beer-Lambert 6km clear: ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'} → ${loss.loss_dB.toFixed(2)} dB (beklenen ~${expectedLoss_dB.toFixed(1)} dB)`);
            if (!pass) allPassed = false;
        }

        // Test 9: Geometric loss at 6 km
        {
            const geo = AtmosphericLoss.geometricLoss(6000, 0.001, 0.1, 0.004);
            const expectedBeamDiam = 0.004 + 2 * 0.001 * 6000; // ~12m at 6km
            const pass = Math.abs(geo.beamDiamAtReceiver - expectedBeamDiam) < 0.01;
            log(pass ? 'success' : 'error', `T9 – Geometrik yayılma 6km: ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'} → Beam Ø=${geo.beamDiamAtReceiver.toFixed(2)}m (beklenen ~${expectedBeamDiam.toFixed(2)}m)`);
            if (!pass) allPassed = false;
        }

        // Test 10: Edlén equation verification
        {
            const atm = new AtmosphereGrid(2, 2, 2, 1);
            const n_15C = atm.refractiveIndexSimple(15, 101325);
            const n_35C = atm.refractiveIndexSimple(35, 101325);
            const pass = n_15C > n_35C && Math.abs(n_15C - 1.000293) < 1e-5;
            log(pass ? 'success' : 'error', `T10 – Edlén: ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'} → n(15°C)=${n_15C.toFixed(8)}, n(35°C)=${n_35C.toFixed(8)} (sıcak hava → düşük n)`);
            if (!pass) allPassed = false;
        }

        // Test 11: Scintillation index
        {
            const scint = AtmosphericLoss.scintillationIndex(6000, 1e-15, 1550e-9);
            const pass = scint.sigma2_R > 0 && !isNaN(scint.sigma2_R);
            log(pass ? 'success' : 'error', `T11 – Rytov scintilasyon: ${pass ? 'GEÇTİ ✓' : 'BAŞARISIZ ✗'} → σ²ᵣ=${scint.sigma2_R.toExponential(3)} (${scint.regime})`);
            if (!pass) allPassed = false;
        }

        log('test', '═══════════════════════════════════════════');
        log(allPassed ? 'success' : 'error', allPassed
            ? '  TÜM 11 TEST GEÇTİ ✓ – Motor doğrulandı (6 km)!'
            : '  BAZI TESTLER BAŞARISIZ ✗');
        log('test', '═══════════════════════════════════════════');

        resultSnell.className = `verification-badge ${allPassed ? 'pass' : 'fail'}`;
        resultSnell.textContent = allPassed ? '✓ 11/11 DOĞRULANDI' : '✗ HATA';
        return allPassed;
    }

    // ── End-to-end check + retransmission view ───────────────────────
    let e2eToken = 0;
    function renderEndToEnd(result, data) {
        const token = ++e2eToken;
        const panel = document.getElementById('e2e-panel');
        const badge = document.getElementById('e2e-badge');
        const status = document.getElementById('e2e-status');
        const totals = document.getElementById('e2e-totals');
        const roundsEl = document.getElementById('e2e-rounds');
        if (!panel) return;
        panel.hidden = false;
        roundsEl.innerHTML = '';
        totals.innerHTML = '';
        badge.className = 'e2e-badge pending';
        badge.textContent = 'uçtan uca CRC: kontrol ediliyor…';
        const segBits = result.segment_bytes_used * 8;
        const cells = Array.from(recvBitsEl.children);
        cells.forEach((c, i) => { if (i % segBits === 0 && i > 0) c.classList.add('seg-gap'); });
        Array.from(sentBitsEl.children).forEach((c, i) => { if (i % segBits === 0 && i > 0) c.classList.add('seg-gap'); });
        const fc = result.final_check;
        const rounds = result.rounds || [];
        status.textContent = `Veri ${distLabel()} boyunca alıcıya ulaştı; ilk geçişte ${result.first_pass_bit_errors} bit hatalı. Alıcı CRC kontrolü yapıyor…`;

        const setCell = (i, bit, cls) => {
            const c = cells[i];
            if (!c) return;
            c.textContent = bit;
            c.className = `bit ${cls}${i % segBits === 0 && i > 0 ? ' seg-gap' : ''}`;
        };
        const finish = () => {
            if (token !== e2eToken) return;
            const ok = fc.ok;
            badge.className = `e2e-badge ${ok ? 'ok' : 'bad'}`;
            badge.textContent = `uçtan uca CRC: ${ok ? '✓' : '✗'}  ${fc.message_crc_sent} ${ok ? '=' : '≠'} ${fc.message_crc_received}`;
            const re = fc.residual_errors;
            status.textContent = ok
                ? 'Tüm segmentler doğrulandı; mesaj CRC eşleşti.'
                : `Tekrar hakkı bitti: ${re.failed_segments} segment doğrulanamadı, ${re.bit_errors} bit hatalı kaldı.`;
            const eff = (result.efficiency * 100).toFixed(1);
            totals.innerHTML = `<span>Tur: <b>${result.n_rounds}</b></span><span>Yeniden gönderim: <b>${result.totalRetransmissions}</b></span>` +
                `<span>Verimlilik: <b>${eff}%</b></span><span>Segment: <b>${result.n_segments}×${result.segment_bytes_used} B</b></span>` +
                `<span>Maks. tekrar: <b>${result.arq.max_retries}</b></span>` +
                (result.arq.budget_exhausted ? '<span class="warn">iletim bütçesi doldu</span>' : '');
            const residual = re.bit_errors;
            resultBER.textContent = `${(residual / data.length * 100).toFixed(2)}%`;
            resultBER.className = `result-value ${residual === 0 ? 'emerald' : 'rose'}`;
            berDetail.textContent = `${data.length - residual}/${data.length} doğru (ilk geçiş: ${data.length - result.first_pass_bit_errors})`;
        };
        const retx = rounds.filter((r) => r.kind === 'retransmission');
        if (!retx.length) { finish(); return; }
        const delay = Math.max(25, Math.min(700, Math.floor(6000 / retx.length)));
        let k = 0;
        const step = () => {
            if (token !== e2eToken) return;
            if (k >= retx.length) { finish(); return; }
            const rd = retx[k++];
            const fixed = [];
            rd.became_ok.forEach((seg) => {
                seg.bits.forEach((b, j) => setCell(seg.bit_start + j, b, 'recv-fix'));
                fixed.push(seg);
            });
            const line = document.createElement('div');
            line.className = 'e2e-round';
            line.textContent = `Tur ${rd.round}: ${rd.n_resent} segment yeniden istendi → ${rd.n_became_ok} düzeldi, ${rd.still_failed} bekliyor`;
            roundsEl.appendChild(line);
            roundsEl.scrollTop = roundsEl.scrollHeight;
            status.textContent = `Tur ${rd.round}/${result.n_rounds - 1}: düzeltilen segmentler yerine yerleştiriliyor…`;
            setTimeout(() => {
                if (token !== e2eToken) return;
                fixed.forEach((seg) => seg.bits.forEach((b, j) => setCell(seg.bit_start + j, b, 'recv-ok')));
            }, Math.floor(delay * 0.8));
            setTimeout(step, delay);
        };
        setTimeout(step, 400);
    }

    // ── Send Data ─────────────────────────────────────────────
    async function sendData() {
        const epoch = getModeEpoch();
        const { sourcePos, targetPos, recvR, params: p } = initSystem();
        const pattern = dataPatternSelect.value;
        const numBits = parseInt(dataBitsSlider.value);
        let data = DataTransmissionSimulator.generateTestData(pattern, numBits);
        const segInput = document.getElementById('send-seg-bytes');
        const retInput = document.getElementById('send-max-retries');
        const segmentBytes = Math.min(255, Math.max(1, Math.round(parseFloat(segInput && segInput.value) || 4)));
        const maxRetries = Math.min(200, Math.max(0, Math.round(parseFloat(retInput && retInput.value) || 0)));
        if (retInput && parseFloat(retInput.value) > 200) retInput.value = 200;

        log('info', `${distLabel()} veri gönderimi: <span class="highlight">${data.length} bit</span>, desen: <span class="highlight">${pattern}</span>`);

        if (usePython()) {
            log('info', `[Python] Veri paketi gönderiliyor...`);
            const t0 = performance.now();
            try {
                const res = await fetch(`${BACKEND_URL}/api/send-data`, {
                    method: 'POST',
                    headers: modeHeaders(JSON_TYPE),
                    body: JSON.stringify({ simParams: p, pattern, numBits, useArq: true, segmentBytes, maxRetries })
                });
                if (!res.ok) throw new Error(await res.text());
                const result = await res.json();
                if (epoch !== getModeEpoch()) return;
                const elapsed = (performance.now() - t0).toFixed(2);

                log('info', `[Python] Gönderim: <span class="highlight">${elapsed}ms</span>`);
                log(result.bitErrorRate === 0 ? 'success' : 'warn',
                    `[Python] BER: <span class="highlight">${(result.bitErrorRate * 100).toFixed(2)}%</span>, Başarı: <span class="highlight">${result.successRate.toFixed(1)}%</span>`);

                if (result.missedOnes + result.missedZeros > 0) {
                    log('warn', `[Python] Kayıp: <span class="highlight">${result.missedOnes} bit-1, ${result.missedZeros} bit-0</span> alıcıya ulaşamadı`);
                }

                resultBER.textContent = `${(result.bitErrorRate * 100).toFixed(2)}%`;
                resultBER.className = `result-value ${result.bitErrorRate === 0 ? 'emerald' : result.bitErrorRate < 0.1 ? 'amber' : 'rose'}`;
                berDetail.textContent = `${result.correctBits}/${result.totalBits} doğru`;

                if (Array.isArray(result.data) && result.data.length) data = result.data;
                sentBitsEl.innerHTML = '';
                recvBitsEl.innerHTML = '';
                for (let i = 0; i < data.length; i++) {
                    const s = document.createElement('div');
                    s.className = `bit sent-${data[i]}`;
                    s.textContent = data[i];
                    sentBitsEl.appendChild(s);

                    const r = document.createElement('div');
                    r.className = `bit ${result.results[i].correct ? 'recv-ok' : 'recv-fail'}`;
                    r.textContent = result.results[i].received;
                    recvBitsEl.appendChild(r);
                }

                progressFill.style.width = `${result.successRate}%`;
                progressFill.style.background = result.bitErrorRate === 0
                    ? 'var(--gradient-success)'
                    : result.bitErrorRate < 0.1
                        ? 'linear-gradient(135deg, #f59e0b, #f97316)'
                        : 'var(--gradient-danger)';

                if (result.arq && result.final_check) renderEndToEnd(result, data);

                const lastOneTrace = result.results.filter(r => r.trace).pop();
                if (lastOneTrace && lastOneTrace.trace) {
                    // Reconstruct exit vectors for animation
                    currentTrace = lastOneTrace.trace;
                    currentTrace.path = currentTrace.path.map(pt => ({
                        ...pt,
                        position: new Vec3(pt.position.x, pt.position.y, pt.position.z),
                        direction: new Vec3(pt.direction.x, pt.direction.y, pt.direction.z)
                    }));
                    if (currentTrace.exitPosition) {
                        currentTrace.exitPosition = new Vec3(currentTrace.exitPosition.x, currentTrace.exitPosition.y, currentTrace.exitPosition.z);
                    }
                    if (currentTrace.exitDirection) {
                        currentTrace.exitDirection = new Vec3(currentTrace.exitDirection.x, currentTrace.exitDirection.y, currentTrace.exitDirection.z);
                    }
                    currentTrace.refractionEvents = currentTrace.refractionEvents.map(evt => ({
                        ...evt,
                        position: new Vec3(evt.position.x, evt.position.y, evt.position.z),
                        incidentDir: evt.incidentDir ? new Vec3(evt.incidentDir.x, evt.incidentDir.y, evt.incidentDir.z) : null,
                        refractedDir: evt.refractedDir ? new Vec3(evt.refractedDir.x, evt.refractedDir.y, evt.refractedDir.z) : null
                    }));

                    updateResults(currentTrace, targetPos, recvR);
                    
                    const lb = lastOneTrace.linkBudget;
                    resultLinkMargin.textContent = `${lb.linkMargin_dB.toFixed(1)} dB`;
                    resultLinkMargin.className = `result-value ${lb.linkViable ? 'emerald' : 'rose'}`;
                    linkMarginDetail.textContent = lb.linkViable ? 'Link Aktif ✓' : 'Link Kopuk ✗';
                    resultLinkMargin.closest('.result-card').className = `result-card ${lb.linkViable ? 'success' : 'danger'}`;

                    resultRxPower.textContent = `${lb.P_rx_dBm.toFixed(1)} dBm`;
                    resultRxPower.className = `result-value ${lb.P_rx_dBm > -40 ? 'cyan' : 'rose'}`;
                    rxPowerDetail.textContent = `Tx: ${lb.P_tx_dBm.toFixed(1)} dBm`;

                    resultAtmLoss.textContent = `${lb.totalLoss_dB.toFixed(1)} dB`;
                    resultAtmLoss.className = `result-value ${lb.totalLoss_dB < 30 ? 'amber' : 'rose'}`;
                    atmLossDetail.textContent = lossDetailText(lb);

                    resultScint.textContent = lb.scintillation.sigma2_R.toExponential(2);
                    resultScint.className = `result-value ${lb.scintillation.regime === 'weak' ? 'emerald' : lb.scintillation.regime === 'moderate' ? 'amber' : 'rose'}`;
                    scintDetail.textContent = `${lb.scintillation.regime} türbülans`;

                    renderer.render(atmosphere, currentTrace, sourcePos, targetPos, recvR);
                    startAnimation(sourcePos, targetPos, recvR);
                }
                return;
            } catch (err) {
                if (epoch !== getModeEpoch()) return;
                log('error', `Python Veri Gönderimi hatası: ${err.message}. JS Fallback kullanılıyor.`, false);
            }
        }

        const t0 = performance.now();
        const result = transmitter.sendPacket(data);
        const elapsed = (performance.now() - t0).toFixed(2);

        log('info', `Gönderim: <span class="highlight">${elapsed}ms</span>`);
        log(result.bitErrorRate === 0 ? 'success' : 'warn',
            `BER: <span class="highlight">${(result.bitErrorRate * 100).toFixed(2)}%</span>, Başarı: <span class="highlight">${result.successRate.toFixed(1)}%</span>`);

        if (result.missedOnes + result.missedZeros > 0) {
            log('warn', `Kayıp: <span class="highlight">${result.missedOnes} bit-1, ${result.missedZeros} bit-0</span> alıcıya ulaşamadı`);
        }

        resultBER.textContent = `${(result.bitErrorRate * 100).toFixed(2)}%`;
        resultBER.className = `result-value ${result.bitErrorRate === 0 ? 'emerald' : result.bitErrorRate < 0.1 ? 'amber' : 'rose'}`;
        berDetail.textContent = `${result.correctBits}/${result.totalBits} doğru`;

        sentBitsEl.innerHTML = '';
        recvBitsEl.innerHTML = '';
        for (let i = 0; i < data.length; i++) {
            const s = document.createElement('div');
            s.className = `bit sent-${data[i]}`;
            s.textContent = data[i];
            sentBitsEl.appendChild(s);

            const r = document.createElement('div');
            r.className = `bit ${result.results[i].correct ? 'recv-ok' : 'recv-fail'}`;
            r.textContent = result.results[i].received;
            recvBitsEl.appendChild(r);
        }

        progressFill.style.width = `${result.successRate}%`;
        progressFill.style.background = result.bitErrorRate === 0
            ? 'var(--gradient-success)'
            : result.bitErrorRate < 0.1
                ? 'linear-gradient(135deg, #f59e0b, #f97316)'
                : 'var(--gradient-danger)';

        const lastOneTrace = result.results.filter(r => r.trace).pop();
        if (lastOneTrace && lastOneTrace.trace) {
            currentTrace = lastOneTrace.trace;
            updateResults(currentTrace, targetPos, recvR);
            updateLinkBudget(p, currentTrace.totalDistance, currentTrace.avgCn2);
            renderer.render(atmosphere, currentTrace, sourcePos, targetPos, recvR);
            startAnimation(sourcePos, targetPos, recvR);
        }
    }

    // ── Update Results ────────────────────────────────────────
    function updateResults(trace, targetPos, recvR) {
        if (!trace) return;
        if (trace.exitPosition) {
            const latDev = Math.sqrt(
                Math.pow(trace.exitPosition.y - targetPos.y, 2) +
                Math.pow(trace.exitPosition.z - targetPos.z, 2)
            );
            resultDeviation.textContent = `${(latDev * 100).toFixed(3)} cm`;
            resultDeviation.className = `result-value ${latDev <= recvR ? 'emerald' : 'rose'}`;
            devDetail.textContent = `Alıcı r=${recvR}m`;
            resultDeviation.closest('.result-card').className = `result-card ${latDev <= recvR ? 'success' : 'danger'}`;
        }
        const refrCount = trace.refractionEvents.filter(e => e.type === 'refraction').length;
        resultRefract.textContent = refrCount;
        refractDetail.textContent = `${trace.steps} adım`;
        resultTIR.textContent = trace.totalInternalReflections;
        tirDetail.textContent = trace.totalInternalReflections > 0 ? 'Uyarı!' : 'Normal';
        resultTIR.className = `result-value ${trace.totalInternalReflections > 0 ? 'rose' : 'emerald'}`;
        resultDistance.textContent = `${(trace.totalDistance / 1000).toFixed(3)} km`;
    }

    // ── Verify All Snell Events ───────────────────────────────
    function angleDeg(c) {
        if (typeof c !== 'number' || !isFinite(c)) return '—';
        return (Math.acos(Math.min(1, Math.max(-1, c))) * 180 / Math.PI).toFixed(4) + '°';
    }
    function verifyAllSnellEvents(trace) {
        if (!trace || !trace.refractionEvents.length) return;
        verifyTableBody.innerHTML = '';
        let allValid = true;

        const refractions = trace.refractionEvents.filter(e => e.type === 'refraction');
        const evts = refractions.slice(0, 20);

        for (let i = 0; i < evts.length; i++) {
            const evt = evts[i];
            const v = evt.verification;
            if (!v.valid) allValid = false;
            const row = document.createElement('tr');
            row.innerHTML = `
                <td>#${i + 1}</td>
                <td>${evt.n1.toFixed(6)}</td><td>${evt.n2.toFixed(6)}</td>
                <td>${angleDeg(evt.cosTheta_i)}</td>
                <td>${angleDeg(evt.cosTheta_t)}</td>
                <td>${v.error.toExponential(2)}</td>
                <td style="color:${v.valid ? 'var(--accent-emerald)' : 'var(--accent-rose)'}">${v.valid ? '✓' : '✗'}</td>
            `;
            verifyTableBody.appendChild(row);
        }
        if (refractions.length > 20) {
            const row = document.createElement('tr');
            row.innerHTML = `<td colspan="7" style="text-align:center;color:var(--text-tertiary)">... ve ${refractions.length - 20} daha</td>`;
            verifyTableBody.appendChild(row);
        }
        resultSnell.className = `verification-badge ${allValid ? 'pass' : 'fail'}`;
        resultSnell.textContent = allValid ? `✓ DOĞRULANDI (${refractions.length} olay)` : '✗ HATA';
    }

    // ── Animation Loop ────────────────────────────────────────
    function startAnimation(sourcePos, targetPos, recvR) {
        if (animFrameId) cancelAnimationFrame(animFrameId);
        function animate() {
            renderer.render(atmosphere, currentTrace, sourcePos, targetPos, recvR);
            animFrameId = requestAnimationFrame(animate);
        }
        animate();
    }

    // ── COMSOL Export Handlers ─────────────────────────────────
    btnComsolJava.addEventListener('click', async () => {
        if (!atmosphere) { log('warn', 'Önce simülasyon çalıştırın!'); return; }
        const p = getParams();
        if (usePython()) {
            const epoch = getModeEpoch();
            try {
                const res = await fetch(`${BACKEND_URL}/api/export/comsol-java`, {
                    method: 'POST',
                    headers: modeHeaders(JSON_TYPE),
                    body: JSON.stringify(p)
                });
                const data = await res.json();
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                COMSOLBridge.download(data.content, data.filename, data.mimeType);
                log('success', `✓ [Python] COMSOL Java model script indirildi: ${data.filename}`);
                return;
            } catch (e) {
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                log('error', `Backend COMSOL export hatası: ${e.message}. Yerel sürüm kullanılıyor.`);
            }
        }
        const script = comsolBridge.generateModelScript(atmosphere, currentSourcePos, currentTargetPos, {
            wavelength: p.wavelengthNm * 1e-9,
            laserPower: p.laserPower_W,
            baseTemp: p.baseTemp,
            deltaT: p.deltaT
        });
        COMSOLBridge.download(script, 'FSO_AtmosphericChannel.java', 'text/x-java-source');
        log('success', '✓ COMSOL Java model script indirildi: FSO_AtmosphericChannel.java');
    });

    btnComsolMatlab.addEventListener('click', async () => {
        if (!atmosphere) { log('warn', 'Önce simülasyon çalıştırın!'); return; }
        const p = getParams();
        if (usePython()) {
            const epoch = getModeEpoch();
            try {
                const res = await fetch(`${BACKEND_URL}/api/export/comsol-matlab`, {
                    method: 'POST',
                    headers: modeHeaders(JSON_TYPE),
                    body: JSON.stringify(p)
                });
                const data = await res.json();
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                COMSOLBridge.download(data.content, data.filename, data.mimeType);
                log('success', `✓ [Python] MATLAB LiveLink script indirildi: ${data.filename}`);
                return;
            } catch (e) {
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                log('error', `Backend COMSOL export hatası: ${e.message}. Yerel sürüm kullanılıyor.`);
            }
        }
        const script = comsolBridge.generateMatlabScript(atmosphere, currentSourcePos, currentTargetPos, {
            wavelength: p.wavelengthNm * 1e-9,
            baseTemp: p.baseTemp
        });
        COMSOLBridge.download(script, 'FSO_COMSOL_LiveLink.m', 'text/x-matlab');
        log('success', '✓ MATLAB LiveLink script indirildi: FSO_COMSOL_LiveLink.m');
    });

    btnComsolCsv.addEventListener('click', async () => {
        if (!atmosphere) { log('warn', 'Önce simülasyon çalıştırın!'); return; }
        const p = getParams();
        if (usePython()) {
            const epoch = getModeEpoch();
            try {
                const res = await fetch(`${BACKEND_URL}/api/export/csv-grid`, {
                    method: 'POST',
                    headers: modeHeaders(JSON_TYPE),
                    body: JSON.stringify(p)
                });
                const data = await res.json();
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                COMSOLBridge.download(data.content, data.filename, data.mimeType);
                log('success', `✓ [Python] Atmosfer grid CSV indirildi: ${data.filename}`);
                return;
            } catch (e) {
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                log('error', `Backend COMSOL export hatası: ${e.message}. Yerel sürüm kullanılıyor.`);
            }
        }
        const csv = comsolBridge.exportGridCSV(atmosphere);
        COMSOLBridge.download(csv, 'atmosphere_grid.csv', 'text/csv');
        log('success', `✓ Atmosfer grid CSV indirildi: ${atmosphere.gridX}×${atmosphere.gridY}×${atmosphere.gridZ} hücre`);
    });

    btnComsolRaypath.addEventListener('click', async () => {
        if (!currentTrace) { log('warn', 'Önce simülasyon çalıştırın!'); return; }
        const p = getParams();
        if (usePython()) {
            const epoch = getModeEpoch();
            try {
                const res = await fetch(`${BACKEND_URL}/api/export/csv-raypath`, {
                    method: 'POST',
                    headers: modeHeaders(JSON_TYPE),
                    body: JSON.stringify(p)
                });
                const data = await res.json();
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                COMSOLBridge.download(data.content, data.filename, data.mimeType);
                log('success', `✓ [Python] Ray path CSV indirildi: ${data.filename}`);
                return;
            } catch (e) {
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                log('error', `Backend COMSOL export hatası: ${e.message}. Yerel sürüm kullanılıyor.`);
            }
        }
        const csv = comsolBridge.exportRayPathCSV(currentTrace);
        COMSOLBridge.download(csv, 'ray_path.csv', 'text/csv');
        log('success', `✓ Ray path CSV indirildi: ${currentTrace.path.length} nokta`);
    });

    btnComsolParams.addEventListener('click', async () => {
        if (!atmosphere) { log('warn', 'Önce simülasyon çalıştırın!'); return; }
        const p = getParams();
        if (usePython()) {
            const epoch = getModeEpoch();
            try {
                const res = await fetch(`${BACKEND_URL}/api/export/comsol-params`, {
                    method: 'POST',
                    headers: modeHeaders(JSON_TYPE),
                    body: JSON.stringify(p)
                });
                const data = await res.json();
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                COMSOLBridge.download(data.content, data.filename, data.mimeType);
                log('success', `✓ [Python] COMSOL parametreler dosyası indirildi: ${data.filename}`);
                return;
            } catch (e) {
                if (epoch !== getModeEpoch()) { log('info', 'Mod değişti: dışa aktarım iptal edildi.'); return; }
                log('error', `Backend COMSOL export hatası: ${e.message}. Yerel sürüm kullanılıyor.`);
            }
        }
        const params = comsolBridge.generateParametersFile(atmosphere, currentSourcePos, currentTargetPos, {
            wavelength: p.wavelengthNm * 1e-9,
            laserPower: p.laserPower_W,
            beamWaist: 0.002,
            baseTemp: p.baseTemp,
            deltaT: p.deltaT
        });
        COMSOLBridge.download(params, 'comsol_parameters.txt', 'text/plain');
        log('success', '✓ COMSOL parametreler dosyası indirildi');
    });

    // ── Button Event Handlers ─────────────────────────────────
    btnRunSim.addEventListener('click', () => {
        log('info', `─── ${distLabel()} Simülasyon Başlatılıyor ───`);
        runSimulation();
    });

    btnRunTest.addEventListener('click', () => {
        log('info', '─── Formül & Motor Testi ───');
        runFormulaTests();
    });

    btnSendData.addEventListener('click', () => {
        log('info', `─── ${distLabel()} Veri İletim Testi ───`);
        sendData();
    });

    // ── Hesap modu (Optimistik / Pesimistik) ──────────────────
    const modeButtons = document.querySelectorAll('.mode-switch button');
    // gönderim ve kapsamlı test panellerinin açılıştaki hali
    const testStatusEl = document.getElementById('comprehensive-test-status');
    const initial = {
        sent: sentBitsEl.innerHTML, recv: recvBitsEl.innerHTML,
        testStatus: testStatusEl.innerHTML, testButton: btnComprehensiveTest.innerHTML,
    };

    function applyModeUI() {
        const opt = !isPessimistic();
        document.documentElement.dataset.mode = getMode();
        modeButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === getMode())));
        // seçenek yazıları: HTML'deki metin pesimistik, data-opt optimistik karşılığı
        document.querySelectorAll('option[data-opt]').forEach((o) => {
            if (!o.dataset.pes) o.dataset.pes = o.textContent;
            o.textContent = opt ? o.dataset.opt : o.dataset.pes;
        });
    }

    // Eski moda ait sonuçları siler
    function clearModeResults() {
        [resultLinkMargin, resultRxPower, resultAtmLoss, resultScint, resultBER,
            linkMarginDetail, rxPowerDetail, atmLossDetail, scintDetail].forEach((el) => { el.textContent = '—'; });
        resultLinkMargin.closest('.result-card').className = 'result-card';
        linkBudgetBody.innerHTML = '';

        e2eToken++; // süren tekrar animasyonunu durdurur
        document.getElementById('e2e-panel').hidden = true;
        sentBitsEl.innerHTML = initial.sent;
        recvBitsEl.innerHTML = initial.recv;
        berDetail.textContent = 'Veri gönderilmedi';
        progressFill.style.width = '0%';

        document.getElementById('test-summary-cards').style.display = 'none';
        document.getElementById('transmission-test-table').style.display = 'none';
        document.getElementById('transmission-test-body').innerHTML = '';
        testStatusEl.innerHTML = initial.testStatus;
        btnComprehensiveTest.innerHTML = initial.testButton;
        btnComprehensiveTest.disabled = false;
    }

    function switchMode(mode) {
        if (!setMode(mode)) return;
        try { localStorage.setItem(MODE_KEY, mode); } catch (e) { /* depolama kapalı */ }
        log('info', `Hesap modu: ${MODE_NAMES[mode]}`);
        applyModeUI();
        renderBackendStatus();
        warnOldBackend();
        clearModeResults();
        bus.dispatchEvent(new CustomEvent('mode-changed', { detail: mode }));
        if (simHasRun) runSimulation(); // ızgara (Cn²) yeni modla yeniden kurulur
    }

    modeButtons.forEach((b) => b.addEventListener('click', () => switchMode(b.dataset.mode)));
    applyModeUI();
    setTimeout(applyModeUI, 0); // diğer dosyaların panelleri kurulduktan sonra

    // ── Boot ──────────────────────────────────────────────────
    log('info', `FSO Fizik Motoru v2.0 – ${distLabel()} + COMSOL Entegrasyonu`);
    log('info', 'Modüller: Snell Vektörel, Beer-Lambert, Cn² Türbülans, Rytov Scintilasyon');
    log('info', `Yeni: LensSystem (${Object.keys(LensSystem.LENS_TYPES).length} lens), EnvironmentPresets (${Object.keys(EnvironmentPresets.PRESETS).length} ortam)`);
    log('info', 'COMSOL: Java Model, MATLAB LiveLink, CSV Export hazır');


    async function boot() {
        await checkBackendStatus();
        await runFormulaTests();
        setTimeout(() => runSimulation(), 400);
    }

    setTimeout(() => {
        boot();
    }, 600);
});
