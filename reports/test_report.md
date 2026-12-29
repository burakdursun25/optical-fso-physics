# Automated Physics Test Report

- **Status:** PASSED
- **Generated:** 2026-12-29T11:26:55.980428+00:00
- **Total:** 475
- **Passed:** 475
- **Failed:** 0
- **Errors:** 0
- **Skipped:** 0
- **Duration:** 8.391s

## Scope

The headless suite covers physics primitives, API validation/serialization, and COMSOL export data.
Regression tests cover transmission matrices and deterministic ray traces; browser UI and licensed COMSOL solver execution are separate checks.

## Bit-level I/O check

Frame = preamble + sync + length + payload + CRC-32 (IEEE 802.3), sent through a seeded OOK channel (seed 1, 10 dBm Tx, -30 dBm rms noise).

| Payload | Lens | Distance [m] | P_rx [dBm] | BER (theory) | Bit errors | BER (measured) | CRC ok |
|---|---|---:|---:|---:|---:|---:|:---:|
| Merhaba FSO | none | 100 | -3.1 | 0.00e+00 | 0/168 | 0.0000 | yes |
| Merhaba FSO | none | 3000 | -42.5 | 4.89e-01 | 81/168 | 0.4821 | NO |
| Merhaba FSO | none | 4500 | -47.9 | 4.97e-01 | 84/168 | 0.5000 | NO |
| Merhaba FSO | none | 6000 | -51.5 | 4.99e-01 | 84/168 | 0.5000 | NO |
| Merhaba FSO | keplerian_telescope | 6000 | -37.6 | 4.66e-01 | 79/168 | 0.4702 | NO |
| Merhaba FSO | keplerian_telescope | 15000 | -49.7 | 4.98e-01 | 84/168 | 0.5000 | NO |
| Merhaba FSO | diverging | 1000 | -64.7 | 5.00e-01 | 84/168 | 0.5000 | NO |

## Figures

### BER vs distance per lens preset

![BER vs distance per lens preset](figures/ber_vs_distance.png)

### Lens link gain vs distance

![Lens link gain vs distance](figures/lens_gain_vs_distance.png)

### Gaussian beam radius with/without Galilean expander

![Gaussian beam radius with/without Galilean expander](figures/beam_radius.png)

### Numerical convergence (log-log, fitted orders)

![Numerical convergence (log-log, fitted orders)](figures/numerical_convergence.png)

### Bit I/O timeline at a marginal distance

![Bit I/O timeline at a marginal distance](figures/bit_io_timeline.png)

### Error position histogram / per-byte error map

![Error position histogram / per-byte error map](figures/error_position_map.png)

### Test results per module

![Test results per module](figures/test_results_summary.png)

## Artifacts

- `reports/test-results.xml`: JUnit XML for CI systems
- `reports/figures/*.png`: plots from `scripts/generate_test_plots.py`
- `tests/fixtures/gradient_trace.json`: deterministic ray-trace baseline
