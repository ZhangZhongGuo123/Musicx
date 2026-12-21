export function rackSignature(steps) {
  return JSON.stringify((steps || []).map((step) => ({
    o: step.operation,
    p: step.params,
    b: Boolean(step.bypass),
  })));
}

function createRackSessionId() {
  return globalThis.crypto?.randomUUID?.()
    ?? `rack-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export class RackSession {
  constructor({
    apply,
    signature = rackSignature,
    delay = 650,
    setTimer = (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimer = (timer) => clearTimeout(timer),
    revisionSeed = 0,
    sessionId = null,
  }) {
    this.apply = apply;
    this.signature = signature;
    this.delay = delay;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.sessionId = String(sessionId || createRackSessionId()).slice(0, 128);
    this.revisionCounter = revisionSeed;
    this.latestRevision = new Map();
    this.timer = null;
    this.clipId = null;
    this.appliedSignature = "[]";
    this.state = "idle";
    this.elapsed = 0;
    this.error = "";
  }

  cancelScheduled() {
    if (this.timer != null) this.clearTimer(this.timer);
    this.timer = null;
  }

  detach() {
    this.cancelScheduled();
    this.clipId = null;
    this.appliedSignature = "[]";
    this.state = "idle";
    this.elapsed = 0;
    this.error = "";
  }

  reset() {
    this.detach();
    this.latestRevision.clear();
  }

  bind(clipId, signature = "[]", hasSteps = false) {
    this.cancelScheduled();
    this.clipId = clipId;
    this.appliedSignature = signature;
    this.state = hasSteps ? "done" : "idle";
    this.elapsed = 0;
    this.error = "";
  }

  schedule(clipId, steps, onReady) {
    this.state = "pending";
    this.cancelScheduled();
    const snapshot = steps.map((step) => ({
      operation: step.operation,
      params: { ...step.params },
      bypass: Boolean(step.bypass),
    }));
    this.timer = this.setTimer(() => {
      this.timer = null;
      onReady(clipId, snapshot);
    }, this.delay);
  }

  async run(clipId, steps) {
    const sameClip = this.clipId === clipId;
    const signature = this.signature(steps);
    if (sameClip && signature === this.appliedSignature) {
      this.state = "done";
      return { status: "unchanged", sameClip };
    }

    const revision = ++this.revisionCounter;
    this.latestRevision.set(clipId, revision);
    if (sameClip) this.state = "rendering";
    try {
      const result = await this.apply(clipId, steps, revision, this.sessionId);
      if (this.latestRevision.get(clipId) !== revision) {
        return { status: "ignored", sameClip };
      }
      if (result && result.stale) {
        if (sameClip) this.state = "done";
        return { status: "stale", sameClip, result };
      }
      if (sameClip) {
        this.appliedSignature = this.signature(
          (result && result.clip && result.clip.rack) || steps,
        );
        this.elapsed = Number(result && result.elapsed) || 0;
        this.error = "";
        this.state = "done";
      }
      return { status: "applied", sameClip, result };
    } catch (error) {
      if (this.latestRevision.get(clipId) !== revision) {
        return { status: "ignored", sameClip };
      }
      if (sameClip) {
        this.state = "error";
        this.error = error.message;
      }
      return { status: "error", sameClip, error };
    }
  }
}
