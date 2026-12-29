import math

import numpy as np
import pytest

from backend import mobile
from backend.app import MobileLinkParams
from backend.engine import AtmosphericLoss

C = 299_792_458.0
V = 500.0 / 3.6
R0 = math.hypot(1000.0, 300.0)          # default flyby closest approach
T = 4000.0 / V


def run(**over):
    return mobile.simulate(MobileLinkParams(**over).model_dump())


def at(res, t):
    return min(res["samples"], key=lambda s: abs(s["t"] - t))


def budget(distance, error=0.0):
    return AtmosphericLoss.linkBudget({
        "distance_m": distance, "laserPower_W": 0.01, "weather": "clear", "wavelengthNm": 1550.0,
        "beamDivRad": 0.001, "beamDiamM": 0.004, "receiverDiamM": 0.1, "Cn2": 1e-15,
        "pointingErrorRad": error, "receiverSensitivity_dBm": -30.0})


def test_los_rate_point_ahead_and_range_at_closest_approach():
    res = run()
    s = at(res, T / 2)
    assert s["range_m"] == pytest.approx(R0)
    assert s["los_rate_rad_s"] == pytest.approx(V / R0)
    assert s["point_ahead_rad"] == pytest.approx(2 * V / C)
    assert res["summary"]["duration_s"] == pytest.approx(28.8)


def test_doppler_sign_and_maximum():
    res = run()
    r_start = math.sqrt(2000.0 ** 2 + R0 ** 2)
    expected = V * (2000.0 / r_start) / 1550e-9
    assert res["samples"][0]["doppler_hz"] == pytest.approx(expected)
    assert res["samples"][-1]["doppler_hz"] == pytest.approx(-expected)
    assert res["samples"][0]["radial_velocity_m_s"] < 0
    assert res["summary"]["max_doppler_hz"] == pytest.approx(expected)


def test_reactive_error_is_omega_tau_and_predictive_is_much_smaller():
    reactive = at(run(), T / 2)["tracking_error_rad"]
    assert reactive == pytest.approx(V / R0 * 0.005 + 2 * V / C, rel=1e-4)
    predictive = at(run(trackingMode="predictive", rateErrorPct=0), T / 2)["tracking_error_rad"]
    assert predictive < reactive / 100


def test_zero_jitter_loss_matches_engine_pointing_error():
    res = run(jitterUrad=0, biasUrad=200, latencyMs=8)
    for s in res["samples"][::37]:
        assert s["total_error_rad"] == pytest.approx(s["tracking_error_rad"] + 2e-4)
        assert s["p_rx_dBm"] == pytest.approx(
            budget(s["range_m"], s["total_error_rad"])["P_rx_dBm"], abs=1e-9)


@pytest.mark.parametrize("error,jitter", [(0.0, 3e-4), (8e-4, 3e-4), (1.5e-3, 5e-4)])
def test_jitter_average_matches_monte_carlo(error, jitter):
    r, w = 1000.0, 1.0
    rng = np.random.default_rng(1)
    x = r * math.tan(error) + rng.normal(0, r * jitter, 2_000_000)
    y = rng.normal(0, r * jitter, 2_000_000)
    mc = -10 * math.log10(np.mean(np.exp(-2 * (x * x + y * y) / w ** 2)))
    assert mobile.pointing_loss_dB(r, w, error, jitter) == pytest.approx(mc, abs=0.02)


@pytest.mark.parametrize("n", [21, 100, 1000])
def test_fixed_beam_contact_window_is_found_at_any_sample_count(n):
    margin = budget(R0)["P_rx_dBm"] + 30.0
    half_width = (0.004 + 2 * 0.001 * R0) / 2
    # loss = (20/ln10) (d/W)^2 = margin, and the target moves d = v dt past the beam
    expected = 2 * half_width * math.sqrt(margin * math.log(10) / 20) / V
    res = run(trackingMode="none", jitterUrad=0, nSamples=n)
    assert expected < 0.03
    assert res["summary"]["contact_time_s"] == pytest.approx(expected, rel=0.01)
    assert len(res["summary"]["contact_windows"]) == 1


def test_orbit_has_constant_range_and_error():
    res = run(route="orbit")
    assert res["summary"]["duration_s"] == pytest.approx(2 * math.pi * 1000 / V)
    assert [s["range_m"] for s in res["samples"]] == pytest.approx([R0] * len(res["samples"]))
    errors = [s["tracking_error_rad"] for s in res["samples"]]
    assert errors == pytest.approx([errors[0]] * len(errors), rel=1e-6)
    assert max(abs(s["doppler_hz"]) for s in res["samples"]) < 1.0


def test_approach_duration_and_positive_doppler():
    res = run(route="approach")
    assert res["summary"]["duration_s"] == pytest.approx(14.4)
    assert all(s["doppler_hz"] > 0 for s in res["samples"][:-1])
    assert res["samples"][-1]["x"] == pytest.approx(0.0, abs=1e-9)


def test_contact_windows_interpolate_zero_crossings():
    assert mobile.contact_windows([0, 1, 2, 3, 4], [-1, 1, 3, -1, 2]) == [
        [0.5, 2.75], [pytest.approx(3 + 1 / 3), 4]]
    assert mobile.contact_windows([0, 1], [-1, -2]) == []


def test_payload_completion_time_on_an_error_free_link():
    s = run()["summary"]
    assert s["payload_completion_time_s"] == pytest.approx(100e6 * 8 / (1e9 * 1024 / 1031), rel=1e-6)
    assert s["delivered_bytes"] == pytest.approx(1e9 * 1024 / 1031 * 28.8 / 8, rel=1e-3)
    big = run(payloadMB=1e6)["summary"]
    assert big["payload_completed"] is False and big["payload_completion_time_s"] is None


def test_max_tolerable_latency_is_the_margin_boundary():
    tau_ms = run()["summary"]["max_tolerable_latency_s"] * 1000
    assert 5 < tau_ms < 20
    assert run(latencyMs=tau_ms * 0.99)["summary"]["min_link_margin_dB"] > 0
    assert run(latencyMs=tau_ms * 1.01)["summary"]["min_link_margin_dB"] < 0


def test_longer_latency_never_helps():
    results = [run(latencyMs=ms)["summary"] for ms in (0, 5, 10, 20, 50)]
    for key in ("min_link_margin_dB", "contact_time_s", "delivered_bytes"):
        values = [s[key] for s in results]
        assert values == sorted(values, reverse=True)
    assert results[-1]["contact_time_s"] < results[0]["contact_time_s"]


def test_fog_gives_no_contact():
    res = run(weather="fog")
    s = res["summary"]
    assert s["max_link_margin_dB"] < 0
    assert s["contact_time_s"] == 0 and s["contact_windows"] == []
    assert s["delivered_bytes"] < 1 and s["max_tolerable_latency_s"] is None
    assert not any(c["payload_completed"] for c in res["comparison"])


def test_fixed_beam_data_volume_is_resolved_inside_the_millisecond_window():
    """Reference: brute-force integration written independently of backend.mobile."""
    res = run(trackingMode="none")
    assert res["summary"]["delivered_bytes"] == pytest.approx(2.492e6, rel=0.01)
    assert res["summary"]["contact_time_s"] == pytest.approx(0.01797, rel=0.01)
