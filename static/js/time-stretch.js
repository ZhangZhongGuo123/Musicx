// 监听变速不变调：WSOLA（Waveform Similarity Overlap-Add）时间拉伸。
//
// AudioBufferSourceNode 没有 preservesPitch（那是 HTMLMediaElement 的属性），
// 单纯设置 playbackRate 会同时改变时长与音高。这里在播放前把 AudioBuffer
// 按 1:1 的采样率重新排布波形（不重采样，因此频率成分与音高完全不变），
// 输出长度 = 输入长度 / rate；播放时用 playbackRate = 1，实际耗时仍是
// 素材秒 / rate，播放头、歌词、节拍器的时钟模型都不用改。

const FRAME_SAMPLES = 1024;
const SEARCH_STEP = 4;
const MIN_OVERLAP = 64;

function hannWindow(size) {
  const win = new Float32Array(size);
  for (let i = 0; i < size; i += 1) {
    win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
  }
  return win;
}

// 在 expectedIn ± search 内找与上一帧尾部波形最衔接的输入位置，避免相位跳变
function findBestOffset(channels, input, frame, refStart, expectedIn, search, overlap) {
  const total = input[0].length;
  const from = Math.max(0, Math.round(expectedIn - search));
  const to = Math.min(total - frame, Math.round(expectedIn + search));
  let best = Math.max(0, Math.min(total - frame, Math.round(expectedIn)));
  let bestError = Infinity;
  for (let candidate = from; candidate <= to; candidate += SEARCH_STEP) {
    let error = 0;
    for (let k = 0; k < overlap; k += SEARCH_STEP) {
      const ref = refStart + k;
      const cur = candidate + k;
      if (ref >= total || cur >= total) break;
      for (let ch = 0; ch < channels; ch += 1) {
        const diff = input[ch][ref] - input[ch][cur];
        error += diff * diff;
      }
    }
    if (error < bestError) {
      bestError = error;
      best = candidate;
    }
  }
  return best;
}

/**
 * 生成变速不变调的 AudioBuffer。
 * @param {BaseAudioContext} ctx
 * @param {AudioBuffer} buffer
 * @param {number} rate 播放倍率（0.25–4）
 * @returns {AudioBuffer}
 */
export function timeStretchBuffer(ctx, buffer, rate) {
  const factor = Number(rate);
  if (!buffer || !Number.isFinite(factor) || factor <= 0 || Math.abs(factor - 1) < 1e-6) {
    return buffer;
  }
  const inputLength = buffer.length;
  const channels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const frame = Math.min(FRAME_SAMPLES, Math.floor(inputLength / 2));
  if (frame < 64) return buffer;

  const outputLength = Math.max(1, Math.round(inputLength / factor));
  const out = ctx.createBuffer(channels, outputLength, sampleRate);
  const input = [];
  const output = [];
  for (let ch = 0; ch < channels; ch += 1) {
    input.push(buffer.getChannelData(ch));
    output.push(out.getChannelData(ch));
  }

  const analysisHop = Math.floor(frame / 2);
  // 输出跳步按倍率缩放；减速时限制跳步，保证相邻帧始终有重叠区可拼接
  const synthesisHop = Math.min(frame - MIN_OVERLAP, Math.max(1, Math.round(analysisHop / factor)));
  const overlap = frame - synthesisHop;
  const search = Math.max(SEARCH_STEP, Math.round(analysisHop * 0.25));
  const win = hannWindow(frame);
  const norm = new Float32Array(outputLength);

  let previousIn = -1;
  for (let outPos = 0; outPos < outputLength; outPos += synthesisHop) {
    const count = Math.min(frame, outputLength - outPos);
    const expectedIn = Math.round(outPos * factor);
    let position = expectedIn;
    if (previousIn >= 0) {
      position = findBestOffset(
        channels, input, frame, previousIn + synthesisHop, expectedIn, search, overlap,
      );
    }
    position = Math.max(0, Math.min(position, inputLength - frame));
    for (let n = 0; n < count; n += 1) {
      const weight = win[n];
      const dst = outPos + n;
      const src = position + n;
      norm[dst] += weight;
      for (let ch = 0; ch < channels; ch += 1) {
        output[ch][dst] += input[ch][src] * weight;
      }
    }
    previousIn = position;
    if (count < frame) break;
  }

  for (let i = 0; i < outputLength; i += 1) {
    const divisor = norm[i] > 1e-6 ? norm[i] : 1;
    for (let ch = 0; ch < channels; ch += 1) {
      output[ch][i] /= divisor;
    }
  }
  return out;
}
