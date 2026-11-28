import { useEffect, useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { fetchInterventionAssessment } from "./api/client";

const number = new Intl.NumberFormat("zh-CN");
const EMPTY_TIMELINE = [];
const colors = { left: "#8b7bff", through_right: "#36c9d2", target: "#f3b64c" };

function shortTime(value) {
  return value ? value.slice(11, 16) : "";
}

export default function InterventionAssessment({ start, end }) {
  const [target, setTarget] = useState("stream:S01");
  const [assessment, setAssessment] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setAssessment(null);
    setError("");
    fetchInterventionAssessment({ start, end, target }, controller.signal).then((result) => {
      if (!controller.signal.aborted) setAssessment(result);
    }).catch((requestError) => {
      if (!controller.signal.aborted) setError(requestError.response?.data?.detail || "历史车流加载失败。");
    });
    return () => controller.abort();
  }, [start, end, target]);

  const timeline = assessment?.timeline || EMPTY_TIMELINE;
  const sourceTotal = useMemo(
    () => (assessment?.source_summary || []).reduce((sum, stream) => sum + (stream.vehicles || 0), 0),
    [assessment]
  );
  const targetTotal = useMemo(
    () => timeline.some((point) => point.target != null)
      ? timeline.reduce((sum, point) => sum + (point.target || 0), 0)
      : null,
    [timeline]
  );
  const association = assessment?.historical_link;

  return (
    <div className="intervention-assessment">
      <p className="intervention-assessment__badge">历史实测观察 · 不是干预后预测</p>
      <div className="intervention-assessment__summary">
        <article><span>康田路西向东实测</span><strong>{assessment ? `${number.format(sourceTotal)} 辆` : "—"}</strong></article>
        <article><span>{assessment?.target.label || "下游观测点"}实测</span><strong>{targetTotal == null ? "无观测" : `${number.format(targetTotal)} 辆`}</strong></article>
        <article>
          <span>历史同时段关联</span>
          <strong>
            {association?.correlation == null ? "样本不足" : `r = ${association.correlation}`}
          </strong>
          {association?.best_lag_minutes != null ? <small>最强关联时差 {association.best_lag_minutes} 分钟</small> : null}
        </article>
      </div>

      <label className="intervention-assessment__select">
        对照哪个实测点
        <select value={target} onChange={(event) => setTarget(event.target.value)}>
          {(assessment?.options || []).map((option) => (
            <option key={option.value} value={option.value}>{option.kind} · {option.label}</option>
          ))}
        </select>
      </label>

      {error ? <p role="alert">{error}</p> : null}
      {!assessment && !error ? <p role="status">正在读取所选时段的实测车流…</p> : null}
      {assessment ? (
        <>
          <div className="intervention-assessment__chart">
            <h3>康田路西向东车道组</h3>
            <ResponsiveContainer width="100%" height={180}>
              <LineChart data={timeline} margin={{ top: 8, right: 12, left: -18, bottom: 0 }}>
                <CartesianGrid stroke="rgba(148,163,184,0.14)" vertical={false} />
                <XAxis dataKey="timestamp" tickFormatter={shortTime} tick={{ fill: "#8da6bb", fontSize: 10 }} />
                <YAxis tick={{ fill: "#8da6bb", fontSize: 10 }} />
                <Tooltip labelFormatter={(label) => shortTime(label)} />
                <Line name="左转单车道" type="monotone" dataKey="left" stroke={colors.left} strokeWidth={2} dot={false} connectNulls={false} />
                <Line name="直行、右转合计" type="monotone" dataKey="through_right" stroke={colors.through_right} strokeWidth={2} dot={false} connectNulls={false} />
              </LineChart>
            </ResponsiveContainer>
            <div className="intervention-assessment__legend">
              <span><i style={{ background: colors.left }} />左转单车道</span>
              <span><i style={{ background: colors.through_right }} />直行、右转合计</span>
            </div>
          </div>

          <div className="intervention-assessment__chart">
            <h3>{assessment.target.label} · 同时段实测</h3>
            <ResponsiveContainer width="100%" height={150}>
              <LineChart data={timeline} margin={{ top: 8, right: 12, left: -18, bottom: 0 }}>
                <CartesianGrid stroke="rgba(148,163,184,0.14)" vertical={false} />
                <XAxis dataKey="timestamp" tickFormatter={shortTime} tick={{ fill: "#8da6bb", fontSize: 10 }} />
                <YAxis tick={{ fill: "#8da6bb", fontSize: 10 }} />
                <Tooltip labelFormatter={(label) => shortTime(label)} />
                <Line name={assessment.target.label} type="monotone" dataKey="target" stroke={colors.target} strokeWidth={2.2} dot={false} connectNulls={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <p className="intervention-assessment__notice">
            {assessment.notice} r 的范围是 −1 到 1，越接近两端代表历史变化越同步或相反。此值已扣除常见星期和时刻规律，按历史记录中 0–30 分钟的时差计算。样本 {number.format(association?.sample_count || 0)} 个（{association?.period || "历史样本不足"}）。相关性不能证明干预会造成下游变化。
          </p>
          <p className="intervention-assessment__period">当前实测窗口 {start.replace("T", " ")} 至 {end.replace("T", " ")}。图表展示每 5 分钟观测值。</p>
        </>
      ) : null}
    </div>
  );
}
