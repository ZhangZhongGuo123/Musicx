export class TaskRunner {
  constructor(apiClient, { interval = 700, sleep = null } = {}) {
    this.api = apiClient;
    this.interval = interval;
    this.sleep = sleep || ((milliseconds) => new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    }));
    this.cancelled = new Set();
  }

  cancel(taskId) {
    this.cancelled.add(taskId);
  }

  async wait(taskId, onUpdate = null, interval = this.interval) {
    this.cancelled.delete(taskId);
    for (;;) {
      if (this.cancelled.has(taskId)) {
        this.cancelled.delete(taskId);
        throw new Error("任务等待已取消");
      }
      const task = await this.api.getTask(taskId);
      if (onUpdate) onUpdate(task);
      if (task.status === "done") return task.result;
      if (task.status === "error") throw new Error(task.message || "任务失败");
      if (task.status === "cancelled") throw new Error(task.message || "任务已取消");
      await this.sleep(interval);
    }
  }
}
