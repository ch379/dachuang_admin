from datetime import datetime
from itertools import product

import numpy as np
import pandas as pd

from app.cache import ttl_cache
from app.intervention_assessment import STREAM_FILE, _downstream_observations
from app.merge_scenario import DEFAULT_RECEIVER, SOURCE, STEP, _direction_flow
from ml.dataset import DEFAULT_SPLIT
from sqlalchemy.orm import Session


POINTS = {
    "source": f"{SOURCE[0]} · {SOURCE[1]}",
    "receiver": f"{DEFAULT_RECEIVER[0]} · {DEFAULT_RECEIVER[1]}",
    "mainline": "合流区主线",
    "ramp": "合流区北向南匝道",
}
RESPONSE = 0.10
SIGNAL_DETOUR_RESPONSES = (RESPONSE, 0.15, 0.18)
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
    receiver = flows["receiver"].to_numpy(copy=True)
    ramp = flows["ramp"].to_numpy(copy=True)
    for action in actions:
        for i in range(len(source) - max(reserved_slots, ramp_lag_slots + 1)):
            origin, destination = (i + 1, i) if action == "green" else (i, i + 1)
            if source[origin] <= limits["source"]:
                continue
            # All approaches share the same per-bin response budget in a combination.
            ramp_origin = origin + ramp_lag_slots
            amount = min(available[origin], source[origin] - limits["source"], ramp[ramp_origin] / RAMP_SHARE)
            if action == "detour":
                amount = min(amount, budget[origin] * detour_share)
                if not trial_only:
                    amount = min(amount, max(0, limits["receiver"] - receiver[destination]))
                receiver[destination] += amount
            else:
                # Shift arrivals or releases, preserving vehicles and tracking red-light holding.
                source[destination] += amount
                ramp[destination + ramp_lag_slots] += amount * RAMP_SHARE
                if action == "red":
                    queue[origin] += amount
            source[origin] -= amount
            ramp[ramp_origin] -= amount * RAMP_SHARE
            available[origin] -= amount
            quantities[action] += amount

    flows["source"] = source
    flows["receiver"] = receiver
    flows["ramp"] = ramp
    pressure = flows.copy()
    pressure["source"] += queue
    return flows, pressure, quantities


def _score_plan(baseline, limits, before, actions, **scenario_options):
    trial_only = scenario_options.get("trial_only", False)
    response = scenario_options.get("response", RESPONSE)
    flows, pressure, quantities = _scenario(
        baseline, limits, actions, **scenario_options,
    )
    after = pressure.sub(limits).clip(lower=0)
    pressure_change = after - before
    reduction = round(float((before.sum() - after.sum()).sum()), 2)
    interval_checks = []
    for key in POINTS:
        increases = pressure_change.loc[pressure_change[key].gt(1e-9), key]
        if not increases.empty:
            interval_checks.append({
                "point": POINTS[key],
                "worse_intervals": len(increases),
                "max_increase": float(increases.max()),
                "worst_at": increases.idxmax().isoformat(),
            })
    return {
        "actions": list(actions),
        "qualified": not actions or (reduction > 0 and not interval_checks and not trial_only),
        "trial_only": trial_only,
        "response_percent": round(response * 100),
        "reduction": reduction,
        "interval_checks": interval_checks,
        "quantities": {action: round(amount, 2) for action, amount in quantities.items()},
        "points": [{
            "key": key,
            "label": label,
            "before": round(float(before[key].sum()), 2),
            "after": round(float(after[key].sum()), 2),
            "flow_change": round(float(flows[key].sum() - baseline[key].sum()), 2),
        } for key, label in POINTS.items()],
    }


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
    return {"plans": plans, "signal_detour_response_percentages": [round(value * 100) for value in responses]}
