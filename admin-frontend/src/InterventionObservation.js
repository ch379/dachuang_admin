import { useEffect, useState } from "react";
import { fetchHistoricalAssociations } from "./api/client";

export default function InterventionObservation({ siteName, direction, onOpenObservation }) {
  const [history, setHistory] = useState(null);
  const [failed, setFailed] = useState(false);
  const supported = siteName === "星峰路—康田路交叉口" && direction === "西向东";

  useEffect(() => {
    if (!supported) return undefined;
    let canceled = false;
    setFailed(false);
    fetchHistoricalAssociations().then((result) => {
      if (!canceled) setHistory(result);
    }).catch(() => {
      if (!canceled) setFailed(true);
    });
    return () => { canceled = true; };
  }, [supported]);

  const points = (history?.historical_links || [])
    .filter(({ correlation }) => Number.isFinite(correlation) && correlation !== 0)
    .sort((first, second) => Math.abs(second.correlation) - Math.abs(first.correlation))
    .slice(0, 3);

  return (
    <article>
      <h3>后续观察点</h3>
      {!supported ? <p>当前方向的历史关联待评估。</p>
        : failed ? <p role="alert">历史关联暂时无法加载。</p>
          : !history ? <p role="status">正在读取历史关联…</p>
            : !points.length ? <p>暂无可排序的历史关联。</p>
              : <>
                <ul className="intervention-observation">
                  {points.map((point) => (
                    <li key={point.value}>
                      <button type="button" className="intervention-assessment__button"
                        onClick={() => onOpenObservation(point.value)}
                        title="查看所选时段的实测曲线">
                        <strong>{point.label}</strong>
                        <small>{point.best_lag_minutes === 0 ? "同一 5 分钟区间" : `源方向变化后 ${point.best_lag_minutes} 分钟`}</small>
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="intervention-message-scope">按整段历史的关联强度选出。时间差用于安排观察，干预后的变化量由情景试算估算。</p>
              </>}
    </article>
  );
}
