import { describe, expect, it } from "vitest";

import {
  foreignIdsOf,
  sourceGroupIds,
  translateTaskIds,
} from "@/features/chains/template-translate";
import type { TaskLike } from "@/lib/types";

const BONUS = (n: number) => `award:BONUS POINTS ${n}:BONUS POINTS ${n}`;

const TARGETS = {
  tags: [{ id: 5, name: "Season" }],
  bonuses: [
    { id: BONUS(15), title: "15" },
    { id: "other:BONUS POINTS 20:BONUS POINTS 20", title: "20" },
  ],
  groups: [
    { id: "101", label: "VIP  players" },
    { id: "102", label: "Double" },
    { id: "103", label: "double" },
  ],
  codes: { game_categories: new Set(["slots"]), dsl_tags: new Set<string>() },
  sourceGroups: new Map([
    ["1", "Vip Players"],
    ["2", "Double"],
    ["3", "Only source"],
  ]),
};

const brief = (task: TaskLike) => foreignIdsOf(task).map((e) => `${e.field}/${e.what}/${e.id}`);

describe("translateTaskIds", () => {
  it("группы — по названию в условиях и действиях; неоднозначные и отсутствующие убраны", () => {
    const body: TaskLike = {
      conditions: [
        { groups: { type: "enabled", list: ["1", "2"] } },
        { groups: { type: "disabled", list: ["3", "9"] } },
        { group_immunity: { group_id: 1, min: 1 } },
        { fraud: false },
      ],
      serialized_main_actions: [
        { action: "groups_update", requirements: { group_ids: ["1", "3"] }, conditions: {} },
      ],
    };
    expect(sourceGroupIds([body]).sort()).toEqual(["1", "2", "3", "9"]);
    const next = translateTaskIds(body, TARGETS, 0);
    expect(next.conditions).toEqual([
      { groups: { type: "enabled", list: ["101"] } },
      { groups: { type: "disabled", list: [] } },
      { group_immunity: { group_id: 101, min: 1 } },
      { fraud: false },
    ]);
    expect(next.serialized_main_actions).toEqual([
      { action: "groups_update", requirements: { group_ids: ["101"] }, conditions: {} },
    ]);
    expect(brief(next)).toEqual([
      "conditions/groups/2",
      "conditions/groups/3",
      "conditions/groups/9",
      "serialized_main_actions/groups_update/3",
    ]);
    // Исходный шаблон не тронут.
    expect((body.conditions as unknown[])[0]).toEqual({
      groups: { type: "enabled", list: ["1", "2"] },
    });
  });

  it("тег и бонусы — по названию, не по совпавшему id; похожее название не годится", () => {
    const ok = translateTaskIds(
      {
        tag: { id: 900, name: "season" },
        tag_id: 900,
        main_bonus_group_id: BONUS(15),
        secondary_bonus_group_id: BONUS(20),
      } as TaskLike,
      TARGETS,
      0,
    );
    expect(ok).toMatchObject({
      tag_id: 5,
      main_bonus_group_id: BONUS(15),
      secondary_bonus_group_id: "other:BONUS POINTS 20:BONUS POINTS 20",
      _foreignIds: [],
    });
    expect(ok.tag).toBeUndefined();

    const bad = translateTaskIds(
      { tag_id: 5, main_bonus_group_id: "award:FREESPINS 15:FREESPINS 15" } as TaskLike,
      TARGETS,
      0,
    );
    expect(bad).toMatchObject({ tag_id: null, main_bonus_group_id: null });
    expect(brief(bad)).toEqual([
      "tag_id/tag_id/5",
      "main_bonus_group_id/main_bonus_group_id/award:FREESPINS 15:FREESPINS 15",
    ]);
  });

  it("чужие предшественники, теги игроков и коды, которых нет, не остаются в задаче", () => {
    const next = translateTaskIds(
      {
        conditions: [
          { gamification_tasks: { list: ["70", "71"], type: "enabled" } },
          { tags: { type: "enabled", list: ["9"] } },
          { bets_count: { game_categories: ["slots", "lex_only"] } },
          { profile_country: { matchingType: "countries", list: ["AU"] } },
          { issued_bonus_by_dsl_tag: { title: "gone" } },
        ],
        countries_lists: ["tier1"],
      } as unknown as TaskLike,
      TARGETS,
      1,
    );
    expect(next.conditions).toEqual([
      { tags: { type: "enabled", list: [] } },
      { bets_count: { game_categories: ["slots"] } },
      { profile_country: { matchingType: "countries", list: ["AU"] } },
      { issued_bonus_by_dsl_tag: { title: null } },
    ]);
    expect(next.countries_lists).toEqual([]);
    expect(brief(next)).toEqual([
      "conditions/tags/9",
      "conditions/bets_count/lex_only",
      "conditions/issued_bonus_by_dsl_tag/gone",
      "countries_lists/countries_lists/tier1",
      "conditions/gamification_tasks/1",
    ]);
  });
});
