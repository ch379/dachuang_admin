import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fetchKangtianDetour } from "./api/client";

const counters = [
  { key: "xingfeng_west", name: "星峰路 · 西侧来车", color: "#64caff" },
  { key: "xingfeng_south", name: "星峰路 · 南侧直行、右转", color: "#b7a2ff" },
  { key: "hengfu_west", name: "恒福路 · 西侧左转", color: "#ffbc63" },
];

const format = new Intl.NumberFormat("zh-CN");
const timeLabel = (value) => value?.replace("T", " ").slice(5, 16);
const decisionReasons = [
  ["normal", "车流在历史常见范围内"],
  ["short_or_fast", "车流偏高，仍未同时满足持续偏高和低速条件"],
  ["receiver_pressure", "绕行会使接收方向车流高于同类时段的历史参考线"],
  ["missing_evidence", "历史样本或有效车速不足"],
  ["no_vehicles", "试算可绕行车辆为零"],
];

export default function KangtianDetour({ start, end, routes }) {
  const [vehicles, setVehicles] = useState("3");
  const [arrival, setArrival] = useState("0");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setResult(null);
    setError("");
    if (vehicles === "") return;
    const controller = new AbortController();
    fetchKangtianDetour({ start, end, vehicles, arrival_minutes: arrival }, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult(data);
      })
      .catch((requestError) => {
        if (!controller.signal.aborted) {
          const detail = requestError.response?.data?.detail;
          setError(typeof detail === "string" ? detail : "试算加载失败，请检查输入或后端服务。");
        }
      });
    return () => controller.abort();
  }, [start, end, vehicles, arrival]);

  const decision = result?.decision;
  const recipients = counters.filter(({ key }) => decision?.blocked_receivers.includes(key));
  const hasTrial = decision?.eligible_intervals > 0;

  return (
    <div className="detour">
      <p>同一起终点 · 康田路西侧至星峰路东侧</p>
      <ul className="detour-routes" aria-label="地图路线图例">
        {routes.map((route) => (
          <li key={route.id}>
            <i style={{ backgroundColor: route.color }} />
            <span>{route.label}</span>
            <strong>{route.meters} 米</strong>
          </li>
        ))}
      </ul>
      <div className="detour-inputs">
        <label>每 5 分钟拟改道车辆
          <input type="number" min="0" step="1" value={vehicles}
            onChange={(event) => setVehicles(event.target.value)} />
        </label>
        <label>绕行车流计入
          <select value={arrival} onChange={(event) => setArrival(event.target.value)}>
            <option value="0">同一 5 分钟区间</option>
            <option value="5">下一个 5 分钟区间</option>
          </select>
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      {!result && !error && vehicles !== "" && <p role="status">正在读取地图时段的实测车流…</p>}
      {result && (
        <>
          {decision && (
            <div className="detour-decision" data-trial={hasTrial} aria-live="polite">
              <strong>{hasTrial ? "部分时段可试行绕行" : "保持原路线"}</strong>
              {hasTrial && (
                <p>{decision.eligible_intervals} 个 5 分钟区间符合条件，试算绕行 {format.format(result.moved)} 辆。</p>
              )}
              {decisionReasons.map(([key, label]) => decision.reasons[key] > 0 && (
                <p key={key}>{decision.reasons[key]} 个区间 · {label}</p>
              ))}
              {recipients.length > 0 && <p>接收压力涉及{recipients.map(({ name }) => name).join("、")}。</p>}
              <details>
                <summary>查看判定依据</summary>
                <p>星峰路西侧连续 15 分钟比同类时段通常更忙、车速落在历史较慢的四分之一，才评估绕行。</p>
                <p>两处接收方向加上拟改道车辆后，车流都需在各自历史的八成分位线以内。参考按工作日或周末与小时匹配。</p>
                {hasTrial && <p>符合条件的区间起点为 {decision.trial_times.map(timeLabel).join("、")}。</p>}
              </details>
            </div>
          )}
          <table>
            <caption>{timeLabel(result.start)} 至 {timeLabel(result.end)} · 累计车辆</caption>
            <thead><tr><th scope="col">观测方向</th><th scope="col">实测</th><th scope="col">试算</th><th scope="col">增减</th></tr></thead>
            <tbody>
              {counters.map(({ key, name, color }) => {
                const { before, after } = result.summary[key];
                const change = after - before;
                return (
                  <tr key={key}>
                    <th scope="row"><i className="detour-dot" style={{ backgroundColor: color }} />{name}</th>
                    <td>{format.format(before)}</td>
                    <td>{format.format(after)}</td>
                    <td className={change > 0 ? "detour-increase" : change < 0 ? "detour-decrease" : ""}>
                      {change > 0 ? "+" : ""}{format.format(change)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {hasTrial && <div className="detour-chart" aria-label="各观测方向每五分钟的车辆增减">
            <ResponsiveContainer width="100%" height={155}>
              <BarChart data={result.timeline} margin={{ top: 6, right: 6, left: -24, bottom: 0 }}>
                <CartesianGrid stroke="#294453" vertical={false} />
                <XAxis dataKey="timestamp" tickFormatter={timeLabel} tick={{ fill: "#a8bfce", fontSize: 9 }} minTickGap={20} />
                <YAxis allowDecimals={false} tick={{ fill: "#a8bfce", fontSize: 10 }} />
                <ReferenceLine y={0} stroke="#627986" />
                <Tooltip labelFormatter={timeLabel} formatter={(value, name) => [`${value > 0 ? "+" : ""}${value} 辆`, name]} />
                {counters.map(({ key, name, color }) => <Bar key={key} dataKey={key} name={name} fill={color} isAnimationActive={false} />)}
              </BarChart>
            </ResponsiveContainer>
          </div>}
        </>
      )}
      <p className="detour-note">沿用地图时段。按图示路线估算车辆增减，检测线对应关系仍待现场核实。</p>
    </div>
  );
}
