"""Replay intervention scenarios on weekday observations after the reference period."""

from collections import Counter
from datetime import datetime, time, timedelta
from statistics import mean

import pandas as pd

from app.db import SessionLocal
from app.merge_intervention import evaluate_merge_interventions
from ml.dataset import DEFAULT_SPLIT
from ml.versioned_inference import VERSION


PERIODS = {"早高峰": 7, "平峰": 12, "晚高峰": 16}
ACTIONS = {"detour": "改道", "alert": "车主提醒", "green": "绿灯试算", "red": "红灯试算"}


def backtest(db):
    days = pd.bdate_range(DEFAULT_SPLIT.train_end.date() + timedelta(days=1), DEFAULT_SPLIT.test_end.date())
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
            name = " + ".join(ACTIONS[action] for action in winner["actions"]) or "维持现状"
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


if __name__ == "__main__":
    with SessionLocal() as session:
        backtest(session)
