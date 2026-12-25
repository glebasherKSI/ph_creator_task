import { beforeEach, describe, expect, it, vi } from "vitest";

const graphicApiGet = vi.fn();
vi.mock("@/lib/graphic-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/graphic-api")>()),
  graphicApiGet: (...args: unknown[]) => graphicApiGet(...args),
}));
const fetchTask = vi.fn();
vi.mock("@/lib/task-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-api")>()),
  fetchTask: (...args: unknown[]) => fetchTask(...args),
}));

import { openPackageOnCanvas } from "@/features/chains/packages-actions";
import { useChainsStore } from "@/features/chains/store";

const PACKAGE = {
  id: 1,
  name: "Январь",
  project_code: "Lex",
  tasks: [
    { id: 8, name_backend: "Sky", frontend_identifier: "Prov2_8", ph_backend_id: "100" },
    {
      id: 7,
      name_backend: "Hyper",
      frontend_identifier: "Prov2_7",
      ph_backend_id: "101",
      targeting: { prerequisite_task_id: 8 },
    },
  ],
};

let adminDomain: string | null = null;
const open = () => openPackageOnCanvas({ id: 1 }, { ensureAuthenticated: async () => true });

beforeEach(() => {
  adminDomain = null;
  useChainsStore.setState({ domain: "a.test", canvas: {}, edges: [], dirtyTargets: [] });
  graphicApiGet.mockReset().mockImplementation(async (path: string) => {
    return path === "/api/projects"
      ? [{ id: 1, code: "LEX", display_name: "Lex", admin_domain: adminDomain }]
      : PACKAGE;
  });
  fetchTask.mockReset().mockImplementation(async (_domain: string, id: string) => ({
    id,
    name: id === "100" ? "Sky" : "переименована",
    frontend_identifier: id === "100" ? "" : "prov2_7",
  }));
});

describe("открытие пакета: задачи именно из него", () => {
  it("совпало название или идентификатор — задачи и связь на канве", async () => {
    adminDomain = "a.test";
    const result = await open();
    expect(result.placedBackend.sort()).toEqual(["100", "101"]);
    expect(useChainsStore.getState().edges).toEqual([{ from: "100", to: "101" }]);
  });

  it("выбрана админка другого проекта — ничего не грузим", async () => {
    adminDomain = "b.test";
    await expect(open()).rejects.toThrow(/b\.test.*a\.test/);
    expect(fetchTask).not.toHaveBeenCalled();
  });

  it("под номером чужая задача — её нет ни на канве, ни в связях", async () => {
    fetchTask.mockImplementation(async (_domain: string, id: string) =>
      id === "100"
        ? { id, name: "Большой улов", frontend_identifier: "fish" }
        : { id, name: "Hyper", frontend_identifier: "Prov2_7" },
    );
    const result = await open();
    expect(result.placedBackend).toEqual(["101"]);
    expect(result.loadErrors).toEqual([expect.stringMatching(/#100 \(Sky\).*«Большой улов»/)]);
    expect(result.unresolved).toEqual(["Sky → Hyper"]);
    expect(useChainsStore.getState().dirtyTargets).toEqual([]);
  });
});
