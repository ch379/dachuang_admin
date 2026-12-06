import { useRef } from "react";
import DetourFlowChart from "./DetourFlowChart";
import { DIVERSION_OPTIONS, detourTripLabel } from "./detourRoutes";
import { planFormat, planStatus } from "./InterventionPlanDetail";

const colors = ["#64caff", "#b7a2ff", "#ffbc63"];
const interval = 5 * 60 * 1000;
const formatTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const timeLabel = (time) => formatTime.format(new Date(time));

function DetourScenarioDetail({ plan, standalone }) {
  const route = DIVERSION_OPTIONS[plan.route_key];
  const flow = standalone ? plan.detour_flow : null;
  const counters = plan.points.filter(({ key }) => flow?.totals[key]).map(({ key, label }, index) => ({
    key, name: label, color: colors[index % colors.length],
  }));
  const zero = Object.fromEntries(counters.map(({ key }) => [key, 0]));
  const first = Date.parse(flow?.start);
  const end = Date.parse(flow?.end);
  const slots = (end - first) / interval;
  const changes = new Map(flow?.changes.map(({ timestamp, ...values }) => [Date.parse(timestamp), values]));
  // Keep every slot visible on the usual short windows and avoid thousands of zero marks on longer ones.
  const longRange = slots > 288;
  const timeline = longRange
    ? [...changes].map(([timestamp, values]) => ({ timestamp, ...values }))
    : Array.from({ length: slots || 0 }, (_, index) => {
      const timestamp = first + index * interval;
      return { timestamp, ...zero, ...changes.get(timestamp) };
    });

  return (
    <>
      {route && <ul className="detour-routes" aria-label="地图路线图例">
        {route.paths.map(({ id, color, label, meters }, index) => (
          <li key={id}>
            <i className={id === "detour" ? "detour-route-dashed" : ""} style={{ color }} />
            <span>{id === "detour" ? "绕行路线" : "原路线"}<small>{route.roads?.[index] || label}</small></span>
            <strong>{meters} 米</strong>
          </li>
        ))}
      </ul>}
      {route?.originLabel && <p><a target="_blank" rel="noreferrer"
        href={`https://uri.amap.com/marker?position=${route.paths[0].path[0].join(",")}&name=${encodeURIComponent(route.originLabel)}&coordinate=gaode`}>在高德地图查看起点</a></p>}
      {flow ? (
        <>
          <table>
            <caption>{timeLabel(flow.start)} 至 {timeLabel(flow.end)} · 累计车辆</caption>
            <thead><tr><th scope="col">观测方向</th><th scope="col">实测</th><th scope="col">试算</th><th scope="col">增减</th></tr></thead>
            <tbody>
              {counters.map(({ key, name, color }) => {
                const { before, after } = flow.totals[key];
                const change = Number((after - before).toFixed(2));
                return (
                  <tr key={key}>
                    <th scope="row"><i className="detour-dot" style={{ backgroundColor: color }} />{name}</th>
                    <td>{planFormat.format(before)}</td>
                    <td>{planFormat.format(after)}</td>
                    <td className={change > 0 ? "detour-increase" : change < 0 ? "detour-decrease" : ""}>
                      {change > 0 ? "+" : ""}{planFormat.format(change)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <DetourFlowChart counters={counters} timeline={timeline} timeLabel={timeLabel}
            domain={longRange ? [first - interval / 2, end - interval / 2] : undefined} />
        </>
      ) : <p>{standalone ? "该方案的分时车流明细暂不可用。" : "单独改道暂无试算，仅展示路线。"}</p>}
    </>
  );
}

export default function DetourRecommendations({ plans, allPlans, selectedPlan, onSelect, onClose }) {
  const activeCardRef = useRef(null);
  if (!plans.length) return null;

  const standaloneByRoute = new Map();
  for (const plan of allPlans) {
    if (plan.route_key && plan.actions.length === 1 && plan.actions[0] === "detour"
      && !standaloneByRoute.has(plan.route_key)) {
      standaloneByRoute.set(plan.route_key, plan);
    }
  }
  const detours = new Map();
  for (const plan of plans) {
    if (plan.route_key && plan.actions.includes("detour") && !detours.has(plan.route_key)) {
      const standalone = standaloneByRoute.get(plan.route_key);
      detours.set(plan.route_key, { plan: standalone || plan, standalone: Boolean(standalone) });
    }
  }
  if (!detours.size) return null;

  return (
    <section className="merge-scenario" aria-labelledby="diversion-title">
      <div className="panel-head"><h2 id="diversion-title">改道情景</h2></div>
      <div className="detour-recommendations">
        {[...detours].map(([routeKey, { plan, standalone }]) => {
          const open = selectedPlan === plan;
          return (
            <div key={routeKey}>
              <button ref={open ? activeCardRef : null} type="button" aria-expanded={open}
                className="detour-recommendation-card" onClick={() => onSelect(plan)}>
                <span className="detour-recommendation-card__eyebrow">
                  {standalone ? `${planStatus(plan)} · 减压得分 ${planFormat.format(plan.reduction)}` : "单独改道暂无试算"}
                </span>
                <strong>{detourTripLabel(routeKey)}</strong>
              </button>
              {open && (
                <>
                  <button type="button" className="detour-route-collapse" onClick={() => {
                    activeCardRef.current?.focus({ preventScroll: true });
                    onClose();
                  }}><span aria-hidden="true">▾</span> 收起改道路线显示</button>
                  <div className="detour"><DetourScenarioDetail plan={plan} standalone={standalone} /></div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
