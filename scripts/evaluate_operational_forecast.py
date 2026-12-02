"""Compare the forecast used by the admin API with two historical baselines."""

from argparse import ArgumentParser

import numpy as np
import pandas as pd
from threadpoolctl import threadpool_limits

from ml.versioned_inference import VERSION, load_version_model, predict_versioned
from scripts.evaluate_versioned_forecast import BUCKETS, DIRECTION_CODES, GROUP, STEP
from scripts.train_versioned_model import load_frame


PROFILE = [*GROUP, "weekday", "hour"]
HOURS = {7: "morning", 8: "morning", 12: "midday", 16: "evening", 17: "evening", 18: "evening"}
METHODS = ["current", "latest", "historical_median"]
BLEND_GROUP = [*GROUP, "period"]
PROFILE_WEIGHTS = (0.25, 0.50, 0.75, 1.0)
MIN_VALIDATION_WINDOWS = 6


def hourly_observations(raw):
    flow = raw.set_index([*GROUP, "timestamp"])["vehicle_count"]
    windows = raw.loc[raw.timestamp.dt.minute.eq(0), [*GROUP, "timestamp", "vehicle_count"]].copy()
    for index, bucket in enumerate(BUCKETS):
        first = windows.timestamp + (2 * index + 1) * STEP
        second = first + STEP
        counts = [flow.reindex(pd.MultiIndex.from_arrays(
            [windows.site_name, windows.approach, timestamps],
        )).to_numpy() for timestamps in (first, second)]
        # Use the same observed bucket definition and rounding as prediction-compare.
        windows[bucket] = np.rint((counts[0] + counts[1]) / 2)
    windows["weekday"] = windows.timestamp.dt.dayofweek.lt(5)
    windows["hour"] = windows.timestamp.dt.hour
    return windows.dropna(subset=["vehicle_count", *BUCKETS])


def collect_predictions(windows, split, *, include_validation=False):
    last_target = windows.timestamp + 12 * STEP
    train = windows[last_target <= split["train_end"]]
    validation = (windows.timestamp > split["train_end"]) & (last_target <= split["valid_end"])
    holdout = (windows.timestamp > split["valid_end"]) & (last_target <= split["test_end"])
    evaluation = windows.loc[(holdout | (validation & include_validation)) & windows.hour.isin(HOURS)].reset_index(drop=True)
    profile = train.groupby(PROFILE)[BUCKETS].median().round()
    profile = profile.reindex(pd.MultiIndex.from_frame(evaluation[PROFILE])).to_numpy()
    thresholds = (train.melt(id_vars=GROUP, value_vars=BUCKETS)
                  .groupby(GROUP).value.quantile(.9).rename("threshold"))
    evaluation = evaluation.join(thresholds, on=GROUP)
    records = []
    for index, row in enumerate(evaluation.itertuples()):
        if np.isnan(profile[index]).any() or pd.isna(row.threshold):
            continue
        forecast = predict_versioned(VERSION, row.site_name, DIRECTION_CODES[row.approach],
                                     row.timestamp.strftime("%Y-%m-%d %H:%M:%S"))
        if len(forecast) != len(BUCKETS):
            continue
        for bucket, (timestamp, value), median in zip(BUCKETS, forecast, profile[index]):
            records.append({
                "site_name": row.site_name, "approach": row.approach, "origin": row.timestamp,
                "timestamp": timestamp, "weekday": row.weekday, "period": HOURS[row.hour],
                "threshold": row.threshold, "actual": getattr(row, bucket),
                "current": value, "latest": row.vehicle_count, "historical_median": median,
            })
    return pd.DataFrame(records), len(evaluation)


def metrics(rows, method):
    error = rows[method] - rows.actual
    high = rows.actual >= rows.threshold
    warned = rows[method] >= rows.threshold
    hits = int((warned & high).sum())
    missed = int((~warned & high).sum())
    false_alarms = int((warned & ~high).sum())
    maxima = []
    timing = []
    ranges = []
    for _, window in rows.groupby([*GROUP, "origin"], sort=False):
        values = window[method]
        ranges.append(values.max() - values.min())
        if (window.actual >= window.threshold).any():
            maxima.append(values.max() - window.actual.max())
            actual_peak = window.loc[window.actual.idxmax(), "timestamp"]
            predicted_peak = window.loc[values.idxmax(), "timestamp"]
            timing.append((predicted_peak - actual_peak).total_seconds() / 60)
    return {
        "MAE": error.abs().mean(), "high_buckets": int(high.sum()),
        "mean_high_shortfall": (-error[high]).clip(lower=0).mean(),
        "peak_bias": pd.Series(maxima, dtype=float).mean(),
        "peak_time_MAE_min": pd.Series(timing, dtype=float).abs().mean(),
        "mean_hour_range": pd.Series(ranges, dtype=float).mean(),
        "missed": missed, "false_alarms": false_alarms,
        "recall": hits / (hits + missed) if hits + missed else np.nan,
        "precision": hits / (hits + false_alarms) if hits + false_alarms else np.nan,
    }


def report(title, rows, methods=METHODS):
    print(f"\n{title}: {len(rows) // len(BUCKETS)} windows")
    print(pd.DataFrame({method: metrics(rows, method) for method in methods}).T.round(3).to_string())


def _blend(rows, weight):
    return np.rint(rows.current * (1 - weight) + rows.historical_median * weight)


def _choose_profile_weight(rows):
    if rows.origin.nunique() < MIN_VALIDATION_WINDOWS:
        return 0.0
    high = rows.actual.ge(rows.threshold)

    def quality(predicted):
        warned = predicted.ge(rows.threshold)
        return ((predicted - rows.actual).abs().mean(), (~warned & high).sum(), (warned & ~high).sum())

    baseline = quality(rows.current)
    best = (*baseline, 0.0)
    for weight in PROFILE_WEIGHTS:
        mae, missed, false_alarms = quality(_blend(rows, weight))
        if mae <= baseline[0] and missed <= baseline[1] and false_alarms <= baseline[2]:
            best = min(best, (mae, missed, false_alarms, weight))
    return best[-1]


def _apply_blend(rows, weights):
    weight = weights.reindex(pd.MultiIndex.from_frame(rows[BLEND_GROUP])).fillna(0).to_numpy()
    return rows.assign(equal_blend=_blend(rows, 0.5), validated_blend=_blend(rows, weight))


def report_blends(rows, valid_end):
    validation = rows.loc[rows.origin <= valid_end]
    holdout = rows.loc[rows.origin > valid_end]
    if validation.empty or holdout.empty:
        raise SystemExit("Both validation and held-out forecasts are required for blend selection.")
    weights = validation.groupby(BLEND_GROUP)[["origin", "actual", "threshold", "current", "historical_median"]].apply(_choose_profile_weight)
    methods = ["current", "historical_median", "equal_blend", "validated_blend"]
    report("Validation", _apply_blend(validation, weights), methods)
    holdout = _apply_blend(holdout, weights)
    report("Held-out dates", holdout, methods)
    for name, period in holdout.loc[holdout.weekday].groupby("period", sort=False):
        report(f"Held-out weekday {name}", period, methods)
    print("\nHistorical profile weights selected using validation only")
    print(weights.unstack("period").to_string())


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--blend", action="store_true", help="evaluate a fixed blend and weights selected on validation data")
    args = parser.parse_args()
    model, metadata = load_version_model(VERSION)
    if model is None:
        raise SystemExit("The current versioned model artifact is unavailable.")
    split = {name: pd.Timestamp(timestamp) for name, timestamp in metadata["split"].items()}
    windows = hourly_observations(load_frame())
    with threadpool_limits(limits=1):
        rows, candidates = collect_predictions(windows, split, include_validation=args.blend)
    if rows.empty:
        raise SystemExit("No matched forecast windows were available.")
    print(f"{len(rows) // len(BUCKETS)}/{candidates} matched windows; train ends {split['train_end']}")
    if args.blend:
        report_blends(rows, split["valid_end"])
        return
    report("All dates", rows)
    workdays = rows[rows.weekday]
    for name, period in workdays.groupby("period", sort=False):
        report(f"Weekday {name}", period)
    actual_ranges = rows.groupby([*GROUP, "origin"]).actual.agg(lambda values: values.max() - values.min())
    print(f"\nObserved mean within-hour range: {actual_ranges.mean():.3f}")
    print("\nPer direction (all matched dates)")
    by_direction = [
        {"site": site, "direction": direction, "method": method, **metrics(group, method)}
        for (site, direction), group in rows.groupby(GROUP)
        for method in METHODS
    ]
    print(pd.DataFrame(by_direction).set_index(["site", "direction", "method"]).round(3).to_string())


if __name__ == "__main__":
    main()
