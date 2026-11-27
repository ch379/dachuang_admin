import { useEffect, useState } from "react";
import { fetchInterventionAssessment } from "./api/client";

const number = new Intl.NumberFormat("zh-CN");

export default function InterventionAssessment({ start, end }) {
  const [assessment, setAssessment] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    fetchInterventionAssessment({ start, end }, controller.signal).then((result) => {
      if (!controller.signal.aborted) setAssessment(result);
    }).catch((requestError) => {
      if (!controller.signal.aborted) setError(requestError.response?.data?.detail || "评估加载失败。");
    });
    return () => controller.abort();
  }, [start, end]);

  if (error) return <p role="alert">{error}</p>;
  if (!assessment) return <p role="status">正在核对干预依据…</p>;

  return (
    <div className="intervention-assessment">
      <p role="status"><strong>暂缓判断</strong> · 现有实测数据可以建立车流基准，评估放行变化还需要下列资料。</p>
      <p>当前地图时段内，康田路西向东的实测车流：</p>
      <ul>
        {assessment.streams.map((stream) => (
          <li key={stream.stream_id}>
            {stream.name} · {stream.vehicles == null ? "该时段无有效观测" : `${number.format(stream.vehicles)} 辆，${stream.slots} 个有效观测区间`}
          </li>
        ))}
      </ul>
      <dl>
        {assessment.evidence.map((item) => (
          <div key={item.target}>
            <dt>{item.target}</dt>
            <dd>{item.known}</dd>
            <dd>待核对：{item.needed}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
