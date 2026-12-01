import { useEffect, useMemo, useState } from "react";
import {
  CartesianGrid,
  Bar,
  BarChart,
  Cell,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { fetchInterventionAssessment } from "./api/client";

const number = new Intl.NumberFormat("zh-CN");
const EMPTY_TIMELINE = [];
const colors = { left: "#8b7bff", through_right: "#36c9d2", target: "#f3b64c" };
const ASSOCIATION_COLORS = { positive: "#43c8c2", negative: "#f17c68", neutral: "#738ba0" };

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
  const rankedAssociations = useMemo(
    () => [...(assessment?.historical_links || [])]
      .sort((first, second) => {
        if (first.correlation == null) return second.correlation == null ? 0 : 1;
        if (second.correlation == null) return -1;
        return Math.abs(second.correlation) - Math.abs(first.correlation);
      }),
    [assessment]
  );
  const associationChart = rankedAssociations.map((item, index) => ({
    ...item,
    rank: index + 1,
    score: item.correlation ?? 0,
  }));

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

      <section className="intervention-assessment__links" aria-label="所有观测点的历史关联图表">
        <div className="intervention-assessment__links-heading">
          <h3>路口历史关联</h3>
          <span>按 |r| 排序 · 点击图表行查看实测曲线</span>
        </div>
        {rankedAssociations.length ? (
          <div className="intervention-assessment__association-chart">
            <ResponsiveContainer width="100%" height={Math.max(300, associationChart.length * 56)}>
              <BarChart
                data={associationChart}
                layout="vertical"
                margin={{ top: 8, right: 22, bottom: 8, left: 4 }}
                barCategoryGap={10}
                onClick={(event) => {
                  if (event?.activePayload?.[0]?.payload?.value) {
                    setTarget(event.activePayload[0].payload.value);
                  }
                }}
              >
                <CartesianGrid stroke="rgba(148,163,184,0.1)" horizontal={false} />
                <XAxis
                  type="number"
                  domain={[-1, 1]}
                  ticks={[-1, -0.5, 0, 0.5, 1]}
                  tickFormatter={(value) => value === 0 ? "0" : value.toFixed(1)}
                  tick={{ fill: "#8da6bb", fontSize: 9 }}
                  axisLine={{ stroke: "rgba(148,163,184,0.28)" }}
                  tickLine={false}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={142}
                  interval={0}
                  tick={{ fill: "#d5e4ee", fontSize: 10 }}
                  tickLine={false}
                  axisLine={false}
                />
                <ReferenceLine x={0} stroke="#b8c9d6" strokeOpacity={0.6} />
                <Tooltip
                  cursor={{ fill: "rgba(113,154,180,0.1)" }}
                  content={({ active, payload }) => {
                    const item = payload?.[0]?.payload;
                    if (!active || !item) return null;
                    return (
                      <div className="intervention-assessment__chart-tooltip">
                        <strong>{item.label}</strong>
                        <span>{item.kind} · r {item.correlation == null ? "样本不足" : `${item.correlation > 0 ? "+" : ""}${item.correlation}`}</span>
                        <span>{item.correlation == null ? "无法计算时差" : `上游领先 ${item.best_lag_minutes} 分钟`}</span>
                        <span>{item.value === target ? "当前查看" : "点击查看该点曲线"}</span>
                      </div>
                    );
                  }}
                />
                <Bar dataKey="score" minPointSize={2} maxBarSize={20} isAnimationActive={false} cursor="pointer">
                  {associationChart.map((item) => (
                    <Cell
                      key={item.value}
                      fill={item.correlation == null ? ASSOCIATION_COLORS.neutral : item.correlation >= 0 ? ASSOCIATION_COLORS.positive : ASSOCIATION_COLORS.negative}
                      fillOpacity={item.value === target ? 1 : 0.7}
                      stroke={item.value === target ? "#eaf8ff" : "none"}
                      strokeWidth={item.value === target ? 1 : 0}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
            <div className="intervention-assessment__association-legend">
              <span><i style={{ background: ASSOCIATION_COLORS.positive }} />同向</span>
              <span><i style={{ background: ASSOCIATION_COLORS.negative }} />反向</span>
              <span><i style={{ background: ASSOCIATION_COLORS.neutral }} />样本不足</span>
              <small>越靠近两端，历史相关强度越高</small>
            </div>
          </div>
        ) : <p className="intervention-assessment__empty">当前数据中没有可计算的观测点。</p>}
      </section>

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
            {assessment.notice} 起点车流按康田路西向东的两组车道计数合计。排名使用扣除星期和时刻规律后的历史变化，按 |r| 从强到弱排列，并检查 0–30 分钟时差。当前选中点位共有 {number.format(association?.sample_count || 0)} 个对齐样本（{association?.period || "历史样本不足"}）。相关性不能证明干预会造成其他路口变化。
          </p>
          <p className="intervention-assessment__period">当前实测窗口 {start.replace("T", " ")} 至 {end.replace("T", " ")}。图表展示每 5 分钟观测值。</p>
        </>
      ) : null}
    </div>
  );
}
