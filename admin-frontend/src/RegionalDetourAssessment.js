import "./RegionalDetourAssessment.css";

const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const format = (value) => number.format(value);

export function regionalDetourLabel(assessment) {
  return {
    trial: "建议试行 · 待现场核验",
    keep: "建议保持原路线",
    insufficient: "历史参考不足",
  }[assessment?.recommendation];
}

export default function RegionalDetourAssessment({ assessment, counters, departureTimes, formatTime }) {
  if (!assessment) return null;
  const source = counters.find(({ key }) => key === assessment.source_key);
  const hasTrial = assessment.arrival_times.length > 0;

  return (
    <section className="regional-detour" aria-label="沿线影响评估" data-recommendation={assessment.recommendation}>
      <div className="regional-detour__header">
        <h3>沿线影响评估</h3>
        <strong>{regionalDetourLabel(assessment)}</strong>
      </div>
      {hasTrial ? (
        <>
          <div className="regional-detour__source">
            <div><span>原方向</span><b>{source?.name}</b></div>
            <strong>−{format(assessment.source_reduction)} 辆</strong>
          </div>
          <div className="regional-detour__flow">
            <span aria-hidden="true">↓</span>
            <div><b>同一批车计入沿线点位</b><small>{assessment.arrival_minutes
              ? `出发后 ${assessment.arrival_minutes} 分钟计入`
              : "在出发的同一个 5 分钟区间计入"}</small></div>
          </div>
          <ul className="regional-detour__receivers" aria-label="各接收点余量最小的区间">
            {assessment.receiving_points.map((point) => {
              const scale = Math.max(point.reference, point.after, 1);
              const margin = format(point.headroom);
              return (
                <li key={point.key}>
                  <div className="regional-detour__point">
                    <strong>{counters.find(({ key }) => key === point.key)?.name || point.key}</strong>
                    <small>{formatTime(point.timestamp)}</small>
                  </div>
                  <div className="regional-detour__track" aria-hidden="true">
                    <span className="regional-detour__observed" style={{ width: `${point.before / scale * 100}%` }} />
                    <span className="regional-detour__added" style={{
                      left: `${point.before / scale * 100}%`,
                      width: `${(point.after - point.before) / scale * 100}%`,
                    }} />
                    <i style={{ left: `${point.reference / scale * 100}%` }} />
                  </div>
                  <div className="regional-detour__counts">
                    <span>实测 {point.before} <b>+{point.after - point.before}</b> → {point.after} 辆</span>
                    <small>参考线 {format(point.reference)} 辆</small>
                  </div>
                  <strong className="regional-detour__margin" data-tight={point.headroom <= 0}>
                    {point.headroom < 0 ? `超出参考线 ${format(-point.headroom)} 辆`
                      : point.headroom === 0 ? "刚好达到参考线"
                        : margin === "0" ? "余量不足 0.01 辆" : `距参考线还差 ${margin} 辆`}
                  </strong>
                </li>
              );
            })}
          </ul>
          <p className="regional-detour__note">各点显示余量最小的 5 分钟区间。绿色减量为整个所选时段合计。</p>
          <details>
            <summary>查看 {assessment.arrival_times.length} 批车的出发与计入时刻</summary>
            <p>试算时段内，原方向高于参考线的累计车流从 {format(assessment.source_excess_before)} 辆降至 {format(assessment.source_excess_after)} 辆。</p>
            <ul className="regional-detour__times">
              {assessment.arrival_times.map((timestamp, index) => (
                <li key={timestamp}>{formatTime(departureTimes[index])} 出发 → {formatTime(timestamp)} 计入</li>
              ))}
            </ul>
          </details>
        </>
      ) : <p>{assessment.recommendation === "insufficient"
        ? "缺少历史参考，暂时无法判断沿线影响。"
        : "所选时段通过筛查的绕行车辆为 0 辆。"}</p>}
      <p className="regional-detour__note">情景试算 · 覆盖已接入的沿线观测点</p>
    </section>
  );
}
