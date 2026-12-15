import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import type { AgentMessage, AgentStepReply } from "@/features/chains/agent-api";
import type { TaskLike } from "@/lib/types";

const createTask = vi.fn();
const fetchTask = vi.fn();
const updateTask = vi.fn();
vi.mock("@/lib/task-api", () => ({
  fetchTasksPage: vi.fn(),
  fetchTask: (...args: unknown[]) => fetchTask(...args),
  updateTask: (...args: unknown[]) => updateTask(...args),
  createTask: (...args: unknown[]) => createTask(...args),
}));
const logTaskEvent = vi.fn();
vi.mock("@/lib/task-events", () => ({
  logTaskEvent: (...args: unknown[]) => logTaskEvent(...args),
}));
const agentStep = vi.fn();
const agentSummarize = vi.fn();
const finishAgentRun = vi.fn();
const getAgentSession = vi.fn();
vi.mock("@/features/chains/agent-api", () => ({
  agentStep: (...args: unknown[]) => agentStep(...args),
  agentSummarize: (...args: unknown[]) => agentSummarize(...args),
  getAgentSession: (...args: unknown[]) => getAgentSession(...args),
  finishAgentRun: (...args: unknown[]) => finishAgentRun(...args),
}));
const notifyGraphicBackendCreated = vi.fn();
vi.mock("@/features/chains/packages-actions", () => ({
  notifyGraphicBackendCreated: (...args: unknown[]) => notifyGraphicBackendCreated(...args),
  openPackageOnCanvas: vi.fn(),
}));
const searchGames = vi.fn();
vi.mock("@/lib/games-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/games-api")>()),
  searchGames: (...args: unknown[]) => searchGames(...args),
}));
const graphicApiGet = vi.fn();
vi.mock("@/lib/graphic-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/graphic-api")>()),
  graphicApiGet: (...args: unknown[]) => graphicApiGet(...args),
}));
const META = {
  events: ["login"],
  filters: [],
  tags: [{ id: 5, name: "Хэллоуин" }],
  bonuses: [
    { id: "1:GAMIFICATION BONUS POINTS 10", title: "10 pts" },
    { id: "2:GAMIFICATION BONUS POINTS 50", title: "50 pts" },
  ],
  notification_events: [],
  dsl_tags: [],
  categories: ["basic"],
  types: ["interactive"],
  priorities: [0, 1, 2, 3, 4],
};
vi.mock("@/lib/meta", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/meta")>()),
  loadTaskMeta: async () => META,
}));
vi.mock("@/lib/conditions-schema", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/conditions-schema")>()),
  loadConditionsSchema: async () => {
    throw new Error("нет сети");
  },
}));
vi.mock("@/features/task-form/country-selector", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/task-form/country-selector")>()),
  loadCountriesData: async () => {
    throw new Error("нет сети");
  },
}));

const { useChainsStore } = await import("@/features/chains/store");
const { buildDraftPayload } = await import("@/features/chains/draft-pipeline");
const {
  applyDraftPatch,
  draftWarnings,
  fieldsForAgent,
  briefForAgent,
  questionOptions,
  runAgentTool,
  AGENT_TOOLS,
} = await import("@/features/chains/agent-tools");
const {
  answerQuestion,
  compactHistory,
  openHistorySession,
  openSession,
  parseToolArgs,
  rebuildHistory,
  runAgent,
  toolOutcome,
  toolResultText,
  useAgentPanel,
} = await import("@/features/chains/agent-run");
const { parseConditionsSchema } = await import("@/lib/conditions-schema");
const { upsertDomainCanvasTemplate } = await import("@/lib/storage");

function draftBody(extra: TaskLike = {}): TaskLike {
  return {
    name: "Депозит",
    frontend_identifier: "deposit_20",
    type: "interactive",
    hidden: false,
    state: "draft",
    locales: { ru: "Сделай депозит" },
    events: ["login"],
    available_from: "2026-11-01T00:00:00Z",
    available_till: "2026-11-30T00:00:00Z",
    serialized_main_actions: [{ action: "deposit", requirements: {}, conditions: {} }],
    serialized_secondary_actions: [],
    conditions: [],
    main_bonus_group_id: null,
    secondary_bonus_group_id: null,
    _plannerTaskId: 77,
    _plannerRewardPoints: 50,
    _plannerTag: "Хэллоуин",
    _plannerNote: "Награда 50 pts, депозит от 20 €",
    ...extra,
  };
}

function card(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `T${id}`,
    frontend_identifier: `t${id}`,
    conditions: [],
    full: null,
    x: 0,
    y: 0,
    ...extra,
  };
}

const GT = {
  gamification_tasks: { list: ["10"], type: "enabled", extra_type: "or", only_completed: true },
};

function ctx(scope: string[] | null = null) {
  return {
    runId: "run-1",
    domain: "admin.example.com",
    refs: { meta: META, conditionsSchema: null, countries: null },
    scope: scope ? new Set(scope) : null,
    ensureAuthenticated: async () => true,
    onCreated: vi.fn(),
  };
}

beforeEach(async () => {
  fakeBrowser.reset();
  for (const fn of [
    createTask,
    logTaskEvent,
    agentStep,
    agentSummarize,
    finishAgentRun,
    notifyGraphicBackendCreated,
    graphicApiGet,
    fetchTask,
    updateTask,
    searchGames,
  ]) {
    fn.mockReset();
  }
  useChainsStore.setState({ domain: "" });
  await useChainsStore.getState().setDomain("admin.example.com");
  useChainsStore.setState({
    canvas: {
      "10": card("10"),
      local_a: card("local_a", { name: "Депозит", localOnly: true, full: draftBody() }),
      local_b: card("local_b", {
        name: "Ставка",
        localOnly: true,
        full: draftBody({ name: "Ставка", frontend_identifier: "bet", _plannerTaskId: 78 }),
      }),
    },
    edges: [{ from: "local_a", to: "local_b" }],
    dirtyTargets: [],
    selectedIds: [],
  });
  useAgentPanel.setState({
    entries: [],
    created: [],
    running: false,
    stopRequested: false,
    turns: [],
    sessionId: "chat-1",
  });
});

describe("buildDraftPayload", () => {
  it("как форма: бонус по наградe и тег из брифа, статус draft, без ошибок схемы", () => {
    const built = buildDraftPayload(useChainsStore.getState(), "local_a", { meta: META })!;
    expect(built.errors).toEqual([]);
    expect(built.payload.gamification_task).toMatchObject({
      state: "draft",
      main_bonus_group_id: "2:GAMIFICATION BONUS POINTS 50",
      tag_id: 5,
    });
  });

  it("не черновик — null; без имени — ошибка сборки payload", () => {
    const state = useChainsStore.getState();
    expect(buildDraftPayload(state, "10", { meta: META })).toBeNull();
    useChainsStore.setState({
      canvas: {
        ...state.canvas,
        local_a: card("local_a", { localOnly: true, full: draftBody({ name: "" }) }),
      },
    });
    expect(buildDraftPayload(useChainsStore.getState(), "local_a", { meta: META })!.errors).toEqual(
      ["Поле name обязательно"],
    );
  });
});

describe("applyDraftPatch", () => {
  it("действия собирает как форма, связи не трогает, неизвестные поля отклоняет", () => {
    const full = draftBody({ conditions: [{ countries: { list: ["DE"] } }] });
    const patch = applyDraftPatch(full, [{ countries: { list: ["DE"] } }, GT], {
      serialized_main_actions: [{ action: "sport_bet", fields: { sport_bet_types: ["express"] } }],
      conditions: [{ registration_days: 3 }, GT],
      locales: { en: "Make a deposit" },
      id: 5,
      state: "active",
    });
    expect(patch.changed).toEqual(["serialized_main_actions", "conditions", "locales"]);
    expect(patch.rejected).toEqual(["id: поле нельзя менять", "state: поле нельзя менять"]);
    expect(patch.full.serialized_main_actions).toEqual([
      expect.objectContaining({ action: "sport_bet" }),
    ]);
    expect(patch.full.conditions).toEqual([{ registration_days: 3 }]);
    expect(patch.conditions).toEqual([{ registration_days: 3 }, GT]);
    expect(patch.full.locales).toEqual({ ru: "Сделай депозит", en: "Make a deposit" });
  });

  it("неизвестный тип действия — отказ, поле не меняется", () => {
    const patch = applyDraftPatch(draftBody(), [], {
      serialized_main_actions: [{ action: "fly_to_moon", fields: {} }],
    });
    expect(patch.changed).toEqual([]);
    expect(patch.rejected[0]).toMatch(/неизвестный тип действия/);
  });
});

describe("задачи с бэка на канву", () => {
  const entry = (id: string, name: string, front: string, state = "draft") => ({
    id,
    name,
    frontend_identifier: front,
    state,
    type: "interactive",
    available_from: null,
    available_till: null,
    main_bonus_group_id: null,
  });

  beforeEach(() => {
    useChainsStore.setState({
      catalog: {
        "10": entry("10", "T10", "t10", "active"),
        "537": entry("537", "Золотая лихорадка LEGEND", "Default_sport_task22"),
        "540": entry("540", "Хет-трик Тест", "Default_sport_task23"),
      },
      catalogOrder: ["10", "537", "540"],
    });
  });

  it("find_backend_tasks ищет по названию и ID для фронта, отмечает, что уже на канве", async () => {
    const byName = (await runAgentTool(ctx(), "find_backend_tasks", { query: "хет-трик" })) as {
      found: Array<{ id: string }>;
    };
    expect(byName.found).toEqual([
      {
        id: "540",
        name: "Хет-трик Тест",
        frontend_identifier: "Default_sport_task23",
        state: "draft",
        type: "interactive",
      },
    ]);
    const onCanvas = (await runAgentTool(ctx(), "find_backend_tasks", { query: "t10" })) as {
      found: Array<{ on_canvas?: boolean }>;
    };
    expect(onCanvas.found[0]!.on_canvas).toBe(true);
  });

  it("add_tasks_to_canvas грузит задачи на канву и берёт их в работу агента", async () => {
    fetchTask.mockImplementation(async (_domain: string, id: string) => ({
      id: Number(id),
      name: "Хет-трик Тест",
      state: "draft",
      conditions: [],
    }));
    const run = ctx(["local_b"]);
    const result = await runAgentTool(run, "add_tasks_to_canvas", { ids: ["540", "10", "999"] });
    expect(result).toEqual({
      matched: 3,
      added_count: 1,
      added: ["540"],
      already_on_canvas: ["10"],
      not_in_catalog: ["999"],
      note: expect.stringMatching(/нет в каталоге/),
    });
    expect(useChainsStore.getState().canvas["540"]).toMatchObject({ name: "Хет-трик Тест" });
    expect(run.scope?.has("540")).toBe(true);
    await expect(runAgentTool(ctx(), "add_tasks_to_canvas", { ids: [] })).rejects.toThrow(
      /Нужно условие/,
    );
  });

  it("116 задач по условию: поиск страницами, на канву — все одним вызовом", async () => {
    const many = Array.from({ length: 116 }, (_, i) =>
      entry(String(1000 + i), `SEASON 7 задача ${i}`, `s7_${i}`),
    );
    useChainsStore.setState((s) => ({
      catalog: { ...s.catalog, ...Object.fromEntries(many.map((t) => [t.id, t])) },
      catalogOrder: [...s.catalogOrder, ...many.map((t) => t.id)],
    }));

    const first = (await runAgentTool(ctx(), "find_backend_tasks", {
      query: "season 7",
      state: "draft",
    })) as { found: unknown[]; total: number; next_offset?: number };
    expect(first).toMatchObject({ total: 116, offset: 0, next_offset: 50 });
    expect(first.found).toHaveLength(50);
    const last = (await runAgentTool(ctx(), "find_backend_tasks", {
      query: "season 7",
      offset: 100,
    })) as { found: unknown[]; next_offset?: number };
    expect(last.found).toHaveLength(16);
    expect(last.next_offset).toBeUndefined();

    fetchTask.mockImplementation(async (_domain: string, id: string) => ({
      id: Number(id),
      name: `задача ${id}`,
      state: "draft",
      conditions: [],
    }));
    const result = (await runAgentTool(ctx(), "add_tasks_to_canvas", { query: "season 7" })) as {
      matched: number;
      added_count: number;
    };
    expect(result).toMatchObject({ matched: 116, added_count: 116 });
    expect(Object.keys(useChainsStore.getState().canvas)).toHaveLength(3 + 116);
  });
});

describe("только чтение: канва и настройка задач", () => {
  const entry = (id: string, name: string, state = "active") => ({
    id,
    name,
    frontend_identifier: `f_${id}`,
    state,
    type: "interactive",
    available_from: null,
    available_till: null,
    main_bonus_group_id: null,
  });

  it("list_canvas_tasks — черновики и задачи с бэка", () => {
    useChainsStore.setState((s) => ({
      canvas: {
        ...s.canvas,
        "10": { ...s.canvas["10"]!, full: { id: 10, state: "active", type: "interactive" } },
      },
    }));
    const result = runAgentTool(ctx(), "list_canvas_tasks", {}) as unknown as Promise<{
      tasks: Array<Record<string, unknown>>;
      total: number;
    }>;
    return result.then(({ tasks, total }) => {
      expect(total).toBe(3);
      expect(tasks).toContainEqual({
        id: "10",
        name: "T10",
        frontend_identifier: "t10",
        state: "active",
        type: "interactive",
      });
      expect(tasks).toContainEqual(expect.objectContaining({ id: "local_a", local_draft: true }));
    });
  });

  it("read_tasks: с канвы — без запросов, остальное — из админки; fields — только нужное", async () => {
    useChainsStore.setState((s) => ({
      catalog: { "10": entry("10", "T10"), "700": entry("700", "Активная") },
      catalogOrder: ["10", "700"],
      canvas: {
        ...s.canvas,
        "10": { ...s.canvas["10"]!, full: { id: 10, name: "T10", state: "active", priority: 2 } },
      },
    }));
    fetchTask.mockResolvedValue({
      id: 700,
      name: "Активная",
      state: "active",
      priority: 4,
      hidden: false,
    });
    const result = (await runAgentTool(ctx(), "read_tasks", {
      state: "active",
      fields: ["priority"],
    })) as { tasks: unknown[]; total: number };
    expect(fetchTask).toHaveBeenCalledTimes(1);
    expect(fetchTask).toHaveBeenCalledWith("admin.example.com", "700");
    expect(result).toEqual({
      tasks: [
        { id: "10", name: "T10", priority: 2 },
        { id: "700", name: "Активная", priority: 4 },
      ],
      total: 2,
      offset: 0,
    });
  });

  it("116 задач — страницами, вторая не грузит первую заново", async () => {
    const many = Array.from({ length: 116 }, (_, i) => entry(String(2000 + i), `Задача ${i}`));
    useChainsStore.setState({
      catalog: Object.fromEntries(many.map((t) => [t.id, t])),
      catalogOrder: many.map((t) => t.id),
    });
    fetchTask.mockImplementation(async (_d: string, id: string) => ({
      id: Number(id),
      name: `Задача ${id}`,
      state: "active",
    }));
    const run = { ...ctx(), readCache: new Map() };
    const first = (await runAgentTool(run, "read_tasks", {
      state: "active",
      fields: ["state"],
    })) as {
      tasks: unknown[];
      next_offset?: number;
      note?: string;
    };
    expect(first.tasks).toHaveLength(100);
    expect(first.next_offset).toBe(100);
    expect(first.note).toMatch(/не все задачи/);
    const second = (await runAgentTool(run, "read_tasks", {
      state: "active",
      fields: ["state"],
      offset: 100,
    })) as { tasks: unknown[]; next_offset?: number };
    expect(second.tasks).toHaveLength(16);
    expect(second.next_offset).toBeUndefined();
    expect(fetchTask).toHaveBeenCalledTimes(116);
  });
});

describe("шаблон из другого проекта", () => {
  it("новый tag_id не перекрывается старым объектом tag из чужой админки", () => {
    const full = draftBody({ tag: { id: 20999, name: "lex_tag" }, tag_id: 20999 });
    const patch = applyDraftPatch(full, [], { tag_id: 1075 });
    expect(patch.changed).toEqual(["tag_id"]);
    expect(patch.full.tag).toBeUndefined();
    useChainsStore.setState((s) => ({
      canvas: { ...s.canvas, local_a: { ...s.canvas.local_a!, full: patch.full } },
    }));
    const built = buildDraftPayload(useChainsStore.getState(), "local_a", { meta: META });
    expect(built!.payload.gamification_task.tag_id).toBe(1075);
  });

  it("у цепочки поля, которые админка не хранит, отклоняются, остальные правятся", () => {
    const patch = applyDraftPatch(draftBody({ type: "sequence" }), [], {
      conditions: [{ fraud: false }],
      events: ["scheduler"],
      name: "Мультикомбо",
    });
    expect(patch.changed).toEqual(["name"]);
    expect(patch.rejected).toEqual([
      expect.stringMatching(/^conditions: у задачи-цепочки/),
      expect.stringMatching(/^events: у задачи-цепочки/),
    ]);
    // сменить тип и задать условия одной правкой можно
    expect(
      applyDraftPatch(draftBody({ type: "sequence" }), [], {
        type: "interactive",
        conditions: [{ fraud: false }],
      }).changed,
    ).toEqual(["type", "conditions"]);
  });
});

describe("шаблоны на канву", () => {
  const schema = parseConditionsSchema(
    { conditions: [{ name: "groups", type: "groups", collection: [{ id: 101, name: "VIP" }] }] },
    "api",
  );
  const foreignCtx = () => {
    const base = ctx(["local_a"]);
    return { ...base, refs: { ...base.refs, conditionsSchema: schema } };
  };

  beforeEach(async () => {
    await upsertDomainCanvasTemplate("admin.example.com", {
      id: "tpl",
      name: "SEASON 8",
      domain: "admin.example.com",
      sourceDomain: "lex.example.com",
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
      canvas: {
        local_x: { x: 500, y: 900, localOnly: true },
        local_y: { x: 900, y: 900, localOnly: true },
      },
      edges: [{ from: "local_x", to: "local_y" }],
      targetConfigs: { local_y: { type: "enabled", extra_type: "and", only_completed: true } },
      labels: [],
      viewport: { x: 0, y: 0, scale: 1 },
      taskBodies: {
        local_x: draftBody({
          name: "X",
          conditions: [{ groups: { type: "enabled", extra_type: "or", list: ["1", "2"] } }],
        }),
        local_y: draftBody({
          name: "Y",
          conditions: [{ gamification_tasks: { list: ["70"], type: "enabled" } }],
        }),
      },
    });
    graphicApiGet.mockResolvedValue({
      items: [
        { id: "1", name: "vip" },
        { id: "2", name: "Lex only" },
      ],
    });
  });

  it("добавляет к канве, переводит id и не даёт создать, пока не решено, чем заменить", async () => {
    const c = foreignCtx();
    const before = useChainsStore.getState();
    const result = (await runAgentTool(c, "open_template", { template_id: "tpl" })) as {
      new_drafts: string[];
      unresolved: { id: string; drafts: string[] }[];
    };
    expect(graphicApiGet).toHaveBeenCalledWith("/api/promohub-planner/groups", {
      domain: "lex.example.com",
      ids: "1,2",
      include_removed: true,
    });
    expect(result.new_drafts).toEqual(["local_x", "local_y"]);
    expect(result.unresolved).toEqual([
      expect.objectContaining({ id: "2", name: "Lex only", drafts: ["local_x"] }),
    ]);

    const state = useChainsStore.getState();
    for (const id of ["10", "local_a", "local_b"]) {
      expect(state.canvas[id]).toEqual(before.canvas[id]);
    }
    expect(state.canvas.local_x!.y).toBeGreaterThan(state.canvas.local_a!.y);
    expect(state.canvas.local_y!.x - state.canvas.local_x!.x).toBe(400);
    expect(state.edges).toEqual([
      { from: "local_a", to: "local_b" },
      { from: "local_x", to: "local_y" },
    ]);
    expect(state.targetConfigs.local_y).toMatchObject({ extra_type: "and" });
    expect(state.dirtyTargets).toEqual([]);
    // Предшественник — только черновик шаблона, чужой #70 не остался.
    expect(JSON.stringify(state.canvas.local_y)).not.toContain('"70"');

    const blocked = (await runAgentTool(c, "create_draft_on_backend", { id: "local_x" })) as {
      ok: boolean;
      errors: string[];
    };
    expect(blocked.ok).toBe(false);
    expect(blocked.errors[0]).toContain("Lex only");
    expect(createTask).not.toHaveBeenCalled();

    await runAgentTool(c, "update_draft", {
      id: "local_x",
      fields: { conditions: [{ groups: { type: "enabled", extra_type: "or", list: ["101"] } }] },
    });
    createTask.mockResolvedValue({ newId: 500, task: { id: 500, name: "X", conditions: [] } });
    const created = (await runAgentTool(c, "create_draft_on_backend", { id: "local_x" })) as {
      ok: boolean;
    };
    expect(created.ok).toBe(true);
    expect(JSON.stringify(createTask.mock.calls[0])).not.toContain("_foreignIds");
  });

  it("повторное открытие не дублирует; список — с исходным проектом", async () => {
    const c = foreignCtx();
    await runAgentTool(c, "open_template", { template_id: "tpl" });
    const again = (await runAgentTool(c, "open_template", { template_id: "tpl" })) as Record<
      string,
      unknown
    >;
    expect(again.new_drafts).toBeUndefined();
    expect(again.already_on_canvas).toEqual(["local_x", "local_y"]);
    expect(again.already_untranslated).toBeUndefined();
    const list = (await runAgentTool(c, "list_templates", {})) as { templates: unknown[] };
    expect(list.templates).toEqual([
      expect.objectContaining({ id: "tpl", tasks: 2, links: 1, source_domain: "lex.example.com" }),
    ]);
  });

  it("без справочников или графика — отказ, канва не меняется", async () => {
    const before = useChainsStore.getState().canvas;
    await expect(runAgentTool(ctx(), "open_template", { template_id: "tpl" })).rejects.toThrow(
      /справочники/,
    );
    graphicApiGet.mockRejectedValue(new Error("нет сети"));
    await expect(
      runAgentTool(foreignCtx(), "open_template", { template_id: "tpl" }),
    ).rejects.toThrow("нет сети");
    expect(useChainsStore.getState().canvas).toBe(before);
  });
});

describe("взгляд агента на черновик", () => {
  it("подсказки по брифу", () => {
    const source = draftBody({ _plannerPrerequisiteId: 3 });
    const task = { ...source, serialized_main_actions: [], available_till: null, locales: {} };
    expect(draftWarnings(task, source, false)).toEqual([
      "Нет целевых действий в основном блоке",
      "В брифе награда 50 pts, а основная группа бонусов не выбрана",
      "В брифе тег «Хэллоуин», а тег не выбран",
      "Не задана дата окончания (available_till)",
      "Нет названий на фронте (locales)",
      "В графике у задачи есть предшественник, а связи на канве нет",
    ]);
  });

  it("поля без служебного и пустого, действия плоскими полями; бриф отдельно", () => {
    const fields = fieldsForAgent({
      ...draftBody(),
      cross_project: false,
      tag: null,
      conditions: [],
    });
    expect(fields).not.toHaveProperty("_plannerTaskId");
    expect(fields).not.toHaveProperty("cross_project");
    expect(fields).not.toHaveProperty("conditions");
    expect(fields.serialized_main_actions).toEqual([
      { action: "deposit", label: "Депозит", fields: {} },
    ]);
    expect(briefForAgent(draftBody())).toMatchObject({
      planner_task_id: 77,
      general: "Награда 50 pts, депозит от 20 €",
      reward_points: 50,
    });
  });
});

describe("инструменты", () => {
  it("описания инструментов — function с объектом параметров", () => {
    expect(AGENT_TOOLS.map((t) => t.function.name)).toEqual([
      "list_canvas_tasks",
      "read_tasks",
      "list_drafts",
      "get_draft",
      "update_draft",
      "create_draft_on_backend",
      "save_draft_on_backend",
      "get_reference",
      "find_options",
      "search_docs",
      "read_doc",
      "find_examples",
      "ask_user",
      "find_backend_tasks",
      "add_tasks_to_canvas",
      "list_packages",
      "open_package",
      "list_templates",
      "open_template",
    ]);
    for (const t of AGENT_TOOLS) expect(t.function.parameters.type).toBe("object");
  });

  it("задачи на бэке не в draft и черновики вне выделения недоступны", async () => {
    fetchTask.mockResolvedValue({ id: 10, name: "T10", state: "active" });
    await expect(runAgentTool(ctx(), "get_draft", { id: "10" })).rejects.toThrow(
      /только черновики \(draft\)/,
    );
    await expect(runAgentTool(ctx(["local_b"]), "get_draft", { id: "local_a" })).rejects.toThrow(
      /не выделен/,
    );
    const list = (await runAgentTool(ctx(["local_b"]), "list_drafts", {})) as { drafts: unknown[] };
    expect(list.drafts).toEqual([expect.objectContaining({ id: "local_b" })]);
  });

  it("update_draft меняет карточку на канве и возвращает проверку", async () => {
    const result = (await runAgentTool(ctx(), "update_draft", {
      id: "local_a",
      fields: { name: "Депозит 20 €" },
    })) as { changed: string[]; validation: { errors: string[] } };
    expect(result.changed).toEqual(["name"]);
    expect(result.validation.errors).toEqual([]);
    const draft = useChainsStore.getState().canvas.local_a!;
    expect(draft.name).toBe("Депозит 20 €");
    expect(draft.full!.name).toBe("Депозит 20 €");
  });

  it("последователь ждёт предшественника; создание — draft, журнал agent, id на канве", async () => {
    await expect(runAgentTool(ctx(), "create_draft_on_backend", { id: "local_b" })).rejects.toThrow(
      /Сначала создайте предшественников \(local_a\)/,
    );
    createTask.mockResolvedValue({
      response: {},
      newId: 501,
      task: { id: 501, name: "Депозит", frontend_identifier: "deposit_20", conditions: [] },
    });
    const c = ctx();
    const result = await runAgentTool(c, "create_draft_on_backend", {
      id: "local_a",
      notes: "Бонус по награде 50 pts",
    });
    expect(result).toEqual({ ok: true, ph_backend_id: "501", name: "Депозит", state: "draft" });
    expect(createTask.mock.calls[0]![1].gamification_task.state).toBe("draft");
    expect(logTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "created",
        source: "agent",
        agent_run_id: "run-1",
        notes: "Бонус по награде 50 pts",
        ph_backend_id: 501,
        planner_task_id: 77,
      }),
    );
    expect(notifyGraphicBackendCreated).toHaveBeenCalledWith(77, 501);
    expect(c.onCreated).toHaveBeenCalledWith({ localId: "local_a", id: "501", name: "Депозит" });
    const state = useChainsStore.getState();
    expect(state.canvas.local_a).toBeUndefined();
    expect(state.canvas["501"]!.localOnly).toBeUndefined();
    expect(state.edges).toContainEqual({ from: "501", to: "local_b" });
  });

  it("с ошибками схемы на бэк не уходит", async () => {
    const state = useChainsStore.getState();
    useChainsStore.setState({
      canvas: {
        ...state.canvas,
        local_a: card("local_a", { localOnly: true, full: draftBody({ name: "" }) }),
      },
    });
    const result = await runAgentTool(ctx(), "create_draft_on_backend", {
      id: "local_a",
      notes: "",
    });
    expect(result).toEqual({ ok: false, errors: ["Поле name обязательно"] });
    expect(createTask).not.toHaveBeenCalled();
  });
});

describe("длинные списки", () => {
  const groups = Array.from({ length: 100 }, (_, i) => ({
    id: String(i + 1),
    name: `Группа ${i + 1}`,
  }));
  groups.push({ id: "706", name: "VIP Хэллоуин депозит" });
  const schema = parseConditionsSchema(
    { conditions: [{ name: "groups", label: "Группы", type: "groups", collection: groups }] },
    "api",
  );
  const withSchema = () => ({ ...ctx(), refs: { ...ctx().refs, conditionsSchema: schema } });

  it("get_reference отдаёт начало списка и подсказку искать", async () => {
    const ref = (await runAgentTool(withSchema(), "get_reference", {
      kind: "conditions",
      name: "groups",
    })) as { options: unknown[]; options_total: number; note: string };
    expect(ref.options).toHaveLength(60);
    expect(ref.options_total).toBe(101);
    expect(ref.note).toMatch(/find_options/);
  });

  it("find_options находит группу за пределами показанного, по всем словам", async () => {
    const found = (await runAgentTool(withSchema(), "find_options", {
      kind: "conditions",
      name: "groups",
      query: "хэллоуин vip",
    })) as { found: unknown[]; total: number };
    expect(found).toEqual({ found: [{ id: "706", name: "VIP Хэллоуин депозит" }], total: 1 });
    const bonus = (await runAgentTool(ctx(), "find_options", {
      kind: "bonus_groups",
      query: "50 pts",
    })) as { found: unknown[] };
    expect(bonus.found).toEqual([{ id: "2:GAMIFICATION BONUS POINTS 50", name: "50 pts" }]);
    await expect(
      runAgentTool(ctx(), "find_options", { kind: "conditions", name: "groups", query: "x" }),
    ).rejects.toThrow(/не загрузился/);
  });
});

describe("игры и другие списки в полях действий", () => {
  const SUGAR = [
    { id: "pragmaticplay:vs20sugarrushxmas", label: "Sugar Rush Xmas" },
    { id: "pragmaticplay:vs20sugarrush", label: "Sugar Rush" },
    { id: "pragmaticplay:vs20sugarrush1000", label: "Sugar Rush 1000" },
    { id: "bgaming:sugarrushclone", label: "Sugar Rush" },
  ];

  it("игра по названию и части провайдера: запрос укорачивается, точное название — первым", async () => {
    // Админка ищет по названию целиком: «Sugar Rush Pragm» ничего не даёт, «Sugar Rush» — даёт.
    searchGames.mockImplementation(async (_domain: string, q: string) =>
      q === "Sugar Rush" ? SUGAR : [],
    );
    const result = (await runAgentTool(ctx(), "find_options", {
      kind: "action_field",
      name: "games",
      query: "Sugar Rush Pragm",
    })) as { found: Array<{ id: string; name: string }>; total: number };
    expect(searchGames.mock.calls.map((call) => call[1])).toEqual([
      "Sugar Rush Pragm",
      "Sugar Rush",
    ]);
    expect(result.found[0]).toEqual({ id: "pragmaticplay:vs20sugarrush", name: "Sugar Rush" });
    // игра другого провайдера отсеяна
    expect(result.found.map((game) => game.id)).not.toContain("bgaming:sugarrushclone");
    expect(result.total).toBe(3);
  });

  it("провайдер в id записан иначе — игры по названию с пометкой выбрать по id", async () => {
    searchGames.mockImplementation(async (_domain: string, q: string) =>
      q === "Sugar Rush" ? [{ id: "pp:vs20sugarrush", label: "Sugar Rush" }] : [],
    );
    const result = (await runAgentTool(ctx(), "find_options", {
      kind: "action_field",
      name: "games",
      query: "Sugar Rush Pragm",
    })) as { found: unknown[]; note: string };
    expect(result.found).toEqual([{ id: "pp:vs20sugarrush", name: "Sugar Rush" }]);
    expect(result.note).toMatch(/Провайдер виден в id/);
  });

  it("ничего не нашлось ни по одному варианту запроса — пусто с подсказкой", async () => {
    searchGames.mockResolvedValue([]);
    const result = (await runAgentTool(ctx(), "find_options", {
      kind: "action_field",
      name: "games",
      query: "Нет такой",
    })) as { found: unknown[]; note: string };
    expect(result.found).toEqual([]);
    expect(result.note).toMatch(/Ничего не найдено/);
  });

  it("поля действия подсказывают, как искать варианты", async () => {
    const bet = (await runAgentTool(ctx(), "get_reference", { kind: "actions", name: "bet" })) as {
      fields: Array<{ key: string; how_to_fill?: string; options?: unknown[] }>;
    };
    const games = bet.fields.find((field) => field.key === "games")!;
    expect(games.how_to_fill).toMatch(/find_options\(\{kind: "action_field", name: "games"/);
    const betType = bet.fields.find((field) => field.key === "bet_type")!;
    expect(betType.options).toEqual([
      { id: "real", label: "На реальные деньги" },
      { id: "bonus", label: "На бонусные деньги" },
    ]);
    await expect(
      runAgentTool(ctx(), "find_options", { kind: "action_field", name: "odd", query: "x" }),
    ).rejects.toThrow(/нет списка вариантов/);
  });
});

describe("задачи на бэке в статусе draft", () => {
  const onBackend = (extra: TaskLike = {}) => ({
    ...draftBody({ name: "Бэк", _plannerTaskId: undefined, _plannerRewardPoints: undefined }),
    id: 10,
    state: "draft",
    priority: 1,
    conditions: [{ fraud: false }, GT],
    ...extra,
  });

  beforeEach(() => {
    useChainsStore.setState((s) => ({
      canvas: { ...s.canvas, "10": card("10", { full: onBackend() }) },
    }));
    graphicApiGet.mockResolvedValue({
      items: [{ planner_task: { name_backend: "Из графика", description: "Бриф задачи" } }],
    });
  });

  it("list_drafts показывает их отдельно; get_draft читает свежими и с брифом из журнала", async () => {
    const list = (await runAgentTool(ctx(), "list_drafts", {})) as { backend_drafts: unknown[] };
    expect(list.backend_drafts).toEqual([{ id: "10", name: "T10" }]);

    fetchTask.mockResolvedValue(onBackend());
    const draft = (await runAgentTool(ctx(), "get_draft", { id: "10" })) as {
      on_backend: boolean;
      brief: { general?: string };
      validation: { errors: string[] };
    };
    expect(fetchTask).toHaveBeenCalledWith("admin.example.com", "10");
    expect(graphicApiGet).toHaveBeenCalledWith("/api/promohub-planner/task-events", {
      ph_backend_id: "10",
      limit: 50,
    });
    expect(draft.on_backend).toBe(true);
    expect(JSON.stringify(draft.brief)).toMatch(/Бриф задачи/);
    expect(draft.validation.errors).toEqual([]);
  });

  it("правки копятся в копии; сохранение — поверх свежей версии, только изменённые поля", async () => {
    const run = { ...ctx(), backendDrafts: new Map(), createdBriefs: new Map() };
    fetchTask.mockResolvedValueOnce(onBackend());
    const updated = (await runAgentTool(run, "update_draft", {
      id: "10",
      fields: { name: "Новое имя", conditions: [{ no_bonus: false }] },
    })) as { changed: string[]; note: string };
    expect(updated.changed).toEqual(["name", "conditions"]);
    expect(updated.note).toMatch(/save_draft_on_backend/);
    expect(updateTask).not.toHaveBeenCalled();

    // Пока агент думал, человек поменял приоритет — его правка не теряется.
    fetchTask.mockResolvedValueOnce(onBackend({ priority: 4 }));
    updateTask.mockResolvedValue({ task: onBackend({ name: "Новое имя", priority: 4 }) });
    const saved = await runAgentTool(run, "save_draft_on_backend", {
      id: "10",
      notes: "имя по брифу",
    });
    expect(saved).toEqual({
      ok: true,
      id: "10",
      saved_fields: ["name", "conditions"],
      state: "draft",
    });
    const [, id, payload] = updateTask.mock.calls[0]!;
    expect(id).toBe("10");
    expect(payload.gamification_task).toMatchObject({
      name: "Новое имя",
      priority: 4,
      state: "draft",
    });
    // связи — из свежей версии, свои условия — от агента
    expect(payload.gamification_task.conditions).toEqual([{ no_bonus: false }, GT]);
    expect(logTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "updated",
        source: "agent",
        ph_backend_id: "10",
        agent_run_id: "run-1",
        notes: "имя по брифу",
      }),
    );
    expect(await runAgentTool(run, "save_draft_on_backend", { id: "10", notes: "" })).toMatchObject(
      {
        note: expect.stringMatching(/сохранять нечего/),
      },
    );
  });

  it("задачу успели активировать — правка не уходит", async () => {
    const run = { ...ctx(), backendDrafts: new Map() };
    fetchTask.mockResolvedValueOnce(onBackend());
    await runAgentTool(run, "update_draft", { id: "10", fields: { name: "X" } });
    fetchTask.mockResolvedValueOnce(onBackend({ state: "active" }));
    await expect(
      runAgentTool(run, "save_draft_on_backend", { id: "10", notes: "" }),
    ).rejects.toThrow(/статусе «active»/);
    expect(updateTask).not.toHaveBeenCalled();
  });
});

describe("справочник смыслов", () => {
  it("search_docs: найденное — с подсказкой читать описание, пусто — каталог", async () => {
    graphicApiGet.mockResolvedValueOnce({
      found: [{ code: "deposits_sum", title: "Сумма депозитов", described: true }],
    });
    const found = (await runAgentTool(ctx(), "search_docs", {
      kind: "condition",
      query: "сумма депозитов",
    })) as { found: unknown[]; note: string };
    expect(graphicApiGet).toHaveBeenCalledWith("/api/promohub-planner/agent-docs/search", {
      kind: "condition",
      q: "сумма депозитов",
    });
    expect(found.note).toMatch(/read_doc/);

    graphicApiGet.mockResolvedValueOnce({
      found: [],
      catalog: [{ code: "groups", title: "Группы" }],
    });
    const empty = (await runAgentTool(ctx(), "search_docs", { kind: "action", query: "луна" })) as {
      catalog: unknown[];
    };
    expect(empty.catalog).toEqual([{ code: "groups", title: "Группы" }]);
    await expect(runAgentTool(ctx(), "search_docs", { kind: "x", query: "a" })).rejects.toThrow(
      /condition или action/,
    );
  });

  it("read_doc: описание из графика и поля действия из схемы одним ответом", async () => {
    graphicApiGet.mockResolvedValueOnce({
      code: "deposit",
      title: "Депозит",
      description: "Игрок пополняет счёт",
      keywords: "",
    });
    const doc = (await runAgentTool(ctx(), "read_doc", { kind: "action", code: "deposit" })) as {
      description: string;
      format: { type: string; fields: unknown[] };
    };
    expect(graphicApiGet).toHaveBeenCalledWith("/api/promohub-planner/agent-docs/action/deposit");
    expect(doc.description).toBe("Игрок пополняет счёт");
    expect(doc.format.type).toBe("deposit");
    expect(doc.format.fields.length).toBeGreaterThan(0);
  });

  it("read_doc без строки в справочнике — подсказка и формат; другие сбои — ошибка", async () => {
    graphicApiGet.mockRejectedValueOnce(new Error("HTTP 404: В справочнике нет bet"));
    const doc = (await runAgentTool(ctx(), "read_doc", { kind: "action", code: "bet" })) as {
      note: string;
      format: { type: string };
    };
    expect(doc.note).toMatch(/Описания в справочнике нет/);
    expect(doc.format.type).toBe("bet");
    graphicApiGet.mockRejectedValueOnce(new Error("HTTP 500"));
    await expect(runAgentTool(ctx(), "read_doc", { kind: "action", code: "bet" })).rejects.toThrow(
      /500/,
    );
  });
});

describe("примеры от людей", () => {
  it("find_examples ищет по своей админке и отдаёт действия плоскими полями", async () => {
    graphicApiGet.mockResolvedValue({
      examples: [
        {
          brief: { description: "Депозит от 20 €" },
          task: {
            category: "passive",
            serialized_main_actions: [
              {
                action: "deposit",
                requirements: { payments_count: "1" },
                conditions: { min_points: "2000" },
              },
            ],
          },
        },
      ],
    });
    const result = (await runAgentTool(ctx(), "find_examples", { action: "deposit" })) as {
      examples: Array<{
        task: { serialized_main_actions: Array<{ action: string; fields: object }> };
      }>;
      note: string;
    };
    expect(graphicApiGet).toHaveBeenCalledWith("/api/promohub-planner/agent/examples", {
      action: "deposit",
      query: "",
      domain: "admin.example.com",
    });
    const [action] = result.examples[0]!.task.serialized_main_actions;
    expect(action).toMatchObject({ action: "deposit", label: "Депозит" });
    expect(action!.fields).toBeTypeOf("object");
    expect(result.note).toMatch(/из своей админки/);
  });

  it("без примеров — подсказка; неизвестное действие и пустой запрос — отказ", async () => {
    graphicApiGet.mockResolvedValue({ examples: [] });
    expect(await runAgentTool(ctx(), "find_examples", { query: "хэллоуин" })).toMatchObject({
      examples: [],
      note: expect.stringMatching(/ещё не создавали/),
    });
    await expect(runAgentTool(ctx(), "find_examples", { action: "nope" })).rejects.toThrow(
      /Нет действия/,
    );
    await expect(runAgentTool(ctx(), "find_examples", {})).rejects.toThrow(/action или query/);
  });
});

describe("цикл агента", () => {
  function step(message: AgentStepReply["message"], promptTokens = 1000): AgentStepReply {
    return {
      message,
      model: "m",
      finish_reason: null,
      usage: { prompt_tokens: promptTokens, completion_tokens: 100 },
      context_length: 100_000,
    };
  }

  const listCall = (id: string) => ({
    role: "assistant" as const,
    content: null,
    tool_calls: [
      { id, type: "function" as const, function: { name: "list_drafts", arguments: "{}" } },
    ],
  });

  it("показывает заполнение контекста; при 70% сжимает историю в сводку и продолжает", async () => {
    agentStep
      .mockResolvedValueOnce(step(listCall("c1"), 50_000))
      .mockResolvedValueOnce(step(listCall("c2"), 75_000))
      .mockResolvedValueOnce(step({ role: "assistant", content: "- Готово" }, 20_000));
    agentSummarize.mockResolvedValue("Сделано: проверены черновики. Осталось: создать.");

    await runAgent({ goal: "Создай черновики", ensureAuthenticated: async () => true });

    // 50% после первого шага — без сжатия, 75% после второго — сжатие перед третьим
    expect(agentSummarize).toHaveBeenCalledTimes(1);
    const third = agentStep.mock.calls[2]![0] as { messages: AgentMessage[] };
    expect(third.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(third.messages[0]!.content).toMatch(/Задача от пользователя: Создай черновики/);
    expect(third.messages[0]!.content).toMatch(/СВОДКА ПРЕДЫДУЩЕЙ РАБОТЫ[\s\S]*Осталось: создать/);
    // последний шаг модели — целиком, с ответом инструмента
    expect(third.messages[1]).toMatchObject({ tool_calls: [{ id: "c2" }] });

    const { context, entries } = useAgentPanel.getState();
    expect(context).toEqual({ used: 20_100, limit: 100_000, compactions: 1 });
    expect(entries.map((e) => e.text)).toEqual(
      expect.arrayContaining([
        "Контекст заполнен на 75% — сжимаю историю в сводку",
        expect.stringMatching(/^История сжата: \d+ → 3 сообщений/),
      ]),
    );
    expect(finishAgentRun.mock.calls[0]![1]).toBe("done");
  });

  it("сводка не получилась — продолжает с полной историей и больше не пытается", async () => {
    agentStep
      .mockResolvedValueOnce(step(listCall("c1"), 80_000))
      .mockResolvedValueOnce(step(listCall("c2"), 85_000))
      .mockResolvedValueOnce(step({ role: "assistant", content: "- Готово" }, 90_000));
    agentSummarize.mockRejectedValue(new Error("HTTP 502"));
    await runAgent({ goal: "Создай", ensureAuthenticated: async () => true });
    expect(agentSummarize).toHaveBeenCalledTimes(1);
    const third = agentStep.mock.calls[2]![0] as { messages: AgentMessage[] };
    expect(third.messages).toHaveLength(5);
    expect(useAgentPanel.getState().entries.some((e) => /Не удалось сжать/.test(e.text))).toBe(
      true,
    );
    expect(finishAgentRun.mock.calls[0]![1]).toBe("done");
  });

  it("вызывает инструменты, отдаёт результаты модели и заканчивает текстом", async () => {
    await fakeBrowser.storage.local.set({
      ph_graphic_project_by_domain: { "admin.example.com": "LEX" },
    });
    agentStep
      .mockResolvedValueOnce(
        step({
          role: "assistant",
          content: "Посмотрю черновики",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "list_drafts", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "nope", arguments: "{}" } },
          ],
        }),
      )
      .mockResolvedValueOnce(step({ role: "assistant", content: "- Готово" }));

    await runAgent({ goal: "Создай черновики", ensureAuthenticated: async () => true });

    const second = agentStep.mock.calls[1]![0] as {
      messages: AgentMessage[];
      run_id: string;
      project_code: string | null;
    };
    expect(second.project_code).toBe("LEX");
    expect(second.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(second.messages[0]!.content).toMatch(/Область работы: все черновики на канве/);
    const toolMessages = second.messages.filter((m) => m.role === "tool");
    expect(JSON.parse(toolMessages[0]!.content).drafts).toHaveLength(2);
    expect(JSON.parse(toolMessages[1]!.content)).toEqual({ error: "Нет инструмента nope" });

    const { entries, running } = useAgentPanel.getState();
    expect(running).toBe(false);
    expect(entries.map((e) => e.kind)).toEqual(["goal", "thought", "tool", "tool", "answer"]);
    expect(finishAgentRun).toHaveBeenCalledWith(second.run_id, "done", "- Готово", null);
  });

  it("выделение — область работы целиком, не только черновики; стоп — после текущего шага", async () => {
    useChainsStore.setState({ selectedIds: ["local_b", "10"] });
    agentStep.mockImplementation(async () => {
      useAgentPanel.getState().requestStop();
      return step({
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "list_drafts", arguments: "{}" } },
        ],
      });
    });
    await runAgent({ goal: "Создай", ensureAuthenticated: async () => true });
    expect(agentStep).toHaveBeenCalledTimes(1);
    const first = agentStep.mock.calls[0]![0] as { messages: AgentMessage[] };
    // активная #10 тоже в области: её можно читать и сводить в таблицу, менять — нет
    expect(first.messages[0]!.content).toMatch(/только выделенные задачи: local_b, 10/);
    expect(useAgentPanel.getState().entries[1]).toMatchObject({
      text: "Работаю только с выделенными задачами: 2 (черновиков среди них: 1)",
    });
    expect(finishAgentRun.mock.calls[0]![1]).toBe("stopped");
  });

  it("сбой шага — ошибка в ленте и failed в журнале", async () => {
    agentStep.mockRejectedValue(new Error("OpenRouter вернул 500"));
    await runAgent({ goal: "Создай", ensureAuthenticated: async () => true });
    expect(useAgentPanel.getState().entries.at(-1)).toMatchObject({
      kind: "error",
      text: "OpenRouter вернул 500",
    });
    expect(finishAgentRun.mock.calls[0]!.slice(1)).toEqual([
      "failed",
      null,
      "OpenRouter вернул 500",
    ]);
  });
});

describe("чат: память между заданиями и перезагрузка страницы", () => {
  const answerStep = (content: string): AgentStepReply => ({
    message: { role: "assistant", content },
    model: "m",
    finish_reason: null,
    usage: { prompt_tokens: 100, completion_tokens: 10 },
    context_length: 100_000,
  });

  it("второе задание видит итог первого; оба запуска — одна сессия", async () => {
    agentStep
      .mockResolvedValueOnce(answerStep("- Создана #537 «Золотая лихорадка»"))
      .mockResolvedValueOnce(answerStep("- Готово"));
    await runAgent({ goal: "Создай черновики", ensureAuthenticated: async () => true });
    await runAgent({ goal: "А теперь убери игру", ensureAuthenticated: async () => true });

    const first = agentStep.mock.calls[0]![0] as { messages: AgentMessage[]; session_id: string };
    const second = agentStep.mock.calls[1]![0] as { messages: AgentMessage[]; session_id: string };
    expect(first.messages[0]!.content).not.toMatch(/ПРЕДЫДУЩИЕ ЗАДАНИЯ/);
    expect(second.messages[0]!.content).toMatch(
      /ПРЕДЫДУЩИЕ ЗАДАНИЯ В ЭТОМ ЧАТЕ[\s\S]*1\. Задание: Создай черновики[\s\S]*Создана #537/,
    );
    expect(second.messages[0]!.content).toMatch(/Задача от пользователя: А теперь убери игру/);
    expect(first.session_id).toBe("chat-1");
    expect(second.session_id).toBe("chat-1");
    expect(useAgentPanel.getState().turns).toHaveLength(2);
  });

  it("новый чат — без памяти и с новой сессией", async () => {
    agentStep.mockResolvedValue(answerStep("- Готово"));
    await runAgent({ goal: "Раз", ensureAuthenticated: async () => true });
    useAgentPanel.getState().newChat();
    expect(useAgentPanel.getState()).toMatchObject({ entries: [], turns: [] });
    expect(useAgentPanel.getState().sessionId).not.toBe("chat-1");
    await runAgent({ goal: "Два", ensureAuthenticated: async () => true });
    const second = agentStep.mock.calls[1]![0] as { messages: AgentMessage[] };
    expect(second.messages[0]!.content).not.toMatch(/ПРЕДЫДУЩИЕ ЗАДАНИЯ/);
  });

  it("чат из истории: лента и память из итогов, продолжение — в той же сессии", async () => {
    getAgentSession.mockResolvedValue({
      session_id: "chat-old",
      domain: "admin.example.com",
      turns: [
        {
          run_id: "r1",
          goal: "Создай черновики",
          answer: "- Создана #537",
          error: null,
          status: "done",
          steps: 12,
          at: "2026-11-03 10:00:00",
          created: [{ id: "537", name: "Лихорадка" }],
          saved: [],
        },
      ],
    });
    await openHistorySession("chat-old");
    const state = useAgentPanel.getState();
    expect(state.sessionId).toBe("chat-old");
    expect(state.entries.map((e) => e.kind)).toEqual(["goal", "note", "answer"]);
    expect(state.turns[0]).toMatchObject({ goal: "Создай черновики", created: [{ id: "537" }] });

    agentStep.mockResolvedValue(answerStep("- Готово"));
    await runAgent({ goal: "Убери игру", ensureAuthenticated: async () => true });
    const step = agentStep.mock.calls[0]![0] as { messages: AgentMessage[]; session_id: string };
    expect(step.session_id).toBe("chat-old");
    expect(step.messages[0]!.content).toMatch(/Создано: #537 «Лихорадка»/);
  });

  it("после перезагрузки лента и память возвращаются; оборванный шаг — прерван", async () => {
    await fakeBrowser.storage.local.set({
      "ph_agent_session_admin.example.com": {
        version: 1,
        sessionId: "chat-old",
        updatedAt: "2026-11-03T10:00:00Z",
        entries: [
          { id: 900, kind: "goal", text: "Создай" },
          { id: 901, kind: "tool", text: "Изучаю", status: "running" },
          { id: 902, kind: "question", text: "Как?", options: [], status: "waiting" },
        ],
        turns: [{ goal: "Создай", answer: null, status: "failed", created: [], saved: [], at: "" }],
      },
    });
    await openSession("admin.example.com");
    const state = useAgentPanel.getState();
    expect(state.sessionId).toBe("chat-old");
    expect(state.turns).toHaveLength(1);
    expect(state.entries[1]).toMatchObject({
      status: "error",
      detail: "Прервано: страница перезагружена",
    });
    expect(state.entries[2]).toMatchObject({
      status: "cancelled",
      answer: "Без ответа: страница перезагружена",
    });
    // новые строки ленты не перекрывают id восстановленных
    agentStep.mockResolvedValue(answerStep("- Готово"));
    await runAgent({ goal: "Дальше", ensureAuthenticated: async () => true });
    const ids = useAgentPanel.getState().entries.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("вопрос пользователю", () => {
  const ask = (args: Record<string, unknown>): AgentStepReply => ({
    message: {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "q1",
          type: "function",
          function: { name: "ask_user", arguments: JSON.stringify(args) },
        },
      ],
    },
    model: "m",
    finish_reason: null,
    usage: { prompt_tokens: 100, completion_tokens: 10 },
    context_length: 100_000,
  });
  const done: AgentStepReply = {
    message: { role: "assistant", content: "- Готово" },
    model: "m",
    finish_reason: null,
    usage: { prompt_tokens: 100, completion_tokens: 10 },
    context_length: 100_000,
  };
  const QUESTION = {
    question: "В поле брифа мин. ставка 50 €, в тексте — сумма от 150 €. Как настроить?",
    options: [
      { id: "field", label: "Оставить как в поле: каждая ставка от 50 €" },
      { id: "text", label: "Как в тексте: сумма ставок от 150 €" },
    ],
    task_id: "local_a",
  };

  /** Ждём, пока цикл дойдёт до вопроса и покажет его в ленте. */
  async function untilQuestion() {
    for (let i = 0; i < 50 && useAgentPanel.getState().waitingQuestion == null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(useAgentPanel.getState().waitingQuestion).not.toBeNull();
  }

  it("варианты: подписи обязательны, id по порядку, не больше четырёх", () => {
    expect(
      questionOptions([
        { id: "a", label: "Да" },
        { label: "Нет" },
        { id: "a", label: "Дубль" },
        "",
      ]),
    ).toEqual([
      { id: "a", label: "Да" },
      { id: "option_2", label: "Нет" },
    ]);
    expect(questionOptions(Array.from({ length: 6 }, (_, i) => `в${i}`))).toHaveLength(4);
  });

  it("запуск ждёт ответа; выбранный вариант уходит агенту, карточка показывает ответ", async () => {
    agentStep.mockResolvedValueOnce(ask(QUESTION)).mockResolvedValueOnce(done);
    const run = runAgent({ goal: "Создай", ensureAuthenticated: async () => true });
    await untilQuestion();
    expect(useAgentPanel.getState().running).toBe(true);
    expect(agentStep).toHaveBeenCalledTimes(1);

    answerQuestion("Оставить как в поле: каждая ставка от 50 €", "field");
    await run;

    const second = agentStep.mock.calls[1]![0] as { messages: AgentMessage[] };
    const reply = JSON.parse(second.messages.at(-1)!.content!);
    expect(reply).toMatchObject({ chosen_option: "field", answer: expect.stringMatching(/50 €/) });
    const card = useAgentPanel.getState().entries.find((e) => e.kind === "question");
    expect(card).toMatchObject({ status: "answered", taskId: "local_a" });
    expect(useAgentPanel.getState().waitingQuestion).toBeNull();
  });

  it("ответ своими словами — без выбранного варианта", async () => {
    agentStep.mockResolvedValueOnce(ask(QUESTION)).mockResolvedValueOnce(done);
    const run = runAgent({ goal: "Создай", ensureAuthenticated: async () => true });
    await untilQuestion();
    answerQuestion("Поставь и то и другое");
    await run;
    const second = agentStep.mock.calls[1]![0] as { messages: AgentMessage[] };
    expect(JSON.parse(second.messages.at(-1)!.content!)).toMatchObject({
      answer: "Поставь и то и другое",
      chosen_option: null,
    });
  });

  it("«Стоп» во время вопроса отменяет его и останавливает запуск", async () => {
    agentStep.mockResolvedValueOnce(ask(QUESTION));
    const run = runAgent({ goal: "Создай", ensureAuthenticated: async () => true });
    await untilQuestion();
    useAgentPanel.getState().requestStop();
    await run;
    expect(agentStep).toHaveBeenCalledTimes(1);
    expect(useAgentPanel.getState().entries.find((e) => e.kind === "question")).toMatchObject({
      status: "cancelled",
    });
    expect(finishAgentRun.mock.calls[0]![1]).toBe("stopped");
  });

  it("меньше двух вариантов — агенту отказ, вопрос не показывается", async () => {
    await expect(
      runAgentTool({ ...ctx(), askUser: vi.fn() }, "ask_user", {
        question: "Как?",
        options: ["Да"],
      }),
    ).rejects.toThrow(/2–4 варианта/);
  });
});

describe("помощники цикла", () => {
  it("пересборка истории: цель и сводка одним сообщением, затем последний шаг", () => {
    const history: AgentMessage[] = [
      { role: "user", content: "цель" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "уточнение" },
      { role: "assistant", content: null, tool_calls: [] },
      { role: "tool", tool_call_id: "x", content: "ответ" },
    ];
    const rebuilt = rebuildHistory("цель", "сводка", history);
    expect(rebuilt).toHaveLength(3);
    expect(rebuilt[0]!.content).toMatch(/^цель\n\nСВОДКА ПРЕДЫДУЩЕЙ РАБОТЫ[\s\S]*сводка$/);
    expect(rebuilt.slice(1)).toEqual(history.slice(3));
  });

  it("сжатие истории: справочники — со временем, состояние задачи — только устаревшее", () => {
    const call = (id: string, name: string, args = "{}") => ({
      role: "assistant" as const,
      content: null,
      tool_calls: [{ id, type: "function" as const, function: { name, arguments: args } }],
    });
    const result = (id: string, content: string): AgentMessage => ({
      role: "tool",
      tool_call_id: id,
      content,
    });
    const big = "x".repeat(5000);
    // Как в ленте: прочитал задачу, справочник, поправил, сохранил — и пишет итог.
    const history: AgentMessage[] = [
      { role: "user", content: "убери игру" },
      call("r1", "get_draft", '{"id":"537"}'),
      result("r1", big),
      call("ref", "get_reference", '{"kind":"actions","name":"bet"}'),
      result("ref", big),
      call("u1", "update_draft", '{"id":"537"}'),
      result("u1", "{}"),
      call("s1", "save_draft_on_backend", '{"id":"537"}'),
      result("s1", "{}"),
    ];
    const compacted = compactHistory(history);
    // состояние задачи, на котором построена правка, остаётся — других get_draft по 537 нет
    expect(compacted[2]).toEqual(history[2]);
    // справочник старше двух последних шагов — пометкой, без двусмысленности
    expect(JSON.parse(compacted[4]!.content!).omitted).toMatch(
      /get_reference \(5000 симв\.\) ты уже получил и учёл/,
    );

    // повторное чтение той же задачи делает прежнее устаревшим; чтение другой — нет
    const reread: AgentMessage[] = [
      ...history,
      call("r2", "get_draft", '{"id":"537"}'),
      result("r2", big),
      call("r3", "get_draft", '{"id":"538"}'),
      result("r3", big),
    ];
    const again = compactHistory(reread);
    expect(JSON.parse(again[2]!.content!).omitted).toMatch(/ниже есть более свежий ответ/);
    expect(again[10]).toEqual(reread[10]);
    expect(again[12]).toEqual(reread[12]);
    // пометка не меняется от шага к шагу — начало истории стабильно
    expect(compactHistory([...reread, { role: "user", content: "ещё" }])[2]).toEqual(again[2]);
  });

  it("update_draft возвращает итоговые значения изменённых полей", async () => {
    const result = (await runAgentTool(ctx(), "update_draft", {
      id: "local_a",
      fields: { name: "Новое", serialized_main_actions: [{ action: "bet", fields: {} }] },
    })) as { after: Record<string, unknown> };
    expect(result.after.name).toBe("Новое");
    expect(result.after.serialized_main_actions).toEqual([
      expect.objectContaining({ action: "bet", label: "Ставки казино" }),
    ]);
  });

  it("аргументы, обрезка и итог вызова", () => {
    expect(parseToolArgs('{"id":"local_a"}')).toEqual({ id: "local_a" });
    expect(parseToolArgs("[1]")).toBeNull();
    expect(parseToolArgs("{oops")).toBeNull();
    expect(toolResultText({ a: "x".repeat(50_000) })).toMatch(/обрезано/);
    expect(toolOutcome("create_draft_on_backend", { ok: true, ph_backend_id: "9" })).toEqual({
      status: "ok",
      detail: "Создана #9 (черновик)",
      taskId: "9",
    });
    expect(toolOutcome("create_draft_on_backend", { ok: false, errors: ["name: пусто"] })).toEqual({
      status: "error",
      detail: "name: пусто",
    });
    expect(toolOutcome("update_draft", { rejected: ["id: нельзя"] }).status).toBe("error");
    expect(toolOutcome("list_drafts", { drafts: [] })).toEqual({ status: "ok" });
  });
});
