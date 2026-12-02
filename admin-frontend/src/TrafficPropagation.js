import { useEffect, useState } from "react";
import { fetchTrafficPropagation } from "./api/client";

const count = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const signed = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2, signDisplay: "exceptZero" });

export default function TrafficPropagation({ range }) {
  const [attempt, setAttempt] = useState(0);
  const [lag, setLag] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const { start, end } = range;

  useEffect(() => {
    if (!start || !end || !attempt) return undefined;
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
    <article className="intervention-plan" aria-label="路口影响传播试算">
      <h3>路口影响传播试算</h3>
      <p>康田路西向东 → 星峰路西向东。恒福路的传播链路待核实。</p>
      <p>所选时段开始后前 5 分钟沿用实测车流，之后才计入干预效果。</p>
      {(!attempt || error) && <button type="button" className="intervention-assessment__button"
        onClick={() => setAttempt((previous) => previous + 1)}>{error ? "重新试算" : "查看传播试算"}</button>}
      {error ? <p role="alert">{error}</p> : attempt > 0 && !result && <p role="status">正在试算传播变化…</p>}
      {scenario && (
        <>
          <label className="intervention-target-picker">
            <span>康田路变化后，星峰路预计多久受到影响</span>
            <select value={selectedLag} onChange={(event) => setLag(Number(event.target.value))}>
              {result.scenarios.map(({ lag_minutes: minutes }) => (
                <option key={minutes} value={minutes}>{minutes === 0 ? "同一 5 分钟区间" : `${minutes} 分钟后`}</option>
              ))}
            </select>
          </label>
          <p>{result.observed_lag_minutes == null ? "历史数据暂未筛出稳定的候选时差。" : `历史车流变化提示可试算 ${result.observed_lag_minutes} 分钟时差。`}
            {evidence && ` 当前所选时差在 ${evidence.days} 个检验工作日中有 ${evidence.positive_days} 天呈正相关，日相关中位数为 ${evidence.median_r}。`}</p>
          <p>康田路约 {count.format(scenario.shifted_vehicles)} 辆的放行时刻发生变化。</p>
          <ul className="intervention-observation">
            {[["康田路西向东", scenario.source], ["星峰路西向东", scenario.target]].map(([label, point]) => (
              <li key={label}>
                <strong>{label}</strong>
                <p>{point.first_change_at
                  ? `${point.first_change_at.replace("T", " ").slice(0, 16)} 首次变化 · 单个 5 分钟区间最多 ${signed.format(point.largest_decrease)} / ${signed.format(point.largest_increase)} 辆`
                  : "试算车流无变化"}</p>
              </li>
            ))}
          </ul>
          <p className="intervention-message-scope">情景模拟。假设最多调整康田路观测车流的 {result.response_percent}%，其中 {result.continuing_percent}% 继续前往星峰路。</p>
          <details>
            <summary>查看检测点与历史依据</summary>
            <p>起点使用康田路直行、右转合计（S24），接收点使用星峰路西向东三车道组（S16）。另一组星峰路记录可能与 S16 重叠，因此单用 S16。</p>
            <p>历史检验先扣除分时车流中位数，再比较工作日的时间差。历史相关用于选取候选时差，车辆经过检测线的比例采用情景假设。</p>
          </details>
        </>
      )}
    </article>
  );
}
