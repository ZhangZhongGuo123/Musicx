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

`static/js/player.js` 的 `Player.play()`；`static/index.html` 的 `#playRate` 提示；`static/js/app.js` 的 `applyPlayRate()` 状态提示；`README.md` 的“监听速度”小节。

### 根因

`player.js` 原注释写着“preservesPitch 默认 true：变速不变调”，但 `preservesPitch` 是 `HTMLMediaElement`（`<audio>` / `<video>`）的属性，`AudioBufferSourceNode` 没有这个属性。代码只设置了 `source.playbackRate.value = rate`，Web Audio 源节点变速必然改变音调。界面和 README 也据此写了错误的“变速不变调”承诺。

### 修复

- 修正 `player.js` 注释，明确 `AudioBufferSourceNode` 无 `preservesPitch`、监听变速必然变调。
- `#playRate` 的 `title` 与 `applyPlayRate()` 的状态栏改为“监听会改变音调”。
- README 把“变速不变调”改成“画面与歌词仍同步”，并明确导出链路的 rubberband / `atempo` 是独立 FFmpeg 处理，不受监听速度影响。
- 时间拉伸保持音高（SoundTouch / Rubber Band WASM 等）列为后续项，本次不实现，也不声称已修复。

### 验证

`tests/bugfix_regression_test.mjs` 检查播放器注释、UI 文案、README 表述，断言没有残留的“默认 preservesPitch / 变速不变调”承诺，并确认后续项被如实标注。

### 影响范围

只改注释与文案，不改播放时钟、调度算法、音频导出链路或配置格式。现有 `tests/player_rate_test.mjs` 关于速率换算的行为保持不变。

### 后续项（未实现）

在 Web Audio 监听路径引入时间拉伸算法，使监听变速也能保持音高；实现前请按当前文案理解监听行为。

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
