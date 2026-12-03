import { useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import TrafficPropagation from "./TrafficPropagation";

const names = { alert: "车主错峰提醒", detour: "试行改道", green: "延长绿灯", red: "延长红灯" };
export const planFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

export function planName({ actions, trial_only }) {
  if (trial_only) return "改道对照";
  return actions.map((action) => names[action]).join(" ＋ ") || "维持现状";
}

export function planStatus(plan) {
  if (!plan.actions.length) return "基线";
  if (plan.qualified) return "通过筛查";
  if (plan.trial_only) return "仅供对照";
  return plan.interval_checks?.length ? "短时压力上升" : "未通过筛查";
}

const signed = (value) => `${value > 0 ? "+" : ""}${planFormat.format(value)}`;
const pointChange = (point) => point.after == null ? null : Number((point.after - point.before).toFixed(2));
const isDownstreamObservation = ({ key }) => key === "mainline" || key === "ramp";
const timeLabel = (timestamp) => new Date(timestamp).toLocaleString("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export default function InterventionPlanDetail({ selection, onOpenHistory, onClose }) {
  const { plan, source, detourReceiver, showSignal, range, northExtension } = selection;
  const [pointKey, setPointKey] = useState("source");
  const [showDownstream, setShowDownstream] = useState(false);
  const extensionIsSource = northExtension?.site_name === source?.site_name
    && northExtension?.direction === source?.direction;
  const observedExtension = northExtension && !extensionIsSource ? {
    key: "north_extension", label: `${northExtension.site_name} · ${northExtension.direction}`,
    before: northExtension.before, after: null,
  } : null;
  const visiblePoints = plan.points.filter((item) => !isDownstreamObservation(item));
  if (observedExtension) visiblePoints.push(observedExtension);
  const downstream = plan.points.filter(isDownstreamObservation).map((item) => item.key === "mainline"
    ? { ...item, label: "合流区下穿道 · 北向南", after: null } : item);
  const point = [...visiblePoints, ...(showDownstream ? downstream : [])].find(({ key }) => key === pointKey)
    || visiblePoints[0];
  const check = plan.interval_checks?.find((item) => item.point === point.label);
  const changeIsKnown = point.after != null;
  const series = (plan.pressure_changes || []).filter((row) => changeIsKnown && row[point.key])
    .map((row) => ({ time: new Date(row.timestamp).getTime(), change: row[point.key] }));
  const extent = Math.max(1, ...[...visiblePoints, ...downstream].map((item) => Math.abs(pointChange(item) ?? 0)));
  const firstChanges = plan.points.filter((item) => item.first_flow_change_at && (showDownstream || !isDownstreamObservation(item)))
    .sort((a, b) => a.first_flow_change_at.localeCompare(b.first_flow_change_at));
  const hasRegionalPropagation = plan.scope === "merge" && firstChanges.some(({ key }) => key !== "source");
  const hasKangtianReference = source?.site_name === "星峰路—康田路交叉口"
    && source.direction === "西向东";
  const showExtensionBaseline = point.key === "north_extension" || (point.key === "source" && extensionIsSource);

  function impactRow(item) {
    const change = pointChange(item);
    const width = Math.abs(change ?? 0) / extent * 50;
    return (
      <button key={item.key} type="button" className="merge-impact-row" aria-pressed={item.key === point.key}
        onClick={() => setPointKey(item.key)}>
        <span>{item.label}</span>
        {change == null ? <span className="merge-impact-row__pending">待估算</span> : (
          <>
            <span className="merge-impact-row__track" aria-hidden="true">
              <i className={change > 0 ? "is-increase" : ""} style={{ width: `${width}%`, left: `${50 - (change < 0 ? width : 0)}%` }} />
            </span>
            <b>{signed(change)}</b>
          </>
        )}
      </button>
    );
  }

  return (
    <section className="panel-frame merge-plan-detail" aria-label="方案影响试算">
      <div className="panel-head">
        <div><h2>{planName(plan)}</h2><span>{source?.site_name} · {source?.direction}</span></div>
        <button type="button" className="intervention-assessment__button" onClick={onClose}>关闭</button>
      </div>
      {plan.actions.includes("detour") && <p>{planStatus(plan)} · 减压得分 {planFormat.format(plan.reduction)}</p>}
      <div className="merge-plan-detail__scale"><span>← 减压</span><span>累计超线量变化（辆）</span><span>增压 →</span></div>
      {plan.scope === "approach" && <p>试算覆盖该方向，其他路口的影响待验证。</p>}
      {visiblePoints.map(impactRow)}
      {downstream.length > 0 && (
        <details className="merge-plan-detail__observations" onToggle={(event) => {
          const open = event.currentTarget.open;
          setShowDownstream(open);
          if (!open && downstream.some(({ key }) => key === pointKey)) setPointKey("source");
        }}>
          <summary>下穿道和匝道观测 · 计数位置待核对</summary>
          {downstream.map(impactRow)}
        </details>
      )}
      <div className="merge-plan-detail__point">
        <strong>{point.label}</strong>
        {changeIsKnown ? <span>{planFormat.format(point.before)} → {planFormat.format(point.after)} 辆</span>
          : point.before != null && <span>实测累计超线 {planFormat.format(point.before)} 辆</span>}
      </div>
      {showExtensionBaseline && (
        <p className="merge-plan-detail__baseline">
          {northExtension.average_flow == null ? "该时段暂无实测流量" : `实测均值 ${planFormat.format(northExtension.average_flow)} 辆/5 分钟`}
          {northExtension.reference != null && ` · 历史参考线 ${planFormat.format(northExtension.reference)} 辆/5 分钟`}
          {northExtension.valid_intervals < northExtension.expected_intervals
            && ` · 实测覆盖 ${northExtension.valid_intervals}/${northExtension.expected_intervals} 个区间`}
        </p>
      )}
      {series.length > 0 ? (
        <ResponsiveContainer width="100%" height={132}>
          <BarChart data={series} margin={{ top: 4, right: 10, left: -12, bottom: 0 }}>
            <CartesianGrid stroke="#294453" vertical={false} />
            <XAxis dataKey="time" type="number" domain={["dataMin - 150000", "dataMax + 150000"]}
              tickFormatter={timeLabel} minTickGap={24} tick={{ fill: "#9bb4c9", fontSize: 10 }} />
            <YAxis domain={[(min) => Math.min(min, 0), (max) => Math.max(max, 0)]}
              tick={{ fill: "#9bb4c9", fontSize: 10 }} />
            <ReferenceLine y={0} stroke="#8298a8" />
            <Tooltip labelFormatter={timeLabel} formatter={(value) => [`${signed(value)} 辆`, "超线量变化"]} />
            <Bar dataKey="change" fill="#62cfe0" maxBarSize={12} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      ) : <p>{changeIsKnown ? "该观测点各 5 分钟区间超线量无变化。" : "该观测点的车流影响待估算。"}</p>}
      {point.key === "ramp" && <p>匝道变化来自情景试算，计数线位置待核对。</p>}
      {check && <p>有 {check.worse_intervals} 个区间短时增压，最大 +{planFormat.format(check.max_increase)} 辆。</p>}
      {plan.actions.includes("detour") && detourReceiver && <p>绕行接收方向 · {detourReceiver.site_name} {detourReceiver.direction}。地图路线供参考。</p>}
      {showSignal && <p role="status">{plan.actions.includes("green") ? "建议复核绿灯放行时机。" : "建议复核红灯延长时段及排队余量。"} 需现场配时数据核验。</p>}
      {hasRegionalPropagation && (
        <div className="merge-plan-detail__timing">
          <strong>各点首次车流变化</strong>
          <ul>
            {firstChanges.map(({ key, label, first_flow_change_at }) => (
              <li key={key}><span>{label}</span><time dateTime={first_flow_change_at}>{timeLabel(first_flow_change_at)}</time></li>
            ))}
          </ul>
          <details>
            <summary>查看时差依据</summary>
            <p>试算假设车辆从干预方向到匝道需 {plan.ramp_lag_minutes} 分钟。{plan.actions.includes("detour") && "绕行车流计入下一个 5 分钟区间。"}上方时刻表示各点的车流首次变化，压力图按超线量计算。</p>
          </details>
        </div>
      )}
      {hasKangtianReference && <TrafficPropagation range={range} />}
      <div className="merge-plan-detail__footer">
        <small>情景试算 · 图中仅列有变化的 5 分钟区间</small>
        <button type="button" className="intervention-assessment__button" onClick={() => onOpenHistory(source)}>查看历史依据</button>
      </div>
    </section>
  );
}
