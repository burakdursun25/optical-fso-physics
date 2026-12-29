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


# the default request (10 mW) has no margin in the worst-case model; tests that need contact use 1 W
P_LASER_MW = 1000.0
RATE = 1e9 * 1024 / 1031                # payload bit rate of an error-free link


def budget(distance, error=0.0, power_mw=10.0):
    return AtmosphericLoss.linkBudget({
        "distance_m": distance, "laserPower_W": power_mw / 1000.0, "weather": "clear",
        "wavelengthNm": 1550.0, "beamDivRad": 0.001, "beamDiamM": 0.004, "receiverDiamM": 0.1,
        "Cn2": 1e-14,                                                   # nominal 1e-15 x 10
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
    assert reactive == pytest.approx(V / R0 * 0.005 * 1.2 + 2 * V / C, rel=1e-4)   # latency x 1.2
    predictive = at(run(trackingMode="predictive", rateErrorPct=0), T / 2)["tracking_error_rad"]
    assert predictive < reactive / 100


def test_zero_jitter_loss_matches_engine_pointing_error():
    res = run(jitterUrad=0, biasUrad=200, latencyMs=8, laserPowerMw=P_LASER_MW)
    for s in res["samples"][::37]:
        assert s["total_error_rad"] == pytest.approx(s["tracking_error_rad"] + 2e-4)
        assert s["p_rx_dBm"] == pytest.approx(
            budget(s["range_m"], s["total_error_rad"], P_LASER_MW)["P_rx_dBm"], abs=1e-9)


def test_jitter_enters_as_its_999_permille_radius():
    """Two-axis Gaussian jitter is Rayleigh distributed; 0.1 % of the draws exceed 3.717 sigma."""
    sigma = 50e-6
    rng = np.random.default_rng(1)
    radius = np.hypot(rng.normal(0, sigma, 4_000_000), rng.normal(0, sigma, 4_000_000))
    res = run(jitterUrad=50, biasUrad=200, laserPowerMw=P_LASER_MW)
    for row in res["samples"][::37]:
        quantile = row["total_error_rad"] - row["tracking_error_rad"] - 2e-4
        assert quantile == pytest.approx(np.quantile(radius, 0.999), rel=0.01)
        assert quantile == pytest.approx(sigma * math.sqrt(2 * math.log(1000)), rel=1e-9)
        assert row["p_rx_dBm"] == pytest.approx(
            budget(row["range_m"], row["total_error_rad"], P_LASER_MW)["P_rx_dBm"], abs=1e-9)


def fixed_beam_half_angle(power_mw):
    """Largest tracking angle with margin 0 at R0, solved by hand for both divergences.
    Zero-error margin of divergence f: P_tx - absorption - fade - system - capture - residual."""
    base = budget(R0, power_mw=power_mw)
    other = base["P_rx_dBm"] + base["geometric"]["loss_dB"] + 30.0      # affordable geometric loss
    angles = []
    for f in (1.0, 1.2):
        half_width = (0.004 + 2 * 0.001 * f * R0) / 2
        ratio = 0.1 / (2 * half_width)
        spare = other + 10 * math.log10(min(ratio ** 2, 1 - math.exp(-2 * ratio ** 2)))
        angles.append(math.atan(half_width * math.sqrt(spare * math.log(10) / 20) / R0) - 0.5 * 0.001 * f)
    return min(angles)


@pytest.mark.parametrize("n", [21, 100, 1000])
def test_fixed_beam_contact_window_is_found_at_any_sample_count(n):
    # the fixed beam keeps u(T/2) and the target moves V t / R0 past it
    expected = 2 * fixed_beam_half_angle(P_LASER_MW) * R0 / V
    res = run(trackingMode="none", jitterUrad=0, nSamples=n, laserPowerMw=P_LASER_MW)
    assert 0 < expected < 0.05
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
    s = run(laserPowerMw=P_LASER_MW)["summary"]
    # data starts after the 1 s acquisition time
    assert s["payload_completion_time_s"] == pytest.approx(1.0 + 100e6 * 8 / RATE, rel=1e-6)
    assert s["delivered_bytes"] == pytest.approx(RATE * (28.8 - 1.0) / 8, rel=1e-6)
    big = run(payloadMB=1e6, laserPowerMw=P_LASER_MW)["summary"]
    assert big["payload_completed"] is False and big["payload_completion_time_s"] is None


def test_max_tolerable_latency_is_the_margin_boundary():
    tau_ms = run(laserPowerMw=P_LASER_MW)["summary"]["max_tolerable_latency_s"] * 1000
    assert 1 < tau_ms < 20
    margin = lambda ms: run(latencyMs=ms, laserPowerMw=P_LASER_MW)["summary"]["min_link_margin_dB"]
    assert margin(tau_ms * 0.99) > 0 > margin(tau_ms * 1.01)


def test_longer_latency_never_helps():
    results = [run(latencyMs=ms, laserPowerMw=P_LASER_MW)["summary"] for ms in (0, 5, 10, 20, 50)]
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
    """Data only flows while margin > 0 (BER <= 1e-9 there), so volume = rate x contact time."""
    res = run(trackingMode="none", jitterUrad=0, laserPowerMw=P_LASER_MW, acquisitionS=0)
    contact = 2 * fixed_beam_half_angle(P_LASER_MW) * R0 / V
    assert res["summary"]["delivered_bytes"] == pytest.approx(RATE / 8 * contact, rel=0.01)
    assert res["summary"]["contact_time_s"] == pytest.approx(contact, rel=0.01)
