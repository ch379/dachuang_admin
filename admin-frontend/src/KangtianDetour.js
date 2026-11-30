import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fetchKangtianDetour } from "./api/client";

const countersByRoute = {
  "kangtian-eastbound": [
    { key: "xingfeng_west", name: "星峰路 · 西侧来车", color: "#64caff" },
    { key: "xingfeng_south", name: "星峰路 · 南侧直行、右转", color: "#b7a2ff" },
    { key: "hengfu_west", name: "恒福路 · 西侧左转", color: "#ffbc63" },
  ],
  "xingfeng-westbound": [
    { key: "kangtian_east", name: "康田路 · 东侧来车", color: "#64caff" },
    { key: "kangtian_south", name: "康田路 · 南侧来车", color: "#b7a2ff" },
    { key: "hengfu_north", name: "恒福路 · 北侧来车", color: "#ffbc63" },
  ],
};

const format = new Intl.NumberFormat("zh-CN");
const timeLabel = (value) => value?.replace("T", " ").slice(5, 16);
const decisionReasons = [
  ["normal", "车流未持续超过同类时段参考线"],
  ["short_or_fast", "车流偏高，但连续低速不足 10 分钟"],
  ["receiver_pressure", "绕行会使接收方向车流高于同类时段的历史参考线"],
  ["missing_evidence", "历史样本或有效车速不足"],
  ["no_vehicles", "试算可绕行车辆为零"],
];

export default function KangtianDetour({ start, end, route }) {
  const counters = countersByRoute[route];
  const conditional = route === "xingfeng-westbound";
  const [vehicles, setVehicles] = useState("3");
  const [arrival, setArrival] = useState("0");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setResult(null);
    setError("");
    if (vehicles === "") {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    fetchKangtianDetour({ start, end, route, vehicles, arrival_minutes: arrival }, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setResult(data); })
      .catch((requestError) => {
        if (!controller.signal.aborted) {
          const detail = requestError.response?.data?.detail;
          setError(typeof detail === "string" ? detail : "试算加载失败，请检查输入或后端服务。");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [start, end, route, vehicles, arrival]);

  const decision = result?.decision;
  const recipients = counters.filter(({ key }) => decision?.blocked_receivers.includes(key));
  const hasTrial = decision?.eligible_intervals > 0;

  return (
    <>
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
      {loading && <p role="status">正在读取所选时段的实测车流并刷新试算…</p>}
      {result && (
        <>
          {decision && (
            <div className="detour-decision" data-trial={hasTrial} aria-live="polite">
              <strong>{conditional
                ? (hasTrial ? "部分时段通过已观测方向筛查" : "条件试算未筛出绕行时段")
                : (hasTrial ? "部分时段可试行绕行" : "保持原路线")}</strong>
              {hasTrial && (
                <p>{decision.eligible_intervals} 个 5 分钟区间符合条件，试算绕行 {format.format(result.moved)} 辆。</p>
              )}
              {decisionReasons.map(([key, label]) => decision.reasons[key] > 0 && (
                <p key={key}>{decision.reasons[key]} 个区间 · {label}</p>
              ))}
              {recipients.length > 0 && <p>接收压力涉及{recipients.map(({ name }) => name).join("、")}。</p>}
              <details>
                <summary>查看判定依据</summary>
                <p>{counters[0].name}连续 10 分钟比同类时段通常更忙、车速落在历史较慢的四分之一，才评估绕行。</p>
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
      <p className="detour-note">{conditional
        ? "试算假定绕行车辆经过恒福路北侧和康田路南侧计数线。星峰路左转压力缺少数据，当前仅供方案核对。"
        : "沿用地图时段。按图示路线估算车辆增减，检测线对应关系仍待现场核实。"}</p>
    </>
  );
}
