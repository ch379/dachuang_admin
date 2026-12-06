import csv
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path

import pandas as pd
import numpy as np
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from app.cache import ttl_cache
from app.service import list_versioned_prediction_options
from ml.dataset import DEFAULT_SPLIT


SOURCE = ("恒福路交叉口", "北向南")
DEFAULT_RECEIVER = ("星峰路—康田路交叉口", "东向西")
DIRECTION_CODES = {"东向西": "E2W", "西向东": "W2E", "北向南": "N2S", "南向北": "S2N"}
STREAM_FILE = (
    Path(__file__).resolve().parents[1]
    / "data2.0/data_delivery_20260811/processed/04_traffic_raw_long.csv"
)
STEP = timedelta(minutes=5)
DETOUR_SCENARIOS = {
    "kangtian-eastbound": (
        "星峰路交叉口", "W2E", "xingfeng_west", "S24",
        {"xingfeng_south": "S13", "hengfu_west": "S08"},
    ),
    "xingfeng-westbound": (
        "星峰路—康田路交叉口", "E2W", "kangtian_east", "S11",
        {"hengfu_north": "S05", "kangtian_south": "S21"},
    ),
}
PRESSURE_INTERVALS = 2
MIN_REFERENCE_SAMPLES = 36
FLOW_PERCENTILE = 80
PEAK_FLOW_PERCENTILE = 65


def _weekday_peak(times: pd.DatetimeIndex):
    return (times.dayofweek < 5) & (
        ((times.hour >= 7) & (times.hour < 9))
        | ((times.hour >= 16) & (times.hour < 19))
    )


@lru_cache(maxsize=1)
def _ramp_observations(path: Path, modified: int) -> dict[datetime, int]:
    with path.open(encoding="utf-8-sig", newline="") as file:
        return {
            datetime.fromisoformat(row["timestamp"]): int(float(row["vehicle_count"]))
            for row in csv.DictReader(file)
            if row["stream_id"] == "S03" and row["data_role"] == "downstream_reference"
            and row["vehicle_count"]
        }


def summarize_scenario(source, receiver, ramp, ratio, ramp_share, threshold):
    moved = source * ratio
    after = {
        "source": source - moved,
        "receiver": receiver + moved,
        "ramp": ramp - moved * ramp_share,
    }
    if (after["ramp"] < 0).any():
        raise ValueError("假设的匝道减量超过实测流量，请降低分流比例或匝道占比。")
    baseline = {"source": source, "receiver": receiver, "ramp": ramp}
    return {
        key: {"before": float(values.sum()), "after": float(after[key].sum())}
        for key, values in baseline.items()
    } | {
        "receiver_threshold": float(threshold),
        "receiver_peak": {"before": float(receiver.max()), "after": float(after["receiver"].max())},
        "receiver_high": {
            "before": int((receiver >= threshold).sum()),
            "after": int((after["receiver"] >= threshold).sum()),
        },
    }


def _direction_flow(db, version, selection, start, end):
    site, direction = selection
    rows = db.execute(text(
        "SELECT timestamp, flow_5min FROM traffic_approach_observation "
        "WHERE dataset_version=:version AND site_name=:site AND direction=:direction "
        "AND timestamp>=:start AND timestamp<=:end AND data_valid_flag=1 AND flow_5min IS NOT NULL"
    ), {
        "version": version, "site": site, "direction": DIRECTION_CODES[direction],
        "start": start.isoformat(sep=" "), "end": end.isoformat(sep=" "),
    })
    return pd.Series({datetime.fromisoformat(ts): count for ts, count in rows}, dtype=float)


def simulate_merge(db: Session, version: str, start: datetime, receiver: tuple[str, str],
                   diversion_percent: float, ramp_share_percent: float, lag_minutes: int):
    options = list_versioned_prediction_options(version)
    valid = {(option.site_name, direction) for option in options
             for direction in option.directions if option.site_name != SOURCE[0]}
    if receiver not in valid:
        raise ValueError("请选择其他路口中有新版观测数据的接收方向。")
    if start.tzinfo is not None or start.minute % 5 or start.second or start.microsecond:
        raise ValueError("请选择本地时间的 5 分钟整点。")
    times = pd.date_range(start, periods=12, freq=STEP)
    shifted = times + timedelta(minutes=lag_minutes)
    source = _direction_flow(db, version, SOURCE, times[0], times[-1]).reindex(times)
    receive = _direction_flow(db, version, receiver, shifted[0], shifted[-1]).reindex(shifted)
    ramp = pd.Series(_ramp_observations(STREAM_FILE, STREAM_FILE.stat().st_mtime_ns), dtype=float).reindex(shifted)
    if source.isna().any() or receive.isna().any() or ramp.isna().any():
        raise ValueError("所选时段缺少完整观测，请更换起始时间或接收方向。")

    history = _direction_flow(db, version, receiver, datetime(1970, 1, 1), DEFAULT_SPLIT.train_end)
    if history.empty:
        raise ValueError("接收方向缺少计算历史阈值所需的观测。")
    return summarize_scenario(source.to_numpy(), receive.to_numpy(), ramp.to_numpy(),
                              diversion_percent / 100, ramp_share_percent / 100, history.quantile(0.8))


def _detour_observations(db: Session, version: str, start: datetime, end: datetime, scenario) -> pd.DataFrame:
    site, direction, source_key, source_stream, receivers = scenario
    stream_ids = [source_stream, *receivers.values()]
    params = {
        "version": version, "start": start.isoformat(sep=" "), "end": end.isoformat(sep=" "),
        "site": site, "direction": direction,
    }
    approach = db.execute(text(
        "SELECT timestamp, flow_5min, avg_speed_site_kmh FROM traffic_approach_observation "
        "WHERE dataset_version=:version AND site_name=:site AND direction=:direction "
        "AND timestamp>=:start AND timestamp<=:end AND data_valid_flag=1"
    ), params).all()
    source = pd.DataFrame(approach, columns=["timestamp", source_key, "speed"])
    source["timestamp"] = pd.to_datetime(source["timestamp"])
    source = source.set_index("timestamp")
    stream_rows = db.execute(text(
        "SELECT timestamp, stream_id, vehicle_count FROM traffic_stream_observation "
        "WHERE dataset_version=:version AND stream_id IN :stream_ids "
        "AND timestamp>=:start AND timestamp<=:end AND data_valid_flag=1 "
        "AND vehicle_count IS NOT NULL"
    ).bindparams(bindparam("stream_ids", expanding=True)), {**params, "stream_ids": stream_ids}).all()
    streams = pd.DataFrame(stream_rows, columns=["timestamp", "stream", "count"])
    streams["timestamp"] = pd.to_datetime(streams["timestamp"])
    streams = streams.pivot(index="timestamp", columns="stream", values="count")
    streams = streams.reindex(columns=stream_ids)
    return source.join(streams.rename(columns={stream: key for key, stream in receivers.items()}), how="outer")


def _reference_thresholds(history: pd.DataFrame, window: pd.DatetimeIndex, flow_keys) -> pd.DataFrame:
    thresholds = {}
    reference_levels = []
    buckets = [history.index.dayofweek >= 5, history.index.hour]
    lookup = pd.MultiIndex.from_arrays([window.dayofweek >= 5, window.hour])
    peak = _weekday_peak(window)
    for index, key in enumerate(flow_keys):
        counts = history[key].astype(float)
        groups = counts.groupby(buckets)
        hour_groups = counts.groupby(history.index.hour)
        levels = [FLOW_PERCENTILE, PEAK_FLOW_PERCENTILE] if index == 0 and peak.any() else [FLOW_PERCENTILE]
        for percentile in levels:
            quantile = percentile / 100
            same_day_type = groups.quantile(quantile).where(groups.count() >= MIN_REFERENCE_SAMPLES)
            same_hour = hour_groups.quantile(quantile).where(hour_groups.count() >= MIN_REFERENCE_SAMPLES)
            exact_values = same_day_type.reindex(lookup).to_numpy()
            hour_values = same_hour.reindex(window.hour).to_numpy()
            values = pd.Series(exact_values, index=window).fillna(
                pd.Series(hour_values, index=window)
            ).fillna(counts.quantile(quantile))
            reference = pd.Series(np.select(
                [pd.notna(exact_values), pd.notna(hour_values)],
                ["同星期类型同小时", "同小时跨星期类型"],
                default=np.where(values.notna(), "历史总体分布", "无历史参考"),
            ), index=window)
            if percentile == FLOW_PERCENTILE:
                thresholds[key] = values
                reference_levels.append(reference)
            else:
                thresholds[key].loc[peak] = values.loc[peak]
                reference_levels[-1].loc[peak] = reference.loc[peak]
    result = pd.DataFrame(thresholds, index=window)
    result["reference_level"] = pd.concat(reference_levels, axis=1).apply(
        lambda row: max(row, key=lambda level: ["同星期类型同小时", "同小时跨星期类型", "历史总体分布", "无历史参考"].index(level)),
        axis=1,
    )
    return result


@ttl_cache(seconds=300, maxsize=64)
def _detour_thresholds(bind, version: str, route: str, cutoff: datetime,
                       first: datetime, last: datetime) -> pd.DataFrame:
    scenario = DETOUR_SCENARIOS[route]
    _, _, source_key, _, receivers = scenario
    with Session(bind=bind) as db:
        history = _detour_observations(db, version, datetime(1970, 1, 1), cutoff, scenario)
    window = pd.date_range(first, last, freq=STEP)
    return _reference_thresholds(history, window, [source_key, *receivers])


def _regional_detour_assessment(baseline, after, thresholds, source_key, receivers, moved, arrival_minutes, reasons):
    trial_departures = moved.index[moved.gt(0)]
    trial_arrivals = trial_departures + timedelta(minutes=arrival_minutes)
    source_reference = thresholds.loc[trial_departures, source_key]
    excess_before = (baseline.loc[trial_departures, source_key] - source_reference).clip(lower=0)
    excess_after = (after.loc[trial_departures, source_key] - source_reference).clip(lower=0)
    relief = float((excess_before - excess_after).sum())
    receiving_points = []
    for key in receivers if len(trial_arrivals) else ():
        headroom = thresholds.loc[trial_arrivals, key] - after.loc[trial_arrivals, key]
        tightest = headroom.idxmin()
        receiving_points.append({
            "key": key,
            "timestamp": tightest.isoformat(),
            "before": int(baseline.at[tightest, key]),
            "after": int(after.at[tightest, key]),
            "reference": float(thresholds.at[tightest, key]),
            "headroom": float(headroom.at[tightest]),
        })

    if relief > 0 and all(point["headroom"] >= 0 for point in receiving_points):
        recommendation = "trial"
    elif reasons.eq("missing_evidence").any():
        recommendation = "insufficient"
    else:
        recommendation = "keep"

    return {
        "recommendation": recommendation,
        "source_key": source_key,
        "source_reduction": int(moved.sum()),
        "source_excess_before": round(float(excess_before.sum()), 2),
        "source_excess_after": round(float(excess_after.sum()), 2),
        "arrival_minutes": arrival_minutes,
        "arrival_times": [timestamp.isoformat() for timestamp in trial_arrivals],
        "pressure_intervals": [
            {
                "departure": departure.isoformat(),
                "arrival": arrival.isoformat(),
                "vehicles": int(moved.at[departure]),
                "reduction": round(float(excess_before.at[departure] - excess_after.at[departure]), 4),
            }
            for departure, arrival in zip(trial_departures, trial_arrivals)
        ],
        "receiving_points": receiving_points,
    }


def simulate_kangtian_detour(db: Session, version: str, start: datetime, end: datetime,
                            vehicles: int, arrival_minutes: int, route: str = "kangtian-eastbound") -> dict:
    if route not in DETOUR_SCENARIOS:
        raise ValueError("请选择已有路线的改道方向。")
    scenario = DETOUR_SCENARIOS[route]
    _, _, source_key, source_stream, receivers = scenario
    flow_keys = [source_key, *receivers]
    if start.tzinfo is not None or end.tzinfo is not None or end <= start:
        raise ValueError("请选择有效的地图时段。")

    first = pd.Timestamp(start).ceil("5min")
    stop = pd.Timestamp(end).floor("5min")
    departures = pd.date_range(first, stop, freq=STEP, inclusive="left")
    if departures.empty:
        raise ValueError("所选时段至少需要包含一个完整的 5 分钟区间。")

    arrivals = departures + timedelta(minutes=arrival_minutes)
    window = departures.union(arrivals)
    pressure_window = pd.date_range(first - (PRESSURE_INTERVALS - 1) * STEP, departures[-1], freq=STEP)
    observed = _detour_observations(db, version, pressure_window[0], window[-1], scenario)
    baseline = observed.reindex(window)[flow_keys]
    if baseline.isna().any().any() or observed.reindex(departures)[source_stream].isna().any():
        raise ValueError("所选时段或顺延时段缺少完整观测，请缩短时段或调整到达时间。")

    cutoff = min(DEFAULT_SPLIT.train_end, first.normalize() - STEP)
    thresholds = _detour_thresholds(db.get_bind(), version, route, cutoff, pressure_window[0], window[-1])
    upstream = observed.reindex(pressure_window)
    source_limits = thresholds.reindex(pressure_window)
    evidence = upstream[source_key].notna() & source_limits[source_key].notna()
    high_flow = upstream[source_key].gt(source_limits[source_key])
    persistent = (high_flow & evidence).rolling(PRESSURE_INTERVALS).sum().eq(PRESSURE_INTERVALS).loc[departures]
    source_ready = evidence.rolling(PRESSURE_INTERVALS).sum().eq(PRESSURE_INTERVALS).loc[departures]
    receiver_limits = thresholds.loc[arrivals, list(receivers)]
    receiver_ready = receiver_limits.notna().all(axis=1).set_axis(departures)
    receiver_base = baseline.loc[arrivals, list(receivers)]
    available = observed.loc[departures, [source_stream, source_key]].min(axis=1).clip(lower=0)
    proposed = available.clip(upper=vehicles).astype(int)
    receiver_after = receiver_base.add(proposed.set_axis(arrivals), axis=0)
    receiver_fits = receiver_after.le(receiver_limits).set_axis(departures)
    receiver_has_room = receiver_fits.all(axis=1)
    # During peak hours, try fewer vehicles if the requested batch would exceed a receiver reference.
    room = np.floor((receiver_limits - receiver_base).min(axis=1, skipna=False))
    room = room.fillna(0).clip(lower=0).astype(int).set_axis(departures)
    peak = pd.Series(_weekday_peak(departures), index=departures)
    fitting = proposed.where(~peak, np.minimum(proposed, room))
    eligible = persistent & receiver_ready & (receiver_has_room | peak)
    moved = fitting.where(eligible, 0)

    reasons = pd.Series("normal", index=departures)
    reasons.loc[high_flow.loc[departures] & ~persistent] = "short_or_fast"
    reasons.loc[~source_ready] = "missing_evidence"
    reasons.loc[persistent & ~receiver_ready] = "missing_evidence"
    reasons.loc[persistent & receiver_ready & ~receiver_has_room & proposed.gt(0)] = "receiver_pressure"
    reasons.loc[persistent & receiver_ready & proposed.eq(0)] = "no_vehicles"
    reasons.loc[moved.gt(0)] = "trial"
    after = baseline.copy()
    after.loc[departures, source_key] -= moved
    for key in receivers:
        after.loc[arrivals, key] += moved.to_numpy()
    return {
        "moved": int(moved.sum()),
        "requested": int(len(departures) * vehicles),
        "start": window[0].isoformat(),
        "end": (window[-1] + STEP).isoformat(),
        "regional_assessment": _regional_detour_assessment(
            baseline, after, thresholds, source_key, receivers, moved, arrival_minutes, reasons
        ),
        "decision": {
            "eligible_intervals": int(moved.gt(0).sum()),
            "total_intervals": len(departures),
            "reasons": reasons.value_counts().to_dict(),
            "blocked_receivers": [
                key for key in receivers
                if (~receiver_fits[key] & reasons.eq("receiver_pressure")).any()
            ],
            "trial_times": [timestamp.isoformat() for timestamp in moved.index[moved.gt(0)]],
            "evaluation_minutes": PRESSURE_INTERVALS * 5,
            "flow_percentile": FLOW_PERCENTILE,
            "peak_flow_percentile": PEAK_FLOW_PERCENTILE,
            "peak_intervals": int(peak.sum()),
            "reference_levels": thresholds.loc[departures, "reference_level"].value_counts().to_dict(),
        },
        "summary": {
            key: {"before": int(baseline[key].sum()), "after": int(after[key].sum())}
            for key in baseline
        },
        "timeline": [
            {
                "timestamp": timestamp.isoformat(),
                **{
                    key: int(after.at[timestamp, key] - baseline.at[timestamp, key])
                    for key in baseline
                },
            }
            for timestamp in window
        ],
    }
