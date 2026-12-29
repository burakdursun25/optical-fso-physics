import json

import pytest
from fastapi.testclient import TestClient

from backend.app import app

client = TestClient(app, raise_server_exceptions=False)


def strict_json(response):
    def reject(token):
        raise AssertionError(f"non-finite JSON token {token}")
    return json.loads(response.text, parse_constant=reject)


@pytest.mark.parametrize("body", [
    {}, {"route": "orbit", "trackingMode": "none"}, {"route": "approach", "trackingMode": "predictive"},
    {"weather": "storm", "trackHalfM": 100000, "cn2": 1e-10, "nSamples": 21},
    {"biasUrad": 10000, "jitterUrad": 0, "segmentBytes": 65535, "latencyMs": 1000},
])
def test_response_is_finite_and_deterministic(body):
    r = client.post("/api/mobile-link", json=body)
    assert r.status_code == 200
    b = strict_json(r)
    assert set(b) == {"samples", "summary", "comparison", "meta"}
    assert [c["mode"] for c in b["comparison"]] == ["none", "reactive", "predictive"]
    times = [s["t"] for s in b["samples"]]
    assert times == sorted(set(times))
    assert client.post("/api/mobile-link", json=body).json() == b


@pytest.mark.parametrize("bad", [
    {"offsetM": 0, "altitudeM": 5}, {"route": "approach", "offsetM": 0, "altitudeM": 0},
    {"route": "orbit", "offsetM": 0}, {"speedKmh": 0}, {"speedKmh": 30001}, {"speedKmh": 1e-300},
    {"latencyMs": -1}, {"nSamples": 20}, {"nSamples": 1001}, {"beamDivRad": 0},
    {"route": "loop"}, {"trackingMode": "magic"}, {"weather": "tornado"},
])
def test_invalid_requests_are_422(bad):
    assert client.post("/api/mobile-link", json=bad).status_code == 422


@pytest.mark.parametrize("raw", ['{"speedKmh": NaN}', '{"latencyMs": Infinity}', '{"cn2": -Infinity}'])
def test_non_finite_numbers_are_422(raw):
    r = client.post("/api/mobile-link", content=raw, headers={"content-type": "application/json"})
    assert r.status_code == 422
