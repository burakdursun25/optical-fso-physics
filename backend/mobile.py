"""Moving-transmitter FSO link to a fixed receiver at the origin (POST /api/mobile-link).

SI units inside.  Contract and model limits: reports/api_contract_v2.md.
Pessimistic mode (reports/pesimistik_model.md): 99.9 % jitter, latency x LATENCY_FACTOR,
acquisition time at the start of every contact window, no data while margin <= 0.
Optimistic mode: mean jitter pointing loss, no acquisition time, data integrated over all samples.
"""
from __future__ import annotations

import math

import numpy as np

from backend import worstcase as wc
from backend.arq import SEG_OVERHEAD_BYTES, ArqChannel, _hermegauss_weights
from backend.engine import AtmosphericLoss
from backend.propagation3d import scintillation_index_from_rytov

C = 299_792_458.0
MODES = ("none", "reactive", "predictive")
MIN_RANGE_M = 10.0
MAX_DURATION_S = 1e9      # keeps delivered-byte integrals finite for near-zero speeds
MAX_LOSS_DB = 300.0
MAX_ERROR_RAD = 1.5       # keeps tan() of the pointing error monotone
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
    tau = cfg["latencyMs"] / 1000.0 * wc.LATENCY_FACTOR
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


def engine_budget(cfg, r, pointing_error_rad=0.0):
    """Engine link budget (current mode) at range r; cfg["cn2"] is nominal."""
    return AtmosphericLoss.linkBudget({
        "distance_m": float(r), "laserPower_W": cfg["laserPowerMw"] / 1000.0,
        "weather": cfg["weather"], "wavelengthNm": cfg["wavelengthNm"],
        "beamDivRad": cfg["beamDivRad"], "beamDiamM": cfg["beamDiamM"],
        "receiverDiamM": cfg["receiverDiamM"], "Cn2": cfg["cn2"] * wc.CN2_FACTOR,
        "pointingErrorRad": pointing_error_rad,
        "receiverSensitivity_dBm": cfg["receiverSensitivityDbm"]})


def aligned_budgets(cfg, ranges):
    """Budget with zero tracking error at each range (the residual error is included)."""
    return [engine_budget(cfg, r) for r in ranges]


def pointing_loss_dB(r, w, error, jitter):
    """Optimistic mode: mean loss of exp(-2 rho^2/w^2) for a static offset plus Gaussian jitter
    (rms per axis)."""
    if error >= math.pi / 2:
        return MAX_LOSS_DB
    d, s = r * math.tan(error), r * jitter
    den = w * w + 4.0 * s * s
    loss = 10.0 * math.log10(den / (w * w)) + 10.0 / math.log(10.0) * 2.0 * d * d / den
    return min(loss, MAX_LOSS_DB)


def fixed_error_rad(cfg):
    """Bias plus the 99.9 % jitter radius, both collinear with the tracking error."""
    return (cfg["biasUrad"] + wc.JITTER_QUANTILE * cfg["jitterUrad"]) * 1e-6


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


def data_volume(t, margin, rate, windows, acquisition):
    """Integrate the byte rate over [start + acquisition, end] of every contact window.
    Returns knot arrays (time, cumulative bytes); window edges are knots, so nothing is smeared
    over a sample interval.  The rate at an edge is that of the nearest sample inside."""
    knot_t, knot_d, total = [t[0]], [0.0], 0.0
    for a, b in windows:
        start = a + acquisition
        if start >= b:
            continue
        inside = (t >= a) & (t <= b) & (margin > 0)
        seg = np.concatenate([[start], t[(t > start) & (t < b)], [b]])
        r = np.interp(seg, t[inside], rate[inside])
        cum = total + np.concatenate([[0.0], np.cumsum(0.5 * (r[1:] + r[:-1]) * np.diff(seg))])
        knot_t.extend(seg)
        knot_d.extend(cum)
        total = cum[-1]
    knot_t.append(t[-1])
    knot_d.append(total)
    return np.array(knot_t), np.array(knot_d)


def link_series(cfg, t, ranges, budgets, errors):
    """Per-sample link and data quantities for one tracking mode: (rows, data knots)."""
    sens = cfg["receiverSensitivityDbm"]
    noise = sens - 10.0 * math.log10(12.0)       # SNR 144 at sensitivity, i.e. BER 1e-9
    frame_bits = 8 * (cfg["segmentBytes"] + SEG_OVERHEAD_BYTES)
    payload_frac = cfg["segmentBytes"] / (cfg["segmentBytes"] + SEG_OVERHEAD_BYTES)
    nodes, weights = _hermegauss_weights(40)
    pessimistic = wc.is_pessimistic()
    bias, jitter = cfg["biasUrad"] * 1e-6, cfg["jitterUrad"] * 1e-6
    extra = fixed_error_rad(cfg) if pessimistic else bias
    rows = []
    for r, b, err in zip(ranges, budgets, errors):
        total = float(err) + extra
        if pessimistic:
            p_rx = max(engine_budget(cfg, r, min(total, MAX_ERROR_RAD))["P_rx_dBm"],
                       b["P_rx_dBm"] - MAX_LOSS_DB)
            loss = b["P_rx_dBm"] - p_rx
        else:
            loss = pointing_loss_dB(float(r), 0.5 * b["geometric"]["beamDiamAtReceiver"], total, jitter)
            p_rx = b["P_rx_dBm"] - loss
        # mean power for the fading channel: the scintillation penalty must not count twice
        ch = ArqChannel(p_rx_dBm=p_rx + b["scintPenalty_dB"], noise_rms_dBm=noise,
                        sigma_I2=scintillation_index_from_rytov(b["scintillation"]["sigma2_R"]))
        bers = [ch.ber_from_z(z) for z in nodes]
        ber = sum(w * e for w, e in zip(weights, bers))
        ok = sum(w * math.exp(frame_bits * math.log1p(-e)) for w, e in zip(weights, bers) if e < 1.0)
        ok = min(1.0, ok)
        rows.append({"tracking_error_rad": float(err), "total_error_rad": total,
                     "pointing_loss_dB": loss, "p_rx_dBm": p_rx,
                     "link_margin_dB": p_rx - sens, "link_up": p_rx - sens > 0, "ber": ber,
                     "frame_success": ok, "goodput_bps": cfg["bitrateBps"] * payload_frac * ok})
    t = np.asarray(t, dtype=float)
    margin = np.array([row["link_margin_dB"] for row in rows])
    windows = contact_windows([float(x) for x in t], list(margin))
    rate = np.array([row["goodput_bps"] for row in rows]) / 8.0
    if not pessimistic:
        delivered = np.concatenate([[0.0], np.cumsum(0.5 * (rate[1:] + rate[:-1]) * np.diff(t))])
        for row, d in zip(rows, delivered):
            row["delivered_bytes"] = float(d)
        return rows, (t, delivered)
    knot_t, knot_d = data_volume(t, margin, rate, windows, cfg["acquisitionS"])
    for row, ti, d in zip(rows, t, np.interp(t, knot_t, knot_d)):
        row["delivered_bytes"] = float(d)
        if not (row["link_up"] and any(a + cfg["acquisitionS"] <= ti <= b for a, b in windows)):
            row["goodput_bps"] = 0.0
    return rows, (knot_t, knot_d)


def link_totals(cfg, t, rows, knots):
    times = [float(x) for x in t]
    knot_t, knot_d = knots
    windows = contact_windows(times, [row["link_margin_dB"] for row in rows])
    contact = sum(b - a for a, b in windows)
    acquisition = cfg["acquisitionS"] if wc.is_pessimistic() else 0.0
    usable = sum(max(0.0, b - a - acquisition) for a, b in windows)
    delivered = float(knot_d[-1])
    payload = cfg["payloadMB"] * 1e6
    done = delivered >= payload
    return {
        "contact_time_s": contact, "contact_fraction": min(1.0, contact / times[-1]),
        "contact_windows": windows, "usable_time_s": usable, "delivered_bytes": delivered,
        "payload_completed": done,
        "payload_completion_time_s": float(np.interp(payload, knot_d, knot_t)) if done else None,
    }


def _max_latency_nominal(cfg, ranges, budgets, omega, ahead):
    """Optimistic max_tolerable_latency (mean jitter loss)."""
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


def max_tolerable_latency(cfg, ranges, budgets, omega, ahead):
    """Largest reactive `latencyMs` (in s, before LATENCY_FACTOR) keeping margin >= 0 at every
    sample, for both divergence endpoints (error ~ omega * tau)."""
    if not wc.is_pessimistic():
        return _max_latency_nominal(cfg, ranges, budgets, omega, ahead)
    fixed = fixed_error_rad(cfg)
    best = math.inf
    for r, b, w_los, pa in zip(ranges, budgets, omega, ahead):
        r = float(r)
        # geometric (capture + pointing) loss the link can afford
        allowed = b["P_rx_dBm"] + b["geometric"]["loss_dB"] - cfg["receiverSensitivityDbm"]
        e_max = math.inf
        for f in (1.0, wc.DIVERGENCE_FACTOR):
            div = cfg["beamDivRad"] * f
            geo = AtmosphericLoss.geometricLoss(r, div, cfg["receiverDiamM"], cfg["beamDiamM"])
            spare = allowed - geo["loss_dB"]
            if spare < 0:
                return None
            d_max = 0.5 * geo["beamDiamAtReceiver"] * math.sqrt(spare * math.log(10.0) / 20.0)
            e_max = min(e_max, math.atan(d_max / r) - wc.RESIDUAL_POINTING * div)
        if fixed > e_max:
            return None
        if w_los > 0:
            best = min(best, max(0.0, (e_max - fixed - float(pa)) / float(w_los)))
    return best / wc.LATENCY_FACTOR if math.isfinite(best) else None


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

    series, totals = {}, {}
    for m in MODES:
        series[m], knots = link_series(cfg, t, ranges, budgets, tracking_error(cfg, m, t, duration))
        totals[m] = link_totals(cfg, t, series[m], knots)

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
