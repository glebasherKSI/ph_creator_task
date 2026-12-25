import { beforeEach, expect, it, vi } from "vitest";

const graphicApiPost = vi.fn();
vi.mock("@/lib/graphic-api", () => ({
  graphicApiPost: (...args: unknown[]) => graphicApiPost(...args),
  graphicApiGet: vi.fn(),
  graphicApiPut: vi.fn(),
}));

import { agentSummarize } from "@/features/chains/agent-api";

beforeEach(() => {
  graphicApiPost.mockReset();
});

it("повторяет запрос один раз после ошибки шлюза", async () => {
  graphicApiPost
    .mockRejectedValueOnce(new Error("HTTP 504"))
    .mockResolvedValueOnce({ summary: "ок" });
  await expect(agentSummarize("r", [])).resolves.toBe("ок");
  expect(graphicApiPost).toHaveBeenCalledTimes(2);

  graphicApiPost.mockReset().mockRejectedValue(new Error("HTTP 504"));
  await expect(agentSummarize("r", [])).rejects.toThrow("HTTP 504");
  expect(graphicApiPost).toHaveBeenCalledTimes(2);
});

it("ошибку самого бэка не повторяет", async () => {
  graphicApiPost.mockRejectedValue(new Error("HTTP 502: OpenRouter вернул 400"));
  await expect(agentSummarize("r", [])).rejects.toThrow("OpenRouter");
  expect(graphicApiPost).toHaveBeenCalledTimes(1);
});
