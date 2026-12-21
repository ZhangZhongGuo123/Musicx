export class ProjectContext {
  constructor({ apiClient, state, setProjectId, applyProject }) {
    this.api = apiClient;
    this.state = state;
    this.setProjectId = setProjectId;
    this.applyProject = applyProject;
    this.generation = 0;
    this.projectMutations = Promise.resolve();
  }

  invalidate() {
    this.generation += 1;
  }

  #enqueueProjectMutation(operation) {
    const run = this.projectMutations.then(operation, operation);
    this.projectMutations = run.catch(() => {});
    return run;
  }

  async #load(token, options, request) {
    try {
      const data = await request;
      if (token !== this.generation) return null;
      this.applyProject(data, options);
      return data;
    } catch (error) {
      if (token !== this.generation) return null;
      throw error;
    }
  }

  sync(options = {}) {
    const token = ++this.generation;
    return this.#load(
      token,
      options,
      this.projectMutations.then(() => this.api.getProject()),
    );
  }

  async activate(projectId) {
    const token = ++this.generation;
    return this.#enqueueProjectMutation(async () => {
      try {
        await this.api.activateProject(projectId);
      } catch (error) {
        if (token !== this.generation) return null;
        throw error;
      }
      if (token !== this.generation) return null;
      this.setProjectId(projectId);
      return this.#load(token, {}, this.api.getProject());
    });
  }

  async create(name) {
    const token = ++this.generation;
    return this.#enqueueProjectMutation(async () => {
      let result;
      try {
        result = await this.api.createProject(name);
      } catch (error) {
        if (token !== this.generation) return null;
        throw error;
      }
      if (token !== this.generation) return null;
      if (result && result.project && result.project.id != null) {
        this.setProjectId(result.project.id);
      }
      return this.#load(token, {}, this.api.getProject());
    });
  }

  async delete(projectId) {
    const token = ++this.generation;
    return this.#enqueueProjectMutation(async () => {
      let result;
      try {
        result = await this.api.deleteProject(projectId);
      } catch (error) {
        if (token !== this.generation) return null;
        throw error;
      }
      if (token !== this.generation) return null;
      this.setProjectId(result && result.active_project_id != null
        ? result.active_project_id
        : null);
      return this.#load(token, {}, this.api.getProject());
    });
  }
}
