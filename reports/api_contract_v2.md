# API contract v2: 3D propagation, selective-repeat ARQ, full duplex

Base URL: same FastAPI app (`backend/app.py`). All endpoints are `POST`, JSON in / JSON out.
Validation errors (out-of-range numbers, unknown enum values, oversized grids/payloads, source/target
outside the grid, ...) return **HTTP 422** (FastAPI format `{"detail": ...}`); unexpected failures return 500.
All responses are deterministic for a given request (every random draw is seeded by `seed`).
Every response stays below ~2 MB at maximum parameters (tested). Floats are rounded to 6 significant digits
(coordinates of centerline/rings to 10) to keep payloads small.

### Model mode: header `X-FSO-Mode`

`X-FSO-Mode: optimistic | pessimistic`, per request, on every endpoint. Missing header = `pessimistic`; any other
value -> HTTP 422 `{"detail": ...}`. It is in the CORS `allow_headers`. `GET /api/health` lists
`"modes": ["optimistic","pessimistic"]`. Both modes return the same fields; the worst-case-only ones are present in
optimistic mode as 0 (`systemLoss_dB`, `system_loss_dB`, `fade_margin_dB`; `usable_time_s` equals
`contact_time_s`). Request defaults follow the mode (`m2` 1.0 / 1.2, `atmosDbPerKm` 0.2 / 0.4416);
`acquisitionS` is ignored in optimistic mode.

`optimistic` reproduces branch `optimistic` (nominal weather, Cn2 x 1, 95 % fade, no system loss or residual
pointing). One exception: `/api/send-data` counts the scintillation fade once in both modes (that branch counted
it twice).

**Mode `pessimistic`:** every link calculation is a worst-case one (weather class extremes, Cn2 x 10, 99.9 % fade,
6 dB system loss, residual pointing, 1.2x divergence). Constants and formulas: [pesimistik_model.md](pesimistik_model.md)
(`backend/worstcase.py`). Summary of how it differs from `optimistic`:

| endpoint | change |
|---|---|
| all | weather attenuation = worst value of the class (clear air 0.4416 dB/km at 1550 nm, wavelength dependent) |
| `/api/simulate`, `/api/send-data`, `/api/test-transmission`, exports | grid Cn2 x 10; `linkBudget` adds key `systemLoss_dB` (6, included in `totalLoss_dB`); `scintPenalty_dB` is the 99.9 % fade; residual pointing and the worse of 1x / 1.2x divergence in `geometric` |
| `/api/bitcheck` | M^2 = 1.2, new `link.system_loss_dB` (8.17 = 6 + 2.17) and `link.fade_margin_dB`; `link.p_rx_dBm` is the power **after** the fade |
| `/api/arq` | default `atmosDbPerKm` 0.4416; `cn2` is multiplied by 10; M^2 = 1.2 and system + pointing loss; every transmission is in the 99.9 % fade or deeper |
| `/api/duplex` | `cn2` x 10, M^2 = 1.2, crosstalk +3 dB, new `link_budget.system_loss_dB`, `link_budget.fade_margin_dB`; `margin_dB` / `viable` include the fade (`p_rx_dBm` is the mean power) |
| `/api/propagation3d` | default `m2` 1.2; `power_frac` / `power_at_rx_dB` include system + pointing loss; new `summary.system_loss_dB` |
| `/api/mobile-link` | 99.9 % jitter, latency x 1.2, new `acquisitionS` and `summary.usable_time_s` |

`link margin > 0` means BER <= 1e-9 **in the design (99.9 %) fade**. Fading-averaged fields (`effective_ber`,
duplex `ber` / `ber_faded_mean`, mobile `ber`) also contain the deeper 0.1 % tail and can exceed 1e-9 at a small
positive margin.

World coordinates: metres. `x` runs along the grid X axis (link direction), `y` horizontal, `z` = altitude.
Grid extent = `(gridX, gridY, gridZ) * cellSize`. Default link: `(0, Y/2, Z/2)` to `(X, Y/2, Z/2)`.

Shared enum `LensPresetName`: `none | collimating | focusing | keplerian_telescope | galilean_telescope | cassegrain | diverging`
(`focusing` is a *receive* lens: allowed only as `rxLens`; transmit presets only as `lensPreset` / `txLens`).

---------------------------------------------------------------------------------------------------

## 1. `POST /api/propagation3d`

3D Gaussian-beam propagation through the atmosphere grid (built exactly like `/api/simulate`, via
`build_atmosphere(SimParams)`), with turbulence broadening, refraction bending, 1/e^2 rings for a 3D beam tube
and a "degradation cloud" showing where the light is most degraded.

### Request (`Propagation3DParams`); every field optional

| field | type / bounds | default | meaning |
|---|---|---|---|
| `atmosphere` | `SimParams` object (same fields as `/api/simulate`: `gridX 1..600, gridY 1..100, gridZ 1..100, cellSize, thermalProfile, baseTemp, deltaT, humidity, weather, Cn2Level, windSpeed, wavelengthNm, environmentPreset`, ...) | defaults of `SimParams` | **cells `gridX*gridY*gridZ` must be <= 40 000** (422 otherwise; building the grid is pure Python) |
| `source`, `target` | `[x,y,z]` metres, inside grid, must differ | grid mid-height, x=0 to x=X | beam start / aim point |
| `w0` | float, 0 < w0 <= 1 | preset default (2 mm without lens) | source waist radius [m] |
| `lensPreset` | `LensPresetName` (not `focusing`) | `none` | transmit optics (ABCD, clipping + surface losses) |
| `nSamples` | int 20..400 | 200 | samples along the link |
| `nRays` | int 3..24 | 16 | points per ring (marginal rays) |
| `seed` | int >= 0 | 0 | only rotates the ring phase (the model itself is deterministic) |
| `rxRadiusM` | float > 0, <= 10 | 0.05 | receiver aperture radius for `power_frac` |
| `m2` | 1..10 | 1.2 | beam quality factor |
| `maxVoxels` | int 1..4000 | 2000 | cap of returned voxels (top-K by score) |
| `anomalies` | list (max 8) of `{center:[x,y,z], size:[dx,dy,dz], cn2_factor>=0 (default 1), extra_alpha_dB_km 0..1000 (default 0), delta_T -100..100 (default 0)}` | `[]` | box-shaped disturbances: fog patch, turbulent pocket, warm/cold bubble (changes n). Applied to a private copy; the grid is untouched. Use these to demo the hotspot detector |
| `distanceM` | float 100..20000 (m), optional | null | link length. When set, the backend rebuilds the grid itself: `gridY/gridZ` are kept (reduced only if 20 x-cells would not fit in 40 000 cells), `gridX = clamp(round(distanceM / atmosphere.cellSize), 20, min(600, 40000/(gridY*gridZ)))`, `cellSize = distanceM / gridX` (so bounds.x == distanceM exactly). All other `atmosphere` fields are used unchanged. Default endpoints then span 0..distanceM; explicit `source`/`target` are checked against the derived bounds. Out of range -> 422. Without `distanceM` the request behaves exactly as before. `meta.grid` echoes the grid actually used |

### Response

```jsonc
{
  "centerline": [            // nSamples+1 entries, s = 0 .. L
    { "s": 75.0,             // arclength from source [m]
      "x": 75.0000063, "y": 300.000067, "z": 299.9999263,   // beam centroid incl. refraction bending [m]
      "w": 0.0186095,        // vacuum Gaussian 1/e^2 radius (optics.beam_radius / lens system) [m]
      "w_lt": 0.0186096,     // long-term radius incl. turbulence spread, w_lt >= w [m]
      "wander": 4.7e-05,     // rms beam wander at this distance [m]
      "power_frac": 0.99655, // cumulative power fraction reaching a rxRadiusM aperture placed here (0..1):
                             //   10^(-atten/10) * lens transmission * aperture/pointing coupling
      "atten_dB": 0.015,     // cumulative extinction [dB]
      "scint_index": 4.4e-05,// scintillation index sigma_I^2 (cumulative)
      "sigma2_R": 4.4e-05,   // Rytov variance (cumulative)
      "deflection": 9.97e-05,// lateral centroid deflection from the straight line [m]
      "n": 1.000198528, "cn2": 2.77e-16, "temp_C": 22.98, "humidity": 49.86,   // local cell values (interpolated)
      "alpha_dB_km": 0.2, "grad_n": 3.1e-08, // local extinction and |grad n| [1/m]
      "score": 0.268 }       // local degradation score 0..1 on the beam path
  ],
  "rings": [                 // <= 64 rings (decimated); each ring = nRays points [x,y,z] on the w_lt envelope
    [[0.0, 299.99888, 300.00166], [0.0, 299.998, 299.99986], "..."]
  ],
  "ring_sample_indices": [0, 1, 2],   // rings[i] belongs to centerline[ring_sample_indices[i]]
  "degradation_cloud": {
    "voxels": [              // <= maxVoxels (<= 4000), sorted by score desc; one voxel = one grid cell
      { "x": 1850.0, "y": 350.0, "z": 250.0,      // cell centre [m]
        "score": 0.664,                           // 0..1
        "atten_dB_km": 60.2, "cn2": 3.1e-16, "grad_n": 5.4e-08,
        "scint": 9.1e-05 }                        // local Rytov variance contribution of the cell
    ],
    "max_score": 0.664126, "n_voxels": 3, "cell_size": 100.0,   // cell_size = edge length to draw voxels with
    "hotspot": { "x": 2025.0, "y": 300.0012, "z": 299.9729, "s": 2025.0, "score": 0.631,
                 "dominant": "attenuation",                    // attenuation | turbulence | gradient
                 "reason_tr": "Yoğun zayıflama (sis/yağmur/kar) — ışık burada en çok sönümleniyor",
                 "reason_en": "Strong extinction (fog/rain/snow): light is attenuated most here" }
  },
  "summary": {
    "length_m": 3000.0, "total_atten_dB": 24.225,
    "final_w": 0.740073, "final_w_lt": 0.74022,
    "wander_m": 0.0119928, "deflection_m": 0.0381311,
    "power_at_rx_frac": 3.41e-05, "power_at_rx_dB": 44.67,     // loss, positive dB
    "sigma2_R": 0.0412805, "scint_index": 0.0412927,
    "lens_transmission": 1.0, "weather_alpha_dB_km": 0.4416,
    "system_loss_dB": 8.17,                 // 6 dB hardware + 2.17 dB residual pointing, inside power_frac
    "worst_segment": { "s_start": 1875.0, "s_end": 2175.0, "score": 0.6245 }   // worst 10 % window of the link
  },
  "bounds": { "x": 3000.0, "y": 600.0, "z": 600.0 },           // grid extent [m]: use for the scene box
  "meta": { "wavelengthNm": 1550, "weather": "clear", "cells": 1080,
            "source": [0.0, 300.0, 300.0], "target": [3000.0, 300.0, 300.0] }
}
```

**How to draw it.** Tube: connect `rings[i]` to `rings[i+1]` (same index = same angle). Centreline: polyline of
`centerline[*].{x,y,z}`; note the centroid can miss the target by `summary.deflection_m`. Colour the tube by
`centerline[i].score` or `power_frac`. Voxels: cube of edge `cell_size` at `(x,y,z)`, colour/alpha by `score`
(0..1, absolute, not renormalised: compare runs). Mark `hotspot` with a marker + `reason_tr`.

**Models** (documented in `backend/propagation3d.py`): Rytov variance with profile
`sigma_R^2 = 2.25 k^(7/6) Int Cn2(s')(s-s')^(5/6) ds'`; long-term radius
`w_LT = w sqrt(1 + 1.33 sigma_R^2 Lambda^(5/6))`, `Lambda = 2s/(k w^2)`; wander
`<r_c^2> = 2.42 Cn2_avg s^3 w(0)^(-1/3)`; refraction by integrating `d/ds(n dr/ds) = grad n` with RK4 (bends toward
higher n); pointing/aperture coupling after Farid & Hranilovic. Voxel score =
`beam_share * (0.35 f_att + 0.40 f_cn2 + 0.25 f_grad)` with saturating references (10 dB/km, log10 Cn2 in [-17,-13],
|grad n| 5e-8 /m); `beam_share` = 1 within 3 w_LT of the beam (box distance) and decays with half a cell length outside.

---------------------------------------------------------------------------------------------------

## 2. `POST /api/arq`

CRC-based selective-repeat ARQ. Payload is cut into `segmentBytes` segments, each framed
`seq(16b) | len(8b) | data | CRC-32` (IEEE 802.3; was CRC-16/CCITT before the CRC-32 switch); the receiver ACKs/NACKs per segment over a reverse channel with BER
`ackBer`; only bad (NACKed) or unacknowledged segments are resent, at most `1 + maxRetries` attempts each. A lost ACK
causes a **spurious retransmission** (counted).

Forward channel, one of (priority order): fixed `ber`; else `propagation` (channel derived from the 3D result:
`P_rx = txPowerDbm - power_at_rx_dB - fixedLossDb` (system loss is already in `power_at_rx_dB`), scintillation from the result); else the analytic link model
(`lensPreset, distanceM, wavelengthNm, rxRadiusM, atmosDbPerKm, cn2, ...`). Unless `ber` is fixed, every transmission
sees log-normal fading (`sigma_I^2`) from a seeded AR(1) sequence (`fadingRho`), so retries can succeed.

### Request (`ArqParams`)

| field | bounds | default |
|---|---|---|
| `payload` | UTF-8 text, 1..2048 bytes; <= 256 segments | demo text |
| `segmentBytes` | 1..255 | 8 |
| `maxRetries` | 0..200 | 5 |
| `seed` | int >= 0 | 0 |
| `ackBer` | 0..0.5 | 0 |
| `ber` | 0..1 or null (fixed forward BER, disables link model + fading) | null |
| `distanceM, lensPreset, txPowerDbm, wavelengthNm, rxRadiusM, atmosDbPerKm, fixedLossDb, extraLossDb, noiseRmsDbm, cn2, fadingRho` | bounded; link model | 1000 m, `none`, 10 dBm, 1550, 0.025, 0.4416, 3, 0, -30, 1e-15 (used x 10), 0 |
| `spatialBins` | 2..20 | 10 |
| `propagation` | `Propagation3DParams` or null | null (also enables `retries_by_spatial_region`, even with fixed `ber`) |

### Response

```jsonc
{
  "segments": [
    { "index": 1, "bytes_range": [8, 15], "region_tr": "Segment 1 (bayt 8–15)",
      "attempts": 11, "retries": 10, "final_ok": true,       // final_ok: receiver holds a CRC-valid copy
      "acked": true,                                          // sender saw the ACK
      "spurious_retransmissions": 4,
      "crc_history": [false, false, true],                    // one entry per attempt (see truncation below)
      "ber_history": [0.01, 0.01, 0.01],                      // channel BER of each attempt
      "error_bits_history": [1, 2, 0],                        // bit flips actually injected
      "failed_attempts": 2,                                   // exact count of CRC failures, even when truncated
      "history_truncated": false, "history_omitted": 0 }
  ],
  "retries_per_region": { "0": 0, "1": 10, "2": 3 },          // segment index -> retries
  "retries_histogram":  { "0": 1, "3": 1, "10": 1 },          // retries -> number of segments
  "total_transmissions": 34, "retransmissions": 29, "spurious_retransmissions": 21,
  "lost_acks": 10, "lost_feedback_frames": 18,
  "goodput_ratio": 0.0904,     // payload bits / all data bits on the wire (incl. headers + retransmissions)
  "efficiency": 0.147,         // n_segments / total_transmissions
  "data_wire_bits": 2920, "feedback_wire_bits": 1360,
  "delivered_payload": "…", "delivered_encoding": "utf-8",    // "hex" if the bytes are not valid UTF-8
  "delivered_ok": true,
  "residual_errors": { "failed_segments": 0, "lost_bytes": 0, "undetected_segments": 0, "bit_errors": 0 },
                       // failed segments are delivered as zero bytes; undetected = CRC passed, data wrong
  "n_segments": 5, "payload_bytes": 33, "n_rounds": 11,
  "rounds": [ { "round": 0, "sent": [0,1,2,3,4], "crc_ok": [true,false,false,false,true],
                "n_sent": 5, "n_crc_ok": 2, "feedback_lost": 1, "acks_lost": 1 } ],
  "rounds_truncated": false, "budget_exhausted": false, "histories_truncated": false,
  "forward_mean_ber": 0.01, "ack_ber": 0.02, "max_retries": 10, "segment_bytes": 8,
  "channel": { "p_rx_dBm": -23.3, "sigma_I2": 0.1056, "mean_ber": 0.0101 },   // nulls when `ber` fixed
  // only when `propagation` was given:
  "retries_by_spatial_region": [
    { "bin": 2, "s_start": 1500.0, "s_end": 2250.0, "score_mean": 0.4456, "share": 0.351,
      "expected_retries": 7.02, "sampled_retries": 8, "label_tr": "Bölge 2 (1500–2250 m)" } ],
  "propagation_summary": { "summary": { "…": "as in /api/propagation3d" }, "hotspot": { "…": "…" } }
}
```

`retries_by_spatial_region` is a *heuristic attribution*: a CRC failure cannot tell where the bits were damaged,
so each failed attempt is apportioned to the `spatialBins` equal-distance bins in proportion to the mean local
degradation score (floor 1e-3) of each bin. `expected_retries = share * failed_attempts`; `sampled_retries` is the seeded
random draw (their sums equal the number of failed attempts). Use it to colour the link segments.

---------------------------------------------------------------------------------------------------

## 3. `POST /api/duplex`

Full-duplex wavelength-division link A <-> B in discrete time slots. Both terminals transmit **in every slot**
(a terminal with nothing left to send emits feedback-only frames). Frame = `type | seq | fb | len | data | CRC-32`;
`fb` piggybacks the ACK/NACK for the frame received from the peer in the previous slot. A bad reverse frame loses its
data *and* its feedback (time-out -> possible spurious retransmission). Same atmosphere both ways but wavelength-
dependent attenuation/diffraction/scintillation, independent fading draws per direction (correlation `reciprocityRho`),
and near-end crosstalk from the receiver's own transmitter: `P_xt = P_tx(dst) - nearEndCouplingDb - filterIsolationDb(dst) + 3 dB`,
`SNR = P_rx^2 / (sigma_noise^2 + P_xt^2)`.

### Request (`DuplexParams`)

| field | bounds | default |
|---|---|---|
| `terminalA`, `terminalB` | `TerminalParams` | A: 1550 nm, B: 1310 nm |
| `payloadA`, `payloadB` | text, 1..512 bytes, <= 64 segments each | demo texts |
| `distanceM` | 0 < d <= 1e6 | 2000 |
| `weather` | `clear \| haze \| fog \| rain \| snow \| storm` | clear |
| `cn2` | 0..1e-10 | 1e-15 |
| `segmentBytes` / `maxRetries` | 1..255 / 0..200 | 8 / 5 |
| `reciprocityRho` / `fadingRho` | 0..1 / 0..<1 | 0.5 / 0 |
| `bitrateBps` | 1e3..1e12 | 1e9 |
| `seed`, `fixedLossDb` | int >= 0; 0..100 | 0; 3 |
| `berOverride` | 0..1 or null (forces fixed BER on both directions) | null |
| `propagation` | `Propagation3DParams` or null: runs the 3D model for A->B (at A's wavelength) and B->A (reversed path, B's wavelength); their `total_atten_dB` / `scint_index` replace the weather/Cn2 model and `distanceM` is taken from the path | null |

`TerminalParams`: `txPowerDbm -60..60 (10)`, `wavelengthNm 200..20000`, `txLens` (not `focusing`), `rxLens` (`none | focusing`),
`rxRadiusM (0.025)`, `filterIsolationDb 0..120 (40)`, `sensitivityDbm (-40)`, `noiseRmsDbm (-30)`, `nearEndCouplingDb 0..120 (30)`.

### Response

```jsonc
{
  "directions": {
    "A→B": {                                   // keys are literally "A→B" and "B→A"
      "link_budget": { "wavelength_nm": 1550.0, "p_tx_dBm": 10.0, "p_rx_dBm": -16.31,
                       "optics_loss_dB": 22.9, "atmos_loss_dB": 0.4, "atmos_alpha_dB_km": 0.2, "fixed_loss_dB": 3.0,
                       "extra_loss_dB": 0.0, "crosstalk_dBm": -60.0, "sir_dB": 43.7, "sigma_I2": 0.0707,
                       "system_loss_dB": 8.17, "fade_margin_dB": 5.1,   // numbers in this block only show the shape
                       "margin_dB": 23.7, "viable": true,
                       "ber_no_crosstalk": 5.96e-32, "ber_mean_power": 5.96e-32 },
      "ber": 5.96e-32,                          // fading-averaged BER (99.9 % fade or deeper), with crosstalk
      "arq_result": { "…": "same shape as /api/arq (no `rounds`), plus piggybacked_feedback:true, frames_sent" },
      "throughput_bps": 853333333.3,            // all frame bits sent / elapsed time
      "goodput_bps": 386666666.7                // CRC-valid payload bits / elapsed time
    },
    "B→A": { "…": "…" }
  },
  "timeline": [                                 // one entry per slot, both terminals always transmit
    { "slot": 0,
      "a_tx": { "seq": 0, "type": "DATA", "fb": "NONE" },   // type: DATA | RETX | ACK (feedback-only, seq null)
      "b_tx": { "seq": 0, "type": "DATA", "fb": "NONE" },   // fb: piggybacked NONE | ACK | NACK
      "a_rx_ok": true,                                      // A received B's frame with a valid CRC
      "b_rx_ok": true } ],
  "summary": { "both_delivered": true, "total_slots": 5, "slot_duration_s": 1.2e-07, "total_time_s": 6e-07,
               "bitrate_bps": 1e9, "timed_out": false,
               "asymmetry_dB": -1.457,          // P_rx(A→B) - P_rx(B→A); negative = B→A (1310 nm) stronger
               "asymmetry_note": "…" },
  "propagation_summary": { "A→B": { "summary": {}, "hotspot": {} }, "B→A": {} }   // only with `propagation`
}
```

`slot_duration_s = (segmentBytes + 7) * 8 / bitrateBps`. Frame synchronisation is assumed; only bit errors are modelled.
The default clear-air 1310 vs 1550 nm asymmetry is geometric (shorter wavelength = narrower diffraction beam, captured
by the same aperture); 1310 nm scintillates more (`sigma_R^2 ~ lambda^(-7/6)`).


## Retry limit 200 and response bounds

`maxRetries` is accepted up to **200** (`/api/arq`, `/api/duplex`, `/api/send-data`); 201 -> HTTP 422. To keep response
size (< 2 MB) and runtime (~ 1 s typical, < 3 s worst case) bounded:

* **Per-segment histories** (`crc_history`, `ber_history`, `error_bits_history`) keep the first 8 + last 8 attempts when a
  segment needed more than 16; `history_truncated: true` and `history_omitted: N` say so. `attempts`, `retries` and
  `failed_attempts` always stay exact; the top level has `histories_truncated`.
* **Rounds** (`/api/arq`): beyond 40 rounds only the first 20 and last 20 keep their `sent`/`crc_ok` lists; middle rounds have
  `detail_omitted: true` and only the counts `n_sent`, `n_crc_ok`, `feedback_lost`, `acks_lost`. `rounds_truncated` flags it.
* **Wire-bit budget**: one ARQ run may put at most 6 000 000 forward bits on the wire (`max_wire_bits`). When exhausted the
  remaining segments give up (`delivered_ok: false`) and `budget_exhausted: true` is reported.
* **Duplex timeline**: at most 2000 slots are returned (first 1000 + last 1000): `timeline_truncated`,
  `timeline_total_slots`, `timeline_omitted`. The slot simulation itself is capped at 10 000 slots (`summary.timed_out`).

## POST /api/send-data (end-to-end CRC check + retransmission)

Request additions to `SendDataParams` (old fields `simParams`, `pattern`, `numBits` unchanged):

| field | range | default |
|---|---|---|
| `useArq` | bool; `false` = legacy deterministic per-bit transmission only (response has `arq: null`) | true |
| `segmentBytes` | 1..255 (raised automatically so that there are <= 256 segments; see `segment_bytes_used`) | 4 |
| `maxRetries` | 0..200 | 20 |
| `seed` | int >= 0 (channel fading + bit flips are deterministic per seed) | 0 |

Flow: the whole message (round 0 = every segment) is sent over the **actual link distance** `gridX * cellSize`
(`distance_used_m`, not a fixed 6 km). Only after it has arrived does the receiver check each segment's CRC-32 and the
whole-message CRC-32, request the failed segments again, and re-insert the corrected ones at their position in the
receive buffer; this repeats until everything verifies or `maxRetries` is spent. Channel: mean received power
(`P_rx_dBm + scintPenalty_dB`; the channel applies the fade itself) and Rytov scintillation from the engine link budget
at that distance, noise floor chosen so BER = 1e-9 at `receiverSensitivity_dBm`;
a ray that misses the receiver (`link.beam_blocked`) gives BER 0.5. Message bits are padded with zero bits to a byte
boundary (`pad_bits`); all bit arrays are cropped back to `numBits`.

Legacy fields (`data`, `results`, `totalBits`, `correctBits`, `bitErrorRate`, `totalOnes`, `totalZeros`, `missedOnes`,
`missedZeros`, `successRate`) now describe the **first pass** (before any retransmission). For messages the per-bit `trace`
is only present on the last `results` entry (and `linkBudget` only on the last entry when `numBits > 512`).

New fields:

```jsonc
{
  "distance_used_m": 6000.0, "grid_distance_m": 6000.0,
  "link": { "p_rx_dBm": -45.4, "noise_rms_dBm": -50.8, "sigma_I2": 0.1, "mean_ber": 0.04, "effective_ber": 0.09,
            "beam_blocked": false, "lateral_deviation_m": 0.01, "one_way_delay_s": 2e-05 },
  "sent_bits": [...], "first_pass_bits": [...],      // as received before any retransmission (errors included)
  "reassembled_bits": [...],                         // receiver buffer after all rounds; == sent_bits when final_check.ok
  "first_pass_bit_errors": 12, "segment_bytes_used": 4, "pad_bits": 0, "n_segments": 16,
  "n_rounds": 7, "retransmissionRounds": 6, "totalRetransmissions": 12, "efficiency": 0.57,
  "rounds": [
    { "round": 0, "kind": "first_pass", "n_resent": 16, "n_became_ok": 9, "became_ok": [ { "segment": 0, "bit_start": 0, "bit_end": 32, "bits": [...] } ],
      "still_failed": 7, "segments_ok_after": 9, "bit_errors_after": 18, "all_ok_after": false, "resent": [0,1,...] },
    { "round": 1, "kind": "retransmission", "n_resent": 7, "n_became_ok": 4, "became_ok": [...], "still_failed": 3, "...": "..." } ],
                                                     // middle rounds beyond 40 drop `resent` (detail_omitted); became_ok is always complete
  "final_check": { "crc_algorithm": "CRC-32 (IEEE 802.3)", "message_crc_sent": "CBF43926", "message_crc_received": "CBF43926", "ok": true,
                   "residual_errors": { "failed_segments": 0, "bit_errors": 0, "undetected_segments": 0 },
                   "retries_exhausted": false },
  "arq": { "segments": [...], "retries_per_region": {}, "retries_histogram": {}, "total_transmissions": 28, "retransmissions": 12,
           "efficiency": 0.57, "goodput_ratio": 0.3, "spurious_retransmissions": 0, "histories_truncated": false,
           "budget_exhausted": false, "rounds_truncated": false, "data_wire_bits": 0, "feedback_wire_bits": 0,
           "max_retries": 20, "segment_bytes": 4, "residual_errors": {}, "n_segments": 16 }
}
```

With too few retries (e.g. `maxRetries: 0` on a marginal link) `final_check.ok` is `false`, `residual_errors` lists the
failed segments / wrong bits and `message_crc_received != message_crc_sent`: the failure is reported, not hidden.

---------------------------------------------------------------------------------------------------

## CRC-32 change (integrity check)

The whole project now uses **CRC-32 (IEEE 802.3 / ISO-HDLC**: poly 0x04C11DB7, reflected 0xEDB88320, init and xorout
0xFFFFFFFF, refin/refout true; identical to `zlib.crc32`, check("123456789") = 0xCBF43926) instead of CRC-16/CCITT-FALSE.
Consequences:
- Every frame CRC field is 32 bits: `/api/send-data` frame = preamble | sync | length(16) | payload | CRC(32);
  ARQ segment = `seq(2) | len(1) | data | CRC(4)` (7 bytes overhead), ACK frame = 56 bits; duplex frame overhead = 9 bytes.
- `final_check.message_crc_sent` / `message_crc_received` are 8 upper-case hex digits; `crc_algorithm` is
  `"CRC-32 (IEEE 802.3)"`. `frame.crc_received` / `frame.crc_computed` (send-data) are integers up to 2^32-1.
- Wire sizes (bit_start/bit_end, slot lengths, throughput/efficiency) grow accordingly for the same payload.
- `engine.crc16_ccitt` / `validate_crc` remain as legacy helpers only; new API: `engine.crc32`, `engine.validate_crc32`.

---------------------------------------------------------------------------------------------------

## Hareketli verici: `POST /api/mobile-link`

A transmitter moving along a route sends OOK data to a **fixed receiver at the origin** `(0,0,0)`.
Implementation: `backend/mobile.py` (pure functions, no FastAPI) + endpoint in `backend/app.py`. SI units inside.

### Request (`MobileLinkParams`); every field optional

| field | bounds | default | meaning |
|---|---|---|---|
| `speedKmh` | > 0, <= 30000 | 500 | constant ground speed |
| `route` | `flyby` / `approach` / `orbit` | `flyby` | see Geometry |
| `trackHalfM` | > 0, <= 100000 | 2000 | half track length (ignored by `orbit`) |
| `offsetM` | 0..50000 | 1000 | lateral offset of the track; radius of `orbit` (then must be > 0) |
| `altitudeM` | 0..20000 | 300 | height above the receiver |
| `trackingMode` | `none` / `reactive` / `predictive` | `reactive` | see Tracking |
| `latencyMs` | 0..1000 | 5 | total tracking-loop delay tau |
| `rateErrorPct` | 0..100 | 1 | angular-rate estimation error, `predictive` only |
| `biasUrad` | 0..10000 | 0 | static boresight error |
| `jitterUrad` | 0..10000 | 50 | rms pointing jitter **per axis** |
| `laserPowerMw` | > 0, <= 100000 | 10 | |
| `wavelengthNm` | 200..10000 | 1550 | |
| `beamDivRad` | > 0, <= 0.1 | 0.001 | half angle, as in `linkBudget` |
| `beamDiamM` | > 0, <= 1 | 0.004 | |
| `receiverDiamM` | > 0, <= 10 | 0.1 | |
| `receiverSensitivityDbm` | -100..30 | -30 | power giving BER 1e-9 **at the chosen bit rate** |
| `weather` | clear/haze/fog/rain/snow/storm | `clear` | |
| `cn2` | 0..1e-10 | 1e-15 | constant along the path (used x 10) |
| `bitrateBps` | 1e3..1e12 | 1e9 | |
| `segmentBytes` | 1..65535 | 1024 | ARQ segment payload (+7 bytes framing overhead) |
| `payloadMB` | > 0, <= 1e9 | 100 | message size, 1 MB = 1e6 bytes |
| `nSamples` | 21..1000 | 241 | uniform time samples |
| `acquisitionS` | 0..3600 | 1 | acquisition time: no data during the first seconds of **every** contact window |

422 when the smallest slant range is below 10 m. Non-finite numbers -> 422.

### Geometry
- `flyby`: x from -trackHalfM to +trackHalfM; y = offsetM; z = altitudeM. Duration 2*trackHalfM/v.
- `approach`: x from -trackHalfM to 0, same y, z. Duration trackHalfM/v.
- `orbit`: one full circle, horizontal radius offsetM, z = altitudeM. Duration 2*pi*offsetM/v.

`u(t)` = unit vector transmitter -> receiver, `R` = slant range, `v_perp` = velocity component normal to `u`.
LOS rate = v_perp/R. Radial velocity = dR/dt. Doppler = -(dR/dt)/lambda (positive when approaching).
Point-ahead = 2*v_perp/c. Coherence time = sqrt(lambda*R)/v_perp (null if v_perp = 0).

### Tracking (angles computed from exact vectors, accurately for tiny angles: use atan2(|a x b|, a.b))
- `none`: the beam keeps the direction `u(T/2)`; error = angle(u(t), u(T/2)).
Here `tau = 1.2 * latencyMs` (worst case).

- `reactive`: beam points along `u(t-tau)`; error = angle(u(t), u(t-tau)) + point-ahead.
- `predictive`: beam points along normalize(u(t-tau) + tau*(1+rateErrorPct/100)*du/dt(t-tau)); point-ahead is compensated.

The route formula is evaluated for t < 0 too (tracking was already running before the pass).
Total error `e = tracking error + biasUrad + 3.717 * jitterUrad` (99.9 % Rayleigh radius, all collinear);
`total_error_rad` reports this value.

### Link and data
`linkBudget` (engine, `Cn2 = 10 * cn2`) is evaluated twice per sample: with `pointingErrorRad = 0` (aligned) and with
`min(e, 1.5 rad)`. The engine adds the residual pointing error (0.5 x divergence half angle), takes the worse of
1x / 1.2x divergence, 6 dB system loss and the 99.9 % scintillation fade.

- `p_rx_dBm` = `P_rx_dBm(e)`, at most 300 dB below the aligned value; `pointing_loss_dB` = aligned - `p_rx_dBm`;
  `link_margin_dB` = p_rx_dBm - sensitivity; `link_up` = margin > 0.
- BER uses the *mean* power (`p_rx_dBm + scintPenalty_dB`) with log-normal fading (`z <= -3.09`) through `ArqChannel`
  (noise = sensitivity - 10 log10(12)), so scintillation is not counted twice.
- Fading is constant during one frame: `frame_success` = E_z[(1-BER(z))^(8*(segmentBytes+7))] (Gauss-Hermite).
- Data flows only while margin > 0 and from `window start + acquisitionS` to the window end; elsewhere
  `goodput_bps` = 0. Otherwise `goodput_bps` = bitrate * segmentBytes/(segmentBytes+7) * frame_success.
- `delivered_bytes` = cumulative integral of goodput/8 over exactly those intervals (window edges are integration
  nodes, not rounded to samples). `summary.usable_time_s` = sum of `max(0, window - acquisitionS)`;
  `contact_time_s` stays the full window.

Sampling: the uniform grid is merged with points clustered geometrically around T/2, otherwise the
millisecond window of `none` would be missed. Samples are therefore **not equally spaced in time**.

### Response
```jsonc
{
  "samples": [ { "t": 0.0, "x": -2000.0, "y": 1000.0, "z": 300.0, "range_m": 2256.1,
      "los_rate_rad_s": 0.028, "radial_velocity_m_s": -123.1, "doppler_hz": 7.9e7,
      "point_ahead_rad": 4.3e-7, "tracking_error_rad": 1.4e-4, "total_error_rad": 1.4e-4,
      "pointing_loss_dB": 0.2, "p_rx_dBm": -26.0, "link_margin_dB": 4.0, "link_up": true,
      "ber": 1e-20, "frame_success": 1.0, "goodput_bps": 9.93e8, "delivered_bytes": 0.0,
      "coherence_time_s": 0.0009 } ],
  "summary": { "duration_s": 28.8, "min_range_m": 1044.0, "max_range_m": 2256.1,
      "max_los_rate_rad_s": 0.133, "max_doppler_hz": 7.9e7, "max_point_ahead_rad": 9.3e-7,
      "max_tracking_error_rad": 6.6e-4, "min_link_margin_dB": 3.1, "max_link_margin_dB": 12.0,
      "contact_time_s": 28.8, "contact_fraction": 1.0, "contact_windows": [[0.0, 28.8]],
      "delivered_bytes": 3.5e9, "mean_goodput_bps": 9.9e8,
      "payload_bytes": 1e8, "payload_completed": true, "payload_completion_time_s": 0.8,
      "max_tolerable_latency_s": 0.01 },
  "comparison": [ { "mode": "none", "contact_time_s": 0.0, "delivered_bytes": 0.0, "payload_completed": false } ],
  "meta": { "speed_m_s": 138.9 }
}
```
Numbers above only illustrate the shape. `comparison` always lists `none`, `reactive`, `predictive` in that order,
with all other parameters unchanged. `contact_time_s`/`contact_windows` interpolate the margin zero crossings
linearly. `payload_completion_time_s` is null when not completed (interpolated otherwise).
`max_tolerable_latency_s`: the largest `latencyMs` (in seconds) the user may enter in `reactive` mode: smallest over
the samples of `(e_max - bias - 3.717 jitter - point_ahead) / los_rate / 1.2`, floored at 0, where `e_max` is the largest
pointing error (before the residual) that keeps margin >= 0 for both divergences; null when some sample has no margin
even with perfect tracking, or when the LOS rate is zero everywhere.

### Not modelled
Aero-optics around the body, clouds, Cn2/extinction change with altitude, occlusion,
curved Earth. Jitter enters as a fixed 99.9 % pointing error, not as extra BER fluctuation.
