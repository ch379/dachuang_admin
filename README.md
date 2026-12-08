# 合流区交通决策系统

面向大学生创新创业竞赛的交通治理原型，围绕一处城市合流区，将历史车流观测、短时预测、路网关联分析、干预方案试算和车主提醒连接到管理端与用户端两个应用中。

系统当前主要使用 **2025-09-01 至 2025-10-21** 的五分钟粒度历史数据进行回放与情景计算。页面上的“当前”表示所选历史时段，不代表实时路侧设备接入。改道、信号灯和传播影响结果属于基于历史关系和显式参数的情景试算，不能解释为真实干预效果或因果结论。

## 两个应用

| 应用 | 页面名称 | 面向对象 | 本地地址 |
| --- | --- | --- | --- |
| 管理端 | 合流区交通决策系统 | 交通管理与方案评估 | http://localhost:3001 |
| 用户端 | 合流区出行助手 | 出行者查看预测、提示与消息 | http://localhost:3002 |

## 核心功能

- **交通态势回放**：按时间段查看康田路、星峰路、恒福路、星光大道北延伸段等观测点的方向车流，点击地图点位查看对应时段数据。下穿主线及北向南匝道以独立观测点呈现。
- **短时车流预测**：基于历史车流、速度、时刻、星期和天气等特征预测未来趋势，并提供历史回看误差。
- **路网历史关联**：比较参照路口/方向与其他观测方向的历史变化和时滞，为传播试算提供估计依据。相关性描述共变关系，不证明因果。
- **合流区综合方案**：对当前选定历史时段生成方案排序，覆盖改道、车主错峰提醒、信号灯调整和组合方案，并呈现观测点压力变化试算。
- **改道情景**：按道路方向组合展示候选路线、地图路径和历史车流影响估计。
- **车主消息联动**：管理端发布提醒后，用户端轮询消息并弹出提示；用户可关闭语音播报，弹窗仍可显示。

## 技术栈

- 后端：Python、FastAPI、Uvicorn、SQLAlchemy、SQLite、Pandas
- 管理端与用户端：React、React Router、Axios、Recharts、高德地图 JS API
- 预测与分析：scikit-learn 梯度提升模型、TensorFlow/Keras LSTM 训练与对照、NumPy、Joblib
- 服务端情景计算含历史关联、改道候选、方案评分、缓存和消息轮询接口

## 项目结构

```text
app/                  FastAPI 接口、数据访问、关联分析与干预试算
ml/                   特征工程、模型训练与推理
scripts/              数据导入、训练、预计算和评估脚本
admin-frontend/       管理端 React 应用
traffic-monitoring/   用户端 Git 子模块
artifacts/            已生成的模型及评估元数据
data2.0/              新版数据处理与交付材料
```

## 本地启动

需要 Python、Node.js/npm 和 PowerShell。准备好项目 `.env`、依赖和本地交通数据库后，在项目根目录执行：

首次安装依赖可按以下步骤执行：

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
git submodule update --init --recursive
cd admin-frontend
npm install
cd ..\traffic-monitoring
npm install
cd ..
```

准备好本地数据库后启动管理端和用户端：

```powershell
.\start_all.ps1 -IncludeUser
```

根目录启动脚本的 `-ImportData` 参数会把 `traffic_turning_5min.xlsx` 导入旧版兼容表。当前新版业务数据需准备 `data2.0/核验后版本20260811/` 中的数据文件，再导入版本化表：

```powershell
python -m scripts.import_versioned_dataset
```

新版数据包不包含在公开仓库中。只有本地具备对应数据文件和模型产物时，才可以完整演示新版功能。

停止服务：

```powershell
.\stop_all.ps1
```

后端健康检查地址为 `http://127.0.0.1:8000/health`。Swagger API 文档地址为 `http://127.0.0.1:8000/docs`。

请勿把 `.env`、地图密钥、数据库、原始数据或模型文件中的凭证提交到公共仓库。若本机数据库已导入目标版本数据，重复执行 `-ImportData` 会重新导入工作簿。

## 预测模型说明

当前新版业务模型由 `artifacts/models/新版_20260811_排除S20/metadata.json` 指定，类型为版本化梯度提升模型。模型以 24 个历史步（2 小时）为窗口，递推生成未来 12 个 5 分钟步（1 小时）。该模型元数据记录的测试集指标为 MAE 4.0551 辆/5 分钟、RMSE 6.4753、MAPE 23.5172。根目录 `artifacts/best_model.json` 对应旧版兼容服务，记录的测试 MAE 为 4.1737。引用指标时须注明模型版本，且不能据此推断每个日期和方向均达到同等精度。LSTM 产物用于训练/对照，不是新版线上默认模型。

## 重要接口

| 接口 | 用途 |
| --- | --- |
| `GET /health` | 后端健康检查 |
| `GET /api/traffic` | 历史交通数据 |
| `GET /api/prediction` | 短时预测结果 |
| `GET /api/prediction/meta` | 预测模型与指标元数据 |
| `GET /api/prediction/compare` | 历史回看对比 |
| `GET /api/intervention-assessment/associations` | 路网历史关联结果 |
| `GET /api/merge-interventions` | 合流区综合方案试算 |
| `GET /api/traffic-propagation` | 路口影响传播情景试算 |
| `POST /api/user-alerts`、`GET /api/user-alerts` | 发布与轮询车主提醒 |

## 比赛材料

版本化的项目概述、功能流程、架构与算法、数据口径及演示答辩材料保存在本地 `比赛资料_v1.0/` 目录，不随本仓库提交。文档区分了已实现功能、情景假设和待验证事项，便于据实撰写申报书、说明书和演示文稿。
