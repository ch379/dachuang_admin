# 管理端前端

“合流区交通决策系统”的管理端 React 应用，负责历史交通态势、方向级地图、预测回看、路网关联、综合干预方案和车主提醒发布。

## 开发运行

从项目根目录启动完整系统：

```powershell
.\start_all.ps1 -IncludeUser
```

单独启动前端：

```powershell
cd admin-frontend
npm install
npm start
```

开发服务器默认使用 `http://localhost:3001`，后端默认在 `http://127.0.0.1:8000`。地图与后端配置从后端公开配置接口读取。业务数据主要通过根目录 FastAPI 服务提供。

## 主要实现

- `src/App.js`：页面状态、时间筛选、地图与左右侧业务面板。
- `src/InterventionAssessment.js`：历史路口关联展示。
- `src/InterventionPlanDetail.js`、`src/MergeInterventionComparison.js`：方案详情和观测点影响比较。
- `src/DetourRecommendations.js`、`src/KangtianDetour.js`：改道候选和路线情景。
- `src/api/`：后端 API 客户端。

交通图表是对历史数据的分析与情景展示。干预面板中的估计不等于现场控制指令或已验证的真实干预成效。
