from datetime import datetime
from itertools import product

import numpy as np
import pandas as pd

from app.cache import ttl_cache
from app.intervention_assessment import STREAM_FILE, _approach_options, _downstream_observations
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
RESPONSE = 0.10
SIGNAL_DETOUR_RESPONSES = (RESPONSE, 0.15)
RAMP_SHARE = 0.50
DETOUR_BUDGET_SHARES = (0.25, 0.5, 0.75, 1.0)


def _streams(modified):
    streams = _downstream_observations(STREAM_FILE, modified)["vehicle_count"].unstack("stream_id")
    return pd.DataFrame({
        "mainline": streams["S01"] + streams["S02"],
        "ramp": streams["S03"],
    })


@ttl_cache(seconds=300, maxsize=16)
def _references(bind, version, cutoff, modified):
    with Session(bind=bind) as db:
        approach = {
            key: _direction_flow(db, version, selection, datetime(1970, 1, 1), cutoff).quantile(.8)
            for key, selection in (("source", SOURCE), ("receiver", DEFAULT_RECEIVER))
        }
    downstream = _streams(modified).loc[:cutoff].quantile(.8).to_dict()
    return pd.Series({**approach, **downstream})


def _scenario(baseline, limits, actions, *, trial_only=False, detour_share=1.0, response=RESPONSE,
              ramp_lag_slots=1, reserved_slots=2):
    flows = baseline.copy()
    budget = baseline["source"].to_numpy() * response
    available = budget.copy()
    queue = np.zeros(len(flows))
    quantities = dict.fromkeys(actions, 0.0)
    source = flows["source"].to_numpy(copy=True)
    receiver = flows["receiver"].to_numpy(copy=True) if "receiver" in flows else None
    ramp = flows["ramp"].to_numpy(copy=True) if "ramp" in flows else None
    for action in actions:
        for i in range(len(source) - max(reserved_slots, ramp_lag_slots + 1)):
            origin, destination = (i + 1, i) if action == "green" else (i, i + 1)
            if source[origin] <= limits["source"]:
                continue
            # All approaches share the same per-bin response budget in a combination.
            ramp_origin = origin + ramp_lag_slots
            amount = min(available[origin], source[origin] - limits["source"])
            if ramp is not None:
                amount = min(amount, ramp[ramp_origin] / RAMP_SHARE)
            if action == "detour":
                amount = min(amount, budget[origin] * detour_share)
                if not trial_only:
                    amount = min(amount, max(0, limits["receiver"] - receiver[destination]))
                receiver[destination] += amount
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

    flows["source"] = source
    if receiver is not None:
        flows["receiver"] = receiver
    if ramp is not None:
        flows["ramp"] = ramp
    pressure = flows.copy()
    pressure["source"] += queue
    return flows, pressure, quantities


def _score_plan(baseline, limits, before, actions, *, points=POINTS, **scenario_options):
    trial_only = scenario_options.get("trial_only", False)
    response = scenario_options.get("response", RESPONSE)
    flows, pressure, quantities = _scenario(
        baseline, limits, actions, **scenario_options,
    )
    after = pressure.sub(limits).clip(lower=0)
    pressure_change = after - before
    flow_change = flows - baseline
    reduction = round(float((before.sum() - after.sum()).sum()), 2)
    interval_checks = []
    for key, label in points.items():
        increases = pressure_change.loc[pressure_change[key].gt(1e-9), key]
        if not increases.empty:
            interval_checks.append({
                "point": label,
                "worse_intervals": len(increases),
                "max_increase": float(increases.max()),
                "worst_at": increases.idxmax().isoformat(),
            })
    plan = {
        "actions": list(actions),
        "qualified": not actions or (reduction > 0 and not interval_checks and not trial_only),
        "trial_only": trial_only,
        "response_percent": round(response * 100),
        "reduction": reduction,
        "interval_checks": interval_checks,
        "quantities": {action: round(amount, 2) for action, amount in quantities.items()},
        "pressure_changes": pressure_change,
        "points": [{
            "key": key,
            "label": label,
            "before": round(float(before[key].sum()), 2),
            "after": round(float(after[key].sum()), 2),
            "flow_change": round(float(flow_change[key].sum()), 2),
            "first_flow_change_at": next(
                (timestamp.isoformat() for timestamp in flow_change.index[flow_change[key].round(2).ne(0)]),
                None,
            ),
        } for key, label in points.items()],
    }
    if "detour" in actions:
        plan["detour_flow"] = {
            "start": flows.index[0].isoformat(),
            "end": (flows.index[-1] + STEP).isoformat(),
            "totals": {
                key: {
                    "before": round(float(baseline[key].sum()), 2),
                    "after": round(float(flows[key].sum()), 2),
                } for key in points if key != "mainline"
            },
            "changes": flow_change.drop(columns="mainline", errors="ignore"),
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


def evaluate_merge_interventions(db, version, start, end, *, responses=SIGNAL_DETOUR_RESPONSES,
                                ramp_lag_slots=1, reserved_slots=2):
    if start.tzinfo or end.tzinfo or end <= start:
        raise ValueError("请选择有效的本地时间段。")
    first = pd.Timestamp(start).ceil("5min")
    times = pd.date_range(first, pd.Timestamp(end).floor("5min"), freq=STEP, inclusive="left")
    if len(times) < 3:
        raise ValueError("情景试算需要至少三个完整的 5 分钟区间。")
    modified = STREAM_FILE.stat().st_mtime_ns
    baseline = _streams(modified).reindex(times).copy()
    for key, selection in (("source", SOURCE), ("receiver", DEFAULT_RECEIVER)):
        baseline[key] = _direction_flow(db, version, selection, times[0], times[-1]).reindex(times)
    baseline = baseline[list(POINTS)].astype(float)
    cutoff = min(DEFAULT_SPLIT.train_end, first.normalize() - STEP)
    limits = _references(db.get_bind(), version, cutoff, modified).reindex(baseline.columns)
    if baseline.isna().any().any() or limits.isna().any():
        raise ValueError("该时段缺少完整观测或历史参考，请选择其他时段。")
    before = baseline.sub(limits).clip(lower=0)
    timing = {"ramp_lag_slots": ramp_lag_slots, "reserved_slots": reserved_slots}
    plans = []
    for detour, alert, signal in product((False, True), (False, True), (None, "green", "red")):
        actions = tuple(action for action in ("detour" if detour else None, "alert" if alert else None, signal) if action)
        plan = _score_plan(baseline, limits, before, actions, **timing)
        if detour and signal and not alert:
            plans.extend(_signal_detour_plans(baseline, limits, before, signal, plan, responses, **timing))
        else:
            plans.append(plan)
    if not any(plan["quantities"].get("detour", 0) > 0 and plan["reduction"] > 0 for plan in plans):
        # Measure the impact of crossing the receiver reference when it prevents a useful trial.
        trial = _score_plan(baseline, limits, before, ("detour",), trial_only=True, **timing)
        if trial["quantities"]["detour"] > 0:
            index = next(i for i, plan in enumerate(plans) if plan["actions"] == ["detour"])
            plans[index] = trial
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
def _network_references(bind, version, cutoff):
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


def evaluate_network_interventions(db, version, start, end):
    if start.tzinfo or end.tzinfo or end <= start:
        raise ValueError("请选择有效的本地时间段。")
    first = pd.Timestamp(start).ceil("5min")
    times = pd.date_range(first, pd.Timestamp(end).floor("5min"), freq=STEP, inclusive="left")
    if len(times) < 3:
        raise ValueError("情景试算需要至少三个完整的 5 分钟区间。")
    cutoff = min(DEFAULT_SPLIT.train_end, first.normalize() - STEP)
    references = _network_references(db.get_bind(), version, cutoff)
    approaches = _approach_options(db, version)
    extension_counts = _direction_flow(db, version, NORTH_EXTENSION, times[0], times[-1]).reindex(times)
    extension_reference = references.get((NORTH_EXTENSION[0], DIRECTION_CODES[NORTH_EXTENSION[1]]))
    extension_before = None
    if extension_reference is not None and extension_counts.notna().all():
        extension_before = round(float(extension_counts.sub(extension_reference).clip(lower=0).sum()), 2)
    evaluated = []
    plans = []
    for option in approaches:
        selection = option["site"], option["direction"]
        source = {"site_name": selection[0], "direction": selection[1]}
        if selection == SOURCE:
            try:
                regional = evaluate_merge_interventions(db, version, start, end)
            except (ValueError, FileNotFoundError):
                pass  # The approach can still be evaluated on its own observations.
            else:
                evaluated.append(source)
                plans.extend({
                    **plan, "source": source, "scope": "merge",
                    "detour_receiver": regional["detour_receiver"],
                    "ramp_lag_minutes": regional["ramp_lag_minutes"], "route_key": "hengfu-kangtian",
                } for plan in regional["plans"] if plan["actions"])
                continue

        reference = references.get((selection[0], DIRECTION_CODES[selection[1]]))
        if reference is None:
            continue
        counts = extension_counts if selection == NORTH_EXTENSION else _direction_flow(
            db, version, selection, times[0], times[-1],
        ).reindex(times)
        if counts.isna().any():
            continue
        evaluated.append(source)
        baseline = counts.to_frame("source")
        limits = pd.Series({"source": reference})
        before = baseline.sub(limits).clip(lower=0)
        for action in ("alert", "green", "red"):
            plan = _score_plan(baseline, limits, before, (action,), points={"source": option["label"]})
            if plan["quantities"][action] > 0:
                _serialize_plan_changes(plan)
                plans.append({**plan, "source": source, "scope": "approach"})

    if not evaluated:
        raise ValueError("该时段缺少完整观测或历史参考，请选择其他时段。")
    plans = [plan for plan in plans if plan["pressure_changes"]
             and all(plan["quantities"][action] > 0 for action in plan["actions"])]
    plans.sort(key=lambda plan: (-plan["reduction"], not plan["qualified"]))
    return {
        "plans": plans,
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
