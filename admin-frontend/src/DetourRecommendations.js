import { regionalDetourLabel } from "./RegionalDetourAssessment";

export default function DetourRecommendations({ evaluations, loading, onSelect, selectedKey }) {
  const error = evaluations.some(({ result }) => !result);
  const recommended = evaluations.filter(({ result }) => result?.decision?.eligible_intervals > 0);

  return (
    <div className="detour-recommendations" aria-live="polite">
      {loading && <p role="status">正在根据所选时间段评估可用改道方向…</p>}
      {error && <p role="alert">{error}</p>}
      {!loading && !error && recommended.length === 0 && evaluations.length > 0 && (
        <div className="detour-decision">
          <strong>不建议执行绕行策略</strong>
          <p>当前时间段内，已接入评估的方向没有筛出同时满足持续高流量和接收方向有余量的方案。</p>
          <p>其余路口即使地图显示红色，也需先接入对应的车流和接收方向数据，才能形成可执行的绕行建议。</p>
        </div>
      )}
      {recommended.map(({ route, title, key, result }) => (
        <button
          className={`detour-recommendation-card${selectedKey === key ? " is-active" : ""}`}
          key={route}
          type="button"
          onClick={() => onSelect(key)}
        >
          <span className="detour-recommendation-card__eyebrow">
            {regionalDetourLabel(result.regional_assessment) || "通过筛查"} · {result.decision.eligible_intervals} 个 5 分钟区间
          </span>
          <strong>{title}</strong>
          <span>试算改道 {result.moved} 辆，点击查看路线和车流影响</span>
        </button>
      ))}
    </div>
  );
}
