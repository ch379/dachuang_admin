from datetime import timedelta

import pandas as pd
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.cache import ttl_cache
from app.intervention_assessment import _source_series
from ml.dataset import DEFAULT_SPLIT


STEP = timedelta(minutes=5)
LAGS = (0, 5, 10, 15)
RESPONSE_SHARE = 0.10
CONTINUING_SHARE = 0.50


def _xingfeng_counts(db, version, start, end):
    rows = db.execute(text(
        "SELECT timestamp, vehicle_count FROM traffic_stream_observation "
        "WHERE dataset_version=:version AND stream_id='S16' "
        "AND timestamp>=:start AND timestamp<:end AND data_valid_flag=1 AND vehicle_count IS NOT NULL"
    ), {"version": version, "start": start.isoformat(sep=" "), "end": end.isoformat(sep=" ")}).all()
    return pd.Series({pd.Timestamp(timestamp): count for timestamp, count in rows}, dtype=float).sort_index()


@ttl_cache(seconds=300, maxsize=8)
def _lag_evidence(bind, version):
    with Session(bind=bind) as db:
        source = _source_series(db, version)["through_right"]
        if source.empty:
            return []
        target = _xingfeng_counts(db, version, source.index.min(), DEFAULT_SPLIT.test_end + STEP)
    matched = pd.concat({"source": source, "target": target}, axis=1).dropna().sort_index()
    train = matched.loc[:DEFAULT_SPLIT.train_end]
    profile = train.groupby([train.index.dayofweek >= 5, train.index.hour, train.index.minute]).median()
    held_out = matched.loc[DEFAULT_SPLIT.train_end + STEP:DEFAULT_SPLIT.test_end]
    calendar = pd.MultiIndex.from_arrays([held_out.index.dayofweek >= 5, held_out.index.hour, held_out.index.minute])
    residual = held_out - profile.reindex(calendar).set_axis(held_out.index)
    evidence = []
    for lag in LAGS:
        pairs = residual["source"].to_frame().join(residual["target"].shift(freq=-timedelta(minutes=lag)))
        weekday = pairs.index.dayofweek < 5
        same_day = pairs.index.normalize() == (pairs.index + timedelta(minutes=lag)).normalize()
        daily = []
        samples = 0
        for _, day in pairs.loc[weekday & same_day].dropna().groupby(pd.Grouper(freq="D")):
            if len(day) >= 48 and day["source"].nunique() > 1 and day["target"].nunique() > 1:
                daily.append(day["source"].corr(day["target"]))
                samples += len(day)
        if daily:
            evidence.append({
                "lag_minutes": lag,
                "median_r": round(float(pd.Series(daily).median()), 3),
                "positive_days": sum(1 for value in daily if value > 0),
                "days": len(daily),
                "samples": samples,
            })
    return evidence


def _shift_departures(source, target, departures, lag):
    source_budget = source.loc[departures] * RESPONSE_SHARE
    supported = target.loc[departures + lag].set_axis(departures) / CONTINUING_SHARE
    moved = pd.concat([source_budget, supported], axis=1).min(axis=1)
    waves = pd.DataFrame({"source": moved, "target": moved.shift(freq=lag) * CONTINUING_SHARE})
    changes = waves.shift(freq=STEP).sub(waves, fill_value=0).reindex(source.index).fillna(0)
    return changes, float(moved.sum())


def _changes_summary(changes):
    changed = changes.loc[changes.abs().gt(1e-9)]
    return {
        "first_change_at": changed.index[0].isoformat() if not changed.empty else None,
        "largest_decrease": round(float(min(0, changes.min())), 2),
        "largest_increase": round(float(max(0, changes.max())), 2),
    }


def simulate_traffic_propagation(db, version, start, end):
    if start.tzinfo or end.tzinfo or end <= start:
        raise ValueError("请选择有效的本地时间段。")
    first = (pd.Timestamp(start) + STEP).ceil("5min")
    stop = pd.Timestamp(end).floor("5min")
    if first >= stop:
        raise ValueError("开始 5 分钟后，所选时段至少还需要一个完整的 5 分钟区间。")
    departures = pd.date_range(first, stop, freq=STEP, inclusive="left")
    times = pd.date_range(first, departures[-1] + timedelta(minutes=max(LAGS)) + STEP, freq=STEP)
    source = _source_series(db, version, times[0], times[-1] + STEP)["through_right"].reindex(times)
    target = _xingfeng_counts(db, version, times[0], times[-1] + STEP).reindex(times)
    if source.isna().any() or target.isna().any():
        raise ValueError("所选时段或前后相邻区间缺少康田路或星峰路观测，请调整时段。")
    evidence = _lag_evidence(db.get_bind(), version)
    supported = [item for item in evidence if item["days"] >= 5 and item["median_r"] > 0
                 and item["positive_days"] / item["days"] >= 0.7]
    best = max(supported, key=lambda item: item["median_r"], default=None)
    scenarios = []
    for minutes in LAGS:
        changes, moved = _shift_departures(source, target, departures, timedelta(minutes=minutes))
        scenarios.append({"lag_minutes": minutes, "shifted_vehicles": round(moved, 2),
                          "source": _changes_summary(changes["source"]), "target": _changes_summary(changes["target"])})
    return {
        "historical_evidence": evidence,
        "observed_lag_minutes": best["lag_minutes"] if best else None,
        "scenarios": scenarios,
        "response_percent": round(RESPONSE_SHARE * 100),
        "continuing_percent": round(CONTINUING_SHARE * 100),
    }
