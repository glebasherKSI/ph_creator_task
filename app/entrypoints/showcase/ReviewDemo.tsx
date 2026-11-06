/**
 * Ревью в витрине: сводка и секции задачи агента на фикстуре — бриф из графика против сделанного
 * агентом, с одной правкой человека. Открывается и отдельно по #review (для скриншотов).
 */
import { useState } from "react";

import { type RowFilter, SectionCard, SummaryBar } from "@/features/review/ReviewPage";
import { buildReviewRows, reviewSections, reviewStats } from "@/features/review/review";
import { mapPlannerTaskToDraft } from "@/lib/graphic-task-map";
import type { TaskLike } from "@/lib/types";

const PLANNER = {
  id: 451,
  name_backend: "Хет-трик Тест",
  frontend_identifier: "Default_sport_task22",
  name_frontend: { ru: "Хет-трик", en: "Hat-Trick", de: "Hattrick" },
  task_type: "interactive",
  category: "basic",
  priority: "medium",
  tag: "test",
  events: ["scheduler", "task_completed"],
  reward_points: 100,
  player_consent_required: true,
  main_actions: [
    {
      action: "sport_bet",
      conditions: [
        { key: "sport_bets_count", value: "3" },
        { key: "sport_bet_points_sum", value: "15000" },
      ],
      attributes: [{ key: "odd", value: ">= 1.5" }],
    },
  ],
};

const AGENT: TaskLike = {
  ...mapPlannerTaskToDraft(PLANNER),
  locales: { ru: "Хет-трик", en: "Hat-Trick", de: "Hattrick", es: "Hat-trick" },
  main_bonus_group_id: "7:GAMIFICATION BONUS POINTS 100",
  tag_id: null,
  serialized_main_actions: [
    {
      action: "sport_bet",
      requirements: { sport_bets_count: 3, sport_bet_points_sum: 5000 },
      conditions: { odd: { operator: ">=", value: "1.5" } },
    },
  ],
};

// Человек поправил одно поле после агента — приоритет.
const CURRENT: TaskLike = { ...AGENT, priority: 3 };

export function ReviewDemo() {
  const [filter, setFilter] = useState<RowFilter>("all");
  const [hideEmpty, setHideEmpty] = useState(true);
  const brief = mapPlannerTaskToDraft(PLANNER);
  const ctx = { bonusTitle: (id: string) => (id.startsWith("7:") ? "100 pts" : undefined) };
  const rows = buildReviewRows(AGENT, CURRENT, ctx, brief);
  const sections = reviewSections(rows, {
    general: null,
    sections: { actions: "Ставки только на футбол, баскетбол, теннис" },
  });
  return (
    <div className="flex w-[880px] flex-col gap-3">
      <SummaryBar
        stats={reviewStats(rows)}
        withBrief
        filter={filter}
        onFilter={setFilter}
        hideEmpty={hideEmpty}
        onHideEmpty={setHideEmpty}
        loading={false}
      />
      {sections.map((section) => (
        <SectionCard
          key={section.id}
          section={section}
          filter={filter}
          hideEmpty={hideEmpty}
          withBrief
        />
      ))}
    </div>
  );
}
