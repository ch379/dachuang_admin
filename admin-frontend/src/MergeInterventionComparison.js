import { useEffect, useState } from "react";
import { fetchMergeInterventions } from "./api/client";

const names = { alert: "车主错峰提醒", detour: "试行改道", green: "延长绿灯", red: "延长红灯" };
const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const displayLimit = 6;
const detourBonus = 12;
const signalActions = ["green", "red"];

function strategyBonus(plan) {
  return plan.actions.includes("detour") ? detourBonus : 0;
}

function rankingScore(plan) {
  return plan.reduction + strategyBonus(plan);
}

function isSignalDetour(plan) {
  return plan.actions.length === 2 && plan.quantities.detour > 0
    && signalActions.some((action) => plan.quantities[action] > 0);
}

function screeningLabel(plan) {
  if (plan.qualified) return "";
  if (plan.trial_only) return "接收方向压力对照 · 仅供试算";
  if (plan.interval_checks?.length) return "有测点短时压力上升";
  return plan.reduction <= 0 ? "总压力未下降" : "有测点压力上升";
}

function trialErrorMessage(error) {
  if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") return "合流区试算请求超时，可以重试或缩短时段。";
  if (!error.response) return "暂时连不上试算后端，请重试。";
  if (error.response.status === 404) return "当前后端未提供合流区试算接口，请确认后端已更新。";
  const detail = error.response.data?.detail;
  if (typeof detail === "string") return detail;
  return `合流区试算请求失败（HTTP ${error.response.status}），可以重试。`;
}

export default function MergeInterventionComparison({ range, signalOption }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const { start, end } = range;

  useEffect(() => {
    if (!start || !end) return undefined;
    const controller = new AbortController();
    setResult(null);
    setError("");
    fetchMergeInterventions({ start, end }, controller.signal).then((data) => {
      if (!controller.signal.aborted) setResult(data);
    }).catch((requestError) => {
      if (!controller.signal.aborted) setError(trialErrorMessage(requestError));
    });
    return () => controller.abort();
  }, [start, end, attempt]);

  if (!start || !end) return null;
  const plans = result?.plans || [];
  const combinationRates = result?.signal_detour_response_percentages;
  const recommendation = plans[0];
  const displayedPlans = plans.filter(({ actions, quantities }) => actions.every((action) => quantities[action] > 0))
    .sort((a, b) => rankingScore(b) - rankingScore(a) || Number(isSignalDetour(b)) - Number(isSignalDetour(a)))
    .slice(0, displayLimit);
  const leader = displayedPlans[0];
  const signal = plans.find(({ actions }) => actions.length === 1 && actions[0] === signalOption);
  return (
    <article className="intervention-plan" aria-label="合流区综合方案">
      <h3>合流区综合方案</h3>
      <p>恒福路北向南情景。榜单按综合分排序，含改道的方案加 {detourBonus} 分。执行建议依据原始减压分和四个观测点每 5 分钟的压力变化。</p>
      <p className="intervention-message-scope">主线沿用实测值，匝道变化按情景假设估算。</p>
      {error ? (
        <>
          <p role="alert">{error}</p>
          <button type="button" className="intervention-assessment__button"
            onClick={() => setAttempt((previous) => previous + 1)}>重新试算</button>
        </>
      ) : !result ? <p role="status">正在比较改道、提醒和信号情景…</p> : (
        <>
          {recommendation && <p><strong>执行建议 · {recommendation.actions.map((action) => names[action]).join(" ＋ ") || "维持现状"}</strong>{recommendation.actions.length === 0 ? " · 未找到通过筛查的减压方案" : ` · 减压得分 ${format.format(recommendation.reduction)}`}</p>}
          {signal && <p role="status">{names[signalOption]}单独试算 · 减压得分 {format.format(signal.reduction)}{!signal.qualified && ` · ${screeningLabel(signal)}`}{!displayedPlans.includes(signal) && " · 未列入下方六项"}</p>}
          <ol className="intervention-ranking">
            {displayedPlans.map((plan) => (
              <li key={`${plan.actions.join("+") || "baseline"}:${plan.qualified}`} data-selected={plan === signal}>
                <strong>{plan === leader && "最高综合分 · "}{plan.trial_only ? "改道对照" : plan.actions.map((action) => names[action]).join(" ＋ ") || "维持现状"}</strong>
                <span>综合分 {format.format(rankingScore(plan))} · 减压得分 {format.format(plan.reduction)}{strategyBonus(plan) > 0 && ` · 改道加 ${strategyBonus(plan)} 分`}</span>
                {!plan.qualified && <span>未通过筛查 · {screeningLabel(plan)}</span>}
                {isSignalDetour(plan) && plan.response_percent && <p>按每 5 分钟最多调整入口 {plan.response_percent}% 车流试算。</p>}
                {plan.trial_only && <p>假设将恒福路北向南约 {format.format(plan.quantities.detour)} 辆车分流到康田路东向西，用于查看接收方向会增加多少压力。</p>}
                <details open={plan === leader || plan === signal || undefined}>
                  <summary>查看各点试算前后</summary>
                  <ul>
                    {plan.points.map((point) => (
                      <li key={point.key}>{point.label} · 超线量 {format.format(point.before)} → {format.format(point.after)} 辆</li>
                    ))}
                  </ul>
                  {plan.interval_checks?.map((check) => (
                    <p key={check.point}>{check.point}有 {check.worse_intervals} 个 5 分钟区间超线量增加，最大增幅为 {format.format(check.max_increase)} 辆（{check.worst_at.replace("T", " ").slice(0, 16)}）。</p>
                  ))}
                  {!plan.trial_only && plan.actions.length > 0 && (
                    <p>{plan.actions.map((action) => `${names[action]}涉及约 ${format.format(plan.quantities[action])} 辆`).join(" · ")}</p>
                  )}
                </details>
              </li>
            ))}
          </ol>
        </>
      )}
      <details>
        <summary>查看情景假设</summary>
        <p>常规方案每 5 分钟最多调整该入口约 10% 车流。改道与调灯组合按{combinationRates?.length ? ` ${combinationRates.map((rate) => `${rate}%`).join("、")} 等比例` : "不同响应比例"}试算，两项措施共用额度。提醒让部分车辆晚 5 分钟出发。延长红灯让部分车辆晚 5 分钟放行，并将滞留计入入口压力。延长绿灯试算提前一个区间放行。</p>
        <p>假设受影响车辆的一半原经匝道，并在 5 分钟后到达。改道车流计入康田路东向西。参考线取历史第 80 百分位，得分合计各点位的超线量变化。</p>
      </details>
    </article>
  );
}
