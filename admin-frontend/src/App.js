import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import InterventionPanel from "./InterventionPanel";
import InterventionAssessment from "./InterventionAssessment";
import InterventionPlanDetail from "./InterventionPlanDetail";
import { DIVERSION_OPTIONS, DIVERSION_SITES, detourTripLabel } from "./detourRoutes";
import AMapLoader from "@amap/amap-jsapi-loader";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  fetchAnalysis,
  fetchDataRange,
  fetchDirectionRoutes,
  fetchDirectionFlows,
  fetchMergeObservationAnalysis,
  fetchPrediction,
  fetchPredictionBlend,
  fetchPredictionCompare,
  fetchPredictionMeta,
  fetchPredictionOptions,
  fetchPublicConfig,
  fetchTraffic,
} from "./api/client";
import {
  INTERVAL_OPTIONS,
  PIE_COLORS,
  RISK_COLORS,
  addMinutes,
  axisDomain,
  buildDirectionPie,
  buildHistorySeries,
  buildPredictionStats,
  buildSiteStats,
  formatRange,
  formatShortTime,
  mergePredictionSeries,
  resolveInterval,
  toApiTime,
  toInputTime,
} from "./adminHelpers";
import { buildRiskReasons } from "./adminModel";
import "./App.css";
import { FLOW_COLORS, flowDescription } from "./trafficMap";

const MAP_DEFAULT = { center: [106.506145, 29.639573], zoom: 16.7 };
const MERGE_MAP_DIRECTION = "北向南";
const MERGE_MAP_POINTS = {
  mainline: {
    label: "下穿主线",
    position: [106.506745, 29.640113],
    path: [
      [106.506705, 29.640574], [106.506725, 29.640343], [106.506745, 29.640113],
      [106.506785, 29.639882], [106.506835, 29.639647],
    ],
  },
  ramp: {
    label: "北向南匝道",
    position: [106.506888, 29.637738],
    path: [
      [106.506979, 29.638125], [106.507011, 29.637953], [106.506888, 29.637738],
      [106.506850, 29.637706], [106.506748, 29.637647],
    ],
  },
};
const MAINLINE_LANES = { S02: "车道 1", S01: "车道 2–3" };
const EMPTY_FLOWS = [];
const DEFAULT_START = "2025-09-02T00:00";
const DEFAULT_END = "2025-09-02T01:00";
const HOUR_OPTIONS = Array.from({ length: 24 }, (_, index) => `${index}`.padStart(2, "0"));
const MINUTE_OPTIONS = Array.from({ length: 12 }, (_, index) => `${index * 5}`.padStart(2, "0"));
const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

function clampInitialRange(min, max) {
  const minDate = new Date(min);
  const maxDate = new Date(max);
  const preferredStart = new Date(DEFAULT_START);
  const preferredEnd = new Date(DEFAULT_END);

  if (
    !Number.isNaN(preferredStart.getTime()) &&
    !Number.isNaN(preferredEnd.getTime()) &&
    preferredStart >= minDate &&
    preferredEnd <= maxDate
  ) {
    return { start: DEFAULT_START, end: DEFAULT_END };
  }

  const fallbackStart = min || DEFAULT_START;
  return {
    start: fallbackStart,
    end: addMinutes(fallbackStart, 60),
  };
}

function parseInputParts(value) {
  if (!value || !value.includes("T")) {
    return { date: "", hour: "00", minute: "00" };
  }
  const [date, time] = value.split("T");
  const [hour = "00", minute = "00"] = time.split(":");
  return { date, hour, minute };
}

function toDisplayValue(value) {
  if (!value) return "--/--/-- --:--";
  const [date, time] = value.split("T");
  if (!date || !time) return value;
  return `${date.replaceAll("-", "/")} ${time}`;
}

function monthKey(value) {
  if (!value) return "";
  return value.slice(0, 7);
}

function shiftMonth(value, step) {
  const [year, month] = value.split("-").map(Number);
  const next = new Date(year, month - 1 + step, 1);
  return `${next.getFullYear()}-${`${next.getMonth() + 1}`.padStart(2, "0")}`;
}

function buildCalendar(monthValue) {
  const [year, month] = monthValue.split("-").map(Number);
  const firstDay = new Date(year, month - 1, 1);
  const startOffset = (firstDay.getDay() + 6) % 7;
  const firstCell = new Date(year, month - 1, 1 - startOffset);
  return Array.from({ length: 35 }, (_, index) => {
    const cell = new Date(firstCell);
    cell.setDate(firstCell.getDate() + index);
    const value = `${cell.getFullYear()}-${`${cell.getMonth() + 1}`.padStart(2, "0")}-${`${cell.getDate()}`.padStart(2, "0")}`;
    return {
      value,
      day: cell.getDate(),
      inMonth: cell.getMonth() === month - 1,
    };
  });
}

function withinLimits(value, min, max) {
  if (!value) return false;
  const current = new Date(value);
  if (Number.isNaN(current.getTime())) return false;
  if (min && current < new Date(min)) return false;
  if (max && current > new Date(max)) return false;
  return true;
}

function weatherIcon(weather) {
  const text = `${weather || ""}`;
  if (text.includes("雨")) return "🌧";
  if (text.includes("云") || text.includes("阴")) return "☁";
  if (text.includes("晴")) return "☀";
  if (text.includes("雾")) return "🌫";
  return "⛅";
}

function buildWeatherBadge(rows, siteName, direction) {
  const filtered = rows
    .filter((row) => row.site_name === siteName && (!direction || row.approach === direction))
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

  if (!filtered.length) {
    return { iconKey: "", headline: "天气待同步", breakdown: "暂无有效天气数据" };
  }

  const counts = new Map();
  filtered.forEach((row) => {
    const key = row.weather || "未知";
    counts.set(key, (counts.get(key) || 0) + 1);
  });

  const firstWeather = filtered[0].weather || "未知";
  const lastWeather = filtered[filtered.length - 1].weather || firstWeather;
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  const breakdown = sorted
    .slice(0, 3)
    .map(([name, count]) => `${name} ${Math.round((count / filtered.length) * 100)}%`)
    .join(" / ");

  return {
    iconKey: lastWeather,
    headline: firstWeather === lastWeather ? firstWeather : `${firstWeather}转${lastWeather}`,
    breakdown,
  };
}

function PredictionTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;

  const history = payload.find((item) => item.dataKey === "history" && item.value != null);
  const predicted = payload.find((item) => item.dataKey === "predicted" && item.value != null);
  const median = payload.find((item) => item.dataKey === "median" && item.value != null);
  const blended = payload.find((item) => item.dataKey === "blended" && item.value != null);

  if (!history && !predicted && !median && !blended) return null;

  return (
    <div className="prediction-tooltip">
      <div className="prediction-tooltip__time">{label}</div>
      {predicted ? <div className="prediction-tooltip__row">现有预测：{predicted.value} 辆车</div> : null}
      {median && <div className="prediction-tooltip__row">同期中位数：{median.value} 辆车</div>}
      {blended && <div className="prediction-tooltip__row">融合预测：{blended.value} 辆车</div>}
      {history ? <div className="prediction-tooltip__row">历史：{history.value} 辆车</div> : null}
    </div>
  );
}

function PopupChartTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;

  const point = payload.find((item) => item.value != null);
  if (!point) return null;

  const labelMap = {
    vehicle_count: "车流量",
    avg_speed: "车速",
  };
  const unitMap = {
    vehicle_count: "辆",
    avg_speed: "km/h",
  };

  return (
    <div className="prediction-tooltip">
      <div className="prediction-tooltip__time">{formatShortTime(label)}</div>
      <div className="prediction-tooltip__row">
        {labelMap[point.dataKey] || "数值"}：{point.value} {unitMap[point.dataKey] || ""}
      </div>
    </div>
  );
}

function App() {
  const [amapKey, setAmapKey] = useState("");
  const [intersections, setIntersections] = useState([]);
  const [routes, setRoutes] = useState([]);
  const [loadedFlows, setLoadedFlows] = useState(null);
  const [mapReady, setMapReady] = useState(false);
  const [predictionOptions, setPredictionOptions] = useState([]);
  const [predictionMeta, setPredictionMeta] = useState(null);
  const [timeLimit, setTimeLimit] = useState({ min: "", max: "" });
  const [startInput, setStartInput] = useState("");
  const [endInput, setEndInput] = useState("");
  const [appliedRange, setAppliedRange] = useState({ start: "", end: "" });
  const directionFlows = loadedFlows?.range === appliedRange ? loadedFlows.rows : EMPTY_FLOWS;
  const [timeOpen, setTimeOpen] = useState(false);
  const [activeTimeField, setActiveTimeField] = useState("start");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerMonth, setPickerMonth] = useState("2025-09");
  const [siteDirections, setSiteDirections] = useState({});
  const [selectedSite, setSelectedSite] = useState("");
  const [trafficRows, setTrafficRows] = useState([]);
  const [predictionRows, setPredictionRows] = useState([]);
  const [predictionCompare, setPredictionCompare] = useState(null);
  const [showPredictionBlend, setShowPredictionBlend] = useState(false);
  const [predictionBlend, setPredictionBlend] = useState(null);
  const [popupTarget, setPopupTarget] = useState(null);
  const popupOpen = Boolean(popupTarget);
  const mergePoint = MERGE_MAP_POINTS[popupTarget];
  const [popupIntervalMode, setPopupIntervalMode] = useState("auto");
  const [popupLane, setPopupLane] = useState("total");
  const [popupResult, setPopupResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [compareLoading, setCompareLoading] = useState(false);
  const [error, setError] = useState("");
  const [showInterventionAssessment, setShowInterventionAssessment] = useState(false);
  const [observationSource, setObservationSource] = useState("approach:星峰路—康田路交叉口|W2E");
  const [observationTarget, setObservationTarget] = useState("stream:S01");
  const observationSectionRef = useRef(null);
  const [planSelection, setPlanSelection] = useState(null);
  const planDetailRef = useRef(null);
  const selectedMergePlan = planSelection?.range === appliedRange ? planSelection : null;
  const handleBaselineOnly = useCallback((isBaselineOnly) => {
    if (isBaselineOnly) setShowInterventionAssessment(true);
  }, []);
  const mapDetourKey = selectedMergePlan?.plan.actions.includes("detour") ? selectedMergePlan.plan.route_key : "";
  const mapDetourPaths = DIVERSION_OPTIONS[mapDetourKey]?.paths;
  const [mapDetourOrigin, mapDetourDestination] = mapDetourPaths ? mapDetourKey.split("-") : [];
  const [loadedPredictionContext, setLoadedPredictionContext] = useState({
    end: "",
    site: "",
    direction: "",
  });

  const mapContainerRef = useRef(null);
  const popupRef = useRef(null);
  const mapRef = useRef(null);
  const AMapRef = useRef(null);
  const overlaysRef = useRef([]);
  const timeWrapRef = useRef(null);
  const mainRequestRef = useRef(0);
  const compareRequestRef = useRef(0);
  const [popupBeam, setPopupBeam] = useState(null);

  useEffect(() => {
    async function bootstrap() {
      setLoading(true);
      setError("");
      try {
        const [config, range, routeData, options, meta] = await Promise.all([
          fetchPublicConfig(),
          fetchDataRange(),
          fetchDirectionRoutes(),
          fetchPredictionOptions(),
          fetchPredictionMeta(),
        ]);

        const min = toInputTime(range.min_timestamp);
        const max = toInputTime(range.max_timestamp);
        const initialRange = clampInitialRange(min, max);
        const directionMap = {};
        (options || []).forEach((item) => {
          directionMap[item.site_name] = item.directions?.[0] || "";
        });

        setAmapKey(config.amap_api_key || "");
        setIntersections(config.intersections || []);
        setRoutes(routeData || []);
        setPredictionOptions(options || []);
        setPredictionMeta(meta);
        setTimeLimit({ min, max });
        setStartInput(initialRange.start);
        setEndInput(initialRange.end);
        setAppliedRange(initialRange);
        setPickerMonth(monthKey(initialRange.start));
        setSiteDirections(directionMap);
        setSelectedSite(options?.[0]?.site_name || config.intersections?.[0]?.site_name || "");
      } catch (bootstrapError) {
        setError(`鍒濆鍖栧け璐ワ細${bootstrapError.message}`);
      } finally {
        setLoading(false);
      }
    }

    bootstrap();
  }, []);

  const selectedDirection = useMemo(() => siteDirections[selectedSite] || "", [siteDirections, selectedSite]);

  const selectMapSite = useCallback((siteName, direction) => {
    const available = predictionOptions.find((item) => item.site_name === siteName)?.directions || [];
    setSelectedSite(siteName);
    setSiteDirections((previous) => ({
      ...previous,
      [siteName]: [direction, previous[siteName], available[0]].find((item) => available.includes(item)) || "",
    }));
  }, [predictionOptions]);

  useEffect(() => {
    if (!appliedRange.start || !appliedRange.end) return undefined;
    let canceled = false;
    fetchDirectionFlows({
      start_time: toApiTime(appliedRange.start),
      end_time: toApiTime(appliedRange.end),
      include_merge: true,
    }).then((rows) => {
      if (!canceled) setLoadedFlows({ range: appliedRange, rows });
    }).catch(() => {
      if (!canceled) setLoadedFlows({ range: appliedRange, rows: EMPTY_FLOWS });
    });
    return () => { canceled = true; };
  }, [appliedRange]);

  useEffect(() => {
    if (!appliedRange.start || !appliedRange.end) return undefined;
    let canceled = false;
    setTrafficRows([]);
    fetchTraffic({
      start_time: toApiTime(appliedRange.start),
      end_time: toApiTime(appliedRange.end),
      limit: 5000,
    }).then((rows) => {
      if (!canceled) setTrafficRows(rows || []);
    }).catch((trafficError) => {
      if (!canceled) setError(trafficError.message);
    });
    return () => { canceled = true; };
  }, [appliedRange]);

  useEffect(() => {
    if (!appliedRange.start || !appliedRange.end || !selectedSite || !selectedDirection) return;

    async function loadMainData() {
      const requestId = mainRequestRef.current + 1;
      mainRequestRef.current = requestId;
      setLoading(true);
      setError("");
      try {
        const predictionData = await fetchPrediction({
          time_range: toApiTime(appliedRange.end),
          road_name: selectedSite,
          direction: selectedDirection,
        });
        if (requestId !== mainRequestRef.current) return;
        setPredictionRows(predictionData || []);
        setLoadedPredictionContext({
          end: appliedRange.end,
          site: selectedSite,
          direction: selectedDirection,
        });
      } catch (loadError) {
        if (requestId !== mainRequestRef.current) return;
        setError(`涓绘暟鎹姞杞藉け璐ワ細${loadError.message}`);
      } finally {
        if (requestId === mainRequestRef.current) {
          setLoading(false);
        }
      }
    }

    loadMainData();
  }, [appliedRange, selectedSite, selectedDirection]);

  useEffect(() => {
    if (!appliedRange.end || !selectedSite || !selectedDirection) return;
    if (loadedPredictionContext.end !== appliedRange.end
      || loadedPredictionContext.site !== selectedSite
      || loadedPredictionContext.direction !== selectedDirection) {
      compareRequestRef.current += 1;
      setPredictionCompare(null);
      setCompareLoading(false);
      return;
    }

    async function loadCompareData() {
      const requestId = compareRequestRef.current + 1;
      compareRequestRef.current = requestId;
      setCompareLoading(true);
      setPredictionCompare(null);
      try {
        const compareData = await fetchPredictionCompare({
          time_range: toApiTime(appliedRange.end),
          road_name: selectedSite,
          direction: selectedDirection,
        });
        if (requestId !== compareRequestRef.current) return;
        setPredictionCompare(compareData);
      } catch {
        if (requestId !== compareRequestRef.current) return;
        setPredictionCompare(null);
      } finally {
        if (requestId === compareRequestRef.current) {
          setCompareLoading(false);
        }
      }
    }

    loadCompareData();
  }, [appliedRange.end, selectedSite, selectedDirection, loadedPredictionContext]);

  const blendContext = appliedRange.end && selectedSite && selectedDirection
    ? JSON.stringify([appliedRange.end, selectedSite, selectedDirection]) : "";
  const currentBlend = showPredictionBlend && predictionBlend?.context === blendContext ? predictionBlend : null;

  useEffect(() => {
    if (!showPredictionBlend || !blendContext) return undefined;
    let canceled = false;
    fetchPredictionBlend({ time_range: toApiTime(appliedRange.end), road_name: selectedSite,
      direction: selectedDirection }).then((rows) => {
      if (!canceled) setPredictionBlend({ context: blendContext, rows });
    }).catch((requestError) => {
      if (canceled) return;
      const detail = requestError.response?.data?.detail;
      setPredictionBlend({ context: blendContext, error: typeof detail === "string" ? detail : "融合对照暂时无法加载。" });
    });
    return () => { canceled = true; };
  }, [showPredictionBlend, blendContext, appliedRange.end, selectedSite, selectedDirection]);

  const popupSite = popupTarget === "intersection" ? selectedSite : "";
  const popupDirection = popupSite ? selectedDirection : "";
  const { start: popupStart, end: popupEnd } = appliedRange;
  const popupInterval = !mergePoint && popupIntervalMode === "5" ? "auto" : popupIntervalMode;
  const popupContext = JSON.stringify([popupTarget, popupSite, popupDirection, popupStart, popupEnd, popupInterval]);
  useEffect(() => {
    if (!popupTarget || !popupStart || !popupEnd || (!mergePoint && !popupDirection)) return undefined;
    const interval_minutes = resolveInterval(popupInterval, popupStart, popupEnd);
    let canceled = false;
    const request = mergePoint
      ? fetchMergeObservationAnalysis({ point: popupTarget, start: popupStart, end: popupEnd, interval_minutes })
      : fetchAnalysis({
        start_time: toApiTime(popupStart), end_time: toApiTime(popupEnd),
        interval_minutes, road_name: popupSite, direction: popupDirection,
      });
    request.then((data) => {
      if (!canceled) setPopupResult({ context: popupContext, data });
    }).catch((requestError) => {
      if (!canceled) {
        const detail = requestError.response?.data?.detail;
        setPopupResult({ context: popupContext, error: typeof detail === "string" ? detail : "暂时无法读取实测数据。" });
      }
    });
    return () => { canceled = true; };
  }, [popupTarget, mergePoint, popupSite, popupDirection, popupStart, popupEnd, popupInterval, popupContext]);

  const currentPopupResult = popupResult?.context === popupContext ? popupResult : null;
  const popupData = currentPopupResult?.data;
  const observationGroup = popupTarget === "mainline" ? popupLane : "S03";
  const observedAvgVehicle = popupData?.averages?.[observationGroup];
  const observedAvgSpeed = popupData?.avg_speed;
  const popupAnalysis = useMemo(() => {
    if (!mergePoint) return popupData || [];
    return popupData?.series.map(({ bucket_start, counts, avg_speed }) => ({
      bucket_start, vehicle_count: counts[observationGroup], avg_speed,
    })) || [];
  }, [mergePoint, popupData, observationGroup]);

  const siteStats = useMemo(
    () => buildSiteStats(trafficRows, predictionOptions, siteDirections).slice(0, 4),
    [trafficRows, predictionOptions, siteDirections]
  );
  const selectedSummary = useMemo(
    () => siteStats.find((item) => item.siteName === selectedSite) || siteStats[0],
    [siteStats, selectedSite]
  );
  const predictionStats = useMemo(() => buildPredictionStats(predictionRows), [predictionRows]);
  const predictionChartData = useMemo(() => {
    if (!loadedPredictionContext.end || !loadedPredictionContext.site || !loadedPredictionContext.direction) {
      return [];
    }
    const historyRows = buildHistorySeries(
      trafficRows,
      loadedPredictionContext.site,
      loadedPredictionContext.direction,
      loadedPredictionContext.end
    );
    const chart = mergePredictionSeries(historyRows, predictionRows);
    if (!currentBlend?.rows || loadedPredictionContext.end !== appliedRange.end
      || loadedPredictionContext.site !== selectedSite || loadedPredictionContext.direction !== selectedDirection) return chart;
    const byTime = new Map(currentBlend.rows.map((row) => [new Date(row.timestamp).toISOString(), row]));
    return chart.map((point) => {
      const extra = byTime.get(point.timestamp);
      return extra ? { ...point, median: extra.historical_median, blended: extra.blended_vehicle_count } : point;
    });
  }, [trafficRows, predictionRows, loadedPredictionContext, currentBlend, appliedRange.end, selectedSite, selectedDirection]);
  const reasons = useMemo(
    () => buildRiskReasons(selectedSummary, predictionStats),
    [selectedSummary, predictionStats]
  );
  const directionPieData = useMemo(() => {
    if (!mergePoint) return buildDirectionPie(trafficRows, selectedSite);
    const groups = popupTarget === "mainline" ? MAINLINE_LANES : { S03: "北向南" };
    return Object.entries(groups).flatMap(([key, name]) => {
      const value = popupData?.totals[key];
      return value == null ? [] : [{ name, value }];
    });
  }, [trafficRows, selectedSite, mergePoint, popupTarget, popupData]);
  const popupVehicleDomain = useMemo(
    () => axisDomain(popupAnalysis.map((item) => item.vehicle_count).filter(Number.isFinite)),
    [popupAnalysis]
  );
  const popupSpeedDomain = useMemo(
    () => axisDomain(popupAnalysis.map((item) => item.avg_speed).filter(Number.isFinite)),
    [popupAnalysis]
  );
  const weather = useMemo(
    () => buildWeatherBadge(trafficRows, loadedPredictionContext.site, loadedPredictionContext.direction),
    [trafficRows, loadedPredictionContext]
  );
  useEffect(() => {
    if (!mapContainerRef.current || !intersections.length || !amapKey) return;
    let canceled = false;

    async function initMap() {
      if (mapRef.current) return;
      try {
        const securityJsCode = process.env.REACT_APP_AMAP_SECURITY_JS_CODE;
        if (securityJsCode) {
          window._AMapSecurityConfig = { ...window._AMapSecurityConfig, securityJsCode };
        }
        const AMap = await AMapLoader.load({
          key: amapKey,
          version: "2.0",
          plugins: ["AMap.Scale"],
        });
        if (canceled) return;
        AMapRef.current = AMap;
        const center = intersections.length
          ? [
              intersections.reduce((sum, item) => sum + item.longitude, 0) / intersections.length,
              intersections.reduce((sum, item) => sum + item.latitude, 0) / intersections.length,
            ]
          : MAP_DEFAULT.center;
        const map = new AMap.Map(mapContainerRef.current, {
          center,
          zoom: MAP_DEFAULT.zoom,
          mapStyle: "amap://styles/darkblue",
          viewMode: "2D",
          terrain: false,
          resizeEnable: true,
          showBuildingBlock: false,
        });
        map.addControl(new AMap.Scale());
        mapRef.current = map;
        setMapReady(true);
      } catch (mapError) {
        setError(`鍦板浘鍔犺浇澶辫触锛?{mapError.message}`);
      }
    }

    initMap();
    return () => {
      canceled = true;
    };
  }, [amapKey, intersections]);

  useEffect(() => {
    if (!mapRef.current || !AMapRef.current) return;

    overlaysRef.current.forEach((item) => item.setMap(null));
    overlaysRef.current = [];

    const AMap = AMapRef.current;
    const flowMap = new Map(directionFlows.map((item) => [`${item.site_name}|${item.direction}`, item]));

    const observationPoints = Object.entries(MERGE_MAP_POINTS).map(([observation, { position, label, path }]) => ({
      site_name: label, longitude: position[0], latitude: position[1], observation,
      direction: MERGE_MAP_DIRECTION, path: path.map(([longitude, latitude]) => ({ longitude, latitude })),
    }));
    [...intersections, ...observationPoints].forEach((site) => {
      const siteName = site.site_name;
      const siteDirection = site.direction || siteDirections[siteName]
        || predictionOptions.find((item) => item.site_name === siteName)?.directions?.[0];
      const flow = flowMap.get(`${siteName}|${siteDirection}`);
      const color = FLOW_COLORS[flow?.level || "unknown"];
      const marker = new AMap.Marker({
        position: [site.longitude, site.latitude],
        anchor: "bottom-center",
        content: `
          <div class="map-marker ${selectedSite === siteName ? "active" : ""}">
            <div class="map-marker__label">${site.site_name}</div>
            <div class="map-node">
              <span class="map-node__core" style="background:${color}"></span>
            </div>
          </div>
        `,
      });
      marker.on("click", () => {
        if (!site.observation) selectMapSite(siteName);
        setPopupTarget(site.observation || "intersection");
      });
      marker.setMap(mapRef.current);
      overlaysRef.current.push(marker);
    });

    [...routes, ...observationPoints].forEach((route) => {
      if (route.path.length < 2) return;
      const routeSite = route.site_name;
      const flow = flowMap.get(`${routeSite}|${route.direction}`);
      const highlighted = routeSite === selectedSite && route.direction === selectedDirection;
      const polyline = new AMap.Polyline({
        path: route.path.map(({ longitude, latitude }) => [longitude, latitude]),
        strokeColor: FLOW_COLORS[flow?.level || "unknown"],
        strokeWeight: 4,
        strokeOpacity: flow ? 0.96 : 0.55,
        lineCap: "round",
        lineJoin: "round",
        showDir: flow?.average_count > 0,
        zIndex: highlighted ? 65 : 60,
        extData: { site: routeSite, direction: route.direction, flow },
      });
      polyline.on("click", () => {
        if (!route.observation) selectMapSite(routeSite, route.direction);
        setPopupTarget(route.observation || "intersection");
      });
      polyline.on("mouseover", () => {
        mapContainerRef.current.title = `${route.site_name} · ${route.direction}\n${flowDescription(flow)}`;
      });
      polyline.on("mouseout", () => { mapContainerRef.current.title = ""; });
      polyline.setMap(mapRef.current);
      overlaysRef.current.push(polyline);
    });
  }, [intersections, routes, directionFlows, siteDirections, selectedSite, selectedDirection, mapReady, predictionOptions, selectMapSite]);

  useEffect(() => {
    if (!mapReady || !mapDetourPaths) return;
    const map = mapRef.current;
    const { Marker, Polyline } = AMapRef.current;
    const lines = mapDetourPaths.map((route) => new Polyline({
      path: route.path,
      strokeColor: route.color,
      strokeWeight: route.id === "direct" ? 8 : 5,
      strokeOpacity: 1,
      strokeStyle: route.id === "direct" ? "solid" : "dashed",
      strokeDasharray: [9, 5],
      lineJoin: "round",
      showDir: true,
      zIndex: route.id === "direct" ? 106 : 108,
      bubble: true,
    }));
    const [{ path }] = mapDetourPaths;
    const endpoints = [
      { position: path[0], role: "起点", site: mapDetourOrigin },
      { position: path[path.length - 1], role: "终点", site: mapDetourDestination },
    ].map(({ position, role, site }) => new Marker({
      position,
      anchor: "bottom-center",
      title: `${role} · ${DIVERSION_SITES[site]}`,
      content: `<div class="detour-endpoint">${role} · ${DIVERSION_SITES[site]}</div>`,
      zIndex: 110,
    }));
    const overlays = [...lines, ...endpoints];
    overlays.forEach((overlay) => overlay.setMap(map));
    map.setFitView(lines, false, [48, 40, 104, 40]);
    return () => overlays.forEach((overlay) => overlay.setMap(null));
  }, [mapReady, mapDetourPaths, mapDetourOrigin, mapDetourDestination]);

  useEffect(() => {
    if (selectedMergePlan && selectedMergePlan.view !== "detour") planDetailRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedMergePlan]);

  useEffect(() => {
    if (!popupOpen || !mapRef.current || !popupRef.current || !mapContainerRef.current) {
      setPopupBeam(null);
      return;
    }

    function updatePopupBeam() {
      const site = intersections.find((item) => item.site_name === popupSite);
      const position = mergePoint?.position || (site && [site.longitude, site.latitude]);
      if (!position || !mapRef.current || !popupRef.current || !mapContainerRef.current) return;

      const pixel = mapRef.current.lngLatToContainer(position);
      const mapRect = mapContainerRef.current.getBoundingClientRect();
      const popupEl = popupRef.current;
      const popupRect = popupEl.getBoundingClientRect();
      const startX = mapRect.left + pixel.x;
      const startY = mapRect.top + pixel.y - 13;
      const elbowX = popupRect.left - 54;
      const elbowY = popupRect.top + popupRect.height - 86;
      const targetX = popupRect.left + 4;
      const targetY = elbowY;

      setPopupBeam({
        startX,
        startY,
        elbowX,
        elbowY,
        targetX,
        targetY,
      });
    }

    const timer = window.setTimeout(updatePopupBeam, 30);
    const handleResize = () => updatePopupBeam();
    window.addEventListener("resize", handleResize);

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", handleResize);
    };
  }, [popupOpen, popupSite, mergePoint, intersections, popupAnalysis]);

  useEffect(() => {
    if (!mapRef.current || !mapRef.current.setStatus) return;
    mapRef.current.setStatus({
      dragEnable: !popupOpen,
      zoomEnable: !popupOpen,
      doubleClickZoom: !popupOpen,
      keyboardEnable: !popupOpen,
      scrollWheel: !popupOpen,
    });
  }, [popupOpen]);

  useEffect(() => {
    if (!timeOpen) return undefined;

    function handlePointerDown(event) {
      if (timeWrapRef.current && !timeWrapRef.current.contains(event.target)) {
        setStartInput(appliedRange.start);
        setEndInput(appliedRange.end);
        setPickerOpen(false);
        setTimeOpen(false);
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [timeOpen, appliedRange]);

  const startParts = useMemo(() => parseInputParts(startInput), [startInput]);
  const endParts = useMemo(() => parseInputParts(endInput), [endInput]);
  const activeParts = activeTimeField === "start" ? startParts : endParts;
  const calendarDays = useMemo(() => buildCalendar(pickerMonth || monthKey(startInput || DEFAULT_START)), [pickerMonth, startInput]);
  const minEnd = useMemo(() => (startInput ? addMinutes(startInput, 60) : timeLimit.min), [startInput, timeLimit.min]);

  function updateStart(nextStart) {
    if (!withinLimits(nextStart, timeLimit.min, timeLimit.max)) return;
    const nextEnd = addMinutes(nextStart, 60);
    setStartInput(nextStart);
    setEndInput(withinLimits(nextEnd, timeLimit.min, timeLimit.max) ? nextEnd : endInput);
    setPickerMonth(monthKey(nextStart));
  }

  function updateEnd(nextEnd) {
    if (!withinLimits(nextEnd, minEnd, timeLimit.max)) return;
    setEndInput(nextEnd);
    setPickerMonth(monthKey(nextEnd));
  }

  function updateActiveDate(nextDate) {
    if (!nextDate) return;
    if (activeTimeField === "start") {
      updateStart(`${nextDate}T${startParts.hour}:${startParts.minute}`);
      return;
    }
    updateEnd(`${nextDate}T${endParts.hour}:${endParts.minute}`);
  }

  function updateActiveHour(nextHour) {
    if (activeTimeField === "start") {
      updateStart(`${startParts.date}T${nextHour}:${startParts.minute}`);
      return;
    }
    updateEnd(`${endParts.date}T${nextHour}:${endParts.minute}`);
  }

  function updateActiveMinute(nextMinute) {
    if (activeTimeField === "start") {
      updateStart(`${startParts.date}T${startParts.hour}:${nextMinute}`);
      return;
    }
    updateEnd(`${endParts.date}T${endParts.hour}:${nextMinute}`);
  }

  function confirmRange() {
    if (!startInput || !endInput) return;
    if (new Date(endInput) - new Date(startInput) < 3600000) return;
    setAppliedRange({ start: startInput, end: endInput });
    setPickerOpen(false);
    setTimeOpen(false);
  }

  function resetMapView() {
    if (!mapRef.current) return;
    mapRef.current.setZoomAndCenter(MAP_DEFAULT.zoom, MAP_DEFAULT.center);
  }

  return (
    <div className="admin-shell">
      <header className="top-header">
        <div className="brand">
          <div className="brand__icon" />
          <h1>智能交通干预系统</h1>
        </div>
        <div className="header-line" />
      </header>

      <section className="top-control-row">
        <div className="road-cards">
          {siteStats.map((item) => (
            <div
              key={item.siteName}
              className={`road-card ${selectedSite === item.siteName ? "active" : ""}`}
              onClick={() => setSelectedSite(item.siteName)}
              role="button"
              tabIndex={0}
            >
              <div className="road-card__top">
                <span>{item.siteName}</span>
                <select
                  value={item.direction}
                  onChange={(event) =>
                    setSiteDirections((prev) => ({ ...prev, [item.siteName]: event.target.value }))
                  }
                  onClick={(event) => event.stopPropagation()}
                >
                  {item.directions.map((direction) => (
                    <option key={direction} value={direction}>
                      {direction}
                    </option>
                  ))}
                </select>
              </div>
              <div className="road-card__value">{item.avgVehicle || 0}</div>
              <div className="road-card__meta">
                <span>平均车辆</span>
                <i style={{ backgroundColor: RISK_COLORS[item.risk] }} />
              </div>
            </div>
          ))}
        </div>

        <div className="time-wrap" ref={timeWrapRef}>
          <button
            type="button"
            className="time-trigger"
            onClick={() => {
              if (!timeOpen) {
                setStartInput(appliedRange.start);
                setEndInput(appliedRange.end);
                setActiveTimeField("start");
                setPickerMonth(monthKey(appliedRange.start));
                setPickerOpen(false);
              }
              setTimeOpen((value) => !value);
            }}
          >
            <strong>{formatRange(appliedRange.start, appliedRange.end)}</strong>
            <div className="time-trigger__icon">
              <span />
              <span />
              <span />
            </div>
          </button>

          {timeOpen ? (
            <div className={`time-panel ${pickerOpen ? "expanded" : ""}`}>
              <label>
                <span>起始时间</span>
                <div className={`time-display ${activeTimeField === "start" ? "active" : ""}`}>
                  <strong>{toDisplayValue(startInput)}</strong>
                  <button
                    type="button"
                    className="time-display__icon"
                    aria-label="选择起始时间"
                    onClick={() => {
                      setActiveTimeField("start");
                      setPickerMonth(monthKey(startInput));
                      setPickerOpen((value) => (activeTimeField === "start" ? !value : true));
                    }}
                  />
                </div>
              </label>
              <label>
                <span>结束时间</span>
                <div className={`time-display ${activeTimeField === "end" ? "active" : ""}`}>
                  <strong>{toDisplayValue(endInput)}</strong>
                  <button
                    type="button"
                    className="time-display__icon"
                    aria-label="选择结束时间"
                    onClick={() => {
                      setActiveTimeField("end");
                      setPickerMonth(monthKey(endInput));
                      setPickerOpen((value) => (activeTimeField === "end" ? !value : true));
                    }}
                  />
                </div>
              </label>
              {pickerOpen ? (
                <div className={`picker-shell picker-shell--${activeTimeField}`}>
                  <div className="picker-shell__inner">
                    <div className="picker-calendar">
                      <div className="picker-calendar__head">
                        <button
                          type="button"
                          className="picker-nav"
                          onClick={() => setPickerMonth((value) => shiftMonth(value, -1))}
                        >
                          ‹
                        </button>
                        <strong>{pickerMonth.replace("-", "年")}月</strong>
                        <button
                          type="button"
                          className="picker-nav"
                          onClick={() => setPickerMonth((value) => shiftMonth(value, 1))}
                        >
                          ›
                        </button>
                      </div>
                      <div className="picker-weekdays">
                        {WEEKDAYS.map((day) => (
                          <span key={day}>{day}</span>
                        ))}
                      </div>
                      <div className="picker-days">
                        {calendarDays.map((day) => {
                          const parts = activeTimeField === "start" ? startParts : endParts;
                          const candidate = `${day.value}T${parts.hour}:${parts.minute}`;
                          const disabled =
                            !day.inMonth ||
                            !withinLimits(
                              candidate,
                              activeTimeField === "start" ? timeLimit.min : minEnd,
                              timeLimit.max
                            );
                          const selected = day.value === parts.date;
                          return (
                            <button
                              key={day.value}
                              type="button"
                              className={`picker-day ${selected ? "active" : ""}`}
                              disabled={disabled}
                              onClick={() => updateActiveDate(day.value)}
                            >
                              {day.day}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="picker-columns">
                      <div className="picker-column">
                        <div className="picker-column__title">时</div>
                        <div className="picker-column__list">
                          {HOUR_OPTIONS.map((hour) => {
                            const candidate = `${activeParts.date}T${hour}:${activeParts.minute}`;
                            const disabled = !withinLimits(
                              candidate,
                              activeTimeField === "start" ? timeLimit.min : minEnd,
                              timeLimit.max
                            );
                            return (
                              <button
                                key={hour}
                                type="button"
                                className={`picker-chip ${activeParts.hour === hour ? "active" : ""}`}
                                disabled={disabled}
                                onClick={() => updateActiveHour(hour)}
                              >
                                {hour}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <div className="picker-column">
                        <div className="picker-column__title">分</div>
                        <div className="picker-column__list">
                          {MINUTE_OPTIONS.map((minute) => {
                            const candidate = `${activeParts.date}T${activeParts.hour}:${minute}`;
                            const disabled = !withinLimits(
                              candidate,
                              activeTimeField === "start" ? timeLimit.min : minEnd,
                              timeLimit.max
                            );
                            return (
                              <button
                                key={minute}
                                type="button"
                                className={`picker-chip ${activeParts.minute === minute ? "active" : ""}`}
                                disabled={disabled}
                                onClick={() => updateActiveMinute(minute)}
                              >
                                {minute}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                  <div className="picker-shell__foot">
                    <button
                      type="button"
                      className="picker-confirm"
                      onClick={() => setPickerOpen(false)}
                    >
                      确定
                    </button>
                  </div>
                </div>
              ) : null}
              <button type="button" className="time-apply" onClick={confirmRange}>
                确定
              </button>
            </div>
          ) : null}
        </div>
      </section>

      <section className="main-grid">
        <aside className="side-panel side-panel--intervention">
          <div className="panel-frame">
            <InterventionPanel
              key={`${appliedRange.start}|${appliedRange.end}`}
              range={appliedRange}
              onBaselineOnly={handleBaselineOnly}
              selectedPlan={selectedMergePlan}
              onSelectPlan={(selection) => setPlanSelection(selection && { ...selection, range: appliedRange })}
            />

            <section ref={observationSectionRef} className="merge-scenario" aria-labelledby="intervention-assessment-title">
              <div className="panel-head">
                <h2 id="intervention-assessment-title">路网历史车流关联</h2>
              </div>
              <button
                type="button"
                className="intervention-assessment__button"
                aria-expanded={showInterventionAssessment}
                disabled={!appliedRange.start || !appliedRange.end}
                onClick={() => setShowInterventionAssessment((value) => !value)}
              >
                {showInterventionAssessment ? "收起关联图" : "查看路口关联"}
              </button>
              {showInterventionAssessment && (
                <InterventionAssessment
                  start={appliedRange.start}
                  end={appliedRange.end}
                  source={observationSource}
                  onSelectSource={setObservationSource}
                  target={observationTarget}
                  onSelectTarget={setObservationTarget}
                />
              )}
            </section>
          </div>
        </aside>

        <section className="center-column">
          <div className="map-frame">
            <button type="button" className="map-reset-button" onClick={resetMapView} aria-label="回到默认视角">
              <span className="map-reset-button__icon">◎</span>
            </button>
            <div ref={mapContainerRef} className="map-canvas" />
            {mapDetourPaths ? (
              <div className="traffic-legend traffic-legend--detour" aria-label="当前地图路线">
                <strong>{detourTripLabel(mapDetourKey)}</strong>
                {mapDetourPaths.map(({ id, color, meters }) => (
                  <span key={id}><i className={id === "detour" ? "traffic-legend__dashed" : undefined}
                    style={{ color }} />{id === "detour" ? "绕行路线" : "原路线"} · {meters} 米</span>
                ))}
              </div>
            ) : (
              <div className="traffic-legend" title="按本方向历史5分钟车流的50%和80%分位分级，统计所选时段平均车流。">
                <strong>时段车流</strong>
                <span><i style={{ background: FLOW_COLORS.low }} />较低</span>
                <span><i style={{ background: FLOW_COLORS.medium }} />中等</span>
                <span><i style={{ background: FLOW_COLORS.high }} />较高</span>
                <span><i style={{ background: FLOW_COLORS.unknown }} />无数据</span>
                <small>各方向历史车流分级</small>
              </div>
            )}
          </div>
          {selectedMergePlan && selectedMergePlan.view !== "detour" && (
            <div ref={planDetailRef}>
              <InterventionPlanDetail
                key={JSON.stringify([selectedMergePlan.source, selectedMergePlan.plan.actions, selectedMergePlan.plan.qualified])}
                selection={selectedMergePlan}
                onClose={() => setPlanSelection(null)}
                onOpenHistory={(source) => {
                  const direction = { 东向西: "E2W", 西向东: "W2E", 北向南: "N2S", 南向北: "S2N" }[source.direction];
                  setObservationSource(`approach:${source.site_name}|${direction}`);
                  setObservationTarget(selectedMergePlan.plan.scope === "merge" ? "stream:S03" : "");
                  setShowInterventionAssessment(true);
                  observationSectionRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
                }}
              />
            </div>
          )}
        </section>

        <aside className="side-panel">
          <div className="panel-frame">
            <div className="panel-head">
              <h2>预测预警</h2>
              <div className="prediction-controls">
                <select
                  value={selectedDirection}
                  onChange={(event) =>
                    setSiteDirections((prev) => ({ ...prev, [selectedSite]: event.target.value }))
                  }
                >
                  {(predictionOptions.find((item) => item.site_name === selectedSite)?.directions || []).map((direction) => (
                    <option key={direction} value={direction}>
                      {direction}
                    </option>
                  ))}
                </select>
                <select
                  value={selectedSite}
                  onChange={(event) => {
                    const nextSite = event.target.value;
                    setSelectedSite(nextSite);
                    const nextDirections = predictionOptions.find((item) => item.site_name === nextSite)?.directions || [];
                    if (nextDirections.length) {
                      setSiteDirections((prev) => ({ ...prev, [nextSite]: prev[nextSite] || nextDirections[0] }));
                    }
                  }}
                >
                  {predictionOptions.map((item) => (
                    <option key={item.site_name} value={item.site_name}>
                      {item.site_name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="prediction-plot prediction-plot--fresh">
              <div className="prediction-weather-badge">
                <span className="prediction-weather-icon">{weatherIcon(weather.iconKey || weather.headline)}</span>
                <div className="prediction-weather-copy">
                  <strong>{weather.headline}</strong>
                  <span>{weather.breakdown}</span>
                </div>
              </div>
              <ResponsiveContainer width="100%" height={220}>
                <AreaChart
                  key={`${loadedPredictionContext.site}-${loadedPredictionContext.direction}-${loadedPredictionContext.end}-${predictionChartData.length}`}
                  data={predictionChartData}
                  margin={{ top: 8, right: 10, left: -18, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="predictionFill" x1="0" x2="0" y1="0" y2="1">
                      <stop offset="0%" stopColor="#5ecdfc" stopOpacity={0.35} />
                      <stop offset="100%" stopColor="#5ecdfc" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="rgba(148,163,184,0.14)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fill: "#8da6bb", fontSize: 10 }} />
                  <YAxis tick={{ fill: "#8da6bb", fontSize: 10 }} />
                  <Tooltip content={<PredictionTooltip />} cursor={{ stroke: "rgba(114, 231, 255, 0.28)", strokeWidth: 1 }} />
                  <Line type="monotone" dataKey="history" stroke="#4f8cf7" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Area type="monotone" dataKey="predicted" stroke="none" fill="url(#predictionFill)" isAnimationActive={false} />
                  <Line
                    type="monotone"
                    dataKey="predicted"
                    stroke="#8f9dff"
                    strokeWidth={2.3}
                    dot={false}
                    isAnimationActive
                    animationDuration={700}
                    animationEasing="ease-out"
                  />
                  {currentBlend?.rows && <Line type="monotone" dataKey="median" stroke="#ffc969" strokeWidth={1.7}
                    strokeDasharray="5 4" dot={false} isAnimationActive={false} />}
                  {currentBlend?.rows && <Line type="monotone" dataKey="blended" stroke="#57efb2" strokeWidth={2.2}
                    dot={false} isAnimationActive={false} />}
                </AreaChart>
              </ResponsiveContainer>
            </div>
            <div className="prediction-legend">
              <span><i className="legend-line history" /> 当前已有数据</span>
              <span><i className="legend-line forecast" /> {showPredictionBlend ? "现有预测" : "未来 1 小时预测"}</span>
              {currentBlend?.rows && <><span><i className="legend-line median" /> 同期中位数</span>
                <span><i className="legend-line blended" /> 融合预测</span></>}
            </div>
            {blendContext && <div className="prediction-blend-control">
              <label><input type="checkbox" checked={showPredictionBlend} onChange={(event) => {
                setPredictionBlend(null);
                setShowPredictionBlend(event.target.checked);
              }} /> 对照融合预测（各占一半）</label>
              {showPredictionBlend && (currentBlend?.error ? <p role="alert">{currentBlend.error}</p>
                : !currentBlend ? <p role="status">正在生成对照…</p> : null)}
            </div>}

            <div className="prediction-grid">
              <div className="prediction-grid__card prediction-grid__card--metric">
                <span>峰值</span>
                <strong>{predictionStats.peak}</strong>
              </div>
              <div className="prediction-grid__card prediction-grid__card--metric">
                <span>低值</span>
                <strong>{predictionStats.low}</strong>
              </div>
              <div className="prediction-grid__card prediction-grid__card--metric">
                <span>平均值</span>
                <strong>{predictionStats.avg}</strong>
              </div>
            </div>
            <div className="prediction-backtest-label">{showPredictionBlend ? "现有预测的回看误差" : "该时间点回看误差"}</div>
            <div className="prediction-grid prediction-grid--secondary">
              <div className="prediction-grid__card prediction-grid__card--wide">
                <span>误差百分比</span>
                <strong>{compareLoading ? "计算中..." : predictionCompare?.mape ? `${predictionCompare.mape}%` : "--"}</strong>
              </div>
              <div className="prediction-grid__card prediction-grid__card--wide">
                <span>误差 MAE</span>
                <strong>{compareLoading ? "计算中..." : predictionCompare?.mae ?? "--"}</strong>
              </div>
            </div>

            <div className="reason-list">
              {reasons.map((item) => (
                <div key={item} className="reason-tag">
                  {item}
                </div>
              ))}
            </div>

            <div className="model-note">
              <span className="model-note__label">提示</span>
              <span className="model-note__text">
                当前预测基于历史交通流、速度、天气与时序特征生成未来一小时车流结果，按 10 分钟粒度展示。
                模型：{predictionMeta?.model_type || "unavailable"}，测试集 MAE {predictionMeta?.test_mae ?? "--"}，RMSE {predictionMeta?.test_rmse ?? "--"}。
              </span>
            </div>
          </div>
        </aside>
      </section>
      {popupOpen && popupBeam ? (
        <svg className="popup-beam-overlay" aria-hidden="true">
          <defs>
            <linearGradient id="popupBeamStroke" x1="0%" x2="100%" y1="0%" y2="0%">
              <stop offset="0%" stopColor="rgba(115,231,255,0.95)" />
              <stop offset="100%" stopColor="rgba(115,231,255,0.18)" />
            </linearGradient>
          </defs>
          <circle className="popup-beam-overlay__node" cx={popupBeam.startX} cy={popupBeam.startY} r="5" />
          <circle className="popup-beam-overlay__target" cx={popupBeam.targetX} cy={popupBeam.targetY} r="4" />
          <path
            className="popup-beam-overlay__path"
            d={`M ${popupBeam.startX} ${popupBeam.startY} L ${popupBeam.elbowX} ${popupBeam.elbowY} L ${popupBeam.targetX} ${popupBeam.targetY}`}
            pathLength="1"
          />
          <path
            className="popup-beam-overlay__signal"
            d={`M ${popupBeam.startX} ${popupBeam.startY} L ${popupBeam.elbowX} ${popupBeam.elbowY} L ${popupBeam.targetX} ${popupBeam.targetY}`}
            pathLength="1"
          />
        </svg>
      ) : null}

      {popupOpen ? (
        <div className="detail-popup" ref={popupRef}>
          <div className="detail-popup__head">
            <div className="detail-popup__title">
              <strong>{mergePoint?.label || selectedSite}</strong>
            </div>
            <button type="button" className="detail-popup__close" aria-label="关闭详情" onClick={() => setPopupTarget(null)}>
              ×
            </button>
          </div>

          <div className={`detail-popup__toolbar${popupTarget === "mainline" ? " detail-popup__toolbar--lanes" : ""}`}>
            <label className="popup-control">
              <span>方向</span>
              {mergePoint ? (
                <select value="北向南" disabled><option>北向南</option></select>
              ) : <select
                value={selectedDirection}
                onChange={(event) =>
                  setSiteDirections((prev) => ({ ...prev, [selectedSite]: event.target.value }))
                }
              >
                {(predictionOptions.find((item) => item.site_name === selectedSite)?.directions || []).map((direction) => (
                  <option key={direction} value={direction}>
                    {direction}
                  </option>
                ))}
              </select>}
            </label>
            <label className="popup-control">
              <span>时间颗粒度</span>
              <select value={popupInterval} onChange={(event) => setPopupIntervalMode(event.target.value)}>
                {mergePoint && <option value={5}>5 分钟</option>}
                {INTERVAL_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            {popupTarget === "mainline" && (
              <label className="popup-control">
                <span>车道</span>
                <select value={popupLane} onChange={(event) => setPopupLane(event.target.value)}>
                  <option value="total">全部车道</option>
                  {Object.entries(MAINLINE_LANES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
              </label>
            )}
          </div>

          {mergePoint && !currentPopupResult && <p className="mini-chart__meta" role="status">正在读取实测数据…</p>}
          {mergePoint && currentPopupResult?.error && <p role="alert">{currentPopupResult.error}</p>}
          {mergePoint && popupData && observedAvgVehicle == null &&
            <p className="mini-chart__meta" role="status">该时段暂无车流观测。</p>}
          <div className="detail-charts">
            <div className="mini-chart">
              <div className="mini-chart__head">
                <span>车流量</span>
              </div>
              <ResponsiveContainer width="100%" height={136}>
                <BarChart data={popupAnalysis} margin={{ top: 4, right: 24, left: -28, bottom: 0 }}>
                  <CartesianGrid stroke="rgba(148,163,184,0.14)" vertical={false} />
                  <XAxis dataKey="bucket_start" tickFormatter={formatShortTime} tick={{ fill: "#8da6bb", fontSize: 10 }} />
                  <YAxis tick={{ fill: "#8da6bb", fontSize: 10 }} domain={popupVehicleDomain} />
                  <Tooltip content={<PopupChartTooltip />} cursor={{ fill: "rgba(114, 231, 255, 0.08)" }} />
                  <Bar dataKey="vehicle_count" fill="#5ecdfc" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
              <div className="mini-chart__meta">
                <span className="mini-chart__dot" />
                <span>{mergePoint
                  ? `平均车流量 ${observedAvgVehicle ?? "—"} 辆/5分钟`
                  : `平均车流量 ${selectedSummary?.avgVehicle || 0} 辆`}</span>
              </div>
            </div>

            <div className="mini-chart">
              <div className="mini-chart__head">
                <span title={mergePoint ? "下穿主线与匝道原表共用这一车速序列" : undefined}>
                  {mergePoint ? "参考车速" : "车速"}
                </span>
              </div>
              <ResponsiveContainer width="100%" height={136}>
                <LineChart data={popupAnalysis} margin={{ top: 4, right: 24, left: -28, bottom: 0 }}>
                  <CartesianGrid stroke="rgba(148,163,184,0.14)" vertical={false} />
                  <XAxis dataKey="bucket_start" tickFormatter={formatShortTime} tick={{ fill: "#8da6bb", fontSize: 10 }} />
                  <YAxis tick={{ fill: "#8da6bb", fontSize: 10 }} domain={popupSpeedDomain} />
                  <Tooltip content={<PopupChartTooltip />} cursor={{ stroke: "rgba(114, 231, 255, 0.24)", strokeWidth: 1 }} />
                  <Line type="monotone" dataKey="avg_speed" stroke="#7bf4cf" strokeWidth={2.2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
              <div className="mini-chart__meta">
                <span className="mini-chart__dot" />
                <span>{mergePoint
                  ? `平均参考车速 ${observedAvgSpeed ?? "—"} km/h`
                  : `平均车速 ${selectedSummary?.avgSpeed || 0} km/h`}</span>
              </div>
            </div>
          </div>

          <div className="wheel-block">
            <span>{popupTarget === "mainline" ? "车道车流分布" : "方向车流分布"}</span>
            <div className="wheel-layout">
              <ResponsiveContainer width="62%" height={124}>
                <PieChart>
                  <Pie data={directionPieData} dataKey="value" nameKey="name" innerRadius={24} outerRadius={46} cx="66%" cy="50%">
                    {directionPieData.map((item, index) => (
                      <Cell key={item.name} fill={PIE_COLORS[index % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip />
                </PieChart>
              </ResponsiveContainer>
              <div className="wheel-legend">
                {directionPieData.map((item, index) => (
                  <div key={item.name}>
                    <i style={{ backgroundColor: PIE_COLORS[index % PIE_COLORS.length] }} />
                    <span>{item.name}</span>
                    <strong>{item.value}</strong>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {error ? <div className="status-toast status-toast--error">{error}</div> : null}
      {!error && loading ? <div className="status-toast">数据同步中...</div> : null}
    </div>
  );
}

export default App;
