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
RAMP_SHARE = 0.50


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


def _scenario(baseline, limits, actions):
    flows = baseline.copy()
    budget = baseline["source"].to_numpy() * RESPONSE
    available = budget.copy()
    queue = np.zeros(len(flows))
    quantities = dict.fromkeys(actions, 0.0)
    source = flows["source"].to_numpy(copy=True)
    receiver = flows["receiver"].to_numpy(copy=True)
    ramp = flows["ramp"].to_numpy(copy=True)
    for action in actions:
        for i in range(len(source) - 2):
            origin, destination = (i + 1, i) if action == "green" else (i, i + 1)
            if source[origin] <= limits["source"]:
                continue
            # All approaches share the same per-bin response budget in a combination.
            amount = min(available[origin], source[origin] - limits["source"], ramp[origin + 1] / RAMP_SHARE)
            if action == "detour":
                amount = min(amount, max(0, limits["receiver"] - receiver[destination]))
                receiver[destination] += amount
            else:
                # Shift arrivals or releases, preserving vehicles and tracking red-light holding.
                source[destination] += amount
                ramp[destination + 1] += amount * RAMP_SHARE
                if action == "red":
                    queue[origin] += amount
            source[origin] -= amount
            ramp[origin + 1] -= amount * RAMP_SHARE
            available[origin] -= amount
            quantities[action] += amount

    flows["source"] = source
    flows["receiver"] = receiver
    flows["ramp"] = ramp
    pressure = flows.copy()
    pressure["source"] += queue
    return flows, pressure, quantities


def evaluate_merge_interventions(db, version, start, end):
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
    plans = []
    for detour, alert, signal in product((False, True), (False, True), (None, "green", "red")):
        actions = tuple(action for action in ("detour" if detour else None, "alert" if alert else None, signal) if action)
        flows, pressure, quantities = _scenario(baseline, limits, actions)
        after = pressure.sub(limits).clip(lower=0)
        gains = before.sum() - after.sum()
        # Exclude combinations that add pressure at any monitored point, even if others improve.
        qualified = bool(gains.ge(-1e-9).all())
        plans.append({
            "actions": list(actions),
            "qualified": qualified,
            "reduction": round(float(gains.sum()), 2),
            "quantities": {action: round(amount, 2) for action, amount in quantities.items()},
            "points": [{
                "key": key,
                "label": label,
                "before": round(float(before[key].sum()), 2),
                "after": round(float(after[key].sum()), 2),
                "flow_change": round(float(flows[key].sum() - baseline[key].sum()), 2),
            } for key, label in POINTS.items()],
        })
    plans.sort(key=lambda plan: (not plan["qualified"], -plan["reduction"], len(plan["actions"])))
    return {"plans": plans}
