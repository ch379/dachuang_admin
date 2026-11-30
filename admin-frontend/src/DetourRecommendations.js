import { useEffect, useState } from "react";
import { fetchKangtianDetour } from "./api/client";

const candidates = [
  { route: "kangtian-eastbound", title: "星峰路西向东 → 康田路方向", key: "kangtian-xingfeng" },
  { route: "xingfeng-westbound", title: "康田路东向西 → 星峰路方向", key: "xingfeng-kangtian" },
];

function toApiTime(value) {
  return value.replace("T", " ") + (value.length === 16 ? ":00" : "");
}

export default function DetourRecommendations({ start, end, onSelect, selectedKey }) {
  const [evaluations, setEvaluations] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!start || !end) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    Promise.all(candidates.map(async (candidate) => ({
      ...candidate,
      result: await fetchKangtianDetour({
        start: toApiTime(start),
        end: toApiTime(end),
        vehicles: 3,
        arrival_minutes: 0,
        route: candidate.route,
      }, controller.signal),
    })))
      .then((results) => {
        if (!controller.signal.aborted) setEvaluations(results);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("改道评估暂时无法加载，请检查所选时段和服务状态。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [start, end]);

  const recommended = evaluations.filter(({ result }) => result.decision?.eligible_intervals > 0);

  return (
    <div className="detour-recommendations" aria-live="polite">
      {loading && <p role="status">正在根据所选时间段评估可用改道方向…</p>}
      {error && <p role="alert">{error}</p>}
      {!loading && !error && recommended.length === 0 && evaluations.length > 0 && (
        <div className="detour-decision">
          <strong>不建议执行绕行策略</strong>
          <p>当前时间段内，已接入评估的方向没有筛出同时满足持续高流量、低车速和接收方向有余量的方案。</p>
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
          <span className="detour-recommendation-card__eyebrow">建议执行 · {result.decision.eligible_intervals} 个 5 分钟区间</span>
          <strong>{title}</strong>
          <span>试算改道 {result.moved} 辆，点击查看路线和车流影响</span>
        </button>
      ))}
    </div>
  );
}
