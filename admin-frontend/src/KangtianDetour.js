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
const decisionReasons = [
  ["normal", "车流未持续超过同类时段参考线"],
  ["short_or_fast", "车流偏高，但持续时间不足 10 分钟"],
  ["receiver_pressure", "绕行会使接收方向车流高于同类时段的历史参考线"],
  ["missing_evidence", "历史样本或有效车速不足"],
  ["no_vehicles", "试算可绕行车辆为零"],
];
const reasonLabels = {
  normal: "未持续达到拥堵筛查条件",
  short_or_fast: "车流偏高，但持续时间不足 10 分钟",
  receiver_pressure: "绕行后接收方向会超过历史参考线",
  missing_evidence: "缺少可用的历史参考值或车速记录",
  no_vehicles: "该区间没有可计入的绕行车辆",
};
const referenceLabels = {
  "同星期类型同小时": "同星期类型同小时",
  "同小时跨星期类型": "同小时（合并工作日和周末）",
  "历史总体分布": "历史总体分布（时段差异较大）",
};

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
  const recipients = counters.filter(({ key }) => decision?.blocked_receivers?.includes(key));
  const hasTrial = decision?.eligible_intervals > 0;
  const intervalCount = decision?.total_intervals || 0;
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
          {decision && (
            <div className="detour-decision" data-trial={hasTrial} aria-live="polite">
              <strong>筛查结果</strong>
              {!hasTrial && <p>本次检查 {intervalCount} 个 5 分钟区间，试算绕行 0 辆。</p>}
              {hasTrial && (
                <p>{decision.eligible_intervals} 个 5 分钟区间符合条件，试算绕行 {format.format(result.moved)} 辆。</p>
              )}
              {decisionReasons.map(([key]) => decision.reasons?.[key] > 0 && (
                <p key={key}>{decision.reasons[key]} 个区间 · {reasonLabels[key]}</p>
              ))}
              {recipients.length > 0 && <p>接收压力涉及{recipients.map(({ name }) => name).join("、")}。</p>}
              {Object.entries(decision.reference_levels || {}).map(([level, count]) => (
                <p key={level}>参考口径：{referenceLabels[level] || level}，覆盖 {count} 个区间。</p>
              ))}
              <details>
                <summary>查看判定依据</summary>
                <p>{counters[0].name}连续 10 分钟高于同类参考车流，才进入改道评估。车速作为影响观察值，不再作为缺失数据或单次偏快时的否决条件。</p>
                <p>两处接收方向加上拟改道车辆后，车流都需在各自历史的八成分位线以内。参考按工作日或周末与小时匹配。</p>
                <p>历史参考样本较少时，系统依次回退到合并工作日与周末的同小时分布、该方向历史总体分布，并标明实际口径。</p>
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
      <p className="detour-note">{conditional
        ? "试算假定绕行车辆经过恒福路北侧和康田路南侧计数线。星峰路左转压力缺少数据，当前仅供方案核对。"
        : "沿用地图时段。按图示路线估算车辆增减，检测线对应关系仍待现场核实。"}</p>
    </>
  );
}
