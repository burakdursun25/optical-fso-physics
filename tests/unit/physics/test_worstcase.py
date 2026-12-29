"""Pessimistic (worst-case) model, reports/pesimistik_model.md."""
import math
from statistics import NormalDist

import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend import arq, bitcheck, duplex, mobile, worstcase as wc
from backend.app import MobileLinkParams, app
from backend.engine import AtmosphereGrid, AtmosphericLoss
from backend.propagation3d import propagate_beam_3d, scintillation_index_from_rytov

client = TestClient(app)
linkBudget = AtmosphericLoss.linkBudget
CN2_SWEEP = np.logspace(-17, -10, 29)


def mob(**over):
    return mobile.simulate(MobileLinkParams(**over).model_dump())


# ---------------------------------------------------------------- constants
@pytest.mark.parametrize("weather,alpha", [("clear", 0.44), ("haze", 4.28), ("fog", 84.9),
                                           ("rain", 14.8), ("snow", 51.4), ("storm", 414.6)])
def test_weather_table(weather, alpha):
    got = AtmosphericLoss.absorptionLoss(1000.0, weather, 1550.0)["alpha_dB_km"]
    assert got == pytest.approx(alpha, rel=0.005)


def test_fade_margin_is_the_999_permille_log_normal_quantile():
    for sigma_I2 in (0.01, 0.3, 1.2):
        var = math.log1p(sigma_I2)
        fade_quantile = NormalDist(-0.5 * var, math.sqrt(var)).inv_cdf(0.001)
        assert wc.fade_margin_dB(sigma_I2) == pytest.approx(-10 / math.log(10) * fade_quantile, rel=1e-3)
    assert wc.fade_margin_dB(0.0) == 0.0
    assert wc.POINTING_LOSS_DB == pytest.approx(2.17, abs=0.005)


def test_grid_cn2_is_scaled_exactly_once():
    g = AtmosphereGrid(2, 2, 2, 100.0)
    g.applyThermalProfile("uniform", {"Cn2Level": "moderate", "windSpeed": 0.0})
    z = 50.0                                    # lowest cell centre
    nominal = 2.7e-16 * math.exp(-z / 1500.0) + 1e-15 * math.exp(-z / 100.0)
    assert g.getCn2(0, 0, 0) == pytest.approx(10 * nominal, rel=1e-2)


# ---------------------------------------------------------------- monotonicity
def assert_never_improves(power):
    assert all(b <= a + 1e-6 for a, b in zip(power, power[1:])), power


def test_more_turbulence_never_helps_even_in_saturation():
    sigma = [scintillation_index_from_rytov(s) for s in np.logspace(-3, 4, 300)]
    assert_never_improves([-s for s in sigma])
    for d in (500.0, 3000.0, 20000.0):
        eng = [linkBudget({"distance_m": d, "Cn2": c}) for c in CN2_SWEEP]
        assert_never_improves([b["P_rx_dBm"] for b in eng])
        assert_never_improves([-bitcheck.link_ber("none", d, cn2=c) for c in CN2_SWEEP])
        assert_never_improves([-arq.channel_from_link(distance_m=d, cn2=c).faded_mean_ber()
                               for c in CN2_SWEEP])
        dup = [duplex.link_budget(duplex.Terminal("A"), duplex.Terminal("B"), d, cn2=c)["budget"]
               for c in CN2_SWEEP]
        assert_never_improves([b["margin_dB"] for b in dup])
        assert_never_improves([-b["ber_faded_mean"] for b in dup])
    # the reported Rytov variance itself is not clamped
    assert linkBudget({"distance_m": 20000.0, "Cn2": 1e-10})["scintillation"]["sigma2_R"] > wc.RYTOV_PEAK


@pytest.mark.parametrize("div", [1e-5, 1e-3, 2e-2])
def test_larger_pointing_error_never_improves_margin(div):
    margins = [linkBudget({"distance_m": 2000.0, "beamDivRad": div, "pointingErrorRad": e})["linkMargin_dB"]
               for e in np.concatenate([[0.0], np.logspace(-6, math.log10(1.5), 80)])]
    assert_never_improves(margins)


@pytest.mark.parametrize("error", [0.0, 2e-4, 1e-3, 5e-3])
def test_link_budget_takes_the_worse_of_both_divergences(error):
    both = [AtmosphericLoss.geometricLoss(2000.0, 1e-3 * f, 0.1, 0.004, error + 0.5e-3 * f)["loss_dB"]
            for f in (1.0, 1.2)]
    got = linkBudget({"distance_m": 2000.0, "pointingErrorRad": error})["geometric"]["loss_dB"]
    assert got == pytest.approx(max(both))
    # aligned: the wide beam is worse; far off axis: the narrow one is
    assert (both[1] > both[0]) if error == 0.0 else True
    assert (both[0] > both[1]) if error == 5e-3 else True


def test_captured_fraction_is_the_worse_formula():
    for distance in (1.0, 10.0, 40.0, 1000.0):
        g = AtmosphericLoss.geometricLoss(distance, 1e-3, 0.1, 0.004)
        r = 0.1 / (0.004 + 2e-3 * distance)
        assert g["capturedFraction"] == pytest.approx(min(1.0, r * r, 1 - math.exp(-2 * r * r)))


# ---------------------------------------------------------------- margin > 0  <=>  BER <= 1e-9
@pytest.mark.parametrize("offset", [-0.05, 0.05])
def test_engine_and_send_data_margin_boundary(offset):
    sim = {"gridX": 10, "cellSize": 100, "laserPower_mW": 100}
    p_rx = client.post("/api/simulate", json=sim).json()["linkBudget"]["P_rx_dBm"]
    body = {"simParams": {**sim, "receiverSensitivity_dBm": p_rx - offset}, "numBits": 8}
    link = client.post("/api/send-data", json=body).json()["link"]
    ch = arq.ArqChannel(link["p_rx_dBm"], link["noise_rms_dBm"], link["sigma_I2"])
    assert link["sigma_I2"] > 0.01
    assert (ch.ber_from_z(0.0) <= 1e-9) == (offset > 0)


@pytest.mark.parametrize("offset", [-0.05, 0.05])
def test_duplex_margin_boundary(offset):
    a, b = duplex.Terminal("A"), duplex.Terminal("B")
    margin = duplex.link_budget(a, b, 800.0)["budget"]["margin_dB"]
    a.tx_power_dBm += offset - margin
    lk = duplex.link_budget(a, b, 800.0)
    assert lk["budget"]["margin_dB"] == pytest.approx(offset)
    assert lk["budget"]["viable"] == (offset > 0)
    assert (lk["channel"].ber_from_z(0.0) <= 1e-9) == (offset > 0)


def test_mobile_margin_boundary():
    # margin crosses zero during the pass.  The equivalence holds for the BER in the design
    # fade; the sample field `ber` is the fading average, which also holds the deeper tail.
    cfg = MobileLinkParams(laserPowerMw=300, nSamples=1000).model_dump()
    res = mobile.simulate(cfg)
    margins = [s["link_margin_dB"] for s in res["samples"]]
    assert min(margins) < -1 and max(margins) > 0.2
    noise = cfg["receiverSensitivityDbm"] - 10 * math.log10(12)
    for s in res["samples"]:
        b = mobile.engine_budget(cfg, s["range_m"])
        ch = arq.ArqChannel(s["p_rx_dBm"] + b["scintPenalty_dB"], noise,
                            scintillation_index_from_rytov(b["scintillation"]["sigma2_R"]))
        assert ch.faded_power_dBm(0.0) == pytest.approx(s["p_rx_dBm"])
        if abs(s["link_margin_dB"]) > 0.002:            # SNR 144 is BER 0.99e-9, not 1e-9
            assert (ch.ber_from_z(0.0) <= 1e-9) == (s["link_margin_dB"] > 0), s
        assert s["link_up"] == (s["link_margin_dB"] > 0)
        assert s["link_up"] or s["goodput_bps"] == 0


# ---------------------------------------------------------------- acquisition time
def test_acquisition_time_is_integrated_exactly_at_the_window_edges():
    rate = 1e9 * 1024 / 1031 / 8
    base = mob(laserPowerMw=1000, acquisitionS=0)["summary"]["delivered_bytes"]
    assert base == pytest.approx(rate * 28.8, rel=1e-6)
    for acq in (0.123, 5.0, 28.0, 30.0):
        res = mob(laserPowerMw=1000, acquisitionS=acq)
        s = res["summary"]
        assert s["contact_time_s"] == pytest.approx(28.8)
        assert s["usable_time_s"] == pytest.approx(max(0.0, 28.8 - acq))
        assert s["delivered_bytes"] == pytest.approx(rate * max(0.0, 28.8 - acq), rel=1e-5, abs=1e-6)
        values = [x["delivered_bytes"] for x in res["samples"]]
        assert values == sorted(values)
        for x in res["samples"]:
            assert x["delivered_bytes"] == pytest.approx(rate * max(0.0, x["t"] - acq), rel=1e-5, abs=1e-3)
            assert (x["goodput_bps"] > 0) == (x["t"] >= acq)
    # every window pays the acquisition time again
    win = mob(laserPowerMw=300)["summary"]
    assert win["usable_time_s"] == pytest.approx(
        sum(max(0.0, b - a - 1.0) for a, b in win["contact_windows"]))
    assert 0 < win["usable_time_s"] < win["contact_time_s"]


def test_max_tolerable_latency_uses_the_user_latency_scale():
    res = mob(laserPowerMw=1000)
    tau = res["summary"]["max_tolerable_latency_s"] * 1000
    assert mob(laserPowerMw=1000, latencyMs=tau * 0.99)["summary"]["min_link_margin_dB"] > 0
    assert mob(laserPowerMw=1000, latencyMs=tau * 1.01)["summary"]["min_link_margin_dB"] < 0


# ---------------------------------------------------------------- fade counted once
def test_scintillation_fade_is_not_counted_twice():
    link = bitcheck.link_power_dBm("none", 700.0)
    fade = bitcheck.scint_fade_dB(700.0)
    assert arq.channel_from_link(distance_m=700.0).faded_power_dBm(0.0) == pytest.approx(link["p_rx_dBm"] - fade)
    rep = bitcheck.run_link_check("x", 700.0)["link"]
    assert rep["p_rx_dBm"] == pytest.approx(link["p_rx_dBm"] - fade) and rep["fade_margin_dB"] == fade
    sim = {"gridX": 10, "cellSize": 100, "laserPower_mW": 100}
    budget = client.post("/api/simulate", json=sim).json()["linkBudget"]
    sent = client.post("/api/send-data", json={"simParams": sim, "numBits": 8}).json()["link"]
    ch = arq.ArqChannel(sent["p_rx_dBm"], sent["noise_rms_dBm"], sent["sigma_I2"])
    assert ch.faded_power_dBm(0.0) == pytest.approx(budget["P_rx_dBm"])


# ---------------------------------------------------------------- strictly worse than nominal
# Reference values computed with the code of branch `optimistic` (commit 6657ae3).
@pytest.mark.parametrize("params,nominal", [
    ({}, -37.972), ({"distance_m": 500.0}, -10.6803), ({"distance_m": 2000.0, "weather": "haze"}, -27.1413),
    ({"distance_m": 300.0, "weather": "fog"}, -16.1483), ({"distance_m": 1000.0, "weather": "rain"}, -23.0846),
    ({"distance_m": 1000.0, "weather": "snow", "pointingErrorRad": 5e-4}, -39.2475)])
def test_engine_is_worse_than_nominal(params, nominal):
    assert linkBudget(params)["P_rx_dBm"] < nominal - 6


@pytest.mark.parametrize("preset,distance,nominal", [
    ("none", 100.0, 6.3754), ("none", 3000.0, -20.0213), ("keplerian_telescope", 6000.0, -12.7783),
    ("diverging", 1000.0, -50.2344)])
def test_bitcheck_is_worse_than_nominal(preset, distance, nominal):
    assert bitcheck.run_link_check("x", distance, preset)["link"]["p_rx_dBm"] < nominal - 6


@pytest.mark.parametrize("kw,p_nominal,ber_nominal", [
    ({}, -10.1187, 4.17768e-51), ({"distance_m": 3000.0}, -20.0213, 0.00116958),
    ({"preset": "keplerian_telescope", "distance_m": 6000.0}, -12.7783, 5.52816e-06)])
def test_arq_is_worse_than_nominal(kw, p_nominal, ber_nominal):
    ch = arq.channel_from_link(**kw)
    assert ch.p_rx_dBm < p_nominal - 6 and ch.faded_mean_ber() > ber_nominal


@pytest.mark.parametrize("distance,weather,nominal", [
    (500.0, "clear", 15.0766), (2000.0, "clear", 2.9024), (1000.0, "haze", 7.7515)])
def test_duplex_is_worse_than_nominal(distance, weather, nominal):
    a, b = duplex.Terminal("A"), duplex.Terminal("B", wavelength_nm=1310)
    assert duplex.link_budget(a, b, distance, weather)["budget"]["margin_dB"] < nominal - 6


@pytest.mark.parametrize("level,weather,nominal_loss", [
    ("weak", "clear", 21.0176), ("moderate", "haze", 25.035), ("strong", "rain", 38.5288)])
def test_propagation3d_is_worse_than_nominal(level, weather, nominal_loss):
    g = AtmosphereGrid(30, 6, 6, 100.0)
    g.applyThermalProfile("gradient", {"Cn2Level": level})
    s = propagate_beam_3d(g, (0, 300, 300), (3000, 300, 300), weather=weather, n_samples=40)["summary"]
    assert s["system_loss_dB"] == pytest.approx(wc.SYSTEM_LOSS_DB + wc.POINTING_LOSS_DB, abs=1e-4)
    assert s["power_at_rx_dB"] > nominal_loss + 8


@pytest.mark.parametrize("over,margin,delivered,contact", [
    ({}, 3.9782, 3575557710.9, 28.8), ({"laserPowerMw": 1000.0}, 23.9782, 3575557710.96, 28.8),
    ({"route": "orbit", "weather": "haze", "laserPowerMw": 1000.0}, 27.0486, 5616472918.6, 45.2389)])
def test_mobile_is_worse_than_nominal(over, margin, delivered, contact):
    s = mob(**over)["summary"]
    assert s["min_link_margin_dB"] < margin - 6
    assert s["delivered_bytes"] < delivered
    assert s["contact_time_s"] <= contact + 1e-3


def test_clear_air_never_drops_below_the_nominal_value_in_the_infrared():
    for wavelength in (1550.0, 3000.0, 10000.0):
        assert AtmosphericLoss.absorptionLoss(1000.0, "clear", wavelength)["alpha_dB_km"] >= 0.2
