import { useLayoutEffect, useRef, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import TrafficPropagation from "./TrafficPropagation";

const names = { alert: "车主错峰提醒", detour: "试行改道", green: "延长绿灯", red: "延长红灯" };
export const planFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

export function planName({ actions, trial_only }, signalDirection) {
  if (trial_only) return "改道对照";
  return actions.map((action) => signalDirection && (action === "green" || action === "red")
    ? `${names[action]}（${signalDirection}）` : names[action]).join(" ＋ ") || "维持现状";
}

export function planStatus(plan) {
  if (!plan.actions.length) return "基线";
  if (plan.qualified) return "通过筛查";
  if (plan.trial_only) return "仅供对照";
  return plan.interval_checks?.length ? "短时压力上升" : "未通过筛查";
}

const signed = (value) => `${value > 0 ? "+" : ""}${planFormat.format(value)}`;
const pointChange = (point) => point.after == null || point.before == null
  ? null : Number((point.after - point.before).toFixed(2));
const isDownstreamObservation = ({ key }) => key === "mainline" || key === "ramp";
const timeLabel = (timestamp) => new Date(timestamp).toLocaleString("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const shortTimeLabel = (timestamp) => new Date(timestamp).toLocaleTimeString("zh-CN", {
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

const WINDOW_GAP = 12;

function placeWindow(panel, left, top) {
  const { clientWidth, clientHeight } = document.documentElement;
  const { width, height } = panel.getBoundingClientRect();
  panel.style.left = `${Math.max(WINDOW_GAP, Math.min(left, clientWidth - width - WINDOW_GAP))}px`;
  panel.style.top = `${Math.max(WINDOW_GAP, Math.min(top, clientHeight - height - WINDOW_GAP))}px`;
}

export default function InterventionPlanDetail({ selection, mapContainerRef, onOpenHistory, onClose }) {
  const { plan, source, anchor, detourReceiver, showSignal, range, northExtension, downstreamObservations } = selection;
  const panelRef = useRef(null);
  const closeRef = useRef(null);
  const dragRef = useRef(null);
  const movedRef = useRef(false);
  const [pointKey, setPointKey] = useState("source");

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const map = mapContainerRef.current;

    function fitWindow() {
      const { clientWidth, clientHeight } = document.documentElement;
      const width = Math.min(Math.max(Math.round(map.offsetWidth * 0.7), 400), clientWidth - 2 * WINDOW_GAP);
      const height = Math.min(Math.round(map.offsetHeight * 0.8), clientHeight - 2 * WINDOW_GAP);
      panel.style.width = `${width}px`;
      panel.style.height = `${height}px`;
      if (movedRef.current) {
        const { left, top } = panel.getBoundingClientRect();
        placeWindow(panel, left, top);
        return;
      }

      const card = anchor.parentElement.getBoundingClientRect();
      const right = card.right + WINDOW_GAP;
      if (right + width + WINDOW_GAP <= clientWidth) {
        placeWindow(panel, right, card.top);
      } else {
        const above = card.top - 2 * WINDOW_GAP;
        const below = clientHeight - card.bottom - 2 * WINDOW_GAP;
        const top = below >= height || below >= above ? card.bottom + WINDOW_GAP : card.top - height - WINDOW_GAP;
        placeWindow(panel, card.left, top);
      }
    }

    fitWindow();
    closeRef.current.focus({ preventScroll: true });
    const observer = new ResizeObserver(fitWindow);
    observer.observe(map);
    window.addEventListener("resize", fitWindow);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fitWindow);
    };
  }, [anchor, mapContainerRef]);

  function startDrag(event) {
    if (event.button !== 0 || !event.isPrimary || event.target.closest("button")) return;
    const { left, top } = panelRef.current.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - left,
      offsetY: event.clientY - top,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveWindow(event) {
    const drag = dragRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    movedRef.current = true;
    placeWindow(panelRef.current, event.clientX - drag.offsetX, event.clientY - drag.offsetY);
  }

  function closeWindow() {
    onClose();
    anchor.focus({ preventScroll: true });
  }

  const extensionIsSource = northExtension?.site_name === source?.site_name
    && northExtension?.direction === source?.direction;
  const observedExtension = northExtension && !extensionIsSource ? {
    ...northExtension,
    key: "north_extension", label: `${northExtension.site_name} · ${northExtension.direction}`,
    after: null,
  } : null;
  const visiblePoints = plan.points.filter((item) => !isDownstreamObservation(item));
  const observations = downstreamObservations || plan.points.filter(isDownstreamObservation);
  const supplementalPoints = [...(observedExtension ? [observedExtension] : []), ...observations].map((observation) => {
    const { key } = observation;
    const projection = plan.historical_projections?.[key]
      || (plan.downstream_projection?.key === key ? plan.downstream_projection : null);
    const modelPoint = plan.points.find((item) => item.key === key);
    const regionalRamp = key === "ramp" ? plan.points.find((item) => item.key === key) : null;
    return {
      ...observation,
      after: projection?.after ?? regionalRamp?.after ?? null,
      flow_change: projection?.flow_change ?? modelPoint?.flow_change ?? null,
      projection,
    };
  });
  const points = [...visiblePoints, ...supplementalPoints];
  const point = points.find(({ key }) => key === pointKey) || points[0];
  const modelPoint = plan.points.find(({ key }) => key === point.key);
  const check = plan.interval_checks?.find((item) => item.point === modelPoint?.label);
  const changeIsKnown = pointChange(point) != null;
  const series = (point.projection?.pressure_changes || plan.pressure_changes || []).filter((row) => changeIsKnown && row[point.key])
    .map((row) => ({ time: new Date(row.timestamp).getTime(), change: row[point.key] }));
  const sameDay = series.length > 0
    && new Date(series[0].time).toDateString() === new Date(series[series.length - 1].time).toDateString();
  const extent = Math.max(1, ...points.map((item) => Math.abs(pointChange(item) ?? 0)));
  const firstChanges = plan.points.filter((item) => item.first_flow_change_at)
    .sort((a, b) => a.first_flow_change_at.localeCompare(b.first_flow_change_at));
  const hasRegionalPropagation = plan.scope === "merge" && firstChanges.some(({ key }) => key !== "source");
  const hasKangtianReference = source?.site_name === "星峰路—康田路交叉口"
    && source.direction === "西向东";
  const baseline = point.key === "source" && extensionIsSource ? northExtension
    : point.expected_intervals != null ? point : null;

  function impactRow(item) {
    const change = pointChange(item);
    const width = Math.abs(change ?? 0) / extent * 50;
    return (
      <button key={item.key} type="button" className="merge-impact-row" aria-pressed={item.key === point.key}
        onClick={() => setPointKey(item.key)}>
        <span className="merge-impact-row__label">
          <span>{item.label}{item.projection?.method === "historical_link" && (
            <small className="merge-impact-row__history">历史联动</small>
          )}</span>
          {item.flow_change != null && item.flow_change !== 0 && (
            <small>车流 {signed(item.flow_change)} 辆</small>
          )}
        </span>
        {change == null ? <span className="merge-impact-row__pending">{item.valid_intervals === 0 ? "无实测" : "待估算"}</span> : (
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
    <section ref={panelRef} className="merge-plan-detail" role="dialog" aria-label="方案影响试算"
      onKeyDown={(event) => { if (event.key === "Escape") closeWindow(); }}>
      <div className="panel-head merge-plan-detail__head" onPointerDown={startDrag} onPointerMove={moveWindow}
        onLostPointerCapture={() => { dragRef.current = null; }}>
        <div><h2>{planName(plan)}</h2><span>{source?.site_name} · {source?.direction}</span></div>
        <button ref={closeRef} type="button" className="detail-popup__close" aria-label="关闭方案详情" onClick={closeWindow}>×</button>
      </div>
      <div className="merge-plan-detail__body" role="region" aria-label="试算数据" tabIndex={0}>
        {plan.actions.length > 0 && <p>{planStatus(plan)} · 减压得分 {planFormat.format(plan.reduction)}</p>}
        {showSignal && (
          <p className="merge-plan-detail__signal" role="status">
            现场复核 · {source.site_name} · {source.direction}。{plan.actions.includes("green")
              ? "核验该方向的绿灯放行时机。" : "核验该方向的红灯延长时段及排队余量。"}
          </p>
        )}
        <div className="merge-plan-detail__scale"><span>← 减压</span><span>累计超线量变化（辆）</span><span>增压 →</span></div>
        {plan.historical_projections && <p>历史联动情景试算，点击观测点查看时差和依据。</p>}
        {points.map(impactRow)}
        <div className="merge-plan-detail__point">
          <strong>{point.label}</strong>
          {changeIsKnown ? <span>超线量 {planFormat.format(point.before)} → {planFormat.format(point.after)} 辆</span>
            : point.before != null && <span>实测累计超线 {planFormat.format(point.before)} 辆</span>}
        </div>
        {point.flow_change != null && point.flow_change !== 0 && (
          <p>该方向试算车流变化 {signed(point.flow_change)} 辆。</p>
        )}
        {baseline && (
          <p className="merge-plan-detail__baseline">
            {baseline.average_flow == null ? "该时段暂无实测流量" : `实测均值 ${planFormat.format(baseline.average_flow)} 辆/5 分钟`}
            {baseline.reference != null && ` · 历史参考线 ${planFormat.format(baseline.reference)} 辆/5 分钟`}
            {baseline.valid_intervals < baseline.expected_intervals
              && ` · 实测覆盖 ${baseline.valid_intervals}/${baseline.expected_intervals} 个区间`}
          </p>
        )}
        {series.length > 0 ? (
          <ResponsiveContainer width="100%" height={132}>
            <BarChart data={series} margin={{ top: 4, right: 10, bottom: 0, left: 0 }}>
              <CartesianGrid stroke="#294453" vertical={false} />
              <XAxis dataKey="time" type="number" domain={["dataMin - 150000", "dataMax + 150000"]}
                tickFormatter={sameDay ? shortTimeLabel : timeLabel} minTickGap={16} tick={{ fill: "#9bb4c9", fontSize: 10 }} />
              <YAxis width={36} domain={[(min) => Math.min(min, 0), (max) => Math.max(max, 0)]}
                tick={{ fill: "#9bb4c9", fontSize: 10 }} />
              <ReferenceLine y={0} stroke="#8298a8" />
              <Tooltip labelFormatter={timeLabel} formatter={(value) => [`${signed(value)} 辆`, "超线量变化"]} />
              <Bar dataKey="change" fill="#62cfe0" maxBarSize={12} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        ) : <p>{changeIsKnown ? "该观测点各 5 分钟区间超线量无变化。" : "该观测点的车流影响待估算。"}</p>}
        {point.projection?.method === "historical_link" && (
          <p>按干预方向的车流变化估算 · 滞后 {point.projection.lag_minutes} 分钟 · 历史联动系数 {planFormat.format(point.projection.coefficient)} · 验证期 r={point.projection.validation_correlation}。</p>
        )}
        {point.projection?.method === "ramp_route" && <p>补充试算 · 绕行车辆经匝道，顺延 5 分钟计入。</p>}
        {point.key === "ramp" && changeIsKnown && !point.projection && <p>匝道变化按方案的通行比例和到达时间假设试算。</p>}
        {check && <p>有 {check.worse_intervals} 个区间短时增压，最大 +{planFormat.format(check.max_increase)} 辆。</p>}
        {plan.actions.includes("detour") && detourReceiver && (
          <p>绕行接收方向 · {(plan.detour_receivers || [detourReceiver])
            .map(({ site_name, direction }) => `${site_name} ${direction}`).join("、")}。</p>
        )}
        {hasRegionalPropagation && (
          <div className="merge-plan-detail__timing">
            <strong>各点首次车流变化</strong>
            <ul>
              {firstChanges.map(({ key, label, first_flow_change_at }) => (
                <li key={key}><span>{points.find((item) => item.key === key)?.label || label}</span><time dateTime={first_flow_change_at}>{timeLabel(first_flow_change_at)}</time></li>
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
      </div>
    </section>
  );
}
