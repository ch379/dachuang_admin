from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path

import pandas as pd
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.cache import ttl_cache
from app.schemas import DirectionFlow, DirectionRoute, RoutePoint
from app.service import make_direction_flow, require_dataset_version
from ml.dataset import DEFAULT_SPLIT


SOURCE_SITE = "星峰路—康田路交叉口"
SOURCE_DIRECTION = "W2E"
SOURCE_STREAMS = ("S23", "S24")
STREAM_FILE = (
    Path(__file__).resolve().parents[1]
    / "data2.0/data_delivery_20260811/processed/04_traffic_raw_long.csv"
)
DOWNSTREAM_STREAMS = {
    "stream:S01": ("合流区主线车道 2–3", "S01"),
    "stream:S02": ("合流区主线车道 1", "S02"),
    "stream:S03": ("合流区北向南匝道", "S03"),
}
MERGE_OBSERVATION_GROUPS = {
    "mainline": ("S02", "S01"),
    "ramp": ("S03",),
}
MERGE_OBSERVATION_ROUTES = [
    DirectionRoute(
        site_name="下穿主线", direction="北向南", observation="mainline",
        position=RoutePoint(longitude=106.506745, latitude=29.640113),
        path=[RoutePoint(longitude=lng, latitude=lat) for lng, lat in (
            (106.506705, 29.640574), (106.506725, 29.640343), (106.506745, 29.640113),
            (106.506785, 29.639882), (106.506835, 29.639647),
        )],
    ),
    DirectionRoute(
        site_name="北向南匝道", direction="北向南", observation="ramp",
        position=RoutePoint(longitude=106.506888, latitude=29.637738),
        path=[RoutePoint(longitude=lng, latitude=lat) for lng, lat in (
            (106.506979, 29.638125), (106.507011, 29.637953), (106.506888, 29.637738),
            (106.506850, 29.637706), (106.506748, 29.637647),
        )],
    ),
]


def _source_series(db: Session, version: str, start: datetime | None = None,
                   end: datetime | None = None) -> pd.DataFrame:
    sql = (
        "SELECT timestamp, stream_id, vehicle_count FROM traffic_stream_observation "
        "WHERE dataset_version=:version AND stream_id IN ('S23','S24') "
        "AND data_valid_flag=1 AND vehicle_count IS NOT NULL"
    )
    params = {"version": version}
    if start is not None:
        sql += " AND timestamp>=:start AND timestamp<:end"
        params.update(start=start.isoformat(sep=" "), end=end.isoformat(sep=" "))
    rows = db.execute(text(sql), params).mappings().all()
    if not rows:
        return pd.DataFrame(columns=["timestamp", "left", "through_right"])
    frame = pd.DataFrame(rows)
    frame["timestamp"] = pd.to_datetime(frame["timestamp"])
    frame = frame.pivot(index="timestamp", columns="stream_id", values="vehicle_count")
    frame = frame.rename(columns={"S23": "left", "S24": "through_right"})
    return frame.reindex(columns=["left", "through_right"]).sort_index()


def _approach_options(db: Session, version: str) -> list[dict]:
    rows = db.execute(text(
        "SELECT DISTINCT site_name, direction FROM traffic_approach_observation "
        "WHERE dataset_version=:version AND data_valid_flag=1 "
        "AND flow_5min IS NOT NULL ORDER BY site_name,direction"
    ), {"version": version}).all()
    names = {"E2W": "东向西", "W2E": "西向东", "N2S": "北向南", "S2N": "南向北"}
    return [
        {"value": f"approach:{site}|{direction}", "label": f"{site} · {names.get(direction, direction)}",
         "kind": "交叉口方向", "site": site, "direction": names.get(direction, direction)}
        for site, direction in rows
    ]


def _target_options(approaches: list[dict], source_site: str, include_streams: bool) -> list[dict]:
    options = [item for item in approaches if item["site"] != source_site]
    if include_streams:
        options.extend(
            {"value": key, "label": label, "kind": "合流区实测点"}
            for key, (label, _) in DOWNSTREAM_STREAMS.items()
        )
    return options


@lru_cache(maxsize=1)
def _downstream_observations(path: Path, modified: int) -> pd.DataFrame:
    frame = pd.read_csv(
        path, usecols=["timestamp", "stream_id", "data_role", "vehicle_count", "avg_speed_kmh"],
        parse_dates=["timestamp"],
    )
    frame = frame[
        frame["stream_id"].isin(["S01", "S02", "S03"])
        & frame["data_role"].eq("downstream_reference")
    ]
    return frame.dropna(subset=["vehicle_count"]).set_index(["stream_id", "timestamp"]).sort_index()


def _merge_observation_times(start: datetime, end: datetime) -> pd.DatetimeIndex:
    if start.tzinfo is not None or end.tzinfo is not None or end <= start:
        raise ValueError("请选择有效的本地观测时段。")
    times = pd.date_range(pd.Timestamp(start).ceil("5min"), pd.Timestamp(end).floor("5min"),
                          freq="5min", inclusive="left")
    if times.empty:
        raise ValueError("所选时段至少需要一个完整的 5 分钟区间。")
    return times


def get_merge_observations(start: datetime, end: datetime) -> list[dict]:
    times = _merge_observation_times(start, end)
    observed = _downstream_observations(STREAM_FILE, STREAM_FILE.stat().st_mtime_ns)["vehicle_count"].unstack("stream_id")
    observed = observed.reindex(index=times, columns=["S01", "S02", "S03"])
    return [{
        "key": key,
        "vehicle_count": int(counts.sum()) if counts.notna().any() else None,
        "valid_intervals": int(counts.count()),
        "expected_intervals": len(times),
    } for key, counts in observed.items()]


@lru_cache(maxsize=1)
def _merge_map_flow_history(path: Path, modified: int) -> tuple[pd.DataFrame, pd.DataFrame]:
    counts = _downstream_observations(path, modified)["vehicle_count"].unstack("stream_id")
    mainline = list(MERGE_OBSERVATION_GROUPS["mainline"])
    counts = counts.reindex(columns=[*mainline, "S03"])
    history = pd.DataFrame({"mainline": counts[mainline].sum(axis=1, min_count=len(mainline)), "ramp": counts["S03"]})
    return history, history.quantile([0.5, 0.8])


def get_merge_direction_flows(start_time: str, end_time: str) -> list[DirectionFlow]:
    try:
        history, thresholds = _merge_map_flow_history(STREAM_FILE, STREAM_FILE.stat().st_mtime_ns)
    except FileNotFoundError:
        return []
    start = pd.Timestamp(start_time).ceil("5min")
    end = pd.Timestamp(end_time).floor("5min")
    averages = history.loc[(history.index >= start) & (history.index < end)].mean().dropna()
    return [
        make_direction_flow(route.site_name, route.direction, float(averages[key]),
                            float(thresholds.loc[0.5, key]), float(thresholds.loc[0.8, key]))
        for route in MERGE_OBSERVATION_ROUTES if (key := route.observation) in averages
    ]


def get_merge_observation_analysis(point: str, start: datetime, end: datetime,
                                   interval_minutes: int) -> dict:
    times = _merge_observation_times(start, end)
    if interval_minutes not in (5, 10, 20, 30, 60, 120, 180, 240, 360, 720, 1440):
        raise ValueError("请选择有效的时间颗粒度。")
    streams = list(MERGE_OBSERVATION_GROUPS[point])
    observed = _downstream_observations(STREAM_FILE, STREAM_FILE.stat().st_mtime_ns).unstack("stream_id")
    counts = observed["vehicle_count"].reindex(index=times, columns=streams)
    # All three source files carry the same speed series, with no independent lane or ramp speeds.
    speed = observed["avg_speed_kmh"].reindex(index=times, columns=streams).bfill(axis=1).iloc[:, 0]
    if point == "mainline":
        counts["total"] = counts.sum(axis=1, min_count=len(streams))

    def number(value):
        return round(float(value), 2) if pd.notna(value) else None

    series = counts.assign(avg_speed=speed).resample(f"{interval_minutes}min", origin=times[0]).mean()
    return {
        "series": [{
            "bucket_start": timestamp.isoformat(),
            "counts": {key: number(values[key]) for key in counts.columns},
            "avg_speed": number(values["avg_speed"]),
        } for timestamp, values in series.iterrows()],
        "totals": {key: number(values.sum(min_count=1)) for key, values in counts.items()},
        "averages": {key: number(values.mean()) for key, values in counts.items()},
        "avg_speed": number(speed.mean()),
    }


def _target_series(db: Session, version: str, target: str,
                   start: datetime | None = None, end: datetime | None = None) -> pd.Series:
    if target in DOWNSTREAM_STREAMS:
        _, stream_id = DOWNSTREAM_STREAMS[target]
        path = STREAM_FILE
        if not path.is_file():
            raise ValueError("缺少合流区下游原始观测文件。")
        observations = _downstream_observations(path, path.stat().st_mtime_ns)
        try:
            values = observations.loc[stream_id, "vehicle_count"]
        except KeyError:
            return pd.Series(dtype=float)
        if start is not None:
            values = values.loc[start:end - timedelta(microseconds=1)]
        return values.astype(float)
    elif target.startswith("approach:"):
        selection = target.removeprefix("approach:")
        site, separator, direction = selection.rpartition("|")
        codes = {"东向西": "E2W", "西向东": "W2E", "北向南": "N2S", "南向北": "S2N"}
        direction = codes.get(direction, direction)
        if not separator:
            raise ValueError("请选择一个有新版实测数据的路口方向。")
        sql = (
            "SELECT timestamp, flow_5min AS vehicle_count FROM traffic_approach_observation "
            "WHERE dataset_version=:version AND site_name=:site AND direction=:direction "
            "AND data_valid_flag=1 AND flow_5min IS NOT NULL"
        )
        params = {"version": version, "site": site, "direction": direction}
    else:
        raise ValueError("请选择一个有新版实测数据的路口方向。")
    if start is not None:
        sql += " AND timestamp>=:start AND timestamp<:end"
        params.update(start=start.isoformat(sep=" "), end=end.isoformat(sep=" "))
    rows = db.execute(text(sql), params).all()
    if not rows:
        return pd.Series(dtype=float)
    frame = pd.DataFrame(rows, columns=["timestamp", "vehicle_count"])
    frame["timestamp"] = pd.to_datetime(frame["timestamp"])
    # Preserve the last count if multiple records share a timestamp.
    frame = frame.drop_duplicates("timestamp", keep="last")
    return frame.set_index("timestamp")["vehicle_count"].astype(float).sort_index()


def _flow_residuals(flows: pd.DataFrame) -> pd.DataFrame:
    train = flows.loc[:DEFAULT_SPLIT.train_end]

    def calendar(index):
        return [index.dayofweek >= 5, index.hour, index.minute]

    baseline = train.groupby(calendar(train.index)).median()
    expected = baseline.reindex(pd.MultiIndex.from_arrays(calendar(flows.index)))
    return flows - expected.set_axis(flows.index)


def _historical_link(source: pd.Series, target: pd.Series) -> dict:
    joined = pd.concat([source.rename("source"), target.rename("target")], axis=1).dropna()
    joined = joined.loc[:DEFAULT_SPLIT.test_end]
    if len(joined) < 500:
        return {"status": "insufficient", "sample_count": len(joined), "best_lag_minutes": None, "correlation": None}

    residual = _flow_residuals(joined)
    candidates = []
    for lag in range(0, 31, 5):
        shifted_target = residual["target"].copy()
        shifted_target.index = shifted_target.index - pd.Timedelta(minutes=lag)
        aligned = pd.concat([residual["source"], shifted_target], axis=1).dropna()
        correlation = aligned["source"].corr(aligned["target"])
        if pd.notna(correlation):
            candidates.append((abs(float(correlation)), lag, float(correlation), len(aligned)))
    if not candidates:
        return {"status": "insufficient", "sample_count": len(joined), "best_lag_minutes": None, "correlation": None}
    _, lag, correlation, count = max(
        candidates,
        key=lambda candidate: (candidate[0], -candidate[1]),
    )
    return {
        "status": "observed_association",
        "sample_count": count,
        "best_lag_minutes": lag,
        "correlation": round(correlation, 3),
        "period": f"{joined.index.min():%Y-%m-%d} 至 {joined.index.max():%Y-%m-%d}",
    }


@ttl_cache(seconds=300, maxsize=32)
def _historical_links(bind, version: str, stream_modified: int | None, source_value: str | None,
                      source_site: str) -> list[dict]:
    with Session(bind=bind) as db:
        options = _target_options(_approach_options(db, version), source_site, stream_modified is not None)
        if source_value is None:
            all_source = _source_series(db, version)
            source_history = all_source["left"].add(all_source["through_right"])
        else:
            source_history = _target_series(db, version, source_value)
        return [
            {**option, **_historical_link(source_history, _target_series(db, version, option["value"]))}
            for option in options
        ]


def get_historical_associations(db: Session, version: str) -> dict:
    if not STREAM_FILE.is_file():
        raise ValueError("缺少合流区下游原始观测文件。")
    return {
        "source_site": SOURCE_SITE,
        "source_direction": "西向东",
        "historical_links": _historical_links(db.get_bind(), version, STREAM_FILE.stat().st_mtime_ns, None, SOURCE_SITE),
    }


def assess_signal_adjustment(db: Session, version: str, start: datetime, end: datetime,
                             target: str = "stream:S01", source: str | None = None) -> dict:
    if start.tzinfo is not None or end.tzinfo is not None or end <= start:
        raise ValueError("请选择有效的本地观测时段。")
    require_dataset_version(version)
    approaches = _approach_options(db, version)
    if source is not None:
        return _assess_approach(db, version, start, end, target, source, approaches)
    options = _target_options(approaches, SOURCE_SITE, include_streams=True)
    if target not in {item["value"] for item in options}:
        raise ValueError("请选择一个有新版实测数据的路口方向。")

    source_window = _source_series(db, version, start, end)
    target_window = _target_series(db, version, target, start, end)
    timeline = pd.date_range(start, end - timedelta(minutes=5), freq="5min")
    source_window = source_window.reindex(timeline)
    target_window = target_window.reindex(timeline)
    points = []
    for timestamp in timeline:
        source = source_window.loc[timestamp]
        target_value = target_window.get(timestamp)
        points.append({
            "timestamp": timestamp.isoformat(),
            "left": None if pd.isna(source["left"]) else int(source["left"]),
            "through_right": None if pd.isna(source["through_right"]) else int(source["through_right"]),
            "target": None if target_value is None or pd.isna(target_value) else int(target_value),
        })

    associations = get_historical_associations(db, version)
    historical_links = associations["historical_links"]
    historical_link = next(item for item in historical_links if item["value"] == target)
    source_counts = source_window.sum(min_count=1)
    stream_names = {"left": "左转单车道", "through_right": "直行、右转合计"}
    source_summary = [
        {
            "key": key, "name": stream_names[key],
            "vehicles": None if pd.isna(source_counts[key]) else int(source_counts[key]),
            "valid_slots": int(source_window[key].count()),
        }
        for key in ("left", "through_right")
    ]
    selected = next(item for item in options if item["value"] == target)
    return {
        **associations,
        "decision": "observation_only",
        "source_summary": source_summary,
        "target": selected,
        "options": options,
        "timeline": points,
        "historical_link": historical_link,
        "notice": "显示的是历史实测及时间关联，不是信号干预后的因果预测。",
    }


def _assess_approach(db: Session, version: str, start: datetime, end: datetime,
                     target: str, source: str, approaches: list[dict]) -> dict:
    reference = next((item for item in approaches if item["value"] == source), None)
    if reference is None:
        raise ValueError("请选择一个有新版实测数据的参照路口方向。")

    modified = STREAM_FILE.stat().st_mtime_ns if STREAM_FILE.is_file() else None
    links = _historical_links(db.get_bind(), version, modified, source, reference["site"])
    selected = next((item for item in links if item["value"] == target), None)
    if selected is None and links:
        selected = max(links, key=lambda item: abs(item["correlation"]) if item["correlation"] is not None else -1)

    source_window = _target_series(db, version, source, start, end)
    target_window = _target_series(db, version, selected["value"], start, end) if selected else pd.Series(dtype=float)
    return {
        "source": reference,
        "source_options": approaches,
        "source_total": int(source_window.sum()) if not source_window.empty else None,
        "target": selected,
        "target_total": int(target_window.sum()) if not target_window.empty else None,
        "historical_link": selected,
        "historical_links": links,
    }
