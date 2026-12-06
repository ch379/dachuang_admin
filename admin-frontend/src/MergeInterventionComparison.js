import { useEffect, useRef, useState } from "react";
import { fetchMergeInterventions, postUserAlert } from "./api/client";
import { toApiTime } from "./adminHelpers";
import { planFormat, planName } from "./InterventionPlanDetail";
import { DIVERSION_SITES, detourTripLabel } from "./detourRoutes";
import DetourRecommendations from "./DetourRecommendations";

const trialStatuses = { qualified: "通过筛查", comparison: "仅供对照", inactive: "未触发", missing: "缺少观测" };

export default function MergeInterventionComparison({ range, selectedPlan, selectedDetourPlan, onSelectPlan }) {
  const [loadedResult, setLoadedResult] = useState(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [publications, setPublications] = useState({});
  const [executed, setExecuted] = useState({});
  const pending = useRef(new Set());
  const { start, end } = range;

  useEffect(() => {
    if (!start || !end) return undefined;
    const controller = new AbortController();
    setError("");
    fetchMergeInterventions({ start, end }, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setLoadedResult({ start, end, data });
    }).catch((requestError) => {
      if (controller.signal.aborted) return;
      const detail = requestError.response?.data?.detail;
      setError(typeof detail === "string" ? detail : "合流区试算暂时无法读取。");
    });
    return () => controller.abort();
  }, [start, end, attempt]);

  if (!start || !end) return null;
  const result = loadedResult?.start === start && loadedResult.end === end ? loadedResult.data : null;
  const plans = result?.plans.filter(({ actions }) => actions.length > 0).slice(0, 6) || [];

  async function publish(plan, key, detour) {
    if (pending.current.has(key) || publications[key] === "sent") return;
    pending.current.add(key);
    setPublications((current) => ({ ...current, [key]: "sending" }));
    const source = plan.source;
    const alert = plan.actions.includes("alert");
    const destination = detour && DIVERSION_SITES[plan.route_key.split("-")[1]];
    const advice = [
      destination && `前往${destination}方向的车辆可留意绕行建议，请以现场标志为准。`,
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
      northExtension: result.north_extension_observation,
      downstreamObservations: result.downstream_observations, ...options,
    });
  }

  function renderPlan(plan) {
    const { source } = plan;
    const key = `${source.site_name}|${source.direction}|${plan.route_key || ""}|${plan.actions.join("+")}|${plan.qualified}`;
    const publicationKey = `${start}|${end}|${key}`;
    const publication = publications[publicationKey];
    const canPublishDetour = plan.qualified && !plan.trial_only && plan.actions.includes("detour");
    const canPublish = plan.actions.includes("alert") || canPublishDetour;
    const isExecuted = executed[publicationKey] === true;
    const executionLabel = {
      sending: "发送中…", sent: "已发送", error: "重试发送",
    }[publication] || (isExecuted ? "已执行" : "执行该条策略");
    const executionDisabled = isExecuted || publication === "sent" || publication === "sending";

    function executePlan() {
      if (executionDisabled) return;
      onSelectPlan(null);
      if (canPublish) {
        publish(plan, publicationKey, canPublishDetour);
      } else {
        setExecuted((current) => ({ ...current, [publicationKey]: true }));
      }
    }

    return (
      <li key={key} data-selected={selectedPlan?.plan === plan}>
        <button type="button" className="merge-plan-card" aria-pressed={selectedPlan?.plan === plan}
          aria-haspopup="dialog" onClick={(event) => selectPlan(plan, { anchor: event.currentTarget })}>
          <span>{source.site_name} · {source.direction}</span>
          <strong>{planName(plan, source.direction)}</strong>
        </button>
        <div className="merge-plan-card__footer">
          <span>减压得分 <b>{planFormat.format(plan.reduction)}</b></span>
          <button type="button" className="merge-plan-card__execute" onClick={executePlan}
            title={canPublish ? "给车主端发送消息" : "在管理端标记执行"} disabled={executionDisabled}>
            {executionLabel}
          </button>
        </div>
      </li>
    );
  }

  return (
    <>
      <article aria-labelledby="merge-comparison-title">
        <h3 id="merge-comparison-title" className="merge-comparison__title">合流区综合方案</h3>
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
            {plans.length > 0 && result.detour_direction_trials?.length > 0 && (
              <details className="detour-direction-trials">
                <summary>查看 {result.detour_direction_trials.length} 个改道方向的试算</summary>
                <table>
                  <caption>单独改道 · 减压得分</caption>
                  <thead><tr><th scope="col">路线</th><th scope="col">得分</th><th scope="col">结果</th></tr></thead>
                  <tbody>{result.detour_direction_trials.map((trial) => (
                    <tr key={trial.route_key}>
                      <th scope="row">{detourTripLabel(trial.route_key)}</th>
                      <td>{trial.reduction == null ? "—" : planFormat.format(trial.reduction)}</td>
                      <td>{trialStatuses[trial.status]}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </details>
            )}
            <ol className="merge-plan-list">
              {plans.length > 0 ? plans.map(renderPlan) : (
                <li>
                  <div className="merge-plan-card">
                    <span>所选时段</span>
                    <strong>维持现状</strong>
                  </div>
                  <div className="merge-plan-card__footer">当前时段暂无干预方案</div>
                </li>
              )}
            </ol>
          </>
        )}
      </article>
      {!error && result && <DetourRecommendations plans={plans} allPlans={result.plans}
        selectedPlan={selectedDetourPlan}
        onSelect={(plan) => selectPlan(plan, { view: "detour" })}
        onClose={() => onSelectPlan(null)} />}
    </>
  );
}
