import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

export default function DetourFlowChart({ counters, timeline, timeLabel, domain, minimumExtent = 1 }) {
  const values = timeline.flatMap((point) => counters.map(({ key }) => Math.abs(point[key] ?? 0)));
  const extent = Math.max(minimumExtent, ...values);

  return (
    <div className="detour-chart" aria-label="各观测方向每五分钟的车辆增减">
      <strong className="detour-chart__title">各观测方向车流变化 · 每 5 分钟</strong>
      <ResponsiveContainer width="100%" height={155}>
        <BarChart data={timeline} margin={{ top: 6, right: 6, left: -24, bottom: 0 }}>
          <CartesianGrid stroke="#294453" vertical={false} />
          <XAxis dataKey="timestamp" type={domain ? "number" : "category"} domain={domain}
            tickFormatter={timeLabel} tick={{ fill: "#a8bfce", fontSize: 9 }} minTickGap={20} />
          <YAxis allowDecimals={false} domain={[-extent, extent]} tick={{ fill: "#a8bfce", fontSize: 10 }} />
          <ReferenceLine y={0} stroke="#627986" />
          <Tooltip labelFormatter={timeLabel} formatter={(value, name) => [`${value > 0 ? "+" : ""}${value} 辆`, name]} />
          {counters.map(({ key, name, color }) => (
            <Bar key={key} dataKey={key} name={name} fill={color} barSize={3} isAnimationActive={false}
              shape={({ x, y, width, height, value }) => value === 0
                ? <line x1={x + width / 2} x2={x + width / 2} y1={y - 2} y2={y + 2} stroke={color} strokeWidth={1} />
                : <rect x={x} y={Math.min(y, y + height)} width={width} height={Math.abs(height)} fill={color} />}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
