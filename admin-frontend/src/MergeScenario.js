import { useEffect, useState } from "react";
import { fetchMergeScenario } from "./api/client";

const SOURCE_SITE = "恒福路交叉口";
const DEFAULT_RECEIVER = "星峰路—康田路交叉口|东向西";
const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const clock = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });

function observationPeriod(start, delay = 0) {
  const from = new Date(new Date(`${start}Z`).getTime() + delay * 60_000);
  const to = new Date(from.getTime() + 60 * 60_000);
  return `${clock.format(from)} 至 ${clock.format(to)}`;
}

export default function MergeScenario({ options, timeLimit }) {
  const [start, setStart] = useState("2025-10-20T08:00");
  const [receiver, setReceiver] = useState(DEFAULT_RECEIVER);
  const [diversion, setDiversion] = useState("10");
  const [share, setShare] = useState("50");
  const [lag, setLag] = useState("5");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const moved = result ? result.source.before - result.source.after : 0;
  const rampReduction = result ? result.ramp.before - result.ramp.after : 0;
  const [receiverSite, receiverDirection] = receiver.split("|");

  useEffect(() => {
    if (!options.length || !start || diversion === "" || share === "") return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError("");
      setResult(null);
      try {
        const data = await fetchMergeScenario({
          start,
          receiver_site: receiverSite,
          receiver_direction: receiverDirection,
          diversion_percent: Number(diversion),
          ramp_share_percent: Number(share),
          lag_minutes: Number(lag),
        }, controller.signal);
        if (!controller.signal.aborted) setResult(data);
      } catch (requestError) {
        if (!controller.signal.aborted) {
          const detail = requestError.response?.data?.detail;
          setError(typeof detail === "string" ? detail : "请检查时段和参数后重试。");
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [options.length, start, receiverSite, receiverDirection, diversion, share, lag]);

  function change(setter) {
    return (event) => {
      setResult(null);
      setError("");
      setLoading(false);
      setter(event.target.value);
    };
  }

  return (
    <section className="merge-scenario" aria-labelledby="merge-scenario-title">
      <div className="panel-head">
        <h2 id="merge-scenario-title">合流区分流情景模拟</h2>
      </div>
      <p>假设让恒福路北向南的一部分车辆改走别的路口，看看车流会转移到哪里。这里用历史实测车流做试算。</p>
      <div className="merge-scenario__fields">
        <label>选哪一天、几点开始
          <input type="datetime-local" min={timeLimit.min} max={timeLimit.max} step="300" value={start} onChange={change(setStart)} />
        </label>
        <label>改走哪个路口和方向
          <select value={receiver} onChange={change(setReceiver)}>
            {options.filter((item) => item.site_name !== SOURCE_SITE).map((item) => (
              <optgroup key={item.site_name} label={item.site_name}>
                {item.directions.map((direction) => (
                  <option key={direction} value={`${item.site_name}|${direction}`}>{direction}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>恒福路有多少车改道（%）
          <input type="number" min="0" max="100" value={diversion} onChange={change(setDiversion)} />
        </label>
        <label>改道的车里，有多少原本走匝道（%）
          <input type="number" min="0" max="100" value={share} onChange={change(setShare)} />
        </label>
        <label>改道后几分钟到达（分钟）
          <select value={lag} onChange={change(setLag)}>
            {[0, 5, 10, 15, 20, 25, 30].map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
      </div>
      {loading ? <p role="status">正在计算情景…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {result ? (
        <>
          <p className="merge-scenario__calculation">
            {moved > 0 ? (
              <>恒福路原有 {number.format(result.source.before)} 辆，按 {diversion}% 试算，约 {number.format(moved)} 辆改走{receiverSite}{receiverDirection}。假设其中 {share}% 原本会走合流区匝道，匝道就少约 {number.format(rampReduction)} 辆。</>
            ) : "这个情景没有车辆改道，三处车流都维持实测值。"}
          </p>
          <details>
            <summary>实测车流取自哪个时段？</summary>
            <p>恒福路取 {observationPeriod(start)}。按 {lag} 分钟的到达时间，改走的方向和匝道取 {observationPeriod(start, Number(lag))}。</p>
          </details>
          <table>
            <caption>一小时车流量（辆）</caption>
            <thead><tr><th scope="col">观测方向</th><th scope="col">原本实测</th><th scope="col">假设改道后</th><th scope="col">变化</th></tr></thead>
            <tbody>
              {[
                ["恒福路北向南", result.source],
                ["改走的方向", result.receiver],
                ["合流区北向南匝道", result.ramp],
              ].map(([name, counts]) => {
                const delta = counts.after - counts.before;
                return <tr key={name}><th scope="row">{name}</th><td>{number.format(counts.before)}</td><td>{number.format(counts.after)}</td><td>{delta > 0 ? "+" : ""}{number.format(delta)}</td></tr>;
              })}
            </tbody>
          </table>
          <p>改走的方向最忙的 5 分钟，车流从 {number.format(result.receiver_peak.before)} 辆变为 {number.format(result.receiver_peak.after)} 辆。一小时拆成 12 段，其中达到历史高车流线的段数从 {result.receiver_high.before} 变为 {result.receiver_high.after}。高车流线为每 5 分钟 {number.format(result.receiver_threshold)} 辆。</p>
        </>
      ) : null}
    </section>
  );
}
