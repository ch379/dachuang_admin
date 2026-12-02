import { useRef, useState } from "react";
import { postUserAlert } from "./api/client";
import { toApiTime } from "./adminHelpers";
import { buildInterventionAdvice, buildInterventionPlan } from "./adminModel";
import { regionalDetourLabel } from "./RegionalDetourAssessment";
import MergeInterventionComparison from "./MergeInterventionComparison";
import InterventionObservation from "./InterventionObservation";
import TrafficPropagation from "./TrafficPropagation";

export default function InterventionPanel({
  range, targets, selectedId, onSelect, flowStatus, detourLoading, onOpenDetour, onOpenObservation,
}) {
  const [alerts, setAlerts] = useState({});
  const [signalOption, setSignalOption] = useState("");
  const comparisonRef = useRef(null);
  const pending = useRef(new Set());
  const target = targets.find(({ id }) => id === selectedId) || targets[0];
  const advice = target && buildInterventionAdvice(target);
  const plan = target && buildInterventionPlan(target);
  const evaluation = target?.evaluation;
  const eligible = evaluation?.result?.decision?.eligible_intervals || 0;

  async function publishAlert() {
    const { id, siteName, direction } = target;
    if (pending.current.has(id) || alerts[id] === "sent") return;
    pending.current.add(id);
    setAlerts((current) => ({ ...current, [id]: "sending" }));
    try {
      await postUserAlert({
        title: `${siteName}出行提醒`,
        message: advice.message,
        site_name: siteName,
        direction,
        start_time: toApiTime(range.start),
        end_time: toApiTime(range.end),
        action_label: "推送",
      });
      setAlerts((current) => ({ ...current, [id]: "sent" }));
    } catch {
      setAlerts((current) => ({ ...current, [id]: "error" }));
    } finally {
      pending.current.delete(id);
    }
  }

  return (
    <section aria-labelledby="intervention-title">
      <div className="panel-head"><h2 id="intervention-title">干预建议</h2></div>
      <div className="intervention-strategies" ref={comparisonRef}>
        <MergeInterventionComparison range={range} signalOption={signalOption} />
        <TrafficPropagation range={range} />
      </div>
      {!target ? (
        <div className="empty-card" role="status">
          {{
            idle: "选择时间段后查看干预建议",
            loading: "正在读取所选时段的方向车流…",
            error: "方向车流加载失败，请重新确认时间段。",
            ready: detourLoading ? "正在评估改道方案…" : "所选时段暂无高流量方向或通过筛查的改道方案",
          }[flowStatus]}
        </div>
      ) : (
        <>
          <div className="intervention-focus">
            <label className="intervention-target-picker">
              <span>关注方向 <small>共 {targets.length} 个</small></span>
              <select value={target.id} onChange={(event) => {
                onSelect(targets.find(({ id }) => id === event.target.value));
              }}>
                {targets.map((item) => (
                  <option key={item.id} value={item.id}>{item.siteName} · {item.direction}</option>
                ))}
              </select>
            </label>
            <div className="intervention-evidence">
              <div><span>时段实测均值</span><strong>{target.average.toFixed(1)}</strong></div>
              <div><span>地图高流量参考线</span><strong>{target.threshold.toFixed(1)}</strong></div>
              <small>辆／5 分钟</small>
            </div>
          </div>
          <div className="intervention-strategies">
            <article className="intervention-plan" data-plan={plan.key}>
              <div className="intervention-plan__top">
                <div><h3>{plan.title}</h3><strong>{plan.action}</strong></div>
                <span>{plan.confidence}</span>
              </div>
              <p>{plan.reason}</p>
              {plan.key === "detour" && evaluation?.result && (
                <button type="button" className="intervention-assessment__button"
                  onClick={() => onOpenDetour(evaluation.key)}>查看首选方案</button>
              )}
            </article>
            <article>
              <h3>改道试算</h3>
              {regionalDetourLabel(evaluation?.result?.regional_assessment) && (
                <strong>{regionalDetourLabel(evaluation.result.regional_assessment)}</strong>
              )}
              <p>{detourLoading ? "正在检查接收方向的车流余量…" : eligible
                ? `${evaluation.title}。有 ${eligible} 个区间通过筛查，试算绕行 ${evaluation.result.moved} 辆。`
                : evaluation?.result ? "所选时段未筛出可建议的绕行区间。"
                  : evaluation ? "该方向的试算暂时无法读取。" : "该方向暂无已接入的绕行试算。"}</p>
              {evaluation?.result && <button type="button" className="intervention-assessment__button"
                onClick={() => onOpenDetour(evaluation.key)}>查看路线和车流变化</button>}
            </article>
            <InterventionObservation siteName={target.siteName} direction={target.direction}
              onOpenObservation={onOpenObservation} />
            <article>
              <h3>信号灯复核</h3>
              <p>{advice.signal}</p>
              <p className="intervention-message-scope">以下按钮查看恒福路北向南的合流区情景试算。</p>
              <div className="intervention-signal-options">
                {["green", "red"].map((phase) => (
                  <button key={phase} type="button" className="intervention-assessment__button"
                    aria-pressed={signalOption === phase}
                    onClick={() => {
                      setSignalOption(phase);
                      comparisonRef.current?.scrollIntoView({ block: "start" });
                    }}>
                    {phase === "green" ? "试算延长绿灯" : "试算延长红灯"}
                  </button>
                ))}
              </div>
              {signalOption && (
                <div className="intervention-plan__signal" role="status">
                  <strong>恒福路交叉口 · 北向南</strong>
                  <span>{signalOption === "green"
                    ? "在合流区综合方案查看单项得分，按提前 5 分钟放行估算。"
                    : "在合流区综合方案查看单项得分，按晚 5 分钟放行估算，并计入入口滞留。"}</span>
                  <small>情景试算。现场配时需结合相位、周期和排队数据核验。</small>
                </div>
              )}

            </article>
            <article>
              <h3>车主提醒</h3>
              <p>{advice.message || "该方向暂无高流量提醒。"}</p>
              {advice.message && <p className="intervention-message-scope">面向用户端查看同一历史时段的人。</p>}
              {advice.message && <button type="button" className="intervention-assessment__button"
                disabled={["sending", "sent"].includes(alerts[target.id])} onClick={publishAlert}>
                {{ sending: "发布中…", sent: "已发布", error: "重试发布" }[alerts[target.id]] || "发布到用户端"}
              </button>}
              {alerts[target.id] === "error" && <p role="alert">提醒发布失败，请重试。</p>}
            </article>
          </div>
        </>
      )}
    </section>
  );
}
