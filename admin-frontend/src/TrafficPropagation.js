import { useEffect, useState } from "react";
import { fetchTrafficPropagation } from "./api/client";

const count = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const signed = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2, signDisplay: "exceptZero" });
const clockTime = (value) => value?.slice(11, 16);

export default function TrafficPropagation({ range }) {
  const [attempt, setAttempt] = useState(0);
  const [lag, setLag] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const { start, end } = range;

  useEffect(() => {
    if (!start || !end) return undefined;
    const controller = new AbortController();
    setResult(null);
    setError("");
    fetchTrafficPropagation({ start, end }, controller.signal).then((data) => {
      if (!controller.signal.aborted) setResult(data);
    }).catch((requestError) => {
      if (controller.signal.aborted) return;
      const detail = requestError.response?.data?.detail;
      setError(typeof detail === "string" ? detail : "传播试算暂时无法读取。");
    });
    return () => controller.abort();
  }, [start, end, attempt]);

  if (!start || !end) return null;
  const selectedLag = lag ?? result?.observed_lag_minutes ?? 5;
  const scenario = result?.scenarios.find((item) => item.lag_minutes === selectedLag);
  const evidence = result?.historical_evidence.find((item) => item.lag_minutes === selectedLag);

  return (
    <div className="merge-plan-detail__timing" aria-label="下游传播参考">
      <strong>下游传播参考 <small>· 独立晚放行情景</small></strong>
      {error ? (
        <>
          <p role="alert">{error}</p>
          <button type="button" className="intervention-assessment__button"
            onClick={() => setAttempt((previous) => previous + 1)}>重新试算</button>
        </>
      ) : !result && <p role="status">正在读取传播参考…</p>}
      {scenario && (
        <>
          {scenario.target.first_change_at ? (
            <p>康田路西向东 {clockTime(scenario.source.first_change_at)} → 星峰路西向东 {clockTime(scenario.target.first_change_at)}，按 {selectedLag} 分钟时差试算。</p>
          ) : <p>所选时差下，星峰路西向东车流无变化。</p>}
          <details>
            <summary>查看时差依据</summary>
            <label className="intervention-target-picker">
              <span>试算时差</span>
              <select value={selectedLag} onChange={(event) => setLag(Number(event.target.value))}>
                {result.scenarios.map(({ lag_minutes: minutes }) => (
                  <option key={minutes} value={minutes}>{minutes === 0 ? "同一 5 分钟区间" : `${minutes} 分钟`}</option>
                ))}
              </select>
            </label>
            <p>{result.observed_lag_minutes == null ? "历史数据暂无稳定候选时差。" : `历史数据提示可试算 ${result.observed_lag_minutes} 分钟时差。`}
              {evidence && ` 所选时差在 ${evidence.days} 个检验工作日中有 ${evidence.positive_days} 天正相关，相关中位数为 ${evidence.median_r}。`}</p>
            <p>这组参考使用康田路直行与右转计数（S24）、星峰路西向东三车道计数（S16），单独模拟晚放行 5 分钟。假设最多调整康田路观测车流的 {result.response_percent}%，其中 {result.continuing_percent}% 前往星峰路。</p>
            <p>约 {count.format(scenario.shifted_vehicles)} 辆延后放行，星峰路 5 分钟车流变化为 {signed.format(scenario.target.largest_decrease)} 至 {signed.format(scenario.target.largest_increase)} 辆。参考结果未计入方案减压得分。</p>
          </details>
        </>
      )}
    </div>
  );
}
