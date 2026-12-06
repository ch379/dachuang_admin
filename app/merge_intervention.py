from datetime import datetime
from functools import lru_cache
from itertools import product
from pathlib import Path

import numpy as np
import pandas as pd

from app.cache import ttl_cache
from app.intervention_assessment import (
    MERGE_OBSERVATION_ROUTES, STREAM_FILE, _approach_options, _flow_residuals, _merge_map_flow_history,
)
from app.merge_scenario import DEFAULT_RECEIVER, DIRECTION_CODES, SOURCE, STEP, _direction_flow
from ml.dataset import DEFAULT_SPLIT
from sqlalchemy import text
from sqlalchemy.orm import Session


POINTS = {
    "source": f"{SOURCE[0]} · {SOURCE[1]}",
    "receiver": f"{DEFAULT_RECEIVER[0]} · {DEFAULT_RECEIVER[1]}",
    "mainline": "合流区主线",
    "ramp": "合流区北向南匝道",
}
NORTH_EXTENSION = ("星光大道北延伸段", "北向南")
NORTH_EXTENSION_KEY = (NORTH_EXTENSION[0], DIRECTION_CODES[NORTH_EXTENSION[1]])
KANGTIAN = "星峰路—康田路交叉口"
XINGFENG = "星峰路交叉口"
HENGFU = "恒福路交叉口"
# The first count represents the direct corridor past the split. Subsequent counts
# represent monitored approaches added by the alternative, in their travel direction.
DETOUR_DIRECTIONS = {
    "kangtian-xingfeng": ((XINGFENG, "西向东"), ((HENGFU, "西向东"), (XINGFENG, "南向北"))),
    "kangtian-hengfu": ((XINGFENG, "西向东"), ((HENGFU, "西向东"), (HENGFU, "南向北"))),
    "xingfeng-kangtian": ((KANGTIAN, "东向西"), ((HENGFU, "北向南"), (KANGTIAN, "南向北"))),
    "xingfeng-hengfu": ((XINGFENG, "北向南"), ((KANGTIAN, "东向西"), (HENGFU, "西向东"))),
    "hengfu-kangtian": (SOURCE, (DEFAULT_RECEIVER,)),
    "hengfu-xingfeng": ((XINGFENG, "南向北"), ((KANGTIAN, "南向北"), (XINGFENG, "西向东"))),
}
# The alternate crosses the mapped S03 ramp bend in its measured direction.
# The original route does not use the ramp in either of these two trips.
DETOURS_ENTERING_RAMP = {"xingfeng-kangtian", "hengfu-xingfeng"}
RESPONSE = 0.10
SIGNAL_DETOUR_RESPONSES = (RESPONSE, 0.15)
RAMP_SHARE = 0.50
DETOUR_BUDGET_SHARES = (0.25, 0.5, 0.75, 1.0)


def _streams(modified):
    return _merge_map_flow_history(STREAM_FILE, modified)[0]


def merge_observation_revision():
    try:
        return STREAM_FILE.stat().st_mtime_ns
    except FileNotFoundError:
        return None


def merge_database_revision(bind):
    url = bind.engine.url
    if url.get_backend_name() != "sqlite" or not url.database or url.database == ":memory:":
        return None
    path = Path(url.database)

    def file_revision(file):
        try:
            info = file.stat()
            return info.st_mtime_ns, info.st_size
        except OSError:
            return None

    main = file_revision(path)
    return (main, file_revision(path.with_name(path.name + "-wal"))) if main else None


@lru_cache(maxsize=64)
def _downstream_references(cutoff, modified):
    return _streams(modified).loc[:cutoff].quantile(.8)


@ttl_cache(seconds=300, maxsize=16)
def _references(bind, version, cutoff, modified, database_revision):
    with Session(bind=bind) as db:
        approach = {
            key: _direction_flow(db, version, selection, datetime(1970, 1, 1), cutoff).quantile(.8)
            for key, selection in (("source", SOURCE), ("receiver", DEFAULT_RECEIVER))
        }
    downstream = _downstream_references(cutoff, modified).to_dict()
    return pd.Series({**approach, **downstream})


def _fit_historical_response(source, target, lags):
    history = pd.concat([source.rename("source"), target.rename("target")], axis=1).dropna().sort_index()
    if len(history) < 1000:
        return None
    times = pd.date_range(history.index[0], history.index[-1], freq=STEP)
    residuals = _flow_residuals(history).reindex(times)
    upstream = residuals["source"].to_numpy()
    downstream = residuals["target"].to_numpy()
    split = times.searchsorted(DEFAULT_SPLIT.train_end, side="right")
    if min(split, len(times) - split) < 500:
        return None
    best = None
    for lag in lags:
        x, y = upstream[:split - lag], downstream[lag:split]
        valid = np.isfinite(x) & np.isfinite(y)
        if valid.sum() < 500:
            continue
        x, y = x[valid], y[valid]
        if x.std() == 0 or y.std() == 0:
            continue
        correlation = np.corrcoef(x, y)[0, 1]
        if pd.notna(correlation) and (best is None or abs(correlation) > best[0]):
            best = abs(correlation), lag, x, y
    if best is None:
        return None
    _, lag, x, y = best
    # Keep both observations in each validation pair outside the training period.
    check_source, check_target = upstream[split:-lag], downstream[split + lag:]
    valid = np.isfinite(check_source) & np.isfinite(check_target)
    sample_count = int(valid.sum())
    if sample_count < 500:
        return None
    check_source, check_target = check_source[valid], check_target[valid]
    if check_source.std() == 0 or check_target.std() == 0:
        return None
    slope = np.cov(x, y)[0, 1] / x.var(ddof=1)
    validation_correlation = np.corrcoef(check_source, check_target)[0, 1]
    error = check_target - check_source * slope
    if (not np.isfinite(slope) or not np.isfinite(validation_correlation)
            or abs(validation_correlation) < .1 or (error ** 2).mean() >= (check_target ** 2).mean()):
        return None
    return {
        "coefficient": float(slope),
        "lag_minutes": lag * (STEP.seconds // 60),
        "validation_correlation": round(float(validation_correlation), 3),
        "validation_intervals": sample_count,
    }


@ttl_cache(seconds=1800, maxsize=8)
def _historical_responses(bind, version, observation_revision, database_revision):
    with Session(bind=bind) as db:
        approaches = _network_flow_samples(db, version, datetime(1970, 1, 1), DEFAULT_SPLIT.test_end)
    targets = {}
    if NORTH_EXTENSION_KEY in approaches:
        targets["north_extension"] = approaches[NORTH_EXTENSION_KEY]
    if observation_revision is not None:
        targets["mainline"] = _streams(observation_revision)["mainline"]
    responses = {}
    for key, source in approaches.items():
        for target_key, target in targets.items():
            if key == NORTH_EXTENSION_KEY and target_key == "north_extension":
                continue
            # Preserve the existing five-minute scenario from the north extension to the mainline.
            lags = (1,) if key == NORTH_EXTENSION_KEY else range(1, 7)
            if (response := _fit_historical_response(source, target, lags)) is not None:
                responses.setdefault(key, {})[target_key] = response
    return responses


def warm_merge_intervention_caches(bind, version):
    """Prepare the shared historical calculations before the first scenario request."""
    try:
        modified = STREAM_FILE.stat().st_mtime_ns
    except FileNotFoundError:
        return
    database_revision = merge_database_revision(bind)
    if database_revision is None:
        return
    _historical_responses(bind, version, modified, database_revision)


def _observation_points(counts, references):
    points = []
    for route in MERGE_OBSERVATION_ROUTES:
        key = route.observation
        values = counts[key]
        reference = references.get(key, np.nan)
        before = None
        if pd.notna(reference) and values.notna().all():
            before = round(float(values.sub(reference).clip(lower=0).sum()), 2)
        points.append({
            "key": key,
            "label": f"{route.site_name} · {route.direction}" if key == "mainline" else route.site_name,
            "before": before,
            "average_flow": round(float(values.mean()), 2) if values.notna().any() else None,
            "reference": round(float(reference), 2) if pd.notna(reference) else None,
            "valid_intervals": int(values.count()),
            "expected_intervals": len(values),
        })
    return points


def _downstream_projection(key, counts, reference, change, *, method, **details):
    before = counts.sub(reference).clip(lower=0)
    after = counts.add(change).clip(lower=0).sub(reference).clip(lower=0)
    return {
        "key": key,
        "after": round(float(after.sum()), 2),
        "flow_change": round(float(change.sum()), 2),
        "pressure_changes": _serialize_changes((after - before).to_frame(key)),
        "method": method,
        **details,
    }


def _scenario(baseline, limits, actions, *, trial_only=False, detour_share=1.0, response=RESPONSE,
              ramp_lag_slots=1, reserved_slots=2):
    flows = np.array(baseline.to_numpy(), dtype=float, order="F", copy=True)
    source_index = baseline.columns.get_loc("source")
    source = flows[:, source_index]
    source_limit = limits["source"]
    budget = source * response
    available = budget.copy()
    queue = np.zeros(len(flows))
    quantities = dict.fromkeys(actions, 0.0)
    receivers = [(flows[:, index], limits[key]) for index, key in enumerate(baseline.columns)
                 if key.startswith("receiver")]
    ramp = flows[:, baseline.columns.get_loc("ramp")] if "ramp" in baseline else None
    detour_arrivals = np.zeros(len(flows))
    for action in actions:
        for i in range(len(source) - max(reserved_slots, ramp_lag_slots + 1)):
            origin, destination = (i + 1, i) if action == "green" else (i, i + 1)
            if source[origin] <= source_limit:
                continue
            # All approaches share the same per-bin response budget in a combination.
            ramp_origin = origin + ramp_lag_slots
            amount = min(available[origin], source[origin] - source_limit)
            if ramp is not None:
                amount = min(amount, ramp[ramp_origin] / RAMP_SHARE)
            if action == "detour":
                amount = min(amount, budget[origin] * detour_share)
                if not trial_only:
                    room = min(limit - receiver[destination] for receiver, limit in receivers)
                    amount = min(amount, max(0, room))
                for receiver, _ in receivers:
                    receiver[destination] += amount
                detour_arrivals[destination] += amount
            else:
                # Shift arrivals or releases, preserving vehicles and tracking red-light holding.
                source[destination] += amount
                if ramp is not None:
                    ramp[destination + ramp_lag_slots] += amount * RAMP_SHARE
                if action == "red":
                    queue[origin] += amount
            source[origin] -= amount
            if ramp is not None:
                ramp[ramp_origin] -= amount * RAMP_SHARE
            available[origin] -= amount
            quantities[action] += amount

    pressure = flows.copy(order="F")
    pressure[:, source_index] += queue
    return flows, pressure, quantities, detour_arrivals


def _score_plan(baseline, limits, before, actions, *, points=POINTS, track_source=False, track_ramp=False,
                **scenario_options):
    trial_only = scenario_options.get("trial_only", False)
    response = scenario_options.get("response", RESPONSE)
    flows, pressure, quantities, detour_arrivals = _scenario(
        baseline, limits, actions, **scenario_options,
    )
    columns = baseline.columns
    times = baseline.index
    before_values = before.to_numpy()
    after = np.maximum(pressure - limits.reindex(columns).to_numpy(), 0)
    pressure_change = after - before_values
    flow_change = flows - baseline.to_numpy()
    before_totals = before_values.sum(axis=0)
    after_totals = after.sum(axis=0)
    reduction = round(float((before_totals - after_totals).sum()), 2)
    interval_checks = []
    point_details = []
    for key, label in points.items():
        index = columns.get_loc(key)
        increases = np.flatnonzero(pressure_change[:, index] > 1e-9)
        if increases.size:
            worst = increases[pressure_change[increases, index].argmax()]
            interval_checks.append({
                "point": label,
                "worse_intervals": len(increases),
                "max_increase": float(pressure_change[worst, index]),
                "worst_at": times[worst].isoformat(),
            })
        changes = flow_change[:, index]
        changed = np.flatnonzero(changes.round(2))
        point_details.append({
            "key": key,
            "label": label,
            "before": round(float(before_totals[index]), 2),
            "after": round(float(after_totals[index]), 2),
            "flow_change": round(float(changes.sum()), 2),
            "first_flow_change_at": times[changed[0]].isoformat() if changed.size else None,
        })
    plan = {
        "actions": list(actions),
        "qualified": not actions or (reduction > 0 and not interval_checks and not trial_only),
        "trial_only": trial_only,
        "response_percent": round(response * 100),
        "reduction": reduction,
        "interval_checks": interval_checks,
        "quantities": {action: round(amount, 2) for action, amount in quantities.items()},
        "pressure_changes": pd.DataFrame(pressure_change, index=times, columns=columns),
        "points": point_details,
    }
    if track_source:
        plan["_source_change"] = flow_change[:, columns.get_loc("source")]
    if track_ramp:
        plan["_ramp_change"] = detour_arrivals
    if "detour" in actions:
        flow_totals = dict(zip(columns, flows.sum(axis=0)))
        baseline_totals = baseline.sum()
        plan["detour_flow"] = {
            "start": times[0].isoformat(),
            "end": (times[-1] + STEP).isoformat(),
            "totals": {
                key: {
                    "before": round(float(baseline_totals[key]), 2),
                    "after": round(float(flow_totals[key]), 2),
                } for key in points if key != "mainline"
            },
            "changes": pd.DataFrame(flow_change, index=times, columns=columns).drop(
                columns="mainline", errors="ignore",
            ),
        }
    return plan


def _signal_detour_plans(baseline, limits, before, signal, original, responses, **timing):
    candidates = [original] if all(amount > 0 for amount in original["quantities"].values()) else []
    for response, order in product(responses, (("detour", signal), (signal, "detour"))):
        for share in DETOUR_BUDGET_SHARES:
            if response == RESPONSE and order[0] == "detour" and share == 1.0:
                continue
            plan = _score_plan(baseline, limits, before, order, detour_share=share, response=response, **timing)
            if all(amount > 0 for amount in plan["quantities"].values()):
                plan["actions"] = ["detour", signal]
                candidates.append(plan)

    if not candidates:
        return [original]
    best = max(candidates, key=lambda plan: (plan["reduction"], plan["qualified"]))
    eligible = [plan for plan in candidates if plan["qualified"]]
    if not best["qualified"] and eligible:
        return [best, max(eligible, key=lambda plan: plan["reduction"])]
    return [best]


def merge_intervention_window(start, end):
    if start.tzinfo or end.tzinfo or end <= start:
        raise ValueError("请选择有效的本地时间段。")
    first = pd.Timestamp(start).ceil("5min")
    last = pd.Timestamp(end).floor("5min")
    if last - first < 3 * STEP:
        raise ValueError("情景试算需要至少三个完整的 5 分钟区间。")
    return first, last


def evaluate_merge_interventions(db, version, start, end, *, responses=SIGNAL_DETOUR_RESPONSES,
                                ramp_lag_slots=1, reserved_slots=2):
    first, last = merge_intervention_window(start, end)
    times = pd.date_range(first, last, freq=STEP, inclusive="left")
    modified = STREAM_FILE.stat().st_mtime_ns
    baseline = _streams(modified).reindex(times).copy()
    for key, selection in (("source", SOURCE), ("receiver", DEFAULT_RECEIVER)):
        baseline[key] = _direction_flow(db, version, selection, times[0], times[-1]).reindex(times)
    baseline = baseline[list(POINTS)].astype(float)
    cutoff = min(DEFAULT_SPLIT.train_end, first.normalize() - STEP)
    bind = db.get_bind()
    limits = _references(bind, version, cutoff, modified, merge_database_revision(bind)).reindex(baseline.columns)
    return _regional_plans(baseline, limits, responses, ramp_lag_slots, reserved_slots)


def _regional_plans(baseline, limits, responses=SIGNAL_DETOUR_RESPONSES, ramp_lag_slots=1, reserved_slots=2,
                    *, track_source=False):
    if baseline.isna().any().any() or limits.isna().any():
        raise ValueError("该时段缺少完整观测或历史参考，请选择其他时段。")
    before = baseline.sub(limits).clip(lower=0)
    timing = {"ramp_lag_slots": ramp_lag_slots, "reserved_slots": reserved_slots, "track_source": track_source}
    plans = _evaluate_actions(baseline, limits, before, POINTS, responses, timing, include_standalone=True)
    plans.sort(key=lambda plan: (not plan["qualified"], -plan["reduction"], len(plan["actions"])))
    for plan in plans:
        _serialize_plan_changes(plan)
    return {
        "source": {"site_name": SOURCE[0], "direction": SOURCE[1]},
        "detour_receiver": {"site_name": DEFAULT_RECEIVER[0], "direction": DEFAULT_RECEIVER[1]},
        "ramp_lag_minutes": ramp_lag_slots * int(STEP.total_seconds() / 60),
        "plans": plans,
        "signal_detour_response_percentages": [round(value * 100) for value in responses],
    }


def _evaluate_actions(baseline, limits, before, points, responses, timing, *, include_standalone=False):
    plans = []
    modes = (False, True) if include_standalone else (True,)
    for detour, alert, signal in product(modes, (False, True), (None, "green", "red")):
        actions = tuple(action for action in ("detour" if detour else None, "alert" if alert else None, signal) if action)
        plan = _score_plan(baseline, limits, before, actions, points=points, **timing)
        if detour and signal and not alert:
            plans.extend(_signal_detour_plans(baseline, limits, before, signal, plan, responses, points=points, **timing))
        else:
            plans.append(plan)
    if not any(plan["quantities"].get("detour", 0) > 0 and plan["reduction"] > 0 for plan in plans):
        # Measure the impact of crossing the receiver reference when it prevents a useful trial.
        trial = _score_plan(baseline, limits, before, ("detour",), points=points, trial_only=True, **timing)
        if trial["quantities"]["detour"] > 0:
            index = next(i for i, plan in enumerate(plans) if plan["actions"] == ["detour"])
            plans[index] = trial
    return plans


def _serialize_changes(changes):
    changes = changes.round(2)
    changes = changes.loc[changes.ne(0).any(axis=1)]
    return [
        {"timestamp": timestamp.isoformat(), **dict(zip(changes.columns, values))}
        for timestamp, *values in changes.itertuples()
    ]


def _serialize_plan_changes(plan):
    plan["pressure_changes"] = _serialize_changes(plan["pressure_changes"])
    if "detour_flow" in plan:
        flow = plan["detour_flow"]
        flow["changes"] = _serialize_changes(flow["changes"])


@ttl_cache(seconds=300, maxsize=16)
def _network_references(bind, version, cutoff, database_revision):
    with Session(bind=bind) as db:
        rows = db.execute(text(
            "SELECT site_name, direction, flow_5min FROM traffic_approach_observation "
            "WHERE dataset_version=:version AND timestamp<=:cutoff "
            "AND data_valid_flag=1 AND flow_5min IS NOT NULL"
        ), {"version": version, "cutoff": cutoff.isoformat(sep=" ")}).all()
    if not rows:
        return {}
    history = pd.DataFrame(rows, columns=["site", "direction", "flow"])
    return history.groupby(["site", "direction"])["flow"].quantile(.8).to_dict()


def _network_flow_samples(db, version, start, end):
    rows = db.execute(text(
        "SELECT timestamp, site_name, direction, flow_5min FROM traffic_approach_observation "
        "WHERE dataset_version=:version AND timestamp>=:start AND timestamp<=:end "
        "AND data_valid_flag=1 AND flow_5min IS NOT NULL"
    ), {
        "version": version, "start": start.isoformat(sep=" "), "end": end.isoformat(sep=" "),
    }).all()
    if not rows:
        return {}
    samples = pd.DataFrame(rows, columns=["timestamp", "site", "direction", "flow"])
    samples["timestamp"] = pd.to_datetime(samples["timestamp"], format="ISO8601")
    samples = samples.drop_duplicates(["site", "direction", "timestamp"], keep="last").set_index("timestamp")
    return {key: group["flow"].astype(float) for key, group in samples.groupby(["site", "direction"], sort=False)}


def _direction_details(selection):
    site, direction = selection
    return {"site_name": site, "direction": direction}


def _evaluate_network_detours(observations, regional, downstream_counts, downstream_references):
    plans = []
    summaries = []
    for route_key, (source, receivers) in DETOUR_DIRECTIONS.items():
        selections = {"source": source, **{f"receiver_{i}": value for i, value in enumerate(receivers, 1)}}
        points = {key: " · ".join(selection) for key, selection in selections.items()}
        summary = {
            "route_key": route_key, "source": _direction_details(source),
            "receivers": [_direction_details(receiver) for receiver in receivers],
            "reduction": None, "vehicles": None, "status": "missing",
        }
        summaries.append(summary)
        if route_key == "hengfu-kangtian" and regional is not None:
            candidates = [plan for plan in regional["plans"] if "detour" in plan["actions"]]
            metadata = {"scope": "merge", "ramp_lag_minutes": regional["ramp_lag_minutes"]}
        elif all(selection in observations for selection in selections.values()):
            baseline = pd.DataFrame({key: observations[selection][0] for key, selection in selections.items()})
            limits = pd.Series({key: observations[selection][1] for key, selection in selections.items()})
            before = baseline.sub(limits).clip(lower=0)
            report_ramp = (
                route_key in DETOURS_ENTERING_RAMP and pd.notna(downstream_references.get("ramp", np.nan))
                and downstream_counts["ramp"].notna().all()
            )
            candidates = _evaluate_actions(
                baseline, limits, before, points, SIGNAL_DETOUR_RESPONSES,
                {"track_source": True, "track_ramp": report_ramp},
            )
            for plan in candidates:
                if report_ramp:
                    plan["downstream_projection"] = _downstream_projection(
                        "ramp", downstream_counts["ramp"], downstream_references["ramp"],
                        pd.Series(plan.pop("_ramp_change"), index=baseline.index),
                        method="ramp_route", coefficient=None,
                    )
                _serialize_plan_changes(plan)
            metadata = {"scope": "corridor"}
        else:
            continue
        pure = next(plan for plan in candidates if plan["actions"] == ["detour"])
        summary.update(
            reduction=pure["reduction"], vehicles=pure["quantities"]["detour"],
            status="qualified" if pure["qualified"] else "comparison" if pure["trial_only"] else "inactive",
        )
        plans.extend({
            **plan, **metadata, "route_key": route_key, "source": summary["source"],
            "detour_receivers": summary["receivers"], "detour_receiver": summary["receivers"][0],
        } for plan in candidates)
    return plans, summaries


def evaluate_network_interventions(db, version, start, end):
    first, last = merge_intervention_window(start, end)
    times = pd.date_range(first, last, freq=STEP, inclusive="left")
    cutoff = min(DEFAULT_SPLIT.train_end, first.normalize() - STEP)
    try:
        modified = STREAM_FILE.stat().st_mtime_ns
        downstream_counts = _streams(modified).reindex(times)
        downstream_references = _downstream_references(cutoff, modified)
    except FileNotFoundError:
        downstream_counts = pd.DataFrame(index=times, columns=["mainline", "ramp"], dtype=float)
        downstream_references = pd.Series(dtype=float)
        modified = None
    bind = db.get_bind()
    database_revision = merge_database_revision(bind)
    references = _network_references(bind, version, cutoff, database_revision)
    approaches = _approach_options(db, version)
    windows = {key: counts.reindex(times) for key, counts in
               _network_flow_samples(db, version, times[0], times[-1]).items()}
    empty_window = pd.Series(index=times, dtype=float)
    extension_counts = windows.get(NORTH_EXTENSION_KEY, empty_window)
    extension_reference = references.get(NORTH_EXTENSION_KEY)
    extension_before = None
    if extension_reference is not None and extension_counts.notna().all():
        extension_before = round(float(extension_counts.sub(extension_reference).clip(lower=0).sum()), 2)
    evaluated = []
    plans = []
    observations = {}
    regional = None
    for option in approaches:
        selection = option["site"], option["direction"]
        source = {"site_name": selection[0], "direction": selection[1]}
        key = (selection[0], DIRECTION_CODES[selection[1]])
        reference = references.get(key)
        if reference is None:
            continue
        counts = windows.get(key, empty_window)
        if counts.isna().any():
            continue
        observations[selection] = counts, reference
        evaluated.append(source)
        if selection == SOURCE and modified is not None:
            receiver_key = (DEFAULT_RECEIVER[0], DIRECTION_CODES[DEFAULT_RECEIVER[1]])
            regional_baseline = downstream_counts.assign(
                source=counts, receiver=windows.get(receiver_key, empty_window),
            )[list(POINTS)]
            regional_limits = _references(bind, version, cutoff, modified, database_revision).reindex(regional_baseline.columns)
            try:
                regional = _regional_plans(regional_baseline, regional_limits, track_source=True)
            except ValueError:
                pass  # The approach can still be evaluated on its own observations.
            else:
                plans.extend({
                    **plan, "source": source, "scope": "merge",
                    "ramp_lag_minutes": regional["ramp_lag_minutes"],
                } for plan in regional["plans"] if plan["actions"] and "detour" not in plan["actions"])
                continue

        baseline = counts.to_frame("source")
        limits = pd.Series({"source": reference})
        before = baseline.sub(limits).clip(lower=0)
        for action in ("alert", "green", "red"):
            plan = _score_plan(
                baseline, limits, before, (action,), points={"source": option["label"]},
                track_source=True,
            )
            if plan["quantities"][action] > 0:
                _serialize_plan_changes(plan)
                plans.append({**plan, "source": source, "scope": "approach"})

    if not evaluated:
        raise ValueError("该时段缺少完整观测或历史参考，请选择其他时段。")
    detour_plans, route_summaries = _evaluate_network_detours(
        observations, regional, downstream_counts, downstream_references,
    )
    plans.extend(detour_plans)
    plans = [plan for plan in plans if plan["pressure_changes"]
             and all(plan["quantities"][action] > 0 for action in plan["actions"])]
    plans.sort(key=lambda plan: (-plan["reduction"], not plan["qualified"]))
    historical_targets = {
        key: (counts.to_numpy(), reference, np.maximum(counts.to_numpy() - reference, 0))
        for key, counts, reference in (
            ("north_extension", extension_counts, extension_reference),
            ("mainline", downstream_counts["mainline"], downstream_references.get("mainline")),
        )
        if pd.notna(reference) and counts.notna().all()
    }
    # Project the intervention direction once. Receiver counts can follow the same vehicles.
    responses = _historical_responses(bind, version, modified, database_revision) if plans and historical_targets else {}
    timestamps = [time.isoformat() for time in times] if responses else []
    for plan in plans:
        source = plan["source"]
        source_key = (source["site_name"], DIRECTION_CODES[source["direction"]])
        source_change = plan.pop("_source_change")
        for key, fit in responses.get(source_key, {}).items():
            if key not in historical_targets:
                continue
            lag = fit["lag_minutes"] // (STEP.seconds // 60)
            counts, reference, before = historical_targets[key]
            after = before.copy()
            after[lag:] = np.maximum(counts[lag:] + source_change[:-lag] * fit["coefficient"] - reference, 0)
            change = (after - before).round(2)
            plan.setdefault("historical_projections", {})[key] = {
                **fit, "key": key, "method": "historical_link", "after": round(float(after.sum()), 2),
                "flow_change": round(float(change.sum()), 2),
                "pressure_changes": [{"timestamp": timestamps[i], key: float(change[i])}
                                     for i in np.flatnonzero(change)],
            }
    return {
        "plans": plans,
        "detour_direction_trials": route_summaries,
        "downstream_observations": _observation_points(downstream_counts, downstream_references),
        "evaluated_sources": evaluated,
        "available_sources": len(approaches),
        "north_extension_observation": {
            "site_name": NORTH_EXTENSION[0],
            "direction": NORTH_EXTENSION[1],
            "average_flow": round(float(extension_counts.mean()), 2) if extension_counts.notna().any() else None,
            "reference": round(float(extension_reference), 2) if extension_reference is not None else None,
            "valid_intervals": int(extension_counts.count()),
            "expected_intervals": len(times),
            "before": extension_before,
        },
        "signal_detour_response_percentages": [round(value * 100) for value in SIGNAL_DETOUR_RESPONSES],
    }
