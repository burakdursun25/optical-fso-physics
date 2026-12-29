"""Moving-transmitter FSO link to a fixed receiver at the origin (POST /api/mobile-link).

SI units inside.  Contract and model limits: reports/api_contract_v2.md.
"""
from __future__ import annotations

import math

import numpy as np

from backend.arq import SEG_OVERHEAD_BYTES, ArqChannel, _hermegauss_weights
from backend.engine import AtmosphericLoss
from backend.propagation3d import scintillation_index_from_rytov

C = 299_792_458.0
MODES = ("none", "reactive", "predictive")
MIN_RANGE_M = 10.0
MAX_DURATION_S = 1e9      # keeps delivered-byte integrals finite for near-zero speeds
MAX_LOSS_DB = 300.0
CLUSTER_POINTS = 300      # per side of T/2; ~6 % spacing resolves the edges of a millisecond contact


def state(cfg, t):
    """Transmitter position and velocity, arrays of shape (len(t), 3); valid for t < 0 too."""
    v = cfg["speedKmh"] / 3.6
    t = np.asarray(t, dtype=float)
    zero = np.zeros_like(t)
    alt = np.full_like(t, cfg["altitudeM"])
    if cfg["route"] == "orbit":
        r = cfg["offsetM"]
        a = v * t / r
        pos = np.stack([r * np.cos(a), r * np.sin(a), alt], axis=-1)
        vel = np.stack([-v * np.sin(a), v * np.cos(a), zero], axis=-1)
    else:
        pos = np.stack([v * t - cfg["trackHalfM"], np.full_like(t, cfg["offsetM"]), alt], axis=-1)
        vel = np.stack([np.full_like(t, v), zero, zero], axis=-1)
    return pos, vel


def duration_s(cfg):
    v = cfg["speedKmh"] / 3.6
    if cfg["route"] == "orbit":
        if cfg["offsetM"] <= 0:
            raise ValueError("orbit needs offsetM > 0")
        length = 2.0 * math.pi * cfg["offsetM"]
    else:
        length = cfg["trackHalfM"] * (2.0 if cfg["route"] == "flyby" else 1.0)
    if not length <= v * MAX_DURATION_S:
        raise ValueError("speed too low: the pass would exceed %g s" % MAX_DURATION_S)
    return length / v


def sample_times(duration, n):
    """Uniform grid plus points clustered geometrically around T/2, where mode `none`
    is only in contact for milliseconds or less."""
    half = 0.5 * duration
    d = np.geomspace(half * 1e-8, half, CLUSTER_POINTS)
    t = np.concatenate([np.linspace(0.0, duration, n), [half], half - d, half + d])
    return np.unique(np.clip(t, 0.0, duration))


def _unit(a):
    return a / np.linalg.norm(a, axis=-1, keepdims=True)


def _angle(a, b):
    # atan2 form stays accurate for microradian angles, unlike acos(a.b)
    return np.arctan2(np.linalg.norm(np.cross(a, b), axis=-1), np.sum(a * b, axis=-1))


def tracking_error(cfg, mode, t, duration):
    u = _unit(-state(cfg, t)[0])
    if mode == "none":
        return _angle(u, _unit(-state(cfg, [0.5 * duration])[0]))
    tau = cfg["latencyMs"] / 1000.0
    pos, vel = state(cfg, t - tau)
    rng = np.linalg.norm(pos, axis=-1, keepdims=True)
    u_old = -pos / rng
    if mode == "reactive":
        # the beam must also lead the receiver by the round-trip point-ahead angle
        return _angle(u, u_old) + point_ahead(*state(cfg, t))
    du = -(vel - u_old * np.sum(u_old * vel, axis=-1, keepdims=True)) / rng
    return _angle(u, _unit(u_old + tau * (1.0 + cfg["rateErrorPct"] / 100.0) * du))


def los_rate(pos, vel):
    return np.linalg.norm(np.cross(pos, vel), axis=-1) / np.sum(pos * pos, axis=-1)


def point_ahead(pos, vel):
    return 2.0 * los_rate(pos, vel) * np.linalg.norm(pos, axis=-1) / C


def aligned_budgets(cfg, ranges):
    """Engine link budget with zero pointing error at each range (independent of tracking)."""
    return [AtmosphericLoss.linkBudget({
        "distance_m": float(r), "laserPower_W": cfg["laserPowerMw"] / 1000.0,
        "weather": cfg["weather"], "wavelengthNm": cfg["wavelengthNm"],
        "beamDivRad": cfg["beamDivRad"], "beamDiamM": cfg["beamDiamM"],
        "receiverDiamM": cfg["receiverDiamM"], "Cn2": cfg["cn2"], "pointingErrorRad": 0.0,
        "receiverSensitivity_dBm": cfg["receiverSensitivityDbm"]}) for r in ranges]


def pointing_loss_dB(r, w, error, jitter):
    """Mean loss of exp(-2 rho^2/w^2) for a static offset plus Gaussian jitter (rms per axis)."""
    if error >= math.pi / 2:
        return MAX_LOSS_DB
    d, s = r * math.tan(error), r * jitter
    den = w * w + 4.0 * s * s
    loss = 10.0 * math.log10(den / (w * w)) + 10.0 / math.log(10.0) * 2.0 * d * d / den
    return min(loss, MAX_LOSS_DB)


def contact_windows(t, margin):
    """Intervals with margin > 0, edges linearly interpolated at the zero crossings."""
    windows, start = [], t[0] if margin[0] > 0 else None
    for i in range(1, len(t)):
        a, b = margin[i - 1], margin[i]
        if (a > 0) != (b > 0):
            x = t[i - 1] + (t[i] - t[i - 1]) * a / (a - b)
            if b > 0:
                start = x
            else:
                windows.append([start, x])
                start = None
    if start is not None:
        windows.append([start, t[-1]])
    return windows


def link_series(cfg, t, ranges, budgets, errors):
    """Per-sample link and data quantities for one tracking mode."""
    bias, jitter = cfg["biasUrad"] * 1e-6, cfg["jitterUrad"] * 1e-6
    sens = cfg["receiverSensitivityDbm"]
    noise = sens - 10.0 * math.log10(12.0)       # SNR 144 at sensitivity, i.e. BER 1e-9
    frame_bits = 8 * (cfg["segmentBytes"] + SEG_OVERHEAD_BYTES)
    payload_frac = cfg["segmentBytes"] / (cfg["segmentBytes"] + SEG_OVERHEAD_BYTES)
    nodes, weights = _hermegauss_weights(40)
    rows = []
    for r, b, err in zip(ranges, budgets, errors):
        total = float(err) + bias
        loss = pointing_loss_dB(float(r), 0.5 * b["geometric"]["beamDiamAtReceiver"], total, jitter)
        p_rx = b["P_rx_dBm"] - loss
        # mean power for the fading channel: the 95 % scintillation penalty must not count twice
        ch = ArqChannel(p_rx_dBm=p_rx + b["scintPenalty_dB"], noise_rms_dBm=noise,
                        sigma_I2=scintillation_index_from_rytov(b["scintillation"]["sigma2_R"]))
        bers = [ch.ber_from_z(z) for z in nodes]
        ber = sum(w * e for w, e in zip(weights, bers))
        ok = sum(w * math.exp(frame_bits * math.log1p(-e)) for w, e in zip(weights, bers) if e < 1.0)
        ok = min(1.0, ok)
        rows.append({"tracking_error_rad": float(err), "total_error_rad": total,
                     "pointing_loss_dB": loss, "p_rx_dBm": p_rx, "link_margin_dB": p_rx - sens,
                     "link_up": p_rx - sens > 0, "ber": ber, "frame_success": ok,
                     "goodput_bps": cfg["bitrateBps"] * payload_frac * ok})
    rate = np.array([row["goodput_bps"] for row in rows]) / 8.0
    delivered = np.concatenate([[0.0], np.cumsum(0.5 * (rate[1:] + rate[:-1]) * np.diff(t))])
    for row, d in zip(rows, delivered):
        row["delivered_bytes"] = float(d)
    return rows


def link_totals(cfg, t, rows):
    times = [float(x) for x in t]
    delivered = [row["delivered_bytes"] for row in rows]
    windows = contact_windows(times, [row["link_margin_dB"] for row in rows])
    contact = sum(b - a for a, b in windows)
    payload = cfg["payloadMB"] * 1e6
    done = delivered[-1] >= payload
    return {
        "contact_time_s": contact, "contact_fraction": min(1.0, contact / times[-1]),
        "contact_windows": windows, "delivered_bytes": delivered[-1],
        "payload_completed": done,
        "payload_completion_time_s": float(np.interp(payload, delivered, times)) if done else None,
    }


def max_tolerable_latency(cfg, ranges, budgets, omega, ahead):
    """Largest reactive latency keeping margin >= 0 at every sample (error ~ omega * tau)."""
    bias, jitter = cfg["biasUrad"] * 1e-6, cfg["jitterUrad"] * 1e-6
    best = math.inf
    for r, b, w_los, pa in zip(ranges, budgets, omega, ahead):
        r, w = float(r), 0.5 * b["geometric"]["beamDiamAtReceiver"]
        spare = b["P_rx_dBm"] - cfg["receiverSensitivityDbm"]
        if pointing_loss_dB(r, w, bias, jitter) > spare:
            return None
        s = r * jitter
        den = w * w + 4.0 * s * s
        d2 = (spare - 10.0 * math.log10(den / (w * w))) * math.log(10.0) / 10.0 * den / 2.0
        e_max = math.atan(math.sqrt(max(0.0, d2)) / r)
        if w_los > 0:
            best = min(best, max(0.0, (e_max - bias - float(pa)) / float(w_los)))
    return best if math.isfinite(best) else None


def simulate(cfg):
    """`cfg` holds the MobileLinkParams fields."""
    duration = duration_s(cfg)
    t = sample_times(duration, cfg["nSamples"])
    pos, vel = state(cfg, t)
    ranges = np.linalg.norm(pos, axis=1)
    if ranges.min() < MIN_RANGE_M:
        raise ValueError("slant range drops below %g m" % MIN_RANGE_M)
    speed = cfg["speedKmh"] / 3.6
    wavelength = cfg["wavelengthNm"] * 1e-9
    omega = los_rate(pos, vel)
    radial = np.sum(pos * vel, axis=1) / ranges
    doppler = -radial / wavelength
    ahead = point_ahead(pos, vel)
    budgets = aligned_budgets(cfg, ranges)

    series = {m: link_series(cfg, t, ranges, budgets, tracking_error(cfg, m, t, duration))
              for m in MODES}
    totals = {m: link_totals(cfg, t, series[m]) for m in MODES}

    samples = []
    for i, row in enumerate(series[cfg["trackingMode"]]):
        v_perp = float(omega[i] * ranges[i])
        samples.append(dict(
            row, t=float(t[i]), x=float(pos[i, 0]), y=float(pos[i, 1]), z=float(pos[i, 2]),
            range_m=float(ranges[i]), los_rate_rad_s=float(omega[i]),
            radial_velocity_m_s=float(radial[i]), doppler_hz=float(doppler[i]),
            point_ahead_rad=float(ahead[i]),
            coherence_time_s=math.sqrt(wavelength * ranges[i]) / v_perp if v_perp > 0 else None))

    chosen = totals[cfg["trackingMode"]]
    margins = [s["link_margin_dB"] for s in samples]
    summary = dict(
        chosen, duration_s=duration, min_range_m=float(ranges.min()),
        max_range_m=float(ranges.max()), max_los_rate_rad_s=float(omega.max()),
        max_doppler_hz=float(np.abs(doppler).max()), max_point_ahead_rad=float(ahead.max()),
        max_tracking_error_rad=max(s["tracking_error_rad"] for s in samples),
        min_link_margin_dB=min(margins), max_link_margin_dB=max(margins),
        mean_goodput_bps=chosen["delivered_bytes"] * 8.0 / duration,
        payload_bytes=cfg["payloadMB"] * 1e6,
        max_tolerable_latency_s=max_tolerable_latency(cfg, ranges, budgets, omega, ahead))
    comparison = [{"mode": m, "contact_time_s": totals[m]["contact_time_s"],
                   "delivered_bytes": totals[m]["delivered_bytes"],
                   "payload_completed": totals[m]["payload_completed"]} for m in MODES]
    return {"samples": samples, "summary": summary, "comparison": comparison,
            "meta": {"speed_m_s": speed}}
