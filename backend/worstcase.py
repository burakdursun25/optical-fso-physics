"""Constants of the two link models, single source for the backend.

"pessimistic" (default): worst case, spec in reports/pesimistik_model.md.
"optimistic": the nominal model of branch `optimistic`.
The mode is per request (header X-FSO-Mode, see backend/app.py).  Mode-dependent constants
are read as `wc.NAME` at call time; never bind them in defaults or module globals.
The browser fallback mirrors these in engine.js.  This module must not import other backend
modules.
"""
import math
from contextlib import contextmanager
from contextvars import ContextVar

MODES = ("optimistic", "pessimistic")
DEFAULT_MODE = "pessimistic"
_mode = ContextVar("fso_mode", default=DEFAULT_MODE)

JITTER_QUANTILE = math.sqrt(2.0 * math.log(1000.0))   # 99.9 % Rayleigh radius / per-axis sigma
WANDER_QUANTILE = math.sqrt(math.log(1000.0))         # 99.9 % beam-wander radius / rms radius
NOMINAL_CLEAR_DB_KM = 0.2    # floor: Kim's clear-air law drops below it in the mid infrared

CLEAR_VISIBILITY_KM = 10.0   # lower edge of the "clear" class
HAZE_VISIBILITY_KM = 2.0
FOG_VISIBILITY_KM = 0.2
STORM_VISIBILITY_KM = 0.05
RAIN_RATE_MM_H = 50.0
STORM_RAIN_RATE_MM_H = 100.0
SNOW_RATE_MM_H = 5.0


def kim_alpha_dB_km(visibility_km, wavelength_nm=1550.0):
    """Kim model fog/haze attenuation [dB/km]."""
    V = float(visibility_km)
    if V > 50.0:
        q = 1.6
    elif V > 6.0:
        q = 1.3
    elif V > 1.0:
        q = 0.16 * V + 0.34
    elif V > 0.5:
        q = V - 0.5
    else:
        q = 0.0
    return (10.0 / math.log(10.0)) * (3.91 / V) * math.pow(550.0 / wavelength_nm, q)


def rain_alpha_dB_km(rate_mm_h):
    return 1.076 * math.pow(rate_mm_h, 0.67)


def snow_alpha_dB_km(rate_mm_h, wavelength_nm=1550.0):
    """Dry snow."""
    return (5.42e-5 * wavelength_nm + 5.4958776) * math.pow(rate_mm_h, 1.38)


_PESSIMISTIC = {
    "CN2_FACTOR": 10.0,        # turbulence: Cn2 x 10, applied once (grid or numeric cn2 input)
    "FADE_Z": 3.09,            # 99.9 % log-normal fade margin (one-sided normal quantile)
    "RYTOV_PEAK": 10.31,       # sigma_I^2(sigma_R^2) peaks here; clamp so turbulence never helps
    "SYSTEM_LOSS_DB": 6.0,     # laser ageing 1 + dirty/misaligned optics 2 + receiver sensitivity 3
    "RESIDUAL_POINTING": 0.5,  # residual pointing error as a fraction of the divergence half angle
    "DIVERGENCE_FACTOR": 1.2,  # divergence / beam-quality tolerance
    "M2": 1.2,                 # default M^2 of the ABCD / Gaussian-beam models
    "CROSSTALK_DB": 3.0,       # duplex near-end leakage and filter tolerance
    # fixed Gaussian pointing loss of the residual error: exp(-2 * 0.5^2) -> 2.17 dB
    "POINTING_LOSS_DB": 10.0 / math.log(10.0) * 2.0 * 0.5 ** 2,
    "LATENCY_FACTOR": 1.2,     # tracking-loop delay tolerance
    # default for user-supplied dB/km fields: worst-case clear air at 1550 nm (0.4416)
    "CLEAR_ALPHA_DB_KM": kim_alpha_dB_km(CLEAR_VISIBILITY_KM, 1550.0),
}
_OPTIMISTIC = {
    "CN2_FACTOR": 1.0, "FADE_Z": 1.645, "RYTOV_PEAK": math.inf, "SYSTEM_LOSS_DB": 0.0,
    "RESIDUAL_POINTING": 0.0, "DIVERGENCE_FACTOR": 1.0, "M2": 1.0, "CROSSTALK_DB": 0.0,
    "POINTING_LOSS_DB": 0.0, "LATENCY_FACTOR": 1.0, "CLEAR_ALPHA_DB_KM": NOMINAL_CLEAR_DB_KM,
}
_PROFILES = {"optimistic": _OPTIMISTIC, "pessimistic": _PESSIMISTIC}


def current_mode():
    return _mode.get()


def is_pessimistic():
    return _mode.get() == "pessimistic"


@contextmanager
def use_mode(mode):
    if mode not in MODES:
        raise ValueError("unknown mode: %r" % (mode,))
    token = _mode.set(mode)
    try:
        yield
    finally:
        _mode.reset(token)


def __getattr__(name):                  # PEP 562: wc.CN2_FACTOR etc. follow the current mode
    try:
        return _PROFILES[_mode.get()][name]
    except KeyError:
        raise AttributeError("module %r has no attribute %r" % (__name__, name)) from None


def fade_margin_dB(sigma_I2):
    """Log-normal scintillation fade below the mean power [dB] (99.9 % or, optimistic, 95 %)."""
    var = math.log1p(max(0.0, sigma_I2))
    z = _PROFILES[_mode.get()]["FADE_Z"]
    return (10.0 / math.log(10.0)) * (0.5 * var + z * math.sqrt(var))
