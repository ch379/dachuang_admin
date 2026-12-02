import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fetchKangtianDetour } from "./api/client";
import RegionalDetourAssessment from "./RegionalDetourAssessment";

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

export default function KangtianDetour({ start, end, route, initialResult }) {
  const counters = countersByRoute[route];
  const conditional = route === "xingfeng-westbound";
  const [vehicles, setVehicles] = useState("3");
  const [arrival, setArrival] = useState("0");
  const [result, setResult] = useState(initialResult || null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(!initialResult);

  useEffect(() => {
    setResult(null);
    setError("");
    if (initialResult && Number(vehicles) === 3 && Number(arrival) === 0) {
      setResult(initialResult);
      setLoading(false);
      return;
    }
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
  }, [start, end, route, vehicles, arrival, initialResult]);

  const decision = result?.decision;
  const hasTrial = decision?.eligible_intervals > 0;
  const plottedValues = (result?.timeline || []).flatMap((point) => counters.map(({ key }) => Math.abs(Number(point[key]) || 0)));
  const chartExtent = Math.max(vehicles === "" ? 0 : Number(vehicles), ...plottedValues, 1);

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
          <RegionalDetourAssessment
            assessment={result.regional_assessment}
            counters={counters}
            departureTimes={decision?.trial_times || []}
            formatTime={timeLabel}
          />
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
          <div className="detour-chart" aria-label="各观测方向每五分钟的车辆增减">
            <strong className="detour-chart__title">各观测方向车流变化 · 每 5 分钟</strong>
            <ResponsiveContainer width="100%" height={155}>
              <BarChart data={result.timeline} margin={{ top: 6, right: 6, left: -24, bottom: 0 }}>
                <CartesianGrid stroke="#294453" vertical={false} />
                <XAxis dataKey="timestamp" tickFormatter={timeLabel} tick={{ fill: "#a8bfce", fontSize: 9 }} minTickGap={20} />
                <YAxis allowDecimals={false} domain={[-chartExtent, chartExtent]} tick={{ fill: "#a8bfce", fontSize: 10 }} />
                <ReferenceLine y={0} stroke="#627986" />
                <Tooltip labelFormatter={timeLabel} formatter={(value, name) => [`${value > 0 ? "+" : ""}${value} 辆`, name]} />
                {counters.map(({ key, name, color }) => (
                  <Bar
                    key={key}
                    dataKey={key}
                    name={name}
                    fill={color}
                    barSize={3}
                    isAnimationActive={false}
                    shape={({ x, y, width, height, value }) => value === 0
                      ? <line x1={x + width / 2} x2={x + width / 2} y1={y - 2} y2={y + 2} stroke={color} strokeWidth={1} />
                      : <rect x={x} y={Math.min(y, y + height)} width={width} height={Math.abs(height)} fill={color} />}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
            {!hasTrial && <p className="detour-chart__empty">当前没有符合条件的区间，图中各方向变化为 0。</p>}
          </div>
        </>
      )}
      {!conditional && <p className="detour-note">沿用地图时段。按图示路线估算车辆增减，检测线对应关系仍待现场核实。</p>}
    </>
  );
}
