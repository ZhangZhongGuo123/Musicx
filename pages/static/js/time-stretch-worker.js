// WSOLA 时间拉伸 Worker：流式播放变速不变调时，把每个 4 秒切片的
// 重排放到线程池里做，避免 53 轨同时拉伸卡住主线程（也避免发声空隙）。
import { timeStretchChannels } from "./time-stretch.js";

self.onmessage = (event) => {
  const { id, channels, rate } = event.data || {};
  try {
    const output = timeStretchChannels(channels, rate);
    self.postMessage(
      { id, channels: output },
      output.map((channel) => channel.buffer),
    );
  } catch (error) {
    self.postMessage({ id, error: String((error && error.message) || error) });
  }
};
