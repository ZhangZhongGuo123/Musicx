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
