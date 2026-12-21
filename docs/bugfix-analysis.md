# 四个交互 bug 的根因分析

> 本文只记录本次实际定位、修复并验证过的内容。未实现的方案一律列在“后续项”，不写成已修复。

## 1. 播放头跟随 + 低缩放波形抖动

### 现象

开启播放头跟随并缩小时间线后，波形/网格随播放推进持续轻微跳动；放大到 100% 时不明显。

### 代码位置

`static/js/timeline.js` 的 `Timeline.setOrigin()`。

### 根因

`setOrigin()` 原本把传入的连续时间量化到设备像素网格：

```js
const scale = Math.max(1, this.pxPerSec * (this.dpr || 1));
const snapped = Math.round(raw * scale) / scale;
```

量化步长是 `1 / (pxPerSec * dpr)` 秒。低缩放时 `pxPerSec` 很小，步长变大；跟随模式每帧调用 `setOrigin()`，连续位移被吸附到粗粒度台阶，画面因此来回抖动。

### 修复

`viewOrigin` 保留浮点值，不再在存储层量化。像素对齐留在绘制阶段：网格线、时间尺刻度、播放头竖线各自 `Math.round(...)+0.5`，波形按整数像素列采样。

### 验证

`tests/bugfix_regression_test.mjs` 中以 `pxPerSec=2`、`dpr=2` 连续推进 40 帧，断言原点无重复台阶、每帧步长恒为 0.003 秒、时间到像素映射保持浮点。

### 影响范围

只改时间线视图状态，不涉及音频导出、工程数据或配置格式。

## 2. 点击歌词轨道导致播放头移动

### 现象

在歌词轨空白处单击（没有拖动），播放头跳到点击位置对应的时间。

### 代码位置

`static/js/app.js` 的 `pointerdown` / `finishDrag` 处理，配合 `static/js/timeline.js` 的 `lyricLaneAt()`。

### 根因

`pointerdown` 在歌词轨上创建 `marqueeDrag.lyric = true` 的框选状态；`finishDrag()` 判定点击位移小于 4px 时，无条件执行 `seek(currentMarquee.time)`。时间尺和标记的 seek 则直接走 `pointerdown`。两条路径都没有判断点击是否落在歌词轨。

注意：这里不是 `<audio>` 或 DOM 事件冒泡问题，而是画布统一 hit-test 后的 marquee 收尾逻辑。

### 修复

在 `Timeline` 上增加 `canSeekAtY(y)`，内部调用 `lyricLaneAt(y)`；在 `app.js` 增加统一的 `seekFromTimeline(time, y)` 入口，命中歌词轨直接返回。时间尺、标记、波形区的 seek 调用全部改走这个入口，因此歌词轨不再动播放头，其他区域行为不变。

### 验证

`tests/bugfix_regression_test.mjs` 用最小 timeline 桩验证 `canSeekAtY` 在歌词轨内返回 false、在时间和音频轨返回 true，并检查 `app.js` 中歌词轨 marquee 的无条件 seek 已移除。

### 影响范围

只改时间线点击行为；歌词选句、拖动、框选逻辑不变。

## 3. 首次启动配置界面无法向下滚动

### 现象

小视口下首次配置页内容超出一屏，页面滚不到底部，“完成”按钮不可达。

### 代码位置

`static/setup.html`（页面头部的样式引入）与 `static/css/setup.css`。

### 根因

`setup.css` 设置 `html, body { height: 100% }` 与 `body { overflow: hidden }`。`setup.html` 虽然还加载了 `tools.css`，但 `tools.css` 的滚动覆盖只作用于 `body.tools-page`，首次配置页的 `<body>` 没有这个类，因此覆盖不生效。页面级滚动被锁住，配置内容无法到达底部。

### 修复

在 `setup.html` 的 `<head>` 中、`setup.css` 之后加入内联覆盖：

```css
html, body {
  overflow-y: auto;
  height: auto;
  min-height: 100%;
}
```

级联顺序保证它覆盖 `setup.css` 的规则；`height:auto` 让 `.setup-wrap` 随内容增长，body 成为滚动容器。

### 验证

`tests/bugfix_regression_test.mjs` 检查覆盖规则存在且位于 `setup.css` 之后，并检查 `<body>` 没有 `tools-page` 类（避免误以为已有覆盖）。另用无头 Chrome 在 800×600 视口实测滚动到底（结果见 `docs/regression-checklist.md`）。

### 影响范围

只改首次配置页的滚动样式，不改配置字段、保存格式或工具页样式。

## 4. 监听速度变化导致音调变化

### 现象

调整走带区的监听速度后，监听音调随速度升高或降低。

### 代码位置

`static/js/time-stretch.js`（新增 WSOLA 时间拉伸）；`static/js/player.js` 的 `Player.play()` 与拉伸缓存；`static/index.html` 的 `#playRate` 提示；`static/js/app.js` 的 `applyPlayRate()` 状态提示；`README.md` 的“监听速度”小节。

### 根因

`player.js` 原注释写着“preservesPitch 默认 true：变速不变调”，但 `preservesPitch` 是 `HTMLMediaElement`（`<audio>` / `<video>`）的属性，`AudioBufferSourceNode` 没有这个属性。代码只设置了 `source.playbackRate.value = rate`，Web Audio 源节点变速必然改变音调。此前 `2a565b9` 只修正了错误声明（把文案改成“会改变音调”），没有真正实现不变调。

### 修复

- 新增 `static/js/time-stretch.js`：纯 JS 的 WSOLA（Waveform Similarity Overlap-Add）时间拉伸。按 1:1 采样率重排波形、不重采样，因此频率成分与音高完全不变；输出长度 = 输入长度 / rate，多声道共用同一偏移以保持立体声像。
- `Player` 增加 `stretched` 缓存（key = `assetId@rate`），非 1× 普通播放前先拉伸素材并缓存；排程时 `source.buffer` 用拉伸结果、`playbackRate = 1`，`offset` 与 `playLength` 按 `1 / rate` 换算回拉伸缓冲秒。试听（`fast`）要求按下即出声，不等待拉伸，但命中缓存时同样复用。
- 播放头时钟（`currentTime()` 按 `rate` 推进）、`when` 调度、包络 ramp、歌词与节拍器同步逻辑全部不变；`clearBuffers()` / `_trimBufferCache()` 同步清理失效的拉伸缓存。
- `#playRate` 的 `title`、状态栏与 README 恢复“变速不变调”的准确描述，并说明导出链路的 rubberband / `atempo` 仍是独立 FFmpeg 处理。

### 验证

- `tests/time_stretch_test.mjs`：440 Hz 正弦波在 0.25×–4× 下输出时长精确为 `1 / rate`、主频保持 440 Hz、幅度不衰减。
- `tests/player_rate_test.mjs`：非 1× 播放时 `playbackRate === 1`、缓冲时长 = 原时长 / rate、offset/duration 按 `1 / rate` 换算、片段起点调度和播放头时钟保持原换算。
- `tests/bugfix_regression_test.mjs`：校验 UI / README 文案与真实不变调实现一致，无残留“监听会改变音调”的旧描述。

### 影响范围

只改监听播放路径与文案，不改播放时钟、导出链路、工程数据格式或配置格式。首次非 1× 播放会多一次拉伸计算（1 秒 48 kHz 音频约 2–12 ms，按素材与倍率缓存后后续零开销）。

## 5. 极大缩放（接近采样级）时歌词片段消失

### 现象

缩放到接近采样级（`pxPerSec` 接近 `MAX_ZOOM = 2000000`）后，歌词轨的歌词块整片不见，只剩空白轨道底。

### 代码位置

`static/js/timeline.js` 的 `drawLyricsLane()`（配合 `lyricChip()` 与 `hitTest()`）。

### 根因

视口剔除只检查了歌词块的左边缘：`if (chip.x < -640 || chip.x > width + 320) return;`。在极大缩放下，一句 4 秒的歌词宽度可达 `8,000,000` 像素；当播放头滚进这一句中段时，它的左边缘已在视口左侧几百万像素之外，于是整块被误判为“不可见”而跳过绘制。命中判断 `hitTest()` 用的是完整 `[chip.x, chip.x + chip.width]` 区间，所以实际点击仍能命中，只是画面上看不到。

不是最小宽度过滤（`lyricChip` 只保证 6px 可点宽），也不是缩放阈值或采样级时间映射的问题。

### 修复

- 剔除改为看整个区间：`chipRight < -640 || chip.x > width + 320`。
- 绘制范围裁到视口附近 `[-640, width + 320]`，避免给画布提交超宽矩形；`hitTest()` 仍用完整几何。
- 当句子起点滚出左侧时，把文字贴到视口左边（`x = 9`），大缩放下仍可辨认是哪一句；右边缘时长抓手只在可见时绘制。

### 验证

`tests/bugfix_regression_test.mjs` 用 `pxPerSec=2_000_000`、`viewOrigin=11.5` 构造跨视口歌词块，断言歌词文字与裁剪后的矩形被绘制、`hitTest(100, 48)` 命中该句。

### 影响范围

只改歌词轨绘制，不改变歌词时长计算、点击/拖动/框选与保存格式。

## 6. 逐步放大到采样级缩放时片段波形丢失，过一会才加载出来

### 现象

连续放大到采样级（`pickLevel()` 返回 `-1`）时，波形先变成一条虚线，等待 PCM 采样窗口异步返回后才重新出现。

### 代码位置

`static/js/timeline.js` 的 `drawClipWave()` 与 `static/js/waveform.js` 的 `ensureSamples()` / `sampleSlice()`。

### 根因

金字塔分支在目标级别未到位时，会逐级回退到已缓存的粗级别；但采样级分支只调用 `store.ensureSamples()` 异步取原始 PCM 窗口，`sampleSlice()` 返回 `null` 时直接画 `drawWavePlaceholder()`（虚线零线）。旧波形等于被清空，直到新请求回来才重画。缓存本身没被清空，缺的是“采样数据未到时的真实波形回退”。

### 修复

把金字塔波形绘制抽成 `drawLevelWave()`；采样级分支在 `sampleSlice()` 未命中时，调用 `drawLevelWave(..., levelIndex: 0)` 用已缓存的最细金字塔级（必要时继续回退更粗级）顶上，同时 PCM 窗口继续在后台预取。窗口到位后自动切回 `drawSampleDetail()` 的采样级折线/采样点。

### 验证

`tests/bugfix_regression_test.mjs` 构造 `pxPerSec=2_000_000`、仅缓存金字塔块、无采样窗口的场景：断言发起了 PCM 预取、仍用 800 像素宽的真实波形填满视口且未画占位虚线；采样窗口补齐后断言切到采样级细节。

### 影响范围

只改时间线波形渲染的回退策略，不改波形缓存格式、后端采样接口或音频导出链路。

## 7. 大视频上传失败：“The data value transmitted exceeds the capacity limit.”

### 现象

上传 `VID_20261222_195539.mp4` 时前端显示 Werkzeug 的英文默认错误
`The data value transmitted exceeds the capacity limit.`（HTTP 413）。

### 定位

- 不是数据库字段容量：SQLite `assets` 表只存文件路径与元信息，不存文件二进制。
- 不是前端 base64 膨胀：`static/js/api.js` 的 `uploadAsset()` 直接把 `File` 放进 `FormData`，走 `multipart/form-data`。
- 真正触发点是 `app.py` 写死的 `MAX_CONTENT_LENGTH = 500 * 1024 * 1024`，当整个大视频一次请求超过它时，
  Flask/Werkzeug 抛 `RequestEntityTooLarge`；通用 HTTPException 处理器把 `exc.description` 原样返给前端，所以是英文。
- 若部署在 nginx 等反向代理后，代理的 `client_max_body_size`（nginx 默认 1 MB）会先拦下请求，
  因此部署文档必须同时说明代理层配置。

### 修复

- `app.py`：`MAX_CONTENT_LENGTH` 改为 `MUSICX_MAX_UPLOAD_MB` 可配置（默认 500 MiB），
  新增 `MAX_TOTAL_UPLOAD_BYTES`（`MUSICX_MAX_TOTAL_UPLOAD_MB`，默认 4096 MiB）与 `UPLOAD_CHUNK_SIZE`（16 MiB）；
  新增 `@app.errorhandler(RequestEntityTooLarge)` 返回中文可操作 JSON（`code: "upload_too_large"`，含上限字节数）。
- `musicx/web/assets.py`：新增 `GET /api/upload/config`、`POST /api/uploads/chunk`、
  `POST /api/uploads/complete`、`DELETE /api/uploads/<upload_id>`；抽取 `_register_asset()`，
  让直传与分片上传共用视频抽音轨、素材登记与频谱预热。分片暂存 `data/assets/.uploads/<upload_id>/`，
  校验 `upload_id` 格式、分片序号与总大小，完成或取消时清理临时文件。
- `static/js/api.js` / `static/js/app.js`：上传前先取配置做大小预校验；大文件按 16 MiB 分片发送并显示进度，
  失败时 best-effort 删除临时分片；413 时追加指向 `docs/RUNTIME.md` 的部署提示。
- `docs/RUNTIME.md` 第 16 节写清环境变量、分片协议与 nginx `client_max_body_size` 配置；
  `docker-compose.yml` 透传两个上限变量。

### 验证

`tests/test_chunked_upload.py` 5 项全部通过：配置接口、413 中文 JSON、分片重传与取消、
非法 `upload_id` 拒绝、按序拼接后字节逐一比对并登记为素材（真实结果见 `docs/regression-checklist.md`）。

### 影响范围

新增上传接口与前端分片分支；小文件仍走原 `POST /api/assets`，音频导出链路与工程配置格式不变。
新增两个可选环境变量，未设置时保持原有 500 MB 单请求上限。

### 未完成项

代理层（nginx / Caddy / 云负载均衡）无法由应用代码修改，需部署者按 `docs/RUNTIME.md` 第 16.3 节配置。

## 8. 播放头跟随 + 低缩放波形抖动没有修好（`viewOrigin` 之外的真实原因）

### 现象

PR #5 的 `b986e6e`（“低缩放播放头跟随抖动：`viewOrigin` 改为浮点保存”）合并后，开启播放头跟随并缩小时间线，波形仍然随播放推进持续轻微跳动；放大时较轻、低缩放最明显。

### 为什么上次没修好

上次只把 `viewOrigin` 从设备像素网格吸附改成浮点保存，解决了“原点被量化成 0.25 秒台阶”这一层；但 `drawClipWave → drawLevelWave` 实际画波形时仍然按**屏幕整数像素列**重采样：

```js
for (let x = leftX; x < rightX; x += 1) {
  const a = (srcAt(x) * rate) / bucket - slice.from;
  const b = (srcAt(x + 1) * rate) / bucket - slice.from;
  let index0 = Math.floor(a);
  let index1 = Math.ceil(b);
  // 取 index0..index1 的 min/max 画一列
}
```

每个屏幕列的 min/max 取决于 `floor(srcAt(x))..ceil(srcAt(x+1))` 的桶号。播放头连续跟随时每帧只推进 1/60 秒，低缩放（如 `pxPerSec=2`）下视口原点每帧只移动 0.033 像素，但只要小数点跨过桶边界，这一列就会把旁边一个大振幅桶**算进来或踢出去**，列高整块跳一下；下一帧又跳回去。缩放越小，一个桶跨的像素越多、受边界翻转影响越大，所以低缩放最明显。

### 修复

- 波形列改为以**素材内容的桶组**为身份（`group = max(1, round(samplesPerPixel / bucket))` 个金字塔桶合并一列，列宽约 1px），列的分组只在缩放改变时变化，与视图原点无关；滚动/跟随只改变列的浮点屏幕 x（`timeToX(contentStart + 桶组中心时间)`），不再取整。
- 读取金字塔区间时按整桶组对齐并多留一组余量，避免 `levelSlice` 的 slice 边界把同一桶组截成不同范围。
- `fillColumns` 改为接收 `columnWidth`（列宽 = 一个桶组的像素宽）：低缩放时列宽可能大于 1px，采样级回退时一列就是一个采样（几十像素宽）；统一用同向重叠 0.5px 的矩形在同一条路径里一次 `fill`，既无发丝缝也不会因半透明叠色。
- 采样级分支（`sampleOverrides` 拖动点、`drawSampleDetail` 的逐像素分支）保持不变。

### 验证

- `tests/bugfix_regression_test.mjs` 新增 bug 3：合成 4 级金字塔素材，在 `pxPerSec=2/10/60/240` 下让原点每帧推进 0.003 秒（相当于连续跟随），断言同一内容时间对应的列在不同帧里 `tops` 逐位相等（无跳变）；并断言列数 × 列宽覆盖整个 800px 视口。
- 同一探针里旧实现（按屏幕列 `floor/ceil` 取桶）在 `pxPerSec=2` 时 300 个采样点里有 21 个跳变、最大 29.48px；`pxPerSec=60` 时 230/300 跳变、最大 7.4px。修复后四个缩放下均为 0 变化。
- `node --test tests/bugfix_regression_test.mjs`：7 项全过。

### 影响范围

只改 `static/js/timeline.js` 的波形列聚合与 `fillColumns` 填充方式；不改波形缓存格式、后端接口、音频导出链路、工程数据或配置格式。
