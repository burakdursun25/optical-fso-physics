"""Per-request model mode (header X-FSO-Mode).

Golden "optimistic" numbers were computed with the code of branch `optimistic` (commit 6657ae3);
send-data additionally has the single-fade fix (P_rx + scintPenalty_dB).
"""
import math
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from backend import worstcase as wc
from backend.app import ArqParams, Propagation3DParams, app

client = TestClient(app)
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SIM = {"gridX": 10, "cellSize": 100, "laserPower_mW": 100}
PROP = {"atmosphere": {"gridX": 20, "gridY": 4, "gridZ": 4}, "nSamples": 60, "nRays": 8}


def post(url, body, mode=None):
    r = client.post(url, json=body, headers={"X-FSO-Mode": mode} if mode else {})
    assert r.status_code == 200, r.text
    return r.json()


# endpoint, body, "goodness" of a response (larger is better)
CASES = [
    ("/api/simulate", SIM, lambda b: b["linkBudget"]["P_rx_dBm"]),
    ("/api/send-data", {"simParams": SIM, "numBits": 8, "pattern": "prbs7"},
     lambda b: -b["link"]["effective_ber"]),
    ("/api/bitcheck", {"distanceM": 3000}, lambda b: b["link"]["p_rx_dBm"]),
    ("/api/arq", {"distanceM": 3000}, lambda b: -b["channel"]["effective_ber"]),
    ("/api/duplex", {}, lambda b: b["directions"]["A→B"]["link_budget"]["margin_dB"]),
    ("/api/propagation3d", PROP, lambda b: -b["summary"]["power_at_rx_dB"]),
    ("/api/mobile-link", {}, lambda b: b["summary"]["min_link_margin_dB"]),
    ("/api/mobile-link", {"laserPowerMw": 1000}, lambda b: b["summary"]["delivered_bytes"]),
    ("/api/test-transmission", {"gridX": 5, "gridY": 3, "gridZ": 3, "cellSize": 600, "numBits": 4},
     lambda b: b["summary"]["avgSuccessRate"]),
]


@pytest.mark.parametrize("url,body,goodness", CASES)
def test_default_is_pessimistic_and_optimistic_is_better(url, body, goodness):
    default, pes, opt = post(url, body), post(url, body, "pessimistic"), post(url, body, "optimistic")
    assert default == pes
    assert opt != pes
    assert goodness(opt) >= goodness(pes)


@pytest.mark.parametrize("url", ["/api/export/csv-grid", "/api/export/comsol-params"])
def test_exports_follow_the_mode(url):
    assert post(url, SIM, "optimistic")["content"] != post(url, SIM, "pessimistic")["content"]


@pytest.mark.parametrize("value", ["", "nominal", "Optimistic"])
def test_bad_header_is_422(value):
    for r in (client.post("/api/simulate", json=SIM, headers={"X-FSO-Mode": value}),
              client.get("/api/health", headers={"X-FSO-Mode": value})):
        assert r.status_code == 422 and "X-FSO-Mode" in r.json()["detail"]


def test_cors_allows_the_header_and_wraps_the_422():
    # the CORS middleware is only installed when the env var is set at import time
    code = """
from fastapi.testclient import TestClient
from backend.app import app
c, o = TestClient(app), {"Origin": "https://x.test"}
r = c.get("/api/health", headers={**o, "X-FSO-Mode": "bad"})
assert r.status_code == 422 and r.headers["access-control-allow-origin"] == o["Origin"]
r = c.options("/api/simulate", headers={**o, "Access-Control-Request-Method": "POST",
                                        "Access-Control-Request-Headers": "x-fso-mode"})
assert r.status_code == 200, r.text
"""
    subprocess.run([sys.executable, "-c", code], check=True, cwd=ROOT,
                   env={**os.environ, "FSO_CORS_ORIGINS": "https://x.test"})


def test_health_lists_the_modes():
    for mode in wc.MODES:
        r = client.get("/api/health", headers={"X-FSO-Mode": mode}).json()
        assert r["modes"] == ["optimistic", "pessimistic"] and r["status"] == "ok"


def test_worst_case_only_fields_are_zero_in_optimistic_mode():
    assert post("/api/simulate", SIM, "optimistic")["linkBudget"]["systemLoss_dB"] == 0
    link = post("/api/bitcheck", {}, "optimistic")["link"]
    assert link["system_loss_dB"] == 0 and link["fade_margin_dB"] == 0
    for d in post("/api/duplex", {}, "optimistic")["directions"].values():
        assert d["link_budget"]["system_loss_dB"] == 0 and d["link_budget"]["fade_margin_dB"] == 0
    assert post("/api/propagation3d", PROP, "optimistic")["summary"]["system_loss_dB"] == 0
    s = post("/api/mobile-link", {}, "optimistic")["summary"]
    assert s["usable_time_s"] == s["contact_time_s"]


def test_golden_optimistic_numbers():
    def opt(url, body):
        return post(url, body, "optimistic")

    def same(got, expected):
        assert got == pytest.approx(expected, rel=1e-12)

    lb = opt("/api/simulate", SIM)["linkBudget"]
    same(lb["P_rx_dBm"], -6.68674794225052)
    same(lb["absorption"]["alpha_dB_km"], 0.2)
    send = opt("/api/send-data", {"simParams": SIM, "numBits": 8, "pattern": "prbs7"})
    same(send["link"]["p_rx_dBm"], -6.237954343904164)
    same(opt("/api/bitcheck", {"distanceM": 3000})["link"]["p_rx_dBm"], -20.02134814923432)
    channel = opt("/api/arq", {"distanceM": 3000})["channel"]
    same(channel["p_rx_dBm"], -20.02134814923432)
    same(channel["effective_ber"], 0.0011695779565965246)
    directions = opt("/api/duplex", {})["directions"]
    same(directions["A→B"]["link_budget"]["margin_dB"], 2.902434088446121)
    same(directions["B→A"]["link_budget"]["margin_dB"], 4.359158346156432)
    same(opt("/api/propagation3d", PROP)["summary"]["power_at_rx_dB"], 17.3331)
    for body, margin, delivered, latency in (
            ({}, 3.9782370282019386, 3575557710.9201875, 0.008980297277955698),
            ({"laserPowerMw": 1000}, 23.97823702820194, 3575557710.960239, 0.014576567926481711)):
        s = opt("/api/mobile-link", body)["summary"]
        same(s["min_link_margin_dB"], margin)
        same(s["delivered_bytes"], delivered)
        same(s["max_tolerable_latency_s"], latency)
        same(s["contact_time_s"], 28.8)


def test_defaults_follow_the_mode():
    with wc.use_mode("optimistic"):
        assert Propagation3DParams().m2 == 1.0 and ArqParams().atmosDbPerKm == 0.2
    assert Propagation3DParams().m2 == 1.2
    assert ArqParams().atmosDbPerKm == pytest.approx(0.4416, abs=1e-3)
    for mode in wc.MODES:
        h = {"X-FSO-Mode": mode}
        for url, body in (("/api/propagation3d", {"m2": None}), ("/api/arq", {"atmosDbPerKm": None}),
                          ("/api/propagation3d", {"m2": 0.5}), ("/api/arq", {"atmosDbPerKm": -1})):
            assert client.post(url, json=body, headers=h).status_code == 422
    with pytest.raises(ValueError):
        with wc.use_mode("nominal"):
            pass


@pytest.mark.parametrize("mode", wc.MODES)
def test_builtin_checks_pass_in_both_modes(mode):
    res = post("/api/test", {}, mode)
    assert res["allPassed"] and len(res["results"]) == 15, res


def test_interleaved_and_concurrent_requests_do_not_leak():
    cases = CASES[:7]
    expected = {(url, mode): post(url, body, mode) for url, body, _ in cases for mode in wc.MODES}
    jobs = [(url, body, mode) for _ in range(3) for url, body, _ in cases for mode in wc.MODES]
    with TestClient(app) as shared, ThreadPoolExecutor(8) as pool:   # one event loop for all
        got = pool.map(lambda j: shared.post(j[0], json=j[1], headers={"X-FSO-Mode": j[2]}).json(), jobs)
        for (url, _, mode), response in zip(jobs, got):
            assert response == expected[(url, mode)], (url, mode)
    assert wc.current_mode() == "pessimistic"
    assert math.isclose(wc.FADE_Z, 3.09)
