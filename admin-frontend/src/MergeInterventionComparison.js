import { useEffect, useRef, useState } from "react";
import { fetchMergeInterventions, postUserAlert } from "./api/client";
import { toApiTime } from "./adminHelpers";
import { planFormat, planName, planStatus } from "./InterventionPlanDetail";
import { detourTripLabel } from "./detourRoutes";
import DetourRecommendations from "./DetourRecommendations";

export default function MergeInterventionComparison({ range, selectedPlan, onSelectPlan, onBaselineOnly }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [publications, setPublications] = useState({});
  const pending = useRef(new Set());
  const { start, end } = range;

  useEffect(() => {
    if (!start || !end) return undefined;
    const controller = new AbortController();
    setError("");
    fetchMergeInterventions({ start, end }, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setResult(data);
      onBaselineOnly(data.plans.length === 0);
    }).catch((requestError) => {
      if (controller.signal.aborted) return;
      const detail = requestError.response?.data?.detail;
      setError(typeof detail === "string" ? detail : "合流区试算暂时无法读取。");
    });
    return () => controller.abort();
  }, [start, end, attempt, onBaselineOnly]);

  if (!start || !end) return null;
  const plans = result?.plans.slice(0, 6) || [];

  async function publish(plan, key) {
    if (pending.current.has(key) || publications[key] === "sent") return;
    pending.current.add(key);
    setPublications((current) => ({ ...current, [key]: "sending" }));
    const source = plan.source;
    const detour = plan.actions.includes("detour");
    const alert = plan.actions.includes("alert");
    const advice = [
      detour && "前往康田路方向的车辆可留意绕行建议，请以现场标志为准。",
      alert && "可考虑错峰出发。",
    ].filter(Boolean).join("");
    try {
      await postUserAlert({
        title: detour ? "绕行建议" : "错峰提醒",
        message: `相似时段出行时，${source.site_name}${source.direction}车流压力偏高。${advice}`,
        site_name: source.site_name,
        direction: source.direction,
        start_time: toApiTime(start),
        end_time: toApiTime(end),
        action_label: detour ? "绕行建议" : "错峰提醒",
      });
      setPublications((current) => ({ ...current, [key]: "sent" }));
    } catch {
      setPublications((current) => ({ ...current, [key]: "error" }));
    } finally {
      pending.current.delete(key);
    }
  }

  function selectPlan(plan, options) {
    onSelectPlan({
      plan, source: plan.source, detourReceiver: plan.detour_receiver,
      northExtension: result.north_extension_observation, ...options,
    });
  }

  function renderPlan(plan) {
    const { source } = plan;
    const key = `${source.site_name}|${source.direction}|${plan.actions.join("+")}|${plan.qualified}`;
    const detour = plan.actions.includes("detour");
    const trip = detour ? detourTripLabel(plan.route_key) : "";
    const canPublish = plan.qualified && !plan.trial_only && (detour || plan.actions.includes("alert"));
    const signal = plan.actions.some((action) => action === "green" || action === "red");
    return (
      <li key={key} data-selected={selectedPlan?.plan === plan}>
        <button type="button" className="merge-plan-card" aria-pressed={selectedPlan?.plan === plan}
          onClick={() => selectPlan(plan)}>
          <span>{source.site_name} · {source.direction}</span>
          <strong>{planName(plan)}</strong>
          <span>{trip || (plan.scope === "merge" ? "合流区试算" : "本方向试算")}</span>
          <span className="merge-plan-card__metrics">
            <span>减压得分 <b>{planFormat.format(plan.reduction)}</b></span>
            <span data-qualified={plan.qualified}>{planStatus(plan)}</span>
          </span>
        </button>
        {(canPublish || signal) && (
          <div className="merge-plan-card__actions">
            {canPublish && <button type="button" className="intervention-assessment__button"
              disabled={["sent", "sending"].includes(publications[key])} onClick={() => publish(plan, key)}>
              {{ sending: "发布中…", sent: "已发布", error: "重试发布" }[publications[key]]
                || (detour ? "发布绕行建议" : "发布提醒")}
            </button>}
            {signal && <button type="button" className="intervention-assessment__button"
              onClick={() => selectPlan(plan, { showSignal: true })}>查看配时建议</button>}
          </div>
        )}
      </li>
    );
  }

  return (
    <>
      <article aria-label="合流区综合方案">
        <h3>合流区综合方案</h3>
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button type="button" className="intervention-assessment__button"
              onClick={() => setAttempt((previous) => previous + 1)}>重新试算</button>
          </>
        ) : !result ? <p role="status">正在评估各路口方向…</p> : (
          <>
            <p className="intervention-message-scope">
              已评估 {new Set(result.evaluated_sources.map(({ site_name }) => site_name)).size} 个路口 · {result.evaluated_sources.length}/{result.available_sources} 个方向
            </p>
            {plans.length ? <ol className="merge-plan-list">{plans.map(renderPlan)}</ol> : <p>维持现状</p>}
          </>
        )}
      </article>
      {!error && result && <DetourRecommendations plans={plans} allPlans={result.plans}
        selectedPlan={selectedPlan?.view === "detour" ? selectedPlan.plan : null}
        onSelect={(plan) => selectPlan(plan, { view: "detour" })}
        onClose={() => onSelectPlan(null)} />}
    </>
  );
}
