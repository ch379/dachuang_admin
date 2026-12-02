import { useEffect, useState } from "react";
import { fetchMergeInterventions } from "./api/client";

const names = { alert: "车主错峰提醒", detour: "试行改道", green: "延长绿灯", red: "延长红灯" };
const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const displayLimit = 6;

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
  const rankedPlans = plans.slice(0, displayLimit);
  const signal = plans.find(({ actions }) => actions.length === 1 && actions[0] === signalOption);
  return (
    <article className="intervention-plan" aria-label="合流区综合方案">
      <h3>合流区综合方案</h3>
      <p>恒福路北向南情景。按四个观测点的超线车流减量排序，任一点压力上升的方案排在通过筛查的方案之后。</p>
      <p className="intervention-message-scope">主线沿用实测值，匝道变化按情景假设估算。</p>
      {error ? (
        <>
          <p role="alert">{error}</p>
          <button type="button" className="intervention-assessment__button"
            onClick={() => setAttempt((previous) => previous + 1)}>重新试算</button>
        </>
      ) : !result ? <p role="status">正在比较改道、提醒和信号情景…</p> : (
        <>
          {signal && <p role="status">{names[signalOption]}单独试算：减压得分 {format.format(signal.reduction)}{rankedPlans.includes(signal) ? "。" : "，位于前六名之外。"}</p>}
          <ol className="intervention-ranking">
            {rankedPlans.map((plan, index) => (
              <li key={plan.actions.join("+") || "baseline"} data-selected={plan === signal}>
                <strong>{index === 0 ? "当前首选 · " : ""}{plan.actions.map((action) => names[action]).join(" ＋ ") || "维持现状"}</strong>
                <span>{plan.qualified ? "减压得分" : "有点位压力上升 · 减压得分"} {format.format(plan.reduction)}</span>
                <details open={index === 0 || plan === signal || undefined}>
                  <summary>查看各点试算前后</summary>
                  <ul>
                    {plan.points.map((point) => (
                      <li key={point.key}>{point.label} · 超线量 {format.format(point.before)} → {format.format(point.after)} 辆</li>
                    ))}
                  </ul>
                  {plan.actions.length > 0 && (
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
        <p>每 5 分钟最多调整该入口约 10% 车流，各措施共用这部分车辆。提醒让部分车辆晚 5 分钟出发。延长红灯让部分车辆晚 5 分钟放行，并将滞留计入入口压力。延长绿灯试算提前一个区间放行。</p>
        <p>假设受影响车辆的一半原经匝道，并在 5 分钟后到达。改道车流计入康田路东向西。参考线取历史第 80 百分位，得分合计各点位的超线量变化。</p>
      </details>
    </article>
  );
}
