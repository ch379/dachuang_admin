"""Replay intervention scenarios on weekday observations after the reference period."""

from argparse import ArgumentParser
from collections import Counter
from datetime import datetime, time, timedelta
from itertools import product
from statistics import mean

import pandas as pd

from app.db import SessionLocal
from app.merge_intervention import SIGNAL_DETOUR_RESPONSES, evaluate_merge_interventions
from ml.dataset import DEFAULT_SPLIT
from ml.versioned_inference import VERSION


PERIODS = {"早高峰": 7, "平峰": 12, "晚高峰": 16}
ACTIONS = {"detour": "改道", "alert": "车主提醒", "green": "绿灯试算", "red": "红灯试算"}
RAMP_LAG_SLOTS = (0, 1, 2, 3)


def _weekdays():
    return pd.bdate_range(DEFAULT_SPLIT.train_end.date() + timedelta(days=1), DEFAULT_SPLIT.test_end.date())


def _action_name(actions):
    return " + ".join(ACTIONS[action] for action in actions) or "维持现状"


def _effective_actions(plan):
    return tuple(action for action in plan["actions"] if plan["quantities"][action] > 0)


def backtest(db):
    days = _weekdays()
    for period, hour in PERIODS.items():
        winners = Counter()
        reductions = []
        missing = []
        short_term_worse = 0
        positive_without_worsening = 0
        print(f"\n{period} {hour:02d}:00–{hour + 2:02d}:00")
        for day in days:
            start = datetime.combine(day.date(), time(hour))
            end = start + timedelta(hours=2)
            try:
                plans = evaluate_merge_interventions(db, VERSION, start, end)["plans"]
            except ValueError as exc:
                missing.append(start.date())
                print(f"{start.date()} 跳过，{exc}")
                continue
            winner = plans[0]
            name = _action_name(winner["actions"])
            winners[name] += 1
            reductions.append(winner["reduction"])
            checks = winner["interval_checks"]
            short_term_worse += bool(checks)
            positive_without_worsening += any(
                plan["reduction"] > 0 and not plan["interval_checks"] for plan in plans
            )
            screened_out = sum(plan["reduction"] > 0 and bool(plan["interval_checks"]) for plan in plans)
            print(f"{start.date()} {name}，总减压得分 {winner['reduction']:.2f}，"
                  f"因短时恶化筛掉 {screened_out} 个正收益方案")
            for check in checks:
                worst_time = datetime.fromisoformat(check["worst_at"]).strftime("%H:%M")
                print(f"  {check['point']}有 {check['worse_intervals']} 个区间压力增加，"
                      f"{worst_time} 增幅最大，为 {check['max_increase']:.2f}")
        evaluated = len(days) - len(missing)
        improved = sum(reduction > 0 for reduction in reductions)
        print(f"汇总：有效 {evaluated}/{len(days)}，执行建议正收益 {improved}，"
              f"执行建议局部短时恶化 {short_term_worse}，有无恶化正收益备选 {positive_without_worsening}")
        if reductions:
            print(f"平均减压得分 {mean(reductions):.2f}，执行建议分布 {dict(winners)}")


def _compare_assumptions(db, start, end):
    combinations = {}
    match_counts = Counter()
    # Use the same actionable departure slots, reserving the tail for the longest assumed lag.
    for cap, lag in product(SIGNAL_DETOUR_RESPONSES, RAMP_LAG_SLOTS):
        responses = tuple(rate for rate in SIGNAL_DETOUR_RESPONSES if rate <= cap)
        plans = evaluate_merge_interventions(
            db, VERSION, start, end, responses=responses, ramp_lag_slots=lag, reserved_slots=max(RAMP_LAG_SLOTS) + 1,
        )["plans"]
        winner = plans[0]
        assert winner["qualified"] and not winner["interval_checks"]
        combinations[cap, lag] = _effective_actions(winner)
        passed = {_effective_actions(plan) for plan in plans if plan["qualified"]}
        match_counts.update(passed - {()})
    stable_cap = all(len({combinations[cap, lag] for cap in SIGNAL_DETOUR_RESPONSES}) == 1 for lag in RAMP_LAG_SLOTS)
    stable_lag = all(len({combinations[cap, lag] for lag in RAMP_LAG_SLOTS}) == 1 for cap in SIGNAL_DETOUR_RESPONSES)
    robust = [actions for actions, occurrences in match_counts.items() if occurrences == len(combinations)]
    return combinations, stable_cap, stable_lag, sorted(robust)


def compare_sensitivity(db):
    for period, hour in PERIODS.items():
        counts = Counter()
        print(f"\n{period} {hour:02d}:00–{hour + 2:02d}:00", flush=True)
        for day in _weekdays():
            start = datetime.combine(day.date(), time(hour))
            try:
                choices, stable_cap, stable_lag, robust = _compare_assumptions(db, start, start + timedelta(hours=2))
            except ValueError as exc:
                print(f"{start.date()} 跳过，{exc}", flush=True)
                continue
            winners = Counter(_action_name(actions) for actions in choices.values())
            cap = SIGNAL_DETOUR_RESPONSES[-1]
            reference = _action_name(choices[cap, 1])
            counts.update({"evaluated": 1, "stable": len(winners) == 1, "stable_cap": stable_cap,
                           "stable_lag": stable_lag, "robust": bool(robust)})
            robust_names = "、".join(map(_action_name, robust)) or "无"
            print(f"{start.date()} {cap:.0%}/5分钟情景 {reference}，{len(choices)} 组建议分布 {dict(winners)}，"
                  f"共同通过方案 {robust_names}", flush=True)
        print(f"有效 {counts['evaluated']}，建议完全一致 {counts['stable']}，响应档位改变时一致 {counts['stable_cap']}，"
              f"匝道时差改变时一致 {counts['stable_lag']}，有共同通过方案 {counts['robust']}", flush=True)


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--sensitivity", action="store_true", help="compare response caps and ramp travel lags")
    args = parser.parse_args()
    with SessionLocal() as session:
        if args.sensitivity:
            compare_sensitivity(session)
        else:
            backtest(session)
