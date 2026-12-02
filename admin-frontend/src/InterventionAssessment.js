import { useEffect, useMemo, useState } from "react";
import { fetchInterventionAssessment } from "./api/client";

const number = new Intl.NumberFormat("zh-CN");
const ASSOCIATION_COLORS = { positive: "#43c8c2", negative: "#f17c68", neutral: "#738ba0" };

export default function InterventionAssessment({ start, end, source, onSelectSource, target, onSelectTarget }) {
  const [assessment, setAssessment] = useState(null);
  const [error, setError] = useState("");
  const request = useMemo(() => ({ start, end, source, target }), [start, end, source, target]);
  const isCurrent = assessment?.request === request;
  const loading = !isCurrent && !error;

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    fetchInterventionAssessment(request, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        if (!Array.isArray(result.source_options)) {
          setError("当前后端尚未加载参照路口功能。");
          return;
        }
        setAssessment({ ...result, request });
      }
    }).catch((requestError) => {
      if (!controller.signal.aborted) setError(requestError.response?.data?.detail || "历史车流加载失败。");
    });
    return () => controller.abort();
  }, [request]);

  const sourceOptions = assessment?.source_options || [];
  const reference = sourceOptions.find((item) => item.value === source);
  const sites = [...new Set(sourceOptions.map((item) => item.site))];
  const directions = sourceOptions.filter((item) => item.site === reference?.site);
  const formatTotal = (total) => total == null ? "无观测" : `${number.format(total)} 辆`;
  const association = isCurrent ? assessment.historical_link : null;
  const previousReference = Boolean(assessment && assessment.request.source !== source);
  const rankedAssociations = useMemo(
    () => [...(assessment?.historical_links || [])]
      .sort((first, second) => {
        if (first.correlation == null) return second.correlation == null ? 0 : 1;
        if (second.correlation == null) return -1;
        return Math.abs(second.correlation) - Math.abs(first.correlation);
      }),
    [assessment]
  );
  const targetLabel = assessment?.request.target === target
    ? assessment.target?.label
    : rankedAssociations.find((item) => item.value === target)?.label;
  const associationChart = rankedAssociations.map((item) => ({
    ...item,
    chartLabel: item.kind === "交叉口方向"
      ? item.label.split(" · ")[0].replace(/交叉口$/, "")
      : item.label.replace("合流区", ""),
    chartDirection: item.kind === "交叉口方向"
      ? item.label.split(" · ")[1] || ""
      : item.label.includes("匝道") ? "匝道" : "主线",
    score: item.correlation ?? 0,
  }));

  return (
    <div className="intervention-assessment">
      <p className="intervention-assessment__badge">基于历史实测数据</p>
      {reference && (
        <div className="intervention-assessment__reference">
          <label>
            参照路口
            <select value={reference.site} onChange={(event) => {
              const choices = sourceOptions.filter((item) => item.site === event.target.value);
              onSelectSource((choices.find((item) => item.direction === reference.direction) ?? choices[0]).value);
            }}>
              {sites.map((site) => <option key={site}>{site}</option>)}
            </select>
          </label>
          <label>
            参照方向
            <select value={source} onChange={(event) => onSelectSource(event.target.value)}>
              {directions.map((item) => <option key={item.value} value={item.value}>{item.direction}</option>)}
            </select>
          </label>
        </div>
      )}
      <div className="intervention-assessment__summary">
        <article><span>{reference?.label || "参照路口"}实测</span><strong>{isCurrent ? formatTotal(assessment.source_total) : "—"}</strong></article>
        <article><span>{targetLabel || "对比观测点"}实测</span><strong>{isCurrent ? formatTotal(assessment.target_total) : "—"}</strong></article>
        <article>
          <span>历史车流关联</span>
          <strong>
            {!isCurrent ? "—" : association?.correlation == null ? "样本不足" : `r = ${association.correlation}`}
          </strong>
          {association?.best_lag_minutes != null ? <small>最强关联时差 {association.best_lag_minutes} 分钟</small> : null}
        </article>
      </div>

      <section className="intervention-assessment__links" aria-label="所有观测点的历史关联图表" aria-busy={loading}>
        <div className="intervention-assessment__links-heading">
          <h3>路口历史关联</h3>
          <span>{previousReference ? "暂显示上一个参照方向的排名" : "按 |r| 排序 · 点击查看点位概况"}</span>
        </div>
        {rankedAssociations.length ? (
          <div className="intervention-assessment__association-list">
            <div className="intervention-assessment__association-scale"><span>反向 −1</span><span>0</span><span>同向 +1</span></div>
            {associationChart.map((item) => (
              <button
                className="intervention-assessment__association-item"
                key={item.value}
                type="button"
                aria-pressed={!previousReference && item.value === (isCurrent ? assessment.target?.value : target)}
                aria-disabled={previousReference || undefined}
                onClick={() => { if (!previousReference) onSelectTarget(item.value); }}
              >
                <span className="intervention-assessment__association-name">
                  <strong>{item.chartLabel}</strong>
                  <small>{item.chartDirection}</small>
                </span>
                <span className="intervention-assessment__association-track" aria-hidden="true">
                  <span className="intervention-assessment__association-zero" />
                  <span
                    className={`intervention-assessment__association-bar ${item.correlation < 0 ? "is-negative" : ""}`}
                    style={{
                      width: `${Math.abs(item.score) * 50}%`,
                      left: item.score < 0 ? `calc(50% - ${Math.abs(item.score) * 50}%)` : "50%",
                      background: item.correlation == null ? ASSOCIATION_COLORS.neutral : item.correlation >= 0 ? ASSOCIATION_COLORS.positive : ASSOCIATION_COLORS.negative,
                    }}
                  />
                </span>
                <span className="intervention-assessment__association-value">
                  {item.correlation == null ? "不足" : item.correlation > 0 ? `+${item.correlation.toFixed(3)}` : item.correlation.toFixed(3)}
                </span>
                <span className="intervention-assessment__association-lag">
                  {item.best_lag_minutes == null ? "—" : `${item.best_lag_minutes} 分`}
                </span>
              </button>
            ))}
            <div className="intervention-assessment__association-legend">
              <span><i style={{ background: ASSOCIATION_COLORS.positive }} />同向</span>
              <span><i style={{ background: ASSOCIATION_COLORS.negative }} />反向</span>
              <span><i style={{ background: ASSOCIATION_COLORS.neutral }} />样本不足</span>
              <small>越靠近两端，历史相关强度越高</small>
            </div>
          </div>
        ) : assessment ? <p className="intervention-assessment__empty">当前数据中没有可计算的观测点。</p> : null}
      </section>

      {error ? <p role="alert">{error}</p> : null}
      {loading && <p role="status">正在更新历史关联和实测车流…</p>}
    </div>
  );
}
